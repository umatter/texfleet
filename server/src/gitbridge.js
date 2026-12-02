// Two-way git bridge (spec §4.2). Each project keeps a working clone of its
// remote in <projectDir>/gitbridge. PUSH syncs the project tree into the
// clone, commits attributed to the acting principal, and pushes. PULL resets
// the clone to the remote head and applies changes through the CRDT write
// path, so open editors update live; a snapshot is taken first.
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, lstatSync, rmSync,
  writeFileSync, copyFileSync, openSync, readSync, closeSync,
} from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { q, audit } from './db.js';
import { projectDir, filesDir, listFiles, projectFiles, isTextPath, isBuildArtifact, isReservedPath, isUnaddressablePath, readFileContent, writeFileContent, deleteFile, safePath, writesOverBudget } from './store.js';
import { flushProject, setTextContent, getTextContent, dropDoc } from './ydocs.js';
import { takeSnapshot } from './history.js';
import { gitUrlRefusal, gitHostPin, GIT_SAFE, MAX_FILE, dirBytes } from './importer.js';
import { PROJECT_MAX_BYTES } from './api.js';
import { collectCapped } from './compile/childio.js';
import { loadCredential, gitInvocation } from './gitcreds.js';
import { overleafGitBase } from './overleaf.js';
import { redactSecrets } from './redact.js';
import { proposeEdit } from './proposals.js';

// The author of a pull's conflict proposal. Distinctly prefixed so it can never
// collide with a `user:` or `agent:` principal — proposals.author is an
// unconstrained TEXT column and proposeEdit writes whatever it is handed.
export const GIT_AUTHOR = 'git:origin';

const SKIP = new Set(['.git', 'node_modules', '__MACOSX']);

