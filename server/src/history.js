import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { createTwoFilesPatch } from 'diff';
import { q, audit } from './db.js';
import { projectFiles, listFiles, blobsDir, readFileContent, writeFileContent } from './store.js';
import { getTextContentChecked, flushProject, dropDoc } from './ydocs.js';

// ---- binary assets ----
//
// A project is not only text: figures, logos and data files are ordinary
// project content that a delete or an overwrite destroys just as thoroughly.
// They cannot live in content_json — a snapshot is taken before EVERY compile,
// so a base64 copy of every image would be written to the database several
// times an hour. Instead they are stored by CONTENT ADDRESS: the bytes land
// once under <projectDir>/blobs/<sha256> and the snapshot records the hash, so
// an unchanged figure costs nothing after its first snapshot and every distinct
// version stays recoverable.
function putBlob(projectId, buf) {
  const sha = createHash('sha256').update(buf).digest('hex');
  const dir = blobsDir(projectId);
  const f = join(dir, sha);
  if (!existsSync(f)) {
    mkdirSync(dir, { recursive: true });
    // Write-then-rename. A blob is keyed by its own hash, so a half-written one
    // is indistinguishable from the real thing by name, and `existsSync` above
    // would adopt it forever — a truncated file silently restored over live
    // content. rename(2) within a directory is atomic, so the name only ever
    // appears once the bytes are all there.
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, buf);
    renameSync(tmp, f);
  }
  return sha;
}

// The hash comes back out of the database, so it is ours — but it is still
// interpolated into a path, and a strict shape costs nothing. The content is
// verified against that hash before it is handed back: content addressing is
// only a guarantee if something actually checks it, and this is the one moment
// where wrong bytes would be written over a live file.
function getBlob(projectId, sha) {
  if (!/^[0-9a-f]{64}$/.test(String(sha ?? ''))) return null;
  const f = join(blobsDir(projectId), sha);
  if (!existsSync(f)) return null;
  const buf = readFileSync(f);
  if (createHash('sha256').update(buf).digest('hex') !== sha) return null; // corrupt: treat as missing
  return buf;
}

// A snapshot precedes EVERY compile, so hashing every asset each time would
// re-read the whole figure tree several times an hour on the one thread that
// also hosts every live Yjs session. Reuse a hash while (size, mtime) are
// unchanged — but only once the file has been still for a moment, so that a
// same-millisecond rewrite of identical length can never be mistaken for the
// bytes we hashed. This is the racy-timestamp rule git itself uses.
const RACY_MS = 2000;
const hashCache = new Map(); // `${projectId}\0${path}` -> {size, mtimeMs, sha}

// `store: false` hashes without writing a blob — for the read-only diff, which
// has no business littering the blob store with objects no snapshot references.
function blobFor(projectId, f, { store = true } = {}) {
  const k = `${projectId}\u0000${f.path}`;
  const hit = hashCache.get(k);
  // The blob must still BE there. Otherwise, after a data-directory loss, the
  // cache would keep certifying hashes for bytes that exist nowhere, and every
  // new snapshot would inherit the hole instead of healing it.
  if (hit && hit.size === f.size && hit.mtimeMs === f.mtime
      && (!store || existsSync(join(blobsDir(projectId), hit.sha)))) {
    return { sha: hit.sha, size: hit.size };
  }
  const buf = readFileContent(projectId, f.path);
  const sha = store ? putBlob(projectId, buf) : createHash('sha256').update(buf).digest('hex');
  // Remember a hash only once the file has been STILL long enough that any later
  // write must move its mtime. Testing the age at LOOKUP time was wrong: a file
  // rewritten within the same millisecond as its hash keeps that (size, mtime)
  // pair, and once the pair aged past the window the stale sha was trusted
  // forever — a snapshot recording bytes the file no longer had, and a restore
  // writing them back while reporting success.
  if (Date.now() - f.mtime > RACY_MS) hashCache.set(k, { size: buf.length, mtimeMs: f.mtime, sha });
  return { sha, size: buf.length };
}

