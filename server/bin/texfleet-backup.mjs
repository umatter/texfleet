#!/usr/bin/env node
// A backup you can take while the server is serving, and a copy of the database
// that is actually consistent.
//
//   node server/bin/texfleet-backup.mjs <destination-dir> [--force]
//
// The documented procedure until now was `docker compose down`, tar the volume,
// `up` again — correct, but it costs downtime, so it is the kind of thing that
// gets skipped. The alternative people reach for instead is copying the files
// while the server runs, and that is where this script earns its place:
// `texfleet.db` is only part of the database. SQLite runs in WAL mode, so
// recent transactions live in `texfleet.db-wal` until a checkpoint folds them
// in. Measured under a sustained writer, 8 of 10 plain file copies came back
// MALFORMED and 7 of 10 held torn transactions — rows that still read but
// disagree with the journal. Copying all three files together is not a fix
// either (1 in 6 malformed). An idle instance copies fine, which is the trap:
// the backup you take every night looks perfect until the one you take during
// an edit, and you find out when you need it.
//
// `VACUUM INTO` is SQLite's own answer: a transactionally consistent copy of a
// live database, in one file with no -wal/-shm siblings, compacted on the way.
// Measured, 20 of 20 copies taken while a writer committed 30–200 transactions
// a second were `integrity_check: ok` with no torn rows, and the server kept
// answering throughout.
//
// This is NOT a privilege boundary. It runs as the server's own uid, which
// already owns everything in TEXFLEET_DATA. What it is careful about is where
// the bytes land and who can then read them: the archive holds password
// hashes, session ids, encrypted git credentials and every project's full text.
import {
  existsSync, mkdirSync, openSync, closeSync, renameSync, unlinkSync, chmodSync,
  statSync, readdirSync, lstatSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Resolved from the environment, NOT imported from db.js. Importing that module
// has a side effect that defeats the whole tool: at module scope it mkdirs the
// data directory and creates and migrates `texfleet.db`. Measured — pointing
// TEXFLEET_DATA at a typo and importing db.js exits 0 and leaves a complete,
// empty instance behind, so the backup would succeed against nothing.
const DATA_DIR = process.env.TEXFLEET_DATA || join(__dirname, '..', 'data');
const IS_PG = !!process.env.DATABASE_URL;

const die = (msg) => { console.error('texfleet-backup: ' + msg); process.exit(1); };
const say = (msg) => console.log(msg);

const args = process.argv.slice(2);
const force = args.includes('--force');
const destArg = args.find((a) => !a.startsWith('--'));
if (!destArg) die('usage: texfleet-backup.mjs <destination-dir> [--force]');

// ---- phase 0: refuse, before touching anything ----

const srcPath = join(DATA_DIR, 'texfleet.db');
if (IS_PG) {
  die('DATABASE_URL is set, so the database is not in TEXFLEET_DATA and this tool cannot copy it.\n'
    + '  Run `pg_dump -Fc` for the database and this tool for the files, and keep the two halves together —\n'
    + '  a database without its blobs restores every snapshot\'s text and none of its figures.');
}
if (!existsSync(srcPath)) {
  die(`no database at ${srcPath}\n`
    + '  TEXFLEET_DATA must be set exactly as the server sets it, or this backs up a different instance.');
}
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  die('refusing to run as root: the archive would land root-owned, and the files it copies belong to the server\'s uid.\n'
    + '  Run it as the user the server runs as (in the container, that is the default).');
}

const destDir = resolve(destArg);
const dataResolved = resolve(DATA_DIR);
// Inside the data directory the next run would swallow the previous archive —
// geometric growth, on the one volume the live database needs. It is an easy
// mistake to make on a single-volume container deployment, where the data
// directory is the only volume there is.
if (destDir === dataResolved || destDir.startsWith(dataResolved + sep)) {
  die(`the destination is inside TEXFLEET_DATA (${dataResolved}).\n`
    + '  Each backup would then contain the previous one, on the volume the live database needs. Choose a path outside it.');
}
mkdirSync(destDir, { recursive: true, mode: 0o700 });

const stamp = new Date().toISOString().slice(0, 10);
const finalDb = join(destDir, `texfleet-${stamp}.db`);
const finalTar = join(destDir, `texfleet-${stamp}-files.tar.gz`);
for (const f of [finalDb, finalTar]) {
  // Our own check, deliberately: SQLite's `output file already exists` guard
  // never sees the final path, because the copy is written to a temp name and
  // renamed. Measured — without this, a third run silently clobbered a good,
  // verified backup and reported success.
  if (existsSync(f) && !force) die(`${f} already exists — pass --force to replace it`);
}

// ---- phase 1: the database, FIRST ----
//
// Order is not arbitrary. takeSnapshot writes blobs and then INSERTs the row;
// pruneSnapshots deletes rows and then collects unreferenced blobs. Taking the
// database first confines any inconsistency in the window to snapshots pruned
// during it — the oldest, already near eviction. Files first would put it on the
// newest, which are the ones a restore is for.

const tmpDb = `${finalDb}.partial-${process.pid}`;
// One line doing three jobs, each measured. The copy lands mode 0600 rather
// than the 0644 SQLite would create under a normal umask — this file holds
// password hashes and session ids. A symlink planted at this path fails EEXIST
// instead of redirecting the whole database somewhere else. And O_EXCL makes
// two concurrent runs collide rather than interleave.
try { closeSync(openSync(tmpDb, 'wx', 0o600)); }
catch (e) { die(`cannot create ${tmpDb}: ${e.message}`); }

const cleanup = () => {
  // Both, not just the copy: a run killed mid-vacuum leaves a large partial file
  // AND a hot `-journal` sibling, and no shell test tells either from a good backup.
  for (const f of [tmpDb, `${tmpDb}-journal`]) { try { if (existsSync(f)) unlinkSync(f); } catch { /* nothing to do */ } }
};

