// Yjs document manager: one Y.Doc per (project, text file).
// The doc is the live authority; disk is the durable mirror (flushed debounced
// and force-flushed before compiles/snapshots — the spec's "sync barrier").
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { readFileContent, writeFileContent, safePath, isTextPath, projectDir, filesDir, pathRefusal } from './store.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { audit } from './db.js';

const docs = new Map(); // key: projectId + '\u0000' + path

// The path as store.js resolves it, relative to the project's files dir. Doc
// identity is keyed on THIS, not on the caller's spelling: `./main.tex` and
// `main.tex` name one file, and keying on the raw string minted a SECOND Y.Doc
// for it, seeded from disk, with its own debounced flush. Two authorities for
// one file then wrote over each other — an agent's write through one spelling
// was silently reverted by the next keystroke in an editor holding the other.
// safePath already normalises and refuses traversal, reserved components and
// symlinked parents, so this reuses it rather than re-deriving the rules.
function canonical(projectId, path) {
  return relative(filesDir(projectId), safePath(projectId, path)).split(sep).join('/');
}

function key(projectId, path) {
  return projectId + '\u0000' + canonical(projectId, path);
}

// The CRDT state is persisted beside the text, because the text alone is not
// enough to rebuild the document. Re-typing the same characters into a fresh
// Y.Doc produces different items with different ids: a browser still holding the
// previous process's replica then merges two look-alike copies and the document
// appears twice — worse, it doubles on every restart. Restoring the actual
// encoded state gives back the SAME items, so the reconnect merges to a no-op
// and any edit the client made while the server was down still applies.
function statePath(projectId, path) {
  // canonical too, or the sidecar for `./main.tex` would land beside the one
  // for `main.tex` and the two would disagree about the same file
  return join(projectDir(projectId), 'ydoc', canonical(projectId, path) + '.bin');
}

// The sidecar is only trustworthy while it still describes what is on disk:
// imports and binary writes touch files directly, and disk must win there.
function trustedState(projectId, path, diskText) {
  const sp = statePath(projectId, path);
  if (!existsSync(sp)) return null;
  let probe;
  try {
    const bin = readFileSync(sp);
    probe = new Y.Doc();
    Y.applyUpdate(probe, bin);
    return probe.getText('content').toString() === diskText ? bin : null;
  } catch {
    return null; // truncated or from an incompatible version: fall back to disk
  } finally {
    probe?.destroy();
  }
}

export function getDoc(projectId, path) {
  if (!isTextPath(path)) throw pathRefusal('not a text file: ' + path);
  const k = key(projectId, path);
  let entry = docs.get(k);
  if (!entry) {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    // Does this file's content survive a UTF-8 round trip? A Y.Text holds
    // characters, so the bytes of a latin-1 .bib or a .csv in some other
    // encoding come back from toString('utf8') as U+FFFD and go to disk as
    // ef bf bd. Merely OPENING such a file in the browser used to be enough:
    // syncws calls getDoc, flushProject writes any doc that has no sidecar even
    // when nothing was edited, and the original bytes were gone. That undoes the
    // care gitbridge.js takes for exactly these files — it writes them with
    // writeFileContent + dropDoc so they can still equal the remote's — and
    // after the corruption the file conflicts on every pull forever.
    //
    // The same test the bridge uses. A doc marked here is NOT authoritative for
    // its file: flushDoc refuses to write it, and syncws refuses to open an
    // editor on it. setTextContent clears the mark, because a caller replacing
    // the whole file has said what the bytes should be.
    let lossy = false;
    if (existsSync(safePath(projectId, path))) {
      const buf = readFileContent(projectId, path);
      const content = buf.toString('utf8');
      lossy = !Buffer.from(content, 'utf8').equals(buf);
      const state = trustedState(projectId, path, content);
      if (state) Y.applyUpdate(doc, state);
      else text.insert(0, content); // no usable state: disk is the truth
    }
    const awareness = new Awareness(doc);
    entry = { doc, text, awareness, conns: new Set(), flushTimer: null, projectId, path, lossy };
    doc.on('update', () => scheduleFlush(entry));
    docs.set(k, entry);
  }
  return entry;
}

