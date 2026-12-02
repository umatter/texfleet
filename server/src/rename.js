// Renaming (or moving) one file. ONE function for both surfaces — the REST
// route and MCP's rename_file call this and nothing else — because the delete
// pair duplicates its snapshot/delete/dropDoc/audit sequence in two files and
// has already needed a fix applied to both.
//
// A rename is not a write through the CRDT and cannot be: a Y.Doc is keyed by
// (project, path), so "the same document under a new name" does not exist.
// The live text is flushed to disk, the bytes are moved, and the old doc is
// evicted exactly as a delete evicts it (editors on the old name close with
// 4404; the renamer's own browser reopens the new one). No content changes,
// so nothing here is metered against the project ceiling.
import { q, audit } from './db.js';
import { safePath, pathKind, canonicalPath, renameFile, isBuildArtifact, isTextPath } from './store.js';
import { flushProject, dropDoc } from './ydocs.js';
import { takeSnapshot } from './history.js';
import { isSelectableRoot, rootNameRefusal } from './docformat.js';

const refuse = (status, error) => ({ error, status });

// Open change-sets that name either path. A proposal stores its files keyed by
// path with a base to diff against; renaming underneath one would leave it
// pointing at a file that is gone, and accepting it would write the OLD name
// back. Rewriting the blobs here would be a second writer of proposed_json
// outside the authoring lock, so the rename waits for the review instead.
async function openProposalTouching(projectId, paths) {
  const rows = await q.all("SELECT id, title, author, proposed_json FROM proposals WHERE project_id=? AND status='open'", projectId);
  for (const r of rows) {
    let files = [];
    try { files = Object.keys(JSON.parse(r.proposed_json ?? '{}')); } catch { /* an unreadable row names nothing */ }
    const hit = files.find((f) => paths.includes(f));
    if (hit) return { ...r, file: hit };
  }
  return null;
}

// `beforeSnapshot` is MCP's snapshot budget: called once every check has
// passed and the pre-rename snapshot is about to be taken, so a refused rename
// costs the caller nothing. Returning a refusal ({ error, … }) stops here.
export async function renameProjectFile(projectId, fromRaw, toRaw, principal, { beforeSnapshot = null } = {}) {
  if (typeof fromRaw !== 'string' || !fromRaw) return refuse(400, 'from required');
  if (typeof toRaw !== 'string' || !toRaw.trim()) return refuse(400, 'to required');
  if (/[/\\]$/.test(toRaw)) return refuse(400, 'the new name must be a file path, not a directory');
  // safePath is the authority on what may be addressed, for BOTH names: a
  // rename is a write of the new path, so every refusal a write gets (`..`,
  // `.git`, `.latexmkrc`, `.texfleet`, a leading '-', a symlinked parent)
  // applies to it unchanged.
  let from, to;
  try { from = canonicalPath(projectId, fromRaw); to = canonicalPath(projectId, toRaw); }
  catch (err) { return refuse(400, String(err.message ?? err)); }
  if (!to) return refuse(400, 'to required');
  if (from === to) return refuse(400, 'that is already the file\'s name');
  // A name the listings hide (`.aux`, `.log`, …) would make the file vanish
  // from the editor, from agents and from snapshots while staying on disk.
  if (isBuildArtifact(to)) return refuse(400, `${to} is a build-artifact name, which this project hides — choose another`);

  const project = await q.get('SELECT root_file FROM projects WHERE id=?', projectId);
  if (!project) return refuse(404, 'not found');
  let isRoot = false;
  try { isRoot = canonicalPath(projectId, project.root_file) === from; } catch { /* an unaddressable root is not this file */ }
  // The root's extension selects the toolchain, and an unselectable root is a
  // project nothing can compile — so the root may be renamed only to a name
  // that could have been chosen as a root in the first place.
  // The character rule first, in its own words: the extension sentence below
  // would send someone renaming `paper.tex` to `paper`x`.tex` looking for an
  // extension problem it does not have. See ROOT_NAME_RE in docformat.js for
  // why a root's name may not carry a backtick (or anything else a shell reads).
  if (isRoot && rootNameRefusal(to)) return refuse(400, `this is the project's root file, and ${rootNameRefusal(to)}`);
  if (isRoot && !isSelectableRoot(to)) {
    return refuse(400, 'this is the project\'s root file, so its new name must end in .tex, .md or .typ — choose another root file first to rename it to something else');
  }

  // Disk is the judge of what exists, and it is only current after a flush.
  flushProject(projectId);
  const check = () => {
    const kind = pathKind(projectId, from);
    if (kind === 'dir') return refuse(400, 'not a file: a directory cannot be renamed');
    if (kind === null) return refuse(404, `not found: ${from}`);
    if (pathKind(projectId, to) !== null) return refuse(409, `${to} already exists`);
    return null;
  };
  const early = check();
  if (early) return early;

  const blocking = await openProposalTouching(projectId, [from, to]);
  if (blocking) {
    return refuse(409, `an open change-set ("${blocking.title}" by ${blocking.author}) touches ${blocking.file} — accept or reject it first, then rename`);
  }

  const spent = beforeSnapshot?.();
  if (spent) return { status: 429, ...spent };
  await takeSnapshot(projectId, principal, 'pre-rename'); // revertible, like a delete

  // Everything from here to the eviction is synchronous. The snapshot awaited,
  // so the world may have moved: re-check, then flush again so a keystroke
  // that landed during the await reaches disk before its doc is dropped.
  const late = check();
  if (late) return late;
  flushProject(projectId);
  try { renameFile(projectId, from, to); }
  catch (err) {
    // ENOTDIR and friends: a parent of the new path is an existing FILE. Node's
    // message names the server's absolute data directory, so it is not echoed.
    return refuse(400, `cannot create ${to}: part of that path is an existing file (${err.code ?? 'error'})`);
  }
  dropDoc(projectId, from); // else the cached Y.Doc flushes the old name straight back
  dropDoc(projectId, to);   // a stale doc for the new name must not overwrite what just arrived

  // The rows that name a file by path follow it. Comments anchor by quoted
  // line text within a file, so moving `file` is all a thread needs.
  await q.run('UPDATE comment_threads SET file=? WHERE project_id=? AND file=?', to, projectId, from);
  if (isRoot) await q.run('UPDATE projects SET root_file=? WHERE id=?', to, projectId);

  // Both names, for the reason rename_project records both: with only the new
  // one, a file's history cannot be followed across the rename.
  audit(principal, projectId, 'rename_file', `${from} -> ${to}`);
  return { ok: true, from, to, text: isTextPath(to), ...(isRoot ? { root_file: to } : {}) };
}