// One snapshot at a time per project. takeSnapshot writes its blobs
// synchronously and then AWAITS two INSERTs; a pruneSnapshots running inside
// that window — two snapshots overlapping, which a compile and an assistant run
// on the same project produce — reads the survivor set without the new row in
// it, and rmSyncs a blob nothing older references. The new snapshot then
// restores that figure as `skipped`, having reported success. The same window
// lets the mirror backfill INSERT the row that takeSnapshot's own second INSERT
// is about to write, which is a primary-key violation that fails the compile
// that asked for the snapshot.
//
// Not reproduced — the window is between two awaits and needs the two calls
// interleaved just so — so this is a guard, not a repair of an observed
// failure. Serializing per project in memory is enough here for the same reason
// it is in proposals.js: TexFleet is one Fastify process by design, and that is
// also the honest limit — a second process would not see these locks.
const snapshotLocks = new Map();
function withSnapshotLock(key, fn) {
  const prev = snapshotLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);              // run whatever the predecessor did
  const tail = run.then(() => {}, () => {});  // the chain itself never rejects
  snapshotLocks.set(key, tail);
  tail.then(() => { if (snapshotLocks.get(key) === tail) snapshotLocks.delete(key); });
  return run;
}

// `keep` overrides how many snapshots survive this call's prune. Only the
// pre-restore snapshot passes it — see restoreSnapshot.
export async function takeSnapshot(projectId, principal, label = null, { keep } = {}) {
  return withSnapshotLock(projectId, async () => {
    flushProject(projectId);
    const content = {};
    const binary = {};
    // Per file, both branches. A snapshot precedes every compile, delete, pull and
    // assistant run, so a single unreadable file must not take all of those down
    // with it: one throw here used to 500 the whole project, permanently, with no
    // API left to fix it. A file missing from a snapshot is a small loss; a
    // project that can no longer snapshot is a total one.
    // projectFiles, NOT listFiles. listFiles is the DISPLAY view: it hides a
    // `.pdf` whose same-base `.tex` exists, on the assumption it is a build
    // product. When the remote (or the author) tracks a real figure under that
    // name it is content, and enumerating the display view here put it outside
    // history entirely — no snapshot, no diff, no restore, so deleting it was
    // irreversible. This is the same rule the git bridge's keep-set already
    // follows: anything deciding what may be DESTROYED, or restored, uses the
    // bytes on disk. Build output that really is regenerated costs nothing extra,
    // because binaries are content-addressed and SOURCE_DATE_EPOCH is pinned, so
    // an unchanged PDF hashes to the blob the previous snapshot already stored.
    // A "text" file whose bytes do not survive a UTF-8 round trip — a latin-1
    // .bib, a .csv in some other encoding — is bytes, not text, and storing it
    // inline stores U+FFFD. Restoring that wrote the mangled string over the
    // file and reported {ok:true} with an empty `skipped`: the same permanent
    // git-conflict corruption ydocs.js's mark prevents at the editor, reached
    // through a compile's own snapshot with nobody opening anything. The binary
    // branch already exists for exactly this, is content-addressed, and restores
    // byte-exactly, so route it there.
    for (const f of projectFiles(projectId)) {
      try {
        if (f.text) {
          const { text, lossy } = getTextContentChecked(projectId, f.path);
          if (lossy) binary[f.path] = blobFor(projectId, f);
          else content[f.path] = text;
        } else binary[f.path] = blobFor(projectId, f);
      } catch { /* vanished or unreadable right now */ }
    }
    const id = nanoid(10);
    const binaryJson = JSON.stringify(binary);
    await q.run('INSERT INTO snapshots (id, project_id, label, principal, content_json, binary_json) VALUES (?, ?, ?, ?, ?, ?)', id, projectId, label, principal, JSON.stringify(content), binaryJson);
    // The same references, narrow, for the GC to read without walking a
    // multi-megabyte content_json. snapshots.binary_json stays the AUTHORITY —
    // every reader that needs one snapshot's binaries still uses it — and this is
    // a mirror the GC cross-checks before it deletes anything.
    await q.run('INSERT INTO snapshot_binaries (snapshot_id, project_id, binary_json) VALUES (?, ?, ?)', id, projectId, binaryJson);
    audit(principal, projectId, 'snapshot', id + (label ? ` (${label})` : ''));
    await pruneSnapshots(projectId, keep);
    return { id, label };
  });
}

// How many snapshots a project keeps. 0 disables pruning entirely, which is the
// old behaviour for anyone who wants it.
//
// A snapshot is taken before EVERY compile, and each row stores the full text of
// every text file in the project inline in content_json. Nothing pruned them, so
// a paper compiled through a working day grew the database by its own size each
// time. Binaries were already cheap (content-addressed, deduplicated); text was
// not, and text is most of a manuscript.
const SNAPSHOT_KEEP = Number(process.env.TEXFLEET_SNAPSHOT_KEEP ?? 200);