function scheduleFlush(entry) {
  if (entry.flushTimer) return;
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    flushDoc(entry);
  }, 400);
}

function flushDoc(entry) {
  // The doc was seeded from bytes it cannot reproduce, so writing it back would
  // replace every undecodable byte with U+FFFD. Disk stays the authority for
  // this file until someone replaces it outright (setTextContent, which clears
  // the mark). Nothing is lost by skipping: the doc has no edits to persist,
  // because syncws never opens an editor on a marked file.
  if (entry.lossy) return;
  writeFileContent(entry.projectId, entry.path, Buffer.from(entry.text.toString(), 'utf8'));
  // keep the CRDT state in step with the text it describes
  try {
    const sp = statePath(entry.projectId, entry.path);
    mkdirSync(dirname(sp), { recursive: true });
    writeFileSync(sp, Buffer.from(Y.encodeStateAsUpdate(entry.doc)));
  } catch (err) {
    // the text is safely on disk; losing the sidecar only costs item identity
    console.error('[ydocs] could not persist CRDT state for', entry.path, err.message);
  }
}

// Force-flush every open doc, across every project. The shutdown path: the
// mirror to disk is debounced 400 ms, so without this a SIGTERM dropped up to
// that much of every connected editor's typing -- on every deploy, silently.
// Per-doc fault tolerance is the point: one unwritable file must not cost the
// other editors their work.
export function flushAllDocs() {
  let flushed = 0, failed = 0;
  for (const entry of docs.values()) {
    try {
      if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
      flushDoc(entry);
      flushed++;
    } catch (err) {
      failed++;
      console.error('[ydocs] shutdown flush failed for', entry.projectId, entry.path, err.message);
    }
  }
  return { flushed, failed };
}

// Force-flush every open doc of a project to disk (before compile/snapshot).
export function flushProject(projectId) {
  for (const entry of docs.values()) {
    if (entry.projectId !== projectId) continue;
    // A doc with no pending timer is already mirrored to disk, so skipping it
    // preserves the barrier exactly — this runs before every compile, snapshot,
    // pull and delete, and on a large project most docs are clean.
    //
    // The existsSync is NOT belt and braces, it is the whole correctness of the
    // skip. getDoc writes no sidecar and scheduleFlush only fires on an
    // 'update', so for a doc that is OPEN IN AN EDITOR BUT NEVER EDITED, this
    // function running before a compile is the only thing that has ever
    // persisted its CRDT state. Skip those unconditionally and the doc has no
    // .bin at all; after a restart it re-seeds from disk text with fresh item
    // ids, and a browser still holding the old replica duplicates the document
    // on reconnect — the exact bug the sidecar exists to prevent.
    if (entry.flushTimer === null && existsSync(statePath(projectId, entry.path))) continue;
    if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
    flushDoc(entry);
  }
}