// One in-process mutex per project, around EVERY bridge operation. The compiler
// serialises per project and proposals.js holds its own lock; the bridge held
// nothing, while push, pull and ensureBridge all mutate one working tree and any
// member can trigger all three. Concurrently: two ensureBridge calls could both
// take the fresh-clone branch and rmSync each other's in-flight clone, leaving a
// bare `git init` unrelated to the remote; a pull's `reset --hard` + `clean -fdq`
// could discard a running push's mirrored tree, which then reported "nothing to
// push — remote is up to date"; and a concurrent git CHILD PROCESS could re-create
// a symlink between clearSymlinkOnPath's lstat and the copyFileSync that follows
// it, which is the arbitrary-file-write that guard exists to prevent (the JS
// between them is synchronous, so only another process can win that race).
// Same honest limit as proposals.js: a second server process would not see this.
const bridgeLocks = new Map();
function withBridgeLock(projectId, fn) {
  const prev = bridgeLocks.get(projectId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  bridgeLocks.set(projectId, tail);
  tail.then(() => { if (bridgeLocks.get(projectId) === tail) bridgeLocks.delete(projectId); });
  return run;
}

// Every git call runs in a stripped environment with the PROJECT's credential
// (or none) — never the operator's keys or helpers. See gitcreds.js.
// `conn` is `{cred, remote, pin}` for a call that talks to the remote: `remote`
// is the URL, and the token helper is scoped to it in gitcreds.js, so a
// credential is never offered to a host the project did not configure; `pin`
// is the addresses the SSRF gate approved, so git connects to one of them
// rather than resolving the name again (an https remote only on git >= 2.37;
// an older one re-resolves, see gitPinNotice). Pass it on every call that
// connects.
//
// `watchDir`/`maxBytes` bound a call that WRITES what the remote sends — the
// bridge's clone and fetch. They had only the timeout, and 60 s is gigabytes on
// a fast link: any member could point git_remote at a large public repository
// and fill the disk under <projectDir>/gitbridge, once per project. Sampled
// like importGit's clone (dirBytes, every 5 s, the same synchronous walk), and
// a call that crosses the line is killed and comes back `oversize` — as does
// one that finished over it between two samples. The transfer is not the
// whole of it: git deflates blobs on the wire and in the pack, so what a
// checkout WRITES can be thousands of times what was fetched — see
// treeRefusal, which measures that before anything checks it out.
//
// `outLimit` raises the stdout cap for the one call whose output is a listing
// rather than a file (treeRefusal's `ls-tree`).
function git(args, cwd, conn = null, { timeoutMs = 60_000, watchDir = null, maxBytes = 0, outLimit = MAX_FILE } = {}) {
  const inv = gitInvocation(conn?.cred ?? null, conn?.remote ?? null, conn?.pin ?? null);
  return new Promise((resolve) => {
    // spawn can THROW rather than emit 'error' — a control byte in an env value
    // raises a TypeError that quotes that value verbatim, and TF_GIT_TOKEN holds
    // the project's secret. Thrown, it escapes this executor entirely: it never
    // reaches redactSecrets and lands in Fastify's default 500 body and the log.
    // setCredential now refuses such a credential at the writer; this is the
    // backstop that keeps ANY spawn failure inside the resolve contract, and it
    // must still run cleanup() or an ssh key file survives on disk.
    let child;
    try {
      child = spawn('git', [...GIT_SAFE, ...inv.args, ...args], {
        cwd,
        env: inv.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      inv.cleanup();
      return resolve({ code: -1, out: '', raw: Buffer.alloc(0), err: 'git could not be started' });
    }
    // stdout is collected as BUFFERS as well as a trimmed string. `out` is what
    // almost every call wants — a sha, a branch name, a NUL-delimited list — but
    // `git show <sha>:<path>` returns a file, and both the trim and the implicit
    // utf8 decode are wrong for one: trimming eats the trailing newline every
    // text file ends with, so comparing a blob at the sync point against the
    // project's bytes reported EVERY file as changed on both sides, and turned
    // an ordinary pull into a conflict for the whole tree. Measured.
    // Bounded, like every other child this server spawns: `err += d` in a
    // stream listener is a process-killing RangeError past V8's string limit,
    // and `git show <sha>:<path>` returns a FILE, whose size the remote chooses.
    // MAX_FILE is the right ceiling because it is the same one the store applies
    // to anything it will hold — a blob bigger than that could not land here
    // anyway, so reading more of it buys nothing.
    const outIo = collectCapped(child, { limit: outLimit, tailBytes: 0, streams: 'stdout' });
    const errIo = collectCapped(child, { limit: 256 * 1024, tailBytes: 0, streams: 'stderr' });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    let oversize = false;
    const sizer = watchDir && maxBytes > 0
      ? setInterval(() => { if (dirBytes(watchDir) > maxBytes) { oversize = true; child.kill('SIGKILL'); } }, 5000)
      : null;
    const stop = () => { clearTimeout(t); if (sizer) clearInterval(sizer); inv.cleanup(); };
    child.on('close', (code) => {
      stop();
      // and once at the end: a fast transfer finishes between two samples
      if (sizer && !oversize && dirBytes(watchDir) > maxBytes) oversize = true;
      const { raw, truncated } = outIo.finishRaw();
      resolve({
        code: oversize ? -1 : code, out: raw.toString('utf8').trim(), raw, truncated, oversize,
        err: oversize ? `the remote is larger than the ${maxBytes}-byte limit for a project's git bridge` : errIo.finish().text.trim(),
      });
    });
    child.on('error', (e) => { stop(); resolve({ code: -1, out: '', raw: Buffer.alloc(0), truncated: false, err: String(e) }); });
  });
}

// The clone holds the working tree — which the project ceiling bounds — plus
// its history, so twice that ceiling. A ceiling of 0 (disabled) leaves the
// bridge unbounded too, as the operator asked. A function, not a constant:
// api.js imports this module, so PROJECT_MAX_BYTES is not initialised yet
// while this file's top level runs.
const bridgeMaxBytes = () => (PROJECT_MAX_BYTES > 0 ? 2 * PROJECT_MAX_BYTES : 0);

// Would checking out `ref` take the bridge past `maxBytes`? Asked BEFORE any
// checkout, because the watchdog on clone and fetch bounds only what crosses
// the wire, and git deflates blobs there and in the pack: a 200 MB zero-filled
// file is about 1 MB of objects (measured). So a remote of a member's choosing
// passed the fetch watchdog with a commit holding a 100 GB file of zeros, and
// `reset --hard` then wrote all of it under <projectDir>/gitbridge — no
// watchdog there at all — and a fresh clone did the same under the 5 s sampler,
// several GB between two samples. `ls-tree -r -l` reads sizes from the objects
// without writing anything; the blobs' sum plus the clone's own history is
// what the bridge will hold once the checkout replaces the old tree.
//
// It measures blob bytes, and blob bytes are what the checkout writes because
// the bridge carries no .gitattributes conversion (BYTE_EXACT_ATTRIBUTES, below).
// Anything that prevents the measurement refuses: a listing that cannot be
// read is not a small tree.
export async function treeRefusal(dir, ref, maxBytes) {
  if (!(maxBytes > 0)) return null;
  // a tree's listing is ~100 bytes a file, so 64 MB is over half a million files
  const ls = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', ref], dir, null, { outLimit: 64 * 1024 * 1024 });
  if (ls.code !== 0 || ls.truncated) {
    return `the remote's tree could not be measured against the ${maxBytes}-byte limit for a project's git bridge`;
  }
  let tree = 0;
  for (const ent of ls.raw.toString('utf8').split('\0')) {
    const tab = ent.indexOf('\t');
    if (tab === -1) continue;
    // <mode> SP <type> SP <oid> SP+ <size> TAB <path>; a submodule's size is '-'
    const [, type, , size] = ent.slice(0, tab).split(/ +/);
    if (type === 'blob') tree += Number(size) || 0;
  }
  const history = dirBytes(join(dir, '.git'));
  if (history + tree > maxBytes) {
    return `the remote's tree is ${tree} bytes, which with the clone's ${history} bytes of history is over the ${maxBytes}-byte limit for a project's git bridge`;
  }
  return null;
}

function bridgeDir(projectId) {
  return join(projectDir(projectId), 'gitbridge');
}

// The bridge moves bytes, exactly, in both directions. `$GIT_DIR/info/attributes`
// outranks every .gitattributes in the tree, and this line unsets every
// attribute that makes git write something other than the blob on checkout or
// store something other than the file on `git add`. A committed
// `*.txt working-tree-encoding=UTF-32LE eol=crlf` made `reset --hard` write
// eight times the blob sizes treeRefusal had just approved, and git built each
// converted blob in memory to do it (measured: ~10x the blob in the git
// child's RSS, before any byte reached the disk the watchdog weighs); it also
// made the working tree disagree with the blobs the pull compares it against.
// Written by ensureBridge on EVERY call, before anything checks out or adds,
// so a bridge cloned before this existed is covered from its next operation.
export const BYTE_EXACT_ATTRIBUTES = '* -text -eol -working-tree-encoding -filter -ident\n';
function pinBridgeAttributes(dir) {
  try {
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(dir, '.git', 'info', 'attributes'), BYTE_EXACT_ATTRIBUTES);
    return null;
  } catch (e) {
    return `the bridge could not be prepared: ${e.code ?? 'write failed'}`;
  }
}

// Throw the working clone away. Called when the remote or the branch it mirrors
// changes: every ref, object and file in it then describes something else, and
// ensureBridge's `prevSha` would hand that history to the overwrite gate as a
// sync point. The next operation re-clones.
export function dropBridge(projectId) {
  rmSync(bridgeDir(projectId), { recursive: true, force: true });
}

async function remoteBranch(dir) {
  const r = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir);
  if (r.code === 0) return r.out.replace(/^origin\//, '');
  for (const b of ['main', 'master']) {
    if ((await git(['show-ref', '--verify', `refs/remotes/origin/${b}`], dir)).code === 0) return b;
  }
  return 'main';
}
const remoteHasBranch = async (dir, branch) =>
  (await git(['show-ref', '--verify', `refs/remotes/origin/${branch}`], dir)).code === 0;

// Ensure the bridge clone exists and is at the remote head. Handles an empty
// remote (init + remote add) as well as a populated one (clone). prevSha is the
// bridge head *before* the reset — the baseline a pull diffs against to learn
// what the remote deleted; null whenever there is no trustworthy baseline.
async function ensureBridge(projectId, remote, wantBranch = null) {
  // Gate at the point of USE, not only where the remote was written: a remote
  // stored while TEXFLEET_ALLOW_FILE_IMPORT was on would otherwise keep cloning
  // the host filesystem forever after the flag is turned off.
  const refusal = gitUrlRefusal(remote, 'git remote');
  if (refusal) return { error: refusal };
  // The addresses the SSRF gate approved travel with every call below that
  // connects (clone, ls-remote, fetch, and the push through `b.conn`), so git
  // never resolves the name a second time — for https only on git >= 2.37, see
  // gitPinNotice in gitcreds.js and importer.js.
  const gate = await gitHostPin(remote, 'git remote');
  if (gate.error) return { error: gate.error };
  const cred = await loadCredential(projectId);
  if (cred?.error) return { error: cred.error };
  const conn = { cred, remote, pin: gate.pin };
  const dir = bridgeDir(projectId);
  let fresh = false;
  if (!existsSync(join(dir, '.git'))) {
    fresh = true;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // --no-checkout: the clone fetches objects only, and the working tree is
    // written below by `reset --hard`, after treeRefusal has measured it.
    const c = await git(['clone', '--no-checkout', remote, dir, '--quiet'], projectDir(projectId), conn,
      { watchDir: dir, maxBytes: bridgeMaxBytes() });
    if (c.oversize) {
      rmSync(dir, { recursive: true, force: true });
      return { error: 'clone failed: ' + c.err };
    }
    if (c.code !== 0) {
      if (/authentication|permission denied|could not read username|publickey|403/i.test(c.err)) {
        rmSync(dir, { recursive: true, force: true });
        return { error: authHint('clone failed: ' + c.err, cred, remote) };
      }
      // "the remote has no commits yet" and "the clone did not work" arrived
      // here as the same thing. A timeout (SIGKILL at 60s, so `code` is null and
      // stderr is empty), a DNS failure and an unreachable host all fell into
      // the init branch below and returned `{empty:true}` — which makes
      // gitPushLocked skip the overwrite gate entirely (`!b.empty`) and hands
      // the user git's "fetch first" for what was a network error, while a
      // remote too slow to clone inside the timeout could never be bridged at
      // all. `ls-remote` is the cheap discriminator: it lists refs without
      // fetching an object, so it answers the question the clone's exit code
      // cannot. It goes through git() like every other call in this file, so it
      // carries GIT_SAFE and the project's origin-scoped credential, and its
      // stderr reaches the user through authHint, which redacts first. Its own
      // timeout is short on purpose: a ref listing that has not answered is one
      // more reason to report a failure, and the clone has already spent 60s.
      const ls = await git(['ls-remote', '--quiet', remote], projectDir(projectId), conn, { timeoutMs: 20_000 });
      if (ls.code !== 0 || ls.out !== '') {
        rmSync(dir, { recursive: true, force: true });
        const why = c.code === null ? 'clone timed out after 60s' : 'clone failed: ' + c.err;
        return { error: authHint(ls.code === 0
          ? `${why} — the remote does have refs, so this is not an empty repository`
          // the two stderrs are usually identical (a host that is not there
          // fails both calls the same way); only add the second when it says
          // something the first did not.
          : `${why} — and listing the remote's refs failed too${ls.err && ls.err !== c.err ? ': ' + ls.err : ''}`, cred, remote) };
      }
      // the remote genuinely has no refs: start fresh
      const i = await git(['init', '-q', '-b', wantBranch || 'main', dir], projectDir(projectId));
      if (i.code !== 0) return { error: redactSecrets('git init failed: ' + i.err) };
      const pinned = pinBridgeAttributes(dir);
      if (pinned) { dropBridge(projectId); return { error: pinned }; }
      await git(['remote', 'add', 'origin', remote], dir);
      return { dir, branch: wantBranch || 'main', empty: true, prevSha: null, cred, remote, conn, fresh };
    }
  }
  // before anything below checks out or adds — see BYTE_EXACT_ATTRIBUTES
  const pinned = pinBridgeAttributes(dir);
  if (pinned) return { error: pinned };
  // the configured remote may have changed since the bridge was created
  await git(['remote', 'set-url', 'origin', remote], dir);
  const f = await git(['fetch', 'origin', '--quiet'], dir, conn, { watchDir: dir, maxBytes: bridgeMaxBytes() });
  if (f.oversize) {
    // a killed fetch leaves its partial pack behind; the next operation re-clones
    dropBridge(projectId);
    return { error: 'fetch failed: ' + f.err };
  }
  if (f.code !== 0) return { error: authHint('fetch failed: ' + f.err, cred, remote) };
  // a fresh clone has no prior sync point, so nothing may be treated as deleted
  const head = fresh ? null : await git(['rev-parse', 'HEAD'], dir);
  const prevSha = head && head.code === 0 ? head.out : null;
  // The project's chosen branch, or the remote's default when it has none. A
  // branch the remote does not carry yet is not an error for a PUSH — that is
  // how a branch gets created — so the checkout starts from the remote's default
  // and `newBranch` tells the caller nothing upstream can be clobbered. A PULL
  // from a branch that does not exist is an error, and says so.
  const dflt = await remoteBranch(dir);
  const branch = wantBranch || dflt;
  const newBranch = !(await remoteHasBranch(dir, branch));
  const track = newBranch ? dflt : branch;
  // Measure what the reset would write before it writes it — see treeRefusal.
  // Only a ref that exists is measured: a remote with no commits yet has none,
  // and the failed reset below is how that case is recognised. A refusal drops
  // the bridge: after a fresh `--no-checkout` clone its HEAD names a commit the
  // project was never shown, which the next operation would read as `prevSha`.
  if ((await git(['rev-parse', '--verify', '--quiet', `origin/${track}^{commit}`], dir)).code === 0) {
    const tooBig = await treeRefusal(dir, `origin/${track}`, bridgeMaxBytes());
    if (tooBig) { dropBridge(projectId); return { error: tooBig }; }
  }
  // Still watched: with the attributes pinned the reset writes what was
  // measured, and the watchdog is what is left if a future git learns a
  // conversion that line does not unset.
  const reset = await git(['reset', '--hard', `origin/${track}`, '--quiet'], dir, null, { watchDir: dir, maxBytes: bridgeMaxBytes() });
  if (reset.oversize) { dropBridge(projectId); return { error: 'checkout failed: ' + reset.err }; }
  if (reset.code !== 0) {
    // remote has no commits yet
    return { dir, branch, empty: true, newBranch, prevSha: null, cred, remote, conn, fresh };
  }
  // -B so the working branch carries the name we are pushing to; without it a
  // push refspec of HEAD:refs/heads/<branch> still works, but `git status` in a
  // bridge someone is debugging says something other than the truth.
  await git(['checkout', '-B', branch, '--quiet'], dir);
  await git(['clean', '-fdq'], dir);
  return { dir, branch, newBranch, prevSha, cred, remote, conn, fresh };
}

// git's own message for "no access" is the same whether the repo is private,
// the token is wrong, or the repo does not exist. Say what the user can do.
// `remote` is optional context: Overleaf's git bridge only ever accepts a
// token (there is no such thing as an SSH deploy key on an Overleaf project),
// so telling a migrated project to "set ssh key" sends the user chasing a
// button the UI does not even offer it (App.jsx hides it for exactly this
// reason) into a dead end that would not work anyway.
function authHint(msg, cred, remote) {
  // msg carries git's raw stderr (clone/fetch/push failed: <git output>) —
  // redact before anything else touches it. Safe ahead of the classification
  // regex below: redactSecrets only replaces token/userinfo SHAPES, never the
  // English words ("authentication", "permission denied", ...) it matches on.
  msg = redactSecrets(msg);
  if (!/authentication|permission denied|could not read username|access denied|403|publickey|repository not found/i.test(msg)) return msg;
  const overleaf = typeof remote === 'string' && remote.startsWith(overleafGitBase() + '/');
  return msg + (cred
    ? ' — the project credential was refused: check that the token/key has access to this repository (and, for a token, that it has write permission if you are pushing)'
    : overleaf
      ? ' — no credential is set for this project: Overleaf\'s git bridge needs a token (GIT & HISTORY → set token) — it does not support SSH keys'
      : ' — no credential is set for this project: a private repository needs a token or SSH key (GIT & HISTORY → set token / set ssh key)');
}

// Files in the bridge clone. Drives both the push-side deletion pass and the
// pull-side copy into the project, so symlinks are skipped for two reasons: a
// pulled one would have its TARGET's bytes read off this host and written into
// the project, and a pushed-over one would be followed out of the clone.
function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const nm of readdirSync(dir)) {
      if (SKIP.has(nm)) continue;
      const abs = join(dir, nm);
      const rel = relative(root, abs).split(sep).join('/');
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(rel);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

// Reading ONE named path out of the bridge, for every place that asks about a
// path walkFiles did not hand it — a `git_unresolved_json` entry, a project
// file the push compares. Those paths come from the database or the project,
// not from the clone, so nothing has checked what the remote put there.
// existsSync and readFileSync both FOLLOW a symlink, and a file->symlink change
// on the remote is a `T` in the diff: neither applied, nor deleted, nor held,
// so it reached the pull's reconciliation pass and was read through. Measured:
// a symlink at a host file whose bytes the member had guessed into the project
// retired the entry (a yes/no oracle on any file the server can read), and a
// symlink at /dev/zero blocked the event loop for good — a FIFO with no writer
// does the same without the memory growth. Every component is lstat'ed, so a
// symlinked directory is refused as well as a symlinked leaf, and anything
// that is not a regular file reads as absent, which is what walkFiles makes of
// it too. Nothing else runs git in this bridge while the caller holds the
// bridge lock, so the tree cannot change between the lstat and the read.
function bridgeFileStat(root, rel) {
  let cur = root, st = null;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    try { st = lstatSync(cur); } catch { return null; }
    if (st.isSymbolicLink()) return null;
  }
  return st?.isFile() ? st : null;
}
// The bytes, null when the bridge has no regular file there, or TOO_LARGE when
// it does but the file is bigger than this server holds (MAX_FILE) — read
// whole, that is a synchronous read of a size the remote chooses.
const TOO_LARGE = Symbol('too large');
function readBridgeFile(root, rel) {
  const st = bridgeFileStat(root, rel);
  if (!st) return null;
  if (st.size > MAX_FILE) return TOO_LARGE;
  return readFileSync(join(root, rel));
}
// Do the bridge's file and the project's hold the same bytes? For a bridge
// file over MAX_FILE, which is never read whole: sizes first, then 1 MB at a
// time. Without it a file too large to read could never be shown equal, so a
// project that held one (from a pull made before the limit existed) would
// disagree with the remote forever — and every path that waits for the two
// sides to agree would wait forever too. Both ends are lstat'ed regular files
// (bridgeFileStat, safePath), so nothing here reads through a link or a FIFO.
function sameLargeFile(projectId, root, rel) {
  const st = bridgeFileStat(root, rel);
  if (!st) return false;
  let abs, pst;
  try { abs = safePath(projectId, rel); pst = lstatSync(abs); } catch { return false; }
  if (!pst.isFile() || pst.size !== st.size) return false;
  let fa = null, fb = null;
  try {
    fa = openSync(join(root, rel), 'r');
    fb = openSync(abs, 'r');
    const a = Buffer.alloc(1 << 20), b = Buffer.alloc(1 << 20);
    for (let pos = 0; pos < st.size;) {
      const n = readSync(fa, a, 0, a.length, pos);
      if (n <= 0 || readSync(fb, b, 0, n, pos) !== n || !a.subarray(0, n).equals(b.subarray(0, n))) return false;
      pos += n;
    }
    return true;
  } catch {
    return false; // vanished mid-compare: cannot be shown equal
  } finally {
    if (fa !== null) closeSync(fa);
    if (fb !== null) closeSync(fb);
  }
}
// "Do the bridge and the project agree on this path?" — absent on both sides
// counts as agreeing. So does a bridge file over MAX_FILE that the project
// does not hold: a pull never brings one in and a push never deletes one, so
// that is the settled state for it, not a disagreement.
function bridgeAgrees(projectId, root, rel) {
  const theirs = readBridgeFile(root, rel);
  let ours = null;
  if (theirs === TOO_LARGE) {
    try { lstatSync(safePath(projectId, rel)); } catch { return true; } // not held here
    return sameLargeFile(projectId, root, rel);
  }
  try { ours = readFileContent(projectId, rel); } catch { /* not in the project */ }
  if (theirs === null) return ours === null;
  if (ours === null) return false;
  return theirs.equals(ours);
}

// What changed between two commits, as raw bytes.
//
// `-z` is not a detail: without it git applies core.quotePath, which is ON by
// default and which nothing here turns off (gitInvocation gives every call a
// private HOME and GIT_CONFIG_NOSYSTEM=1, so no config can). A path with any
// non-ASCII byte then comes back C-quoted — `"r\303\251sultats.tex"` — which
// never equals the raw name read off disk, so the push overwrite gate skipped
// it and FAILED OPEN: a coauthor's rewrite of `résultats.tex` was reverted
// silently by the very guard written to stop that. Measured against git 2.43.
// `--name-status` rather than `--name-only` so a rename's OLD side is seen too;
// with --name-only git reports the new path alone and the old one would look
// untouched.
async function changedBetween(dir, from, to) {
  const d = await git(['diff', '--name-status', '-z', from, to], dir);
  if (d.code !== 0) return null;
  const f = d.out.split('\0').filter((x) => x !== '');
  const moved = new Set();
  for (let i = 0; i < f.length;) {
    const st = f[i++];
    if (st[0] === 'R' || st[0] === 'C') { moved.add(f[i++]); moved.add(f[i++]); }
    else moved.add(f[i++]);
  }
  return { moved, deleted: deletedPaths(d.out) };
}

// Paths a `git diff --name-status -z` dropped: plain deletions plus the old
// side of a rename (its new side arrives through the normal copy pass).
function deletedPaths(zOut) {
  const f = zOut.split('\0').filter((s) => s !== '');
  const out = [];
  for (let i = 0; i < f.length;) {
    const st = f[i++];
    if (st[0] === 'R' || st[0] === 'C') {
      const from = f[i++];
      i++; // to
      if (st[0] === 'R') out.push(from);
    } else {
      const p = f[i++];
      if (st === 'D') out.push(p);
    }
  }
  return out;
}

// The bridge working tree is the UNTRUSTED side of the mirror: `git clone` and
// `reset --hard` materialise whatever the chosen remote tracks, symlinks
// included, and `git clean` puts them back on every push. copyFileSync opens its
// destination O_WRONLY|O_CREAT|O_TRUNC — which FOLLOWS a symlink — and
// `mkdirSync(…, {recursive:true})` walks straight through a symlinked parent. So
// a remote tracking `main.tex -> /home/op/.bashrc` (or `figs -> /home/op`, which
// defeats any leaf-only check) turned this loop into an arbitrary file write as
// the server's user, silently: git sees the symlink unchanged and reports
// "nothing to push".
//
// Guarding the SOURCE is the wrong side — filesDir cannot contain a symlink any
// more. Instead, clear any symlink standing on the destination path just before
// writing through it. Only paths the project actually mirrors are touched, so a
// symlink the remote tracks anywhere else is left exactly as it was rather than
// being silently deleted from someone's repository.
function clearSymlinkOnPath(root, rel) {
  let cur = root;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return; } // nothing there: safe to create
    if (st.isSymbolicLink()) { rmSync(cur, { force: true }); return; }
  }
}