export async function pruneSnapshots(projectId, keep = SNAPSHOT_KEEP) {
  if (!keep || keep < 1) return { pruned: 0, blobs: 0 };
  // Same ordering listSnapshots presents, so "the newest N" means the N a user
  // can actually see at the top of their history.
  const doomed = await q.all(
    `SELECT id FROM snapshots WHERE project_id=? AND id NOT IN (
       SELECT id FROM snapshots WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?
     )`, projectId, projectId, keep);
  if (!doomed.length) return { pruned: 0, blobs: 0 };
  // What the doomed rows referenced, read BEFORE they are deleted. If they
  // referenced no blob at all, nothing they take with them can be orphaned, and
  // the whole survivor scan is skipped — which is every text-only project,
  // permanently.
  let doomedHadBlobs = false;
  for (const d of doomed) {
    const row = await q.get('SELECT binary_json FROM snapshot_binaries WHERE snapshot_id=?', d.id)
      ?? await q.get('SELECT binary_json FROM snapshots WHERE id=?', d.id);
    if (!row?.binary_json) continue;
    try { if (Object.values(JSON.parse(row.binary_json)).some((v) => v?.sha)) { doomedHadBlobs = true; break; } }
    catch { doomedHadBlobs = true; break; }   // unreadable: assume the worst and scan
  }
  for (const d of doomed) await q.run('DELETE FROM snapshots WHERE id=?', d.id);
  for (const d of doomed) await q.run('DELETE FROM snapshot_binaries WHERE snapshot_id=?', d.id);
  if (!doomedHadBlobs) return { pruned: doomed.length, blobs: 0 };

  // Collect the blobs the SURVIVING snapshots still reference and drop the rest.
  // Blobs are content-addressed and shared across snapshots, so this cannot be
  // decided per deleted row — only by what remains. A blob that is unreachable
  // is a figure no snapshot can restore any more, so leaving it is pure waste.
  let blobs = 0;
  try {
    // Read the survivor set from the narrow table — but ONLY if it provably
    // covers every surviving snapshot. An incomplete mirror produces a short
    // survivor set, and a short survivor set deletes blobs that live snapshots
    // still reference: an older snapshot then restores with every figure in its
    // `skipped` list, and there is nothing to restore them from. Every row that
    // predates this table is exactly that case.
    //
    // So: count, backfill what is missing from the authority, count again, and
    // if it still does not match, DO NOT DELETE. Orphaned blobs waste disk; a
    // wrong deletion is unrecoverable, and that is not a close trade.
    // Number(), because the two backends disagree about what count(*) is:
    // node-postgres returns bigint as a STRING, so a bare comparison against a
    // number is false on pg and true on sqlite — and this comparison decides
    // whether it is safe to delete anything.
    const total = Number((await q.get('SELECT count(*) n FROM snapshots WHERE project_id=?', projectId))?.n ?? 0);
    let mirrored = Number((await q.get('SELECT count(*) n FROM snapshot_binaries WHERE project_id=?', projectId))?.n ?? 0);
    if (mirrored !== total) {
      const missing = await q.all(
        'SELECT id, binary_json FROM snapshots WHERE project_id=? AND id NOT IN (SELECT snapshot_id FROM snapshot_binaries WHERE project_id=?)',
        projectId, projectId);
      for (const m of missing) {
        await q.run('INSERT INTO snapshot_binaries (snapshot_id, project_id, binary_json) VALUES (?, ?, ?)',
          m.id, projectId, m.binary_json ?? null);
      }
      mirrored = Number((await q.get('SELECT count(*) n FROM snapshot_binaries WHERE project_id=?', projectId))?.n ?? 0);
    }
    if (mirrored !== total) {
      console.error('[history] blob gc skipped for', projectId,
        `— the binary mirror covers ${mirrored} of ${total} snapshots and a short survivor set would delete live blobs`);
      return { pruned: doomed.length, blobs: 0 };
    }
    const rows = await q.all('SELECT binary_json FROM snapshot_binaries WHERE project_id=?', projectId);
    const live = new Set();
    for (const r of rows) {
      if (!r.binary_json) continue;
      try { for (const v of Object.values(JSON.parse(r.binary_json))) if (v?.sha) live.add(v.sha); } catch { /* skip a corrupt row rather than delete its blobs */ }
    }
    const dir = blobsDir(projectId);
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (live.has(name)) continue;
        try { rmSync(join(dir, name), { force: true }); blobs++; } catch { /* leave it */ }
      }
    }
  } catch (err) {
    // Orphaned blobs waste disk; a failed GC must not fail the snapshot that
    // triggered it, which has already been written and is what the caller needs.
    console.error('[history] blob gc failed for', projectId, err.message);
  }
  return { pruned: doomed.length, blobs };
}

