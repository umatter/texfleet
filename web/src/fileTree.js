// Turns the flat file list the server returns (`GET /api/projects/:id/files`,
// an array of `{path, ...}`) into a folding tree for the FILES rail.
//
// Extracted as a pure module — no DOM, no React — precisely so
// e2e-regressions.mjs can drive it directly with synthetic path lists, the
// way overleafParse.js and rootdetect.js already are. See App.jsx for the
// component that walks this tree and renders rows.
//
// Why this exists: on a real 112-project corpus the flat list was measured
// to fail in both directions. Median project is 15 files (38 of 112 have no
// subdirectory at all — for those the tree must add zero ceremony). The
// largest is 463 files across 10 directories, where a flat list repeats
// `fig/` on every row and truncates from the end, which is exactly where
// filenames differ from one another.

// A directory-shaped node has `children`; a file-shaped node does not.
// `name` is the node's own path segment (what a tree row shows); `path` is
// always the full, real, project-root-relative path (what opening the file
// uses) — collapsing a wrapper directory for DISPLAY never touches `path`,
// so `root_file` and every other path in the system stays exactly what it
// was. `file` on a file node is the original entry from the server list
// (carries `.text`/binary-ness and anything else a row wants).

function segments(path) {
  return String(path ?? '').split('/').filter(Boolean);
}

const collator = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

// Directories before files, alphabetically within each group — both parts
// of "Directories sort before files, both alphabetically" apply at every
// level, not just the top.
function sortChildren(nodes) {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return collator(a.name, b.name);
  });
  for (const n of nodes) if (n.type === 'dir') sortChildren(n.children);
  return nodes;
}

// fileCount on a dir node is every FILE descendant (not immediate children),
// since that is what the disclosure badge promises: "fig (312)" means 312
// files are inside, however deep.
function countFiles(node) {
  if (node.type === 'file') return 1;
  let n = 0;
  for (const c of node.children) n += countFiles(c);
  node.fileCount = n;
  return n;
}

// Build the raw nested tree, one dir node per distinct directory segment
// combination, files attached at their own path. Returns the array of
// TOP-LEVEL nodes (the tree has no single root node of its own — a project
// is not "inside" anything).
function buildRaw(files) {
  const topByName = new Map();
  const dirByPath = new Map(); // full dir path -> node, for fast descent

  for (const file of files) {
    const parts = segments(file.path);
    if (parts.length === 0) continue;
    let siblings = topByName;
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      prefix = prefix ? `${prefix}/${name}` : name;
      let dir = dirByPath.get(prefix);
      if (!dir) {
        dir = { type: 'dir', name, path: prefix, children: [], childByName: new Map() };
        dirByPath.set(prefix, dir);
        siblings.set(name, dir);
      }
      siblings = dir.childByName;
    }
    const name = parts[parts.length - 1];
    siblings.set(name, { type: 'file', name, path: file.path, file });
  }

  // childByName was only scaffolding to dedupe while building; wire up the
  // real `children` arrays now that every node exists.
  const materialize = (byName) => {
    const out = [];
    for (const node of byName.values()) {
      if (node.type === 'dir') node.children = materialize(node.childByName);
      delete node.childByName;
      out.push(node);
    }
    return out;
  };
  return materialize(topByName);
}

// A single top-level wrapper directory containing EVERYTHING — the shape
// every old Overleaf zip import has (`RWebData/…`, `PhDThesis/…`) — is
// collapsed away: its children become the top level, so the user is not
// forced to expand the one directory that is always there before seeing
// anything. Repeated while the shape persists (a wrapper containing only
// another wrapper collapses fully), since that is a strict generalisation
// of the single-level rule and the underlying `path` on every node is
// untouched either way — this is a display-only transform.
function collapseWrapper(topLevel) {
  let level = topLevel;
  while (level.length === 1 && level[0].type === 'dir') level = level[0].children;
  return level;
}

// True if the tree (after the wrapper collapse) contains a directory
// anywhere. Checking only the top level is sufficient: a directory node can
// only be an immediate child of another directory node (or of the top
// level) — a file node never has children — so if no top-level entry is a
// directory, none exists at any depth either.
function hasAnyDir(topLevel) {
  return topLevel.some((n) => n.type === 'dir');
}

// The public entry point. `files` is the array from GET .../files (anything
// with a `.path`). Returns:
//   - top: the top-level nodes to render (post wrapper-collapse, sorted)
//   - hasDirs: false means "render the flat list of today" — no disclosure
//     column, no folder rows, exactly the 38-of-112 no-subdirectory case
//     (and, after collapsing, any wrapper-only project reduces to this too).
export function buildFileTree(files) {
  const top = sortChildren(buildRaw(Array.isArray(files) ? files : []));
  for (const n of top) if (n.type === 'dir') countFiles(n);
  const collapsed = collapseWrapper(top);
  // collapseWrapper may hand back a level whose own fileCount fields were
  // computed relative to the ORIGINAL top (already correct — collapsing
  // never changes which files are under a given dir, only which array we
  // treat as "top-level" for rendering).
  return { top: collapsed, hasDirs: hasAnyDir(collapsed) };
}

// Every ancestor directory path of `path`, root-to-leaf, e.g.
// "fig/sub/a.png" -> ["fig", "fig/sub"].
export function ancestorDirPaths(path) {
  const parts = segments(path);
  const out = [];
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
    out.push(prefix);
  }
  return out;
}

// Reveal-on-change, not a standing invariant: given the currently-expanded
// set and a path that just became the open file, returns a set with every
// ancestor of `path` added — or `expanded` itself, unchanged, if they were
// all already in it. That reference equality matters: the caller uses it to
// decide whether there's anything to persist, and to avoid replacing a Set
// (and re-rendering) on every call when there's nothing to reveal.
//
// This runs once when `openPath` changes (a click, a SyncTeX jump, a
// proposal or the assistant landing on a new file), not on every render —
// callers must not call this from a memo that recomputes on unrelated state,
// or a folder the user just explicitly collapsed gets silently re-expanded
// the next time anything else re-renders.
export function revealAncestors(expanded, path) {
  const dirs = ancestorDirPaths(path);
  if (dirs.every((d) => expanded.has(d))) return expanded;
  const next = new Set(expanded);
  for (const d of dirs) next.add(d);
  return next;
}

// Flattens the tree into the rows actually on screen: depth-first,
// pre-order, a directory's children included only when its path is in
// `expanded`. `expanded` may be any Set-like/object with `.has()`.
export function flattenVisible(top, expanded) {
  const out = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      out.push({ node, depth });
      if (node.type === 'dir' && expanded.has(node.path)) walk(node.children, depth + 1);
    }
  };
  walk(top, 0);
  return out;
}

// Middle-truncation, CSS-driven: split a display name into a `head` (grows,
// gets `text-overflow:ellipsis`) and a `tail` (fixed, never truncated) that
// renders immediately after it. When the row is too narrow, the ellipsis
// lands between head and tail — i.e. in the middle of the name — instead of
// at the end, so the extension and the usually-distinguishing tail
// characters stay legible: "fig_bots sketch2 (Case…flict).svg" rather than
// "fig_bots sketch2 (Case Confli…". Below `tailLen*2` characters the split
// is a no-op in effect: both parts render in full and no CSS truncation
// ever triggers, since the row is not overflowing anyway.
export function splitForMiddleTruncation(name, tailLen = 10) {
  const str = String(name ?? '');
  if (str.length <= tailLen) return { head: '', tail: str };
  return { head: str.slice(0, str.length - tailLen), tail: str.slice(str.length - tailLen) };
}