// ---- the sync point ----
//
// `git_base_sha` is "the remote commit this project has been SHOWN", and it
// advances on EVERY successful push and pull. It is deliberately NOT "the commit
// we agree with": a single scalar carrying both meanings freezes the moment
// anything is left unreconciled, and a frozen base refuses every later push with
// `force` as the only exit — which agents may never use and the UI never sends.
// What is not reconciled lives per PATH in `git_unresolved_json` instead.
//
// Both are cleared when the remote or the branch changes (gitremote.js): they
// describe one repository and one branch, and a sha from another is not a base,
// it is a wrong answer.
async function usableBase(dir, sha) {
  if (!sha) return null;
  // Reachable AND an ancestor of what we are looking at. The ancestry test is
  // the load-bearing half: `prevSha` is the bridge's head BEFORE the reset, and
  // a push that committed and then failed to push (a read-only token, a
  // protected branch) leaves the bridge on a LOCAL commit holding the project's
  // own bytes. Reading that as "what the remote had" inverts every comparison
  // below — the project's own edit would look like the remote's, and the next
  // pull would overwrite it as though only the remote had moved. Measured; the
  // object survives the reset through the reflog, so `cat-file` alone says yes.
  if ((await git(['cat-file', '-e', `${sha}^{commit}`], dir)).code !== 0) return null;
  if ((await git(['merge-base', '--is-ancestor', sha, 'HEAD'], dir)).code !== 0) return null;
  return sha;
}
// The first candidate that survives that test. The stored sha is preferred; the
// bridge's own prevSha is the fallback that keeps a project migrated from before
// this column existed from treating every file as a conflict on its first pull.
async function resolveBase(dir, project, prevSha) {
  return (await usableBase(dir, project.git_base_sha)) ?? (await usableBase(dir, prevSha));
}