let rows;
try {
  const src = new DatabaseSync(srcPath, { readOnly: true });
  // Bound, never interpolated: a destination containing an apostrophe is a
  // syntax error in the interpolated form, and the bound form handles it.
  src.prepare('VACUUM INTO ?').run(tmpDb);
  src.close();

  // Verify before claiming anything. An out-of-disk run leaves a file that
  // opens perfectly well and holds nothing.
  const check = new DatabaseSync(tmpDb, { readOnly: true });
  const integrity = Object.values(check.prepare('PRAGMA integrity_check').get())[0];
  if (integrity !== 'ok') throw new Error(`integrity_check said "${integrity}"`);
  rows = {
    users: check.prepare('SELECT count(*) n FROM users').get().n,
    projects: check.prepare('SELECT count(*) n FROM projects').get().n,
    snapshots: check.prepare('SELECT count(*) n FROM snapshots').get().n,
  };
  check.close();
  if (rows.users === 0) throw new Error('the copy has no users in it — that is not this instance');
} catch (e) {
  cleanup();
  die(`the database copy failed: ${e.message}`);
}
renameSync(tmpDb, finalDb);   // same directory, so same filesystem, so no EXDEV
chmodSync(finalDb, 0o600);
say(`database  ${finalDb}  ${statSync(finalDb).size} bytes  `
  + `(${rows.projects} projects, ${rows.users} users, ${rows.snapshots} snapshots, integrity ok)`);

// ---- phase 2: the files, second ----

const EXCLUDE = [
  ['projects/*/out', 'compile output; regenerates on the next compile'],
  ['projects/*/gitbridge', 're-cloned on the next push or pull, and the one subtree whose contents a remote controls'],
  ['projects/*/files/.texfleet', 'build scratch; rewritten every compile'],
  ['texfleet.db', 'phase 1 copied it consistently; a file copy of a live WAL database is not a backup'],
  ['texfleet.db-wal', 'part of the live database, not of the copy'],
  ['texfleet.db-shm', 'part of the live database, not of the copy'],
];
const tmpTar = `${finalTar}.partial-${process.pid}`;
// Same three reasons as the database's temp file: pre-creating at 0600 means
// tar (which O_TRUNCs an existing path rather than recreating it) never gets
// a window to write under the inherited umask — under a normal 022 that was
// 0644 for the minutes tar runs, readable by any local uid, holding every
// project's full text. The temp name plus rename-on-success is what stops a
// disk-full or killed run from truncating the PREVIOUS good archive (tar was
// writing straight to finalTar, so --force truncated it before the new bytes
// existed) or leaving a truncated archive standing under the final name.
try { closeSync(openSync(tmpTar, 'wx', 0o600)); }
catch (e) { die(`the database copy at ${finalDb} is good; cannot create ${tmpTar}: ${e.message}`); }

const tarArgs = [
  // NEVER -h/--dereference. "Follow links so the volume is complete" is a
  // plausible thing to add, and measured against a symlink to / planted in a
  // bridge working tree it had written 494 MB of the host filesystem before it
  // was killed. The bridge tree is excluded as well, belt and braces.
  '-czf', tmpTar, '-C', DATA_DIR, '--numeric-owner',
  ...EXCLUDE.flatMap(([p]) => ['--exclude', `./${p}`]),
  '.',
];
const tar = spawnSync('tar', tarArgs, { stdio: ['ignore', 'inherit', 'inherit'] });
if (tar.status !== 0) {
  try { if (existsSync(tmpTar)) unlinkSync(tmpTar); } catch { /* nothing to do */ }
  die(`tar failed (exit ${tar.status}); the database copy at ${finalDb} is good, the files are not`);
}
renameSync(tmpTar, finalTar);   // same directory, so same filesystem, so no EXDEV
say(`files     ${finalTar}  ${statSync(finalTar).size} bytes`);
for (const [p, why] of EXCLUDE) say(`  excluded  ${p}  — ${why}`);

// ---- phase 3: the encryption key, and an honest report ----

const keyFile = join(DATA_DIR, 'secret.key');
if (existsSync(keyFile)) {
  const mode = lstatSync(keyFile).mode & 0o777;
  say(`key       secret.key is inside the archive (mode ${mode.toString(8)})`);
  if (mode !== 0o600) say('  WARNING: secret.key should be mode 600');
} else if (process.env.TEXFLEET_SECRET) {
  // The case the plan's copy-set missed, and the one production actually uses:
  // with TEXFLEET_SECRET set, gitcreds.js never writes secret.key at all, and
  // the variable lives in the env file OUTSIDE TEXFLEET_DATA. A backup scoped
  // to the data directory therefore contains none of it.
  say('key       TEXFLEET_SECRET is set, so there is no secret.key and THIS BACKUP DOES NOT CONTAIN THE KEY.');
  say('          Back up the env file that sets it (deploy/texfleet.env, or the compose environment)');
  say('          or every stored git credential is undecryptable after a restore.');
} else {
  const creds = countCredentials(finalDb);
  say(creds > 0
    ? `key       WARNING: ${creds} stored git credential(s) and no secret.key or TEXFLEET_SECRET — they cannot be decrypted`
    : 'key       no secret.key yet (none is written until the first git credential is stored)');
}

function countCredentials(dbPath) {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const n = db.prepare('SELECT count(*) n FROM git_credentials').get().n;
    db.close();
    return n;
  } catch { return 0; }
}

const projectCount = existsSync(join(DATA_DIR, 'projects'))
  ? readdirSync(join(DATA_DIR, 'projects')).length : 0;
say(`\nDone. ${projectCount} project directories. Restore both halves together — see docs/deployment.md.`);