// Server-side write path used by REST + MCP: replaces doc content in one
// transaction so connected editors converge live; journals to the audit log.
//
// `opts.suggestedBy` names the principal whose suggestion this text came
// from, when the caller is applying someone else's change rather than its
// own (a proposal accept). The row's `principal` argument stays the account
// that DID the write — that is who authorised it, and every other caller of
// this function (a plain write_file, a git pull, a restore) still wants that
// alone — while the detail records who proposed it. Before this, an accepted
// hunk was audited under the resolver's principal only, so a coauthor's
// accepted sentence was recorded as written by whoever clicked accept.
// Optional and additive: every existing caller passes no fifth argument and
// gets the bare path it always did.
export function setTextContent(projectId, path, content, principal, opts = {}) {
  const k = key(projectId, path);
  const fresh = !docs.has(k);
  const entry = getDoc(projectId, path);
  const detail = opts.suggestedBy ? `${path} (suggested by ${opts.suggestedBy})` : path;
  // A write of exactly what the doc already holds does no work — but it is
  // still a write that was REQUESTED, so the audit row is unconditional.
  // Attribution is the product's core invariant and must not depend on whether
  // the bytes happened to change.
  //
  // The flushTimer test is load-bearing: with a flush pending, the doc and disk
  // disagree, and skipping the write would leave disk stale indefinitely.
  //
  // Do NOT justify this as stopping CRDT or sidecar growth — measured, 2000
  // byte-identical rewrites leave the struct count at 2 and grow the .bin by
  // three bytes, because yjs merges the accumulated delete range into one
  // collected struct. The payoff is I/O alone: about 52 KB written and 7 ms per
  // no-op write, which a git pull or a restore loop does per unchanged file.
  if (entry.flushTimer === null && entry.text.toString() === content) {
    audit(principal, projectId, 'write_file', detail);
    return;
  }
  entry.doc.transact(() => {
    entry.text.delete(0, entry.text.length);
    entry.text.insert(0, content);
  }, principal);
  // The caller has just said what this file's whole content should be, so the
  // doc is authoritative again and the flush below must not be skipped. Without
  // this a write to a file that had been marked non-UTF-8 would land in the doc,
  // be broadcast, and never reach disk — a silent failure worse than the
  // corruption the mark exists to prevent.
  entry.lossy = false;
  // only this doc: flushProject would rewrite every open file of the project,
  // making loop callers (snapshot restore, git pull) O(files^2) disk writes.
  if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
  try {
    flushDoc(entry);
  } catch (err) {
    // A write that never reached disk must not leave its doc behind. For a
    // path the filesystem refuses (beneath a file: `a.tex/b.tex`), the doc
    // getDoc just created held the content, and every later flushProject —
    // the barrier before each compile and snapshot — threw the same error, so
    // one refused PUT broke compiling and snapshotting the whole project until
    // a restart. Only a doc THIS call created is evicted: an open one has
    // editors whose replica it is. Its sidecar stays; nothing wrote one.
    if (fresh && docs.get(k) === entry) {
      entry.doc.destroy();
      docs.delete(k);
    }
    throw err;
  }
  audit(principal, projectId, 'write_file', detail);
}

export function getTextContent(projectId, path) {
  const k = key(projectId, path);
  const entry = docs.get(k);
  if (entry) return entry.text.toString();
  return readFileContent(projectId, path).toString('utf8');
}

// getTextContent, plus whether the answer is a faithful reading of the file.
// history.js needs this: a snapshot stores text inline, and for a file whose
// bytes do not survive a UTF-8 round trip that means storing U+FFFD — a restore
// then writes the mangled string back and reports success, which is the same
// corruption the mark in getDoc exists to prevent, reached without anyone
// opening the file. A snapshot precedes every compile, so it is not a corner.
//
// It costs no extra read. An open doc already carries the mark getDoc set, and
// for a closed one the decision comes out of the single buffer read that
// getTextContent would have done anyway.
export function getTextContentChecked(projectId, path) {
  const entry = docs.get(key(projectId, path));
  if (entry) return { text: entry.text.toString(), lossy: entry.lossy === true };
  const buf = readFileContent(projectId, path);
  const text = buf.toString('utf8');
  return { text, lossy: !Buffer.from(text, 'utf8').equals(buf) };
}

// Evict one doc (file deleted / replaced on disk). Without this the cached
// doc would flush the file straight back and keep serving stale content.
export function dropDoc(projectId, path) {
  const k = key(projectId, path);
  const entry = docs.get(k);
  if (!entry) return;
  if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
  // 4404 is the tombstone code: the client stops reconnecting on it (Editor.jsx)
  // and syncws refuses a new room for a file that is gone, so the client replica
  // can never re-seed a fresh doc and flush the file back.
  for (const conn of entry.conns) {
    try { conn.close(4404, 'file deleted'); } catch { /* already gone */ }
  }
  entry.conns.clear();
  entry.doc.destroy();
  docs.delete(k);
  rmSync(statePath(projectId, path), { force: true }); // else it would outlive the file
}

export function dropProjectDocs(projectId) {
  for (const [k, entry] of docs) {
    if (entry.projectId === projectId) {
      if (entry.flushTimer) clearTimeout(entry.flushTimer);
      entry.doc.destroy();
      docs.delete(k);
    }
  }
}