const readUnresolved = (project) => {
  try { return JSON.parse(project.git_unresolved_json || '{}'); } catch { return {}; }
};
const writeUnresolved = (projectId, map) =>
  q.run('UPDATE projects SET git_unresolved_json=? WHERE id=?',
    Object.keys(map).length ? JSON.stringify(map) : null, projectId);

// A branch name reaching git's argv. Validated where it is WRITTEN (gitremote.js)
// and again here, where it is used — the same discipline every other refusal in
// this codebase keeps, because the flag-window escape in v0.10 was exactly one
// entry point being missed. A leading '-' is the one git itself would read as an
// option, and `check-ref-format` is git's own answer for everything else.
export async function branchRefusal(name) {
  if (name === null || name === undefined || name === '') return null; // means "the remote's default"
  const b = String(name);
  if (b.length > 200) return 'a branch name may be at most 200 characters';
  if (b.startsWith('-')) return 'a branch name cannot start with "-"';
  if (/[\x00-\x1f\x7f]/.test(b)) return 'a branch name cannot contain control characters';
  const r = await git(['check-ref-format', '--branch', b], undefined);
  return r.code === 0 ? null : `git does not accept "${b}" as a branch name`;
}

// Record a sync point: the remote commit this project has now been shown, and a
// retirement pass over the paths a previous pull could not reconcile. An entry
// retires as soon as the two sides actually AGREE on that path's bytes — which
// is what accepting a conflict proposal produces, and what a forced push
// produces too. Anything still disagreeing stays flagged, so the next push names
// it rather than overwriting it quietly.
async function noteSynced(projectId, sha, _projFiles, bridgeDirPath) {
  const project = await q.get('SELECT git_unresolved_json FROM projects WHERE id=?', projectId);
  const pending = readUnresolved(project ?? {});
  // projectFiles, not the caller's display-view list: "does the project still
  // have this path" must be answered from every byte on disk, or a figure
  // listFiles hides beside its .tex reads as deleted and its held entry retires
  // without anyone deciding. Same distinction the push keep-set makes.
  const have = new Set(projectFiles(projectId).map((f) => f.path));
  let changed = false;
  for (const rel of Object.keys(pending)) {
    let agreed = false;
    // readBridgeFile, never a bare readFileSync: see bridgeFileStat
    const theirs = readBridgeFile(bridgeDirPath, rel);
    if (theirs === null) {
      agreed = !have.has(rel);          // gone on both sides
    } else if (theirs === TOO_LARGE) {
      // the project let go of it and the push leaves it be, or the bytes match
      agreed = !have.has(rel) || sameLargeFile(projectId, bridgeDirPath, rel);
    } else if (have.has(rel)) {
      try { agreed = theirs.equals(readFileContent(projectId, rel)); } catch { agreed = false; }
    }
    if (agreed) { delete pending[rel]; changed = true; }
  }
  await q.run('UPDATE projects SET git_base_sha=? WHERE id=?', sha, projectId);
  if (changed) await writeUnresolved(projectId, pending);
}