export async function listSnapshots(projectId) {
  return await q.all('SELECT id, label, principal, created_at FROM snapshots WHERE project_id=? ORDER BY created_at DESC, rowid DESC', projectId);
}

async function snapshotContent(projectId, snapshotId) {
  if (snapshotId === 'current') {
    flushProject(projectId);
    const content = {};
    for (const f of listFiles(projectId)) {
      // Same split as takeSnapshot, or a diff against 'current' shows a
      // non-UTF-8 file as a binary on one side and a wall of U+FFFD text on the
      // other, for every such file, every time.
      if (!f.text) continue;
      const { text, lossy } = getTextContentChecked(projectId, f.path);
      if (!lossy) content[f.path] = text;
    }
    return content;
  }
  const row = await q.get('SELECT content_json FROM snapshots WHERE id=? AND project_id=?', snapshotId, projectId);
  return row ? JSON.parse(row.content_json) : null;
}

// {path: {sha, size}} for the binary assets a snapshot captured, or NULL when
// the snapshot has no record of binaries at all — one taken before this column
// existed. The distinction matters: `{}` means "there were none", `null` means
// "we do not know", and treating the second as the first made every asset of
// every pre-upgrade snapshot show up as freshly *added* in a diff.
//
// For 'current' it is the working tree hashed on the spot, so a diff can show an
// asset deleted or replaced since. `store:false` because a diff is a read: it
// must not write blobs nothing will ever reference.
async function snapshotBinaries(projectId, snapshotId, { store = true } = {}) {
  if (snapshotId === 'current') {
    const now = {};
    for (const f of listFiles(projectId)) {
      try {
        if (f.text && !getTextContentChecked(projectId, f.path).lossy) continue;
        now[f.path] = blobFor(projectId, f, { store });
      } catch { /* unreadable */ }
    }
    return now;
  }
  const row = await q.get('SELECT binary_json FROM snapshots WHERE id=? AND project_id=?', snapshotId, projectId);
  if (!row?.binary_json) return null;
  try { return JSON.parse(row.binary_json); } catch { return null; }
}

// Unified diff between two snapshots (or 'current' working state).
export async function diffSnapshots(projectId, fromId, toId = 'current') {
  const a = await snapshotContent(projectId, fromId);
  const b = await snapshotContent(projectId, toId);
  if (!a || !b) return null;
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const patches = [];
  for (const p of paths) {
    const before = a[p] ?? '';
    const after = b[p] ?? '';
    if (before !== after) {
      patches.push(createTwoFilesPatch(`a/${p}`, `b/${p}`, before, after, '', '', { context: 3 }));
    }
  }
  // Binary assets have no textual diff, but a restore now WRITES them — so a
  // reviewer who reads this diff before pressing revert has to be told they are
  // in scope. Silently reverting every figure behind a three-hunk .tex diff is
  // exactly the surprise this line prevents. The hashes are already recorded,
  // so naming the changes costs no extra reads.
  const ba = await snapshotBinaries(projectId, fromId, { store: false });
  const bb = await snapshotBinaries(projectId, toId, { store: false });
  // Either side unknown (a pre-upgrade snapshot) means there is nothing
  // trustworthy to compare: say nothing rather than invent a list of additions.
  if (!ba || !bb) return patches.join('\n');
  for (const p of [...new Set([...Object.keys(ba), ...Object.keys(bb)])].sort()) {
    const x = ba[p], y = bb[p];
    if (x && y && x.sha === y.sha) continue;
    if (x && y) patches.push(`Binary file ${p} differs (${x.size} -> ${y.size} bytes)\n`);
    else if (x) patches.push(`Binary file ${p} deleted (${x.size} bytes)\n`);
    else patches.push(`Binary file ${p} added (${y.size} bytes)\n`);
  }
  return patches.join('\n');
}