// Called when a `git:origin` proposal is resolved. A reviewer who REJECTS a hunk
// has decided the local version wins, just as deliberately as one who accepts —
// so either way the disagreement has been adjudicated and stops blocking the
// push. Without this, rejecting anything wedged the project: the path stayed
// flagged, every push was refused, and `force` was the only exit.
export async function noteConflictReviewed(projectId, paths) {
  const project = await q.get('SELECT git_unresolved_json FROM projects WHERE id=?', projectId);
  const pending = readUnresolved(project ?? {});
  let changed = false;
  for (const p of paths) if (p in pending) { delete pending[p]; changed = true; }
  if (changed) await writeUnresolved(projectId, pending);
  return changed;
}

export async function gitPush(projectId, principal, message, opts = {}) {
  return withBridgeLock(projectId, () => gitPushLocked(projectId, principal, message, opts));
}
async function gitPushLocked(projectId, principal, message, opts = {}) {
  const project = await q.get('SELECT * FROM projects WHERE id=?', projectId);
  if (!project?.git_remote) return { error: 'no git remote configured' };
  // The same containment as the pull's, and the more important half of it. A
  // git import records the URL it cloned as the remote and turns
  // proposals_default on, so on exactly the projects that flag exists for the
  // remote is the import source — a host someone else may own. Every agent
  // WRITE there became a proposal and an agent PULL was refused, but an agent
  // PUSH, the one action whose effect leaves the instance, went straight
  // through: an agent talked into it by a comment in the imported template
  // could publish the manuscript written since to that host. A member pushes.
  if (opts.agent && project.proposals_default) {
    return { error: 'this project routes agent changes through proposals, so an agent cannot push — ask a project member to push' };
  }
  const bad = await branchRefusal(project.git_branch);
  if (bad) return { error: bad };
  flushProject(projectId);
  const b = await ensureBridge(projectId, project.git_remote, project.git_branch);
  if (b.error) return b;

  // mirror project tree -> bridge (add/update, then delete vanished files).
  // The file LIST is built here because the overwrite gate below needs it; the
  // copy itself happens after that gate.
  //
  // The bridge is a REAL git repository, so anything copied in here is handed
  // to git as configuration if it is named like configuration. listFiles already
  // refuses reserved components, but this is the second entry point and it gets
  // its own gate: a project file called `.git/config` copied over the clone's
  // own config re-pointed `origin` at a URL of the author's choosing, and the
  // push below — which carries the project's stored credential — then delivered
  // the repository, and the credential, to it.
  const projFiles = listFiles(projectId).map((f) => f.path).filter((p) => !isReservedPath(p));
  // What must NOT be deleted is everything the project HAS, not everything it
  // shows. listFiles hides a .pdf whose .tex sibling exists, on the assumption
  // it is a build product — but when the remote tracks a figure under that name
  // (a standalone/TikZ figure committed as a PDF), it is real content, and
  // deleting it here pushed that deletion upstream and destroyed a file that
  // existed only in git. Nothing can revert that, so the keep-set is the honest
  // one; the COPY loop above still uses the display view, so a locally compiled
  // PDF is never pushed.
  const keep = new Set(projectFiles(projectId).map((f) => f.path));
  // On a BRAND NEW bridge the project has never seen this remote's contents, so
  // "the project does not have it" cannot mean "the project removed it" — every
  // file the remote already had would be deleted by the first push, and pushed
  // upstream as a deletion. Mirror deletions only once a pull has actually put
  // the remote's files in front of the user.
  let kept_remote = 0;
  // A path this project cannot ADDRESS is not a path it can be said to have
  // removed. isUnaddressablePath names are invisible to projectFiles, so the
  // keep-set can never hold one — which made "the project does not have it"
  // read as "the project deleted it" for a `.latexmkrc` or a `-foo.tex` the
  // remote deliberately tracks, and pushed that deletion upstream. gitPull
  // already reports the mirror-image case as `refused`; push leaves them alone
  // and says so, rather than destroying a file only git had.
  let refused = 0;
  // A file the remote holds that is over MAX_FILE is one a pull never applies
  // (it reports it in `too_large`), so the project not having it says nothing
  // about whether anyone removed it. Deleting it here pushed that deletion
  // upstream the first push after such a pull — a file that existed only in git.
  const tooLarge = [];
  // DECIDED here, PERFORMED below: the overwrite gate has to know what this push
  // would delete before anything is removed, and a refused push must leave the
  // bridge exactly as it found it.
  const willDelete = [];
  for (const p of walkFiles(b.dir)) {
    if (keep.has(p) || isBuildArtifact(p)) continue;
    if (isUnaddressablePath(p)) { refused++; continue; }
    if ((bridgeFileStat(b.dir, p)?.size ?? 0) > MAX_FILE) { tooLarge.push(p); continue; }
    // `b.fresh` is true only while the bridge DIRECTORY did not exist, so it
    // guarded the first push and nothing after it: the second push deleted every
    // remote-only file and pushed that deletion as a fast-forward, which git's
    // own non-fast-forward protection cannot catch. The real precondition is
    // whether this project has ever seen what the remote holds, which only a
    // pull establishes — so it is persisted on the project row, not inferred
    // from a directory that a single successful push brings into existence.
    if (!project.git_pulled_at) { kept_remote++; continue; }
    willDelete.push(p);
  }

  // ---- what this push would OVERWRITE on the remote ----
  //
  // Measured before this existed: a commit rewriting intro.tex on the remote,
  // then a TexFleet push of an edit to main.tex ALONE, produced one commit
  // touching both — reverting the intro.tex rewrite — and answered
  // {"ok":true,"pushed":true,"files":3}. git would normally refuse that; here it
  // fast-forwards, because ensureBridge resets to the remote's head first, so
  // divergence can never be what stops it. Nothing did. This does.
  //
  // The comparison is against the ref actually being PUSHED TO. A brand-new
  // branch has nothing upstream to clobber, so it is skipped entirely.
  const overwrites = [];
  if (!b.empty && !b.newBranch) {
    const base = await resolveBase(b.dir, project, b.prevSha);
    // `moved` is what the remote changed since this project last saw it. With no
    // usable base the provenance of every remote file is unknown, so the honest
    // answer is "anything already there that we would change" — which is also
    // why an ordinary first push to an empty or non-overlapping remote is
    // unaffected: it overwrites nothing.
    let moved = null;
    if (base) moved = (await changedBetween(b.dir, base, 'HEAD'))?.moved ?? null;
    const bridgeHas = new Set(walkFiles(b.dir));
    const differs = (rel) => {
      if (!bridgeHas.has(rel)) return false;
      const theirs = readBridgeFile(b.dir, rel);
      if (theirs === null) return true; // cannot be shown equal
      if (theirs === TOO_LARGE) return !sameLargeFile(projectId, b.dir, rel);
      try { return !theirs.equals(readFileContent(projectId, rel)); }
      catch { return true; }
    };
    for (const rel of projFiles) {
      if (moved && !moved.has(rel)) continue;
      if (differs(rel)) overwrites.push(rel);
    }
    // Deletions are the more dangerous half and v1 of this guard covered only
    // modifications: pushing the REMOVAL of a file the remote just changed
    // destroys it upstream, and only git's history can bring it back.
    for (const rel of willDelete) {
      if (moved && !moved.has(rel)) continue;
      overwrites.push(rel);
    }
    // Paths a previous pull could not reconcile stay flagged until the two sides
    // actually agree, however far the base has moved since.
    const projHas = new Set(projFiles);
    for (const rel of Object.keys(readUnresolved(project))) {
      if (overwrites.includes(rel)) continue;
      // `differs` answers false for a path the bridge does not have, which is
      // exactly the HELD-DELETION case: the remote deleted a file this project
      // had since changed, the pull refused to delete it, and pushing would
      // re-create it upstream — undoing the deletion with nobody deciding. The
      // bridge cannot show that as a difference, so ask the question directly.
      // And a remote file over MAX_FILE that the project does not hold is not
      // open either: the copy loop never touches it and willDelete skips it, so
      // the push leaves the remote's copy as it is — which is all the entry
      // (recorded by the pull, see `held` there) was protecting.
      const stillOpen = bridgeHas.has(rel)
        ? (projHas.has(rel) || (bridgeFileStat(b.dir, rel)?.size ?? 0) <= MAX_FILE ? differs(rel) : false)
        : projHas.has(rel);
      if (stillOpen || willDelete.includes(rel)) overwrites.push(rel);
    }
  }
  if (overwrites.length && !opts.force) {
    return {
      error: `${overwrites.length} file(s) changed on the remote since this project last saw it — pushing would overwrite that work. Pull first, or push anyway to overwrite it.`,
      overwrites: overwrites.sort(),
      branch: b.branch,
    };
  }

  // Only now is anything written into the bridge. The overwrite gate above
  // compares the bridge's bytes with the project's, and the copy makes them
  // equal by construction — so a gate placed after this loop would compare every
  // file with itself and find nothing, every time.
  for (const p of projFiles) {
    const src = join(filesDir(projectId), p);
    const dst = join(b.dir, p);
    clearSymlinkOnPath(b.dir, p); // the destination tree is the untrusted one — see above
    try {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    } catch { continue; } // vanished between listing and copying: skip, do not fail the push
  }
  for (const p of willDelete) rmSync(join(b.dir, p), { force: true });

  await git(['add', '-A'], b.dir);
  const diff = await git(['status', '--porcelain'], b.dir);
  // `refused` rides along even here: "nothing to push" is exactly the answer a
  // user gets after the loop above declined to delete a remote-only reserved
  // path, and dropping the count on this branch would make the one push that
  // most needs the notice the one push without it.
  // Nothing to COMMIT is not always nothing to PUSH: creating a branch that
  // starts at the commit we are already on is exactly this case, and
  // short-circuiting here left the project configured for a branch the remote
  // did not have, reporting success and creating nothing.
  if (!diff.out && !b.newBranch) {
    // The project matches the remote exactly, which is the strongest possible
    // evidence that the two agree — so this is a sync point like any other, and
    // the base advances. Not advancing it here left a project that had done
    // nothing wrong carrying an ancient base forever.
    const at = (await git(['rev-parse', 'HEAD'], b.dir)).out;
    if (at) await noteSynced(projectId, at, projFiles, b.dir);
    return { ok: true, pushed: false, note: 'nothing to push — remote is up to date', ...(refused ? { refused } : {}), ...(tooLarge.length ? { too_large: tooLarge } : {}) };
  }

  // git's ident parser takes the FIRST <...> as the email and discards the rest,
  // so a display name of `Alice Boss <ceo@victim.example>` produced commits on
  // the project's real remote authored as that person — verified against git.
  // Registration never validated the name. Strip the characters that can carry
  // an ident out of it, and collapse whitespace so a newline cannot either.
  //
  // The `user:`/`agent:` prefix is KEPT, and that is the second half of the same
  // defect. Stripping it made the one attribution that leaves this instance —
  // the author of a real commit on the project's real remote — a bare name from
  // a namespace anyone may write into: minting is member-level and never
  // validated the name, so an editor could mint a token called `Alex Rivera`,
  // call git_push, and land a commit on GitHub authored `Alex Rivera via
  // TexFleet`. Refusing token names that collide with a user's is necessary but
  // not sufficient — the user may register afterwards — so the namespace stays
  // visible on the remote, where a reader can tell an agent from a person.
  const displayName = principal.replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  const author = `${displayName || 'someone'} via TexFleet <texfleet@local>`;
  // An empty tree change with a new branch skips the commit entirely — there is
  // nothing to record, and `git commit` on a clean tree fails.
  const commit = !diff.out ? { code: 0, err: '' } : await git(
    ['-c', 'user.name=TexFleet', '-c', 'user.email=texfleet@local',
      'commit', '-q', '-m', message || `TexFleet sync by ${principal}`, `--author=${author}`],
    b.dir);
  if (commit.code !== 0 && diff.out) return { error: redactSecrets('commit failed: ' + commit.err) };
  const push = await git(['push', '-q', 'origin', `HEAD:refs/heads/${b.branch}`], b.dir, b.conn);
  if (push.code !== 0) {
    // Unwind the commit. A rejected push changed nothing upstream, so the commit
    // carries no information — but it leaves the bridge on a LOCAL head holding
    // the project's own bytes, and the next operation reads that head as
    // `prevSha`, i.e. as what the remote had. usableBase's ancestry test already
    // refuses it; discarding it here closes the window rather than relying on
    // every future reader of prevSha to remember why it cannot be trusted.
    if (!b.empty && !b.newBranch) await git(['reset', '--hard', `origin/${b.branch}`, '--quiet'], b.dir);
    return { error: authHint('push failed: ' + push.err, b.cred, b.remote) };
  }
  const sha = (await git(['rev-parse', '--short', 'HEAD'], b.dir)).out;
  const full = (await git(['rev-parse', 'HEAD'], b.dir)).out;
  if (full) await noteSynced(projectId, full, projFiles, b.dir);
  audit(principal, projectId, 'git_push',
    `${sha} -> ${b.branch}${refused ? ` !${refused}` : ''}${opts.force ? ` force:${overwrites.length}` : ''}${opts.via ? ` via ${opts.via}` : ''}`);
  return { ok: true, pushed: true, commit: sha, branch: b.branch, files: projFiles.length,
    ...(b.newBranch ? { created_branch: b.branch } : {}),
    ...(opts.force && overwrites.length ? { overwritten: overwrites.sort() } : {}),
    // never silently: if the remote holds files this project does not, say so
    ...(kept_remote ? { kept_remote, note: `${kept_remote} file(s) on the remote are not in this project and were left alone — pull first if you want them here` } : {}),
    ...(refused ? { refused } : {}),
    ...(tooLarge.length ? { too_large: tooLarge } : {}) };
}

export async function gitPull(projectId, principal, opts = {}) {
  return withBridgeLock(projectId, () => gitPullLocked(projectId, principal, opts));
}
async function gitPullLocked(projectId, principal, opts = {}) {
  const project = await q.get('SELECT * FROM projects WHERE id=?', projectId);
  if (!project?.git_remote) return { error: 'no git remote configured' };
  const bad = await branchRefusal(project.git_branch);
  if (bad) return { error: bad };
  // proposals_default is the containment for imported content, and a remote is a
  // live channel of exactly that content — an agent that can be talked into
  // pulling could otherwise replace the manuscript with whatever the remote
  // holds, through the one write path that has no proposal check. Routing the
  // whole pull into a proposal is not the answer either: a proposal carries
  // neither a binary nor a deletion, so most of a real pull would be held back.
  // A member runs it.
  if (opts.agent && project.proposals_default) {
    return { error: 'this project routes agent changes through proposals, so an agent cannot pull — ask a project member to pull, then review what arrives' };
  }
  const b = await ensureBridge(projectId, project.git_remote, project.git_branch);
  if (b.error) return b;
  if (b.newBranch) return { error: `the remote has no branch "${b.branch}" — push first to create it, or change the branch` };
  if (b.empty) return { error: 'remote has no commits yet' };

  flushProject(projectId);
  const head = (await git(['rev-parse', 'HEAD'], b.dir)).out;
  const base = await resolveBase(b.dir, project, b.prevSha);

  // What the remote MOVED since this project last saw it. Asking that first is
  // the whole correction: without it, a file the project edited and the remote
  // never touched compares unequal and is overwritten — measured, and the
  // data-loss this rewrite exists to end. `moved === null` means there is no
  // usable base, so nothing can be proven untouched and every difference is
  // treated as a disagreement rather than resolved by guessing.
  let moved = null, remoteDeleted = [];
  if (base && head) {
    const ch = await changedBetween(b.dir, base, head);
    if (ch) { moved = ch.moved; remoteDeleted = ch.deleted; }
  }
  // `raw`, never `out`: this is a FILE, so the trim and the utf8 round trip that
  // are right for a sha are both wrong here — see git() above.
  const atBase = async (rel) => {
    if (!base) return null;
    const r = await git(['show', `${base}:${rel}`], b.dir);
    return r.code === 0 ? r.raw : null;
  };

  // ---- pass 1: decide, write nothing ----
  //
  // The pull answered to neither ceiling the rest of the server keeps. Every
  // incoming file was read whole — a synchronous read of a size the remote
  // chooses, on the loop every editing session shares — and written with no
  // MAX_FILE check (the one PUT /file and both import lanes apply) and no
  // TEXFLEET_PROJECT_MAX_BYTES check, so pointing git_remote at a large
  // repository and pulling walked past both. So the pull now decides first and
  // writes second: a file over MAX_FILE is reported in `too_large` and left
  // where it is, and if what WOULD land takes the project over its ceiling the
  // whole pull is refused before the snapshot — not applied in part, because a
  // remote file the project does not hold reads to the next push as a file the
  // project deleted.
  let updated = 0, added = 0;
  const incoming = walkFiles(b.dir).filter((p) => !isBuildArtifact(p));
  let refused = 0;
  const conflicts = [];   // text, both sides moved -> a proposal
  const held = [];        // cannot be proposed and must not be applied
  const tooLarge = [];    // over MAX_FILE: never read, never applied
  const apply = [];       // {p, size, isNew} -> written in pass 2
  for (const p of incoming) {
    if (isReservedPath(p)) { refused++; continue; }
    // walkFiles handed us this path, so every component is a real directory
    // and the leaf a regular file; lstat for the size before reading anything.
    const size = lstatSync(join(b.dir, p)).size;
    if (size > MAX_FILE) {
      // Not read and not applied — but for a path the project HOLDS, skipping
      // it quietly was a silent revert: the base still advances past the commit
      // that grew it, so the next push saw nothing moved, the overwrite gate let
      // it through, and the copy loop wrote the project's stale copy over the
      // remote's (measured: an 11-byte file pushed over a 10 MB one, reported
      // as success). So a held path the remote moved, whose bytes differ, is a
      // disagreement like any other: `held`, recorded as unresolved, and the
      // next push names it until a member forces it or deletes the local copy.
      let holds = false;
      try { holds = lstatSync(safePath(projectId, p)).isFile(); } catch { /* not here */ }
      if (!holds) { tooLarge.push(p); continue; }
      if (moved && !moved.has(p)) continue; // the remote did not touch it: the project's copy stands
      if (sameLargeFile(projectId, b.dir, p)) continue;
      held.push({ path: p, reason: `larger than the ${MAX_FILE}-byte limit for one file on the remote, and different here` });
      continue;
    }
    const buf = readFileSync(join(b.dir, p));
    // Lazy, so a binary never pays for a decode it does not need. Used by BOTH
    // the apply branch and the conflict branches: a proposal is a string, so
    // proposing bytes that do not round-trip hands the reviewer mojibake and
    // writes it back on accept — the same corruption the apply branch already
    // refuses to commit.
    let _u8;
    const utf8Safe = () => (_u8 ??= Buffer.from(buf.toString('utf8'), 'utf8').equals(buf));
    let current = null;
    try { current = readFileContent(projectId, p); } catch { /* new file */ }
    if (current && current.equals(buf)) continue;
    // The remote did not touch this path since the sync point, so whatever the
    // project did to it is the only thing that moved and it wins — INCLUDING a
    // deletion. Asking that question only when `current` exists was the hole: a
    // file the user deleted here has `current === null`, skipped every three-way
    // branch and landed in the apply block as `added`, so the pull silently
    // resurrected it — and the deletion never reached the remote either, because
    // the next push's keep-set is projectFiles(), which now contains it again.
    // Verified against a throwaway remote before and after this line changed.
    //
    // `git_pulled_at` is the same precondition the push's deletion mirroring
    // uses, and for the same reason: only once a pull has actually put the
    // remote's tree in front of the user can "the project does not have it" mean
    // "the project removed it". Before that, a remote-only file is a file to ADD
    // — that first pull is exactly what push's `kept_remote` note tells the user
    // to run — and treating it as a deletion would make those files unreachable
    // forever, since the base advances and they stay un-`moved`.
    //
    // Nothing is recorded in git_unresolved_json for this: a deletion the remote
    // has not seen is a path the next push must be ALLOWED to delete, and an
    // unresolved entry is precisely what would refuse that push.
    if (moved && !moved.has(p) && (current || project.git_pulled_at)) continue;
    if (current && base) {
      const bBuf = await atBase(p);
      // Both sides moved (or the path is new to the base and differs on both
      // sides): the remote's version is a proposal, not an overwrite.
      if (!bBuf || !bBuf.equals(current)) {
        if (!isTextPath(p)) { held.push({ path: p, reason: 'binary file changed on both sides' }); continue; }
        if (!utf8Safe()) { held.push({ path: p, reason: 'changed on both sides, and the remote\'s version is not valid UTF-8 — it cannot be reviewed as text' }); continue; }
        conflicts.push({ path: p, content: buf.toString('utf8'), size });
        continue;
      }
    } else if (current && !base) {
      if (!isTextPath(p)) { held.push({ path: p, reason: 'binary file differs and there is no sync point to judge it against' }); continue; }
      if (!utf8Safe()) { held.push({ path: p, reason: 'differs, and the remote\'s version is not valid UTF-8 — it cannot be reviewed as text' }); continue; }
      conflicts.push({ path: p, content: buf.toString('utf8'), size });
      continue;
    }
    apply.push({ p, size, isNew: current === null });
  }

  // Conflicts count too: they land when a reviewer accepts the proposal, and
  // proposal apply does not check the ceiling, so this is where they are paid for.
  const overBudget = writesOverBudget(projectId,
    [...apply.map((a) => ({ path: a.p, bytes: a.size })), ...conflicts.map((c) => ({ path: c.path, bytes: c.size }))],
    PROJECT_MAX_BYTES, 'this pull');
  if (overBudget) {
    return { error: overBudget, ...(tooLarge.length ? { too_large: tooLarge } : {}) };
  }

  await takeSnapshot(projectId, principal, 'pre-git-pull');

  // ---- pass 2: apply ----
  for (const { p, isNew } of apply) {
    const buf = readFileSync(join(b.dir, p));
    const utf8Safe = () => Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
    // safePath decides what a remote may land here; one refused path must cost
    // that path, not the whole pull
    try {
      // Bytes that do not survive a UTF-8 round trip must not go through the
      // CRDT: setTextContent stores the decoded string, so an invalid byte comes
      // back as U+FFFD and the file can never again equal the remote's — which,
      // with the classifier above, would make it conflict on every pull forever.
      // A cp1252 .csv or a latin-1 .bib is ordinary content in a research repo.
      // dropDoc is mandatory here, or a cached Y.Doc re-corrupts it on the next flush.
      if (isTextPath(p) && utf8Safe()) {
        setTextContent(projectId, p, buf.toString('utf8'), principal);
      } else {
        writeFileContent(projectId, p, buf);
        if (isTextPath(p)) dropDoc(projectId, p);
      }
    } catch { refused++; continue; }
    isNew ? added++ : updated++;
  }

  // Propagate remote deletions. Only what the remote dropped since the sync point
  // counts: a file that was never pushed is missing from the bridge too, and
  // removing those would destroy the user's unpushed work. `remoteDeleted` came
  // from the same diff the classification above used, so both halves of the pull
  // reason from one baseline instead of two that can disagree.
  let removed = 0;
  for (const p of remoteDeleted) {
    if (isBuildArtifact(p)) continue;
    let abs;
    try { abs = safePath(projectId, p); } catch { continue; }
    if (!existsSync(abs)) continue;
    // A deletion cannot be proposed — the model is path -> content with no
    // tombstone — so a file the project has CHANGED since the sync point is held
    // rather than deleted. Deleting it would be the same silent loss in the
    // other direction, and a snapshot is a poor answer to "your chapter is gone".
    const bBuf = await atBase(p);
    let cur = null;
    try { cur = readFileContent(projectId, p); } catch { /* already gone */ }
    if (cur && bBuf && !bBuf.equals(cur)) {
      held.push({ path: p, reason: 'deleted on the remote but changed here' });
      continue;
    }
    deleteFile(projectId, p);
    if (isTextPath(p)) dropDoc(projectId, p); // else a later flush resurrects it
    removed++;
  }

  // ---- conflicts become a proposal ----
  //
  // `git:origin` is a synthetic author, distinctly prefixed so it can never
  // collide with a `user:` or `agent:` principal. proposeEdit folds repeated
  // calls into one open proposal per (project, author), which is exactly the
  // grouping wanted: one review, all the conflicting files.
  let proposal = null;
  for (const c of conflicts) {
    const res = await proposeEdit(projectId, GIT_AUTHOR, c.path, c.content,
      proposal ? null : `Incoming from ${b.branch} — ${conflicts.length} file(s) changed on both sides`, GIT_AUTHOR);
    if (res.error) { held.push({ path: c.path, reason: res.error }); continue; }
    proposal = res.proposal_id;
  }
  // Everything the pull could not reconcile is remembered per PATH, so a later
  // push names it instead of overwriting it. The base still advances below: it
  // records what this project has been SHOWN, and conflating that with what it
  // AGREES to is what froze the whole bridge in the first draft of this design.
  // Re-read the row: `project` was loaded before a network fetch and a whole
  // apply pass, and a concurrent push's noteSynced may have retired entries in
  // between. Writing the stale map back would resurrect them.
  {
    const fresh = await q.get('SELECT git_unresolved_json FROM projects WHERE id=?', projectId);
    const pending = readUnresolved(fresh ?? {});
    // Anything this pull actually reconciled stops being pending — otherwise the
    // panel's "not reconciled" line survives the very pull that settled it.
    for (const rel of Object.keys(pending)) {
      if (conflicts.some((c) => c.path === rel) || held.some((h) => h.path === rel)) continue;
      // A remote-controlled path read through bridgeFileStat's lstat walk: this
      // is the read a symlink at /dev/zero used to block the server on.
      if (bridgeAgrees(projectId, b.dir, rel)) delete pending[rel];
    }
    for (const c of conflicts) pending[c.path] = { sha: head, reason: 'conflict' };
    for (const h of held) pending[h.path] = { sha: head, reason: h.reason };
    await writeUnresolved(projectId, pending);
  }

  const sha = (await git(['rev-parse', '--short', 'HEAD'], b.dir)).out;
  // From here on the project has seen the remote's contents, so a file the
  // remote has and the project does not may legitimately be read as a deletion.
  await q.run("UPDATE projects SET git_pulled_at=datetime('now') WHERE id=?", projectId);
  if (head) {
    await q.run('UPDATE projects SET git_base_sha=? WHERE id=?', head, projectId);
  }
  audit(principal, projectId, 'git_pull',
    `${sha}: +${added} ~${updated} -${removed}${refused ? ` !${refused}` : ''}${conflicts.length ? ` ?${conflicts.length}` : ''}${held.length ? ` h${held.length}` : ''}${tooLarge.length ? ` L${tooLarge.length}` : ''}`);
  // `refused` is reported rather than swallowed: a remote whose paths this
  // server will not accept (symlinks, reserved names) is worth seeing. So are
  // `conflicts` and `held` — a pull that silently applied less than it says is
  // the failure this whole path exists to stop.
  return {
    ok: true, commit: sha, branch: b.branch, added, updated, removed,
    ...(refused ? { refused } : {}),
    ...(conflicts.length ? { conflicts: conflicts.length, proposal } : {}),
    ...(held.length ? { held } : {}),
    // Only paths the project does NOT hold: nothing here disagrees with the
    // remote's copy, and the push leaves these alone on the remote. A too-large
    // path the project does hold, changed upstream, is in `held` instead.
    ...(tooLarge.length ? { too_large: tooLarge } : {}),
    ...(conflicts.length || held.length || tooLarge.length
      ? { note: `${conflicts.length + held.length + tooLarge.length} file(s) were not applied: ${conflicts.length} await review as a proposal, ${held.length} could not be reviewed automatically${tooLarge.length ? `, ${tooLarge.length} are larger than the ${MAX_FILE}-byte limit for one file and stay on the remote only` : ''}.` }
      : {}),
  };
}