// Restore working state to a snapshot (one-click revert of an agent run).
// A restore overwrites everything, so it snapshots first — undoing an undo has
// to be possible too. Callers that only ROUTE the content elsewhere (the MCP
// proposals-by-default path) pass snapshotFirst:false, since nothing is
// overwritten, and binaries:false, because a proposal is a text review and an
// agent must not get a binary write past it. Auditing is left to the caller:
// only it knows whether the content actually landed or is sitting in a
// proposal awaiting review.
//
// Like the text pass, the binary pass restores the files the snapshot HELD; it
// does not delete files created since. That asymmetry is deliberate and matches
// what a revert means here — put back what was lost, do not throw away what was
// gained.
// Returns false when the snapshot does not exist, else {ok, restored, skipped}.
// `skipped` is load-bearing, not decoration: a snapshot row whose blobs are
// missing (the database was restored onto a host without its data directory —
// entirely possible, since DATABASE_URL puts snapshots in Postgres while blobs
// stay on local disk) used to report a clean success having written nothing.
// `beforeSnapshot` is MCP's snapshot budget, consulted only when a
// pre-restore snapshot is about to be taken (so an unknown id costs nothing);
// a refusal it returns is handed back as the result, with nothing restored.
export async function restoreSnapshot(projectId, snapshotId, principal, setText, { snapshotFirst = true, binaries = true, beforeSnapshot = null } = {}) {
  const content = await snapshotContent(projectId, snapshotId);
  if (!content) return false;
  // Both halves of the target are read BEFORE the pre-restore snapshot, because
  // that snapshot prunes. The binary half used to be read after it, and at
  // TEXFLEET_SNAPSHOT_KEEP the extra row pushed the OLDEST snapshot out — which
  // is exactly the row someone restoring an old figure asks for. snapshotBinaries
  // then returned null, `?? {}` gave nothing to restore, and the answer was
  // {ok:true, restored:<text files>} with an EMPTY skipped: the `skipped`
  // mechanism that exists to stop a restore claiming success it did not earn
  // never fired, because the row it would have reported on was gone.
  // Read unconditionally, even with binaries:false. That flag is the
  // proposal-routed restore (a proposal reviews text, so an agent must not slip
  // bytes past it), and since a text file whose bytes are not valid UTF-8 is
  // now stored as a blob, skipping the read dropped such a file from the answer
  // entirely: {ok:true, restored:1} with the file neither restored nor named in
  // `skipped`, which is the silent success `skipped` exists to prevent.
  const binaryMeta = await snapshotBinaries(projectId, snapshotId);
  // And the prune must not evict the target either — reading its shas early is
  // no use once the GC has deleted the blobs they name. The pre-restore snapshot
  // is a row the user did not ask for, so it does not cost anyone a slot: one
  // extra for this prune only, which the next ordinary snapshot trims back.
  if (snapshotFirst) {
    const spent = beforeSnapshot?.();
    if (spent) return { ok: false, ...spent };
    await takeSnapshot(projectId, principal, 'pre-restore',
      { keep: SNAPSHOT_KEEP ? SNAPSHOT_KEEP + 1 : SNAPSHOT_KEEP });
  }
  let restored = 0;
  const skipped = [];
  for (const [path, text] of Object.entries(content)) {
    // Per path, because one unrestorable path must not abandon the restore
    // half-done after the pre-restore snapshot was already taken. Old snapshots
    // can legitimately hold paths the store no longer accepts — a `.git/x.md`
    // written before `.git` became reserved is exactly that case.
    try {
      // awaited so callers can pass an async router (MCP proposals-by-default)
      await setText(projectId, path, text, principal);
      restored++;
    } catch { skipped.push(path); }
  }
  if (!binaries) {
    // Not restored, and said so: the caller can tell the reviewer which files
    // the proposal could not carry.
    for (const path of Object.keys(binaryMeta ?? {})) skipped.push(path);
  } else {
    for (const [path, meta] of Object.entries(binaryMeta ?? {})) {
      const buf = getBlob(projectId, meta?.sha);
      if (!buf) { skipped.push(path); continue; } // blob gone: say so rather than claim success
      let current = null;
      try { current = readFileContent(projectId, path); } catch { /* deleted since */ }
      if (current && current.equals(buf)) { restored++; continue; }
      // dropDoc as well as write, because this branch now also carries text
      // files that are not valid UTF-8. Writing the bytes past a cached Y.Doc
      // would leave that doc serving the old content to every reader — the same
      // reason gitbridge.js pairs writeFileContent with dropDoc. A real binary
      // has no doc and dropDoc returns immediately.
      try { writeFileContent(projectId, path, buf); dropDoc(projectId, path); restored++; }
      catch { skipped.push(path); }
    }
  }
  return { ok: true, restored, ...(skipped.length ? { skipped } : {}) };
}