export async function gitStatus(projectId, opts = {}) {
  return withBridgeLock(projectId, () => gitStatusLocked(projectId, opts));
}
async function gitStatusLocked(projectId, opts = {}) {
  const project = await q.get('SELECT * FROM projects WHERE id=?', projectId);
  if (!project?.git_remote) return { remote: null };
  const dir = bridgeDir(projectId);
  const sha = existsSync(join(dir, '.git'))
    ? (await git(['rev-parse', '--short', 'HEAD'], dir)).out
    : null;
  const unresolved = Object.keys(readUnresolved(project));
  const out = {
    remote: project.git_remote,
    branch: project.git_branch ?? null,
    last_synced_commit: sha || null,
    base_sha: project.git_base_sha ?? null,
    pulled_at: project.git_pulled_at ?? null,
    ...(unresolved.length ? { unresolved: unresolved.sort() } : {}),
  };
  // The cheap answer stops here. Asking whether the remote has MOVED costs a
  // credentialed network fetch and holds the bridge lock against push and pull,
  // so it is opt-in rather than something a panel does on every open.
  if (!opts.fetch) return out;
  const b = await ensureBridge(projectId, project.git_remote, project.git_branch);
  if (b.error) return { ...out, error: b.error };
  const head = b.empty ? null : (await git(['rev-parse', '--short', 'HEAD'], b.dir)).out;
  const base = b.empty ? null : await resolveBase(b.dir, project, b.prevSha);
  let behind = null;
  if (base && head) {
    const ch = await changedBetween(b.dir, base, 'HEAD');
    if (ch) behind = [...ch.moved].sort();
  }
  return {
    ...out,
    branch: b.branch,
    remote_head: head,
    // null means "cannot tell" (no sync point yet), which is not the same as []
    remote_changed: behind,
    checked: true,
  };
}
