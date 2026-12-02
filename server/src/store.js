// Disk-backed project file store. Text files are mirrored from Yjs docs;
// binary assets live here directly (spec §5: assets are not CRDT content).
import { mkdirSync, readdirSync, readFileSync, writeFileSync, lstatSync, statSync, existsSync, rmSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname, normalize, relative, sep } from 'node:path';
import { DATA_DIR, q } from './db.js';

// What counts as an editable text file. This one predicate decides everything
// downstream: whether a file is CRDT-backed, editable in the browser, readable
// and writable by agents over MCP, searchable by `search_project`, proposable,
// commentable and round-tripped through the git bridge. A paper's repo is not
// only .tex — the Makefile and the R/Python that generate its tables are the
// context an agent needs to check that the text describes what the code does.
//
// Deliberately absent: .latexmkrc and latexmkrc. latexmk reads those as PERL,
// so an editable one is arbitrary code execution on every compile (the compiler
// also passes -norc, which is the actual fix; keeping them non-text as well
// means nothing invites a write-scoped agent to author one).
// Also absent: .ipynb — it is JSON, but an executed notebook carries megabytes
// of base64 output that has no business inside a Y.Doc.
const TEXT_EXT = new Set([
  // TeX and friends
  '.tex', '.bib', '.sty', '.cls', '.bst', '.txt', '.md', '.rmd', '.qmd', '.rnw', '.ltx', '.typ',
  // analysis code — what actually produces a paper's numbers
  '.r', '.py', '.jl', '.do', '.ado', '.sas', '.m', '.stan', '.sql', '.gms',
  // general-purpose code
  '.c', '.h', '.cc', '.cpp', '.hpp', '.rs', '.go', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.sh', '.bash', '.zsh', '.pl', '.rb', '.lua', '.f', '.f90',
  // build and configuration
  '.mk', '.cmake', '.toml', '.yaml', '.yml', '.json', '.ini', '.cfg', '.conf', '.lock',
  // tabular data an agent may need to read
  '.csv', '.tsv',
]);

// Files whose whole NAME is the type — no extension to key on. Matched
// case-insensitively against the basename.
const TEXT_BASENAMES = new Set([
  'makefile', 'gnumakefile', 'justfile', 'snakefile', 'dockerfile', 'containerfile',
  'readme', 'license', 'licence', 'citation', 'authors', 'changelog', 'notice',
  '.gitignore', '.gitattributes', '.dockerignore',
  '.rprofile', '.renviron', '.rbuildignore',
  '.editorconfig',
]);

// latexmk build artifacts — kept on disk for incremental compiles, hidden from listings.
// NOT '.gz' and NOT '.xml': the only build products with those suffixes are
// `.synctex.gz` and `.run.xml`, both already matched by the regex below, while
// the bare extensions swallowed real research data — `data/panel.csv.gz` and
// `meta.xml` were invisible to the editor, to agents, to snapshots and to git.
const BUILD_EXT = new Set(['.aux', '.log', '.out', '.toc', '.lof', '.lot', '.fls', '.bbl', '.blg', '.bcf', '.synctex']);
export function isBuildArtifact(p) {
  if (/\.fdb_latexmk$|\.synctex(\.gz)?$|\.run\.xml$/.test(p)) return true;
  const i = p.lastIndexOf('.');
  return i >= 0 && BUILD_EXT.has(p.slice(i).toLowerCase());
}

export function isTextPath(p) {
  const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  if (TEXT_BASENAMES.has(base)) return true;
  // lastIndexOf on the BASENAME: 'code/v0.2/run' has a dot in a directory, not
  // an extension, and 'Makefile' inside a dotted dir must still match nothing.
  const i = base.lastIndexOf('.');
  // i === 0 is a dotfile ('.gitignore'), whose "extension" is its whole name —
  // already handled above, so an unlisted one is correctly not text.
  return i > 0 && TEXT_EXT.has(base.slice(i));
}

// One sentence, four surfaces: the sync socket's close reason, MCP and the
// assistant's read_file refusal, and the flag GET /api/projects/:id/file
// carries. It lives here beside isTextPath — the predicate that decides what
// this server treats as text at all — because two spellings drift, and the
// editor's banner and an agent's error would then be describing what looks
// like two different problems with one file. Kept short on purpose: a
// WebSocket close reason has 123 bytes to fit in.
export const NOT_UTF8 = 'this file is not valid UTF-8, so it cannot be edited or read as text without corrupting it';
// Enforced at import, not merely asserted in the comment above. A close reason
// over 123 bytes makes ws's Sender.close throw RangeError; that throw lands in
// syncws.js's own catch, which closes 1011 'server error' instead — and
// Editor.jsx recognises 4400 and 4415, not 1011, so y-websocket reconnects
// every ~100 ms into the same refusal for ever, with no banner. That is the
// exact loop these private close codes exist to prevent, and it would arrive
// silently from a one-word edit to the sentence above. Failing at boot is loud.
if (Buffer.byteLength(NOT_UTF8, 'utf8') > 123) {
  throw new Error(`NOT_UTF8 is ${Buffer.byteLength(NOT_UTF8, 'utf8')} bytes; a WebSocket close reason may be at most 123`);
}

// Path components no caller may ever address, whatever their scope.
//
// `.git` is not merely a directory name: git honours a plain FILE named `.git`
// containing `gitdir: …` as a repository pointer, and the git bridge copies the
// project tree into a real clone. A caller-supplied `.git/config` landing there
// rewrites the clone's own remote, so the next push — carrying the project's
// stored credential — goes to a URL the caller chose; `.git/hooks/*` is worse
// still. Neither `isTextPath` nor the old `..`-only check stopped it, because
// `.git/config` is simply "not text" and so took the binary write branch.
// `.gitignore`/`.gitattributes` are ordinary files and stay writable: this
// matches a whole component, never a prefix.
// `.latexmkrc`/`latexmkrc` join it for the same reason they are not text:
// latexmk reads them as Perl. `-norc` is the actual defence, but nothing should
// be able to author one through the binary write branch either.
//
// `.texfleet` is the compile's own scratch directory — the generated .tex a
// Markdown root is converted into, plus that build's .aux/.log/.pdf/.synctex.gz
// (see docformat.js). It is reserved rather than merely hidden, and the
// difference is the whole safety argument: a name that is only filtered out of
// listings is still creatable through PUT /api/projects/:id/file and MCP
// write_file, still gets a Y.Doc, and is still absent from every snapshot — so
// the compile would overwrite real user content that nothing had backed up and
// no audit row mentioned. Reserving the component means no such file can exist
// to be destroyed, and lets the compiler clear the directory without checking
// what is in it.
const RESERVED_COMPONENTS = new Set(['.git', '.latexmkrc', 'latexmkrc', '.texfleet']);

// Split on BOTH separators for validation: the callers are HTTP clients, and a
// path is only trusted after every component has been looked at.
const components = (p) => String(p ?? '').split(/[/\\]/);

// Trailing dots and spaces are stripped before comparing, exactly as git does
// for its own `.git` checks: Windows and some network filesystems silently drop
// them, so `.git.` and `.git ` resolve to `.git` there — and even on Linux the
// variant is enough to wedge the bridge with a directory nothing can address.
const norm = (c) => c.toLowerCase().replace(/[. ]+$/, '');

export function isReservedPath(p) {
  return components(p).some((c) => RESERVED_COMPONENTS.has(norm(c)) || RESERVED_COMPONENTS.has(c.toLowerCase()));
}

// A leading '-' turns a filename into an OPTION for whatever program is handed
// it. latexmk is the one that matters: an argv element like
// `-pdflatex=<shell command>` overrides the engine and is run through /bin/sh,
// so a project file named `-pdflatex=curl … | sh #.tex` selected as the root
// file is remote code execution on the next compile — unsandboxed, on the
// loopback default where bwrap may be absent. The compiler also passes the root
// as './<path>', and both writers of root_file re-validate; refusing the NAME
// is the layer that means no such file can exist to be handed anywhere.
export function isOptionLikePath(p) {
  return components(p).some((c) => c.startsWith('-'));
}

// A name `safePath` will refuse. The enumerators skip these instead of
// reporting them, and that is load-bearing: everything downstream of a listing
// calls safePath on what the listing handed it, and **not every file in a
// project arrives through safePath**. TeX writes its own files — four lines of
// `\openout` create `-brick.tex` inside the compile sandbox, which never touches
// this module. Reported, that name reached `takeSnapshot` → `getTextContent` →
// `safePath` → throw; and since a snapshot precedes every compile, delete, pull
// and assistant run, one such file bricked the entire project with no way back
// through the API. Refusing to *address* a name and refusing to *see* it have to
// agree.
export function isUnaddressablePath(p) {
  return isReservedPath(p) || isOptionLikePath(p);
}

export function projectDir(projectId) {
  return join(DATA_DIR, 'projects', projectId);
}
export function filesDir(projectId) {
  return join(projectDir(projectId), 'files');
}
export function outDir(projectId) {
  return join(projectDir(projectId), 'out');
}
// Content-addressed store for the binary assets a snapshot captures (history.js).
// Outside filesDir on purpose: it is history, not project content, so it must
// not be listed, compiled, pushed to git, or addressable through safePath.
export function blobsDir(projectId) {
  return join(projectDir(projectId), 'blobs');
}

export function ensureProjectDirs(projectId) {
  mkdirSync(filesDir(projectId), { recursive: true });
  mkdirSync(outDir(projectId), { recursive: true });
}

// What a client may be told about a failed file operation. safePath's
// refusals are written for the caller and pass through; node's own fs errors
// do not: their message names the absolute path under TEXFLEET_DATA
// (`EISDIR: illegal operation on a directory, open '/var/lib/texfleet/...'`),
// which told any member where the instance keeps its data. A system error is
// recognised by its `syscall`, which only node sets, and answered in words —
// words that fit a read as well as a write, because MCP read_file and the
// assistant's read tools are answered through here too.
const isSystemError = (err) => !!err && typeof err.syscall === 'string' && typeof err.code === 'string';
export function fileErrorMessage(err) {
  if (isSystemError(err)) {
    switch (err.code) {
      case 'EISDIR': return 'that path is a folder, not a file';
      case 'ENOTDIR':
      case 'EEXIST': return 'part of that path is a file, not a folder';
      case 'ENOENT': return 'not found';
      case 'ENOSPC':
      case 'EDQUOT': return 'the server is out of disk space';
      case 'ENAMETOOLONG': return 'that path is too long';
      default: return 'that path could not be read or written';
    }
  }
  return String(err?.message ?? err);
}

// An error whose message was written for the caller — a refusal, not a fault.
// The mark is what toolErrorMessage below passes through; any other error that
// is not a system error is assumed to say something the caller should not see.
export function pathRefusal(message) {
  return Object.assign(new Error(message), { refusal: true });
}

// What an AGENT is told when a tool throws. Stricter than fileErrorMessage,
// whose fallback passes any other message through because its REST callers
// catch narrow, known throws (a zip library's "invalid zip"). A tool's throw
// can be anything — pdftoppm's stderr (`Couldn't open file '/var/lib/…'`), a
// database driver's message, a bug — so the fallback here is a fixed sentence
// and the caller logs the original. MCP's one guard around every tool (mcp.js)
// and the assistant loop's tool catch both answer through this.
export const TOOL_FAILED = 'the tool failed on the server; the details are in the server log';
export function toolErrorMessage(err) {
  if (isSystemError(err)) return fileErrorMessage(err);
  if (err?.refusal === true) return String(err.message);
  return TOOL_FAILED;
}

// Refuse a path that would reach the filesystem THROUGH a symlink — including a
// symlinked *directory* halfway along it, which is why every component is
// checked rather than just the leaf. Nothing inside a project should ever be a
// symlink (imports and pulls skip them now), so this is the backstop that keeps
// one missed entry point from becoming a read of the host filesystem — the
// failure that let a cloned repo's `ln -s /etc/passwd` be served as project
// content. Only existing components can be followed, so a not-yet-created path
// is fine: writeFileContent's mkdirSync would materialise it as a real dir.
function assertNoSymlink(base, abs) {
  const rest = relative(base, abs);
  // `..` as a COMPONENT means abs is outside base (already refused above);
  // testing the string would also skip the walk for the legal filename '..x'
  if (!rest || rest.split(sep)[0] === '..') return;
  let cur = base;
  for (const part of rest.split(sep)) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return; } // does not exist: nothing to follow
    if (st.isSymbolicLink()) throw pathRefusal('invalid path: symlinks are not addressable');
  }
}

// The build directory's version of assertNoSymlink, for the paths that are
// addressed by raw join because safePath refuses them by design (`.texfleet` is
// reserved). The compiler reads the build's .log/.blg/.pdf, deletes the
// generated .tex and binds the directory into the sandbox, all in the SERVER
// process, and checking only the leaf with lstat follows every intermediate
// component: a `.texfleet -> /some/host/dir` symlink turned "read main.log" into
// a read of a host file and "remove paper.tex" into a host deletion. Every
// component is lstat'd, the same walk as assertNoSymlink.
//
// isRealDirChain answers "may I read through this?" without changing anything.
export function isRealDirChain(base, rel) {
  let cur = base;
  for (const part of String(rel ?? '').split('/').filter(Boolean)) {
    if (part === '..') return false;
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return false; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

// ensureBuildDir makes it so, before a build: every component but the last must
// already be a real directory (or not exist yet, and is then created as one),
// and the LAST — the reserved build directory itself, which provably holds no
// user content — is replaced when it is anything but a real directory. The
// symlink is unlinked, never followed, so what it pointed at is untouched.
// Returns null, or the reason the build must not run.
export function ensureBuildDir(base, rel) {
  const parts = String(rel ?? '').split('/').filter(Boolean);
  let cur = base;
  for (const [i, part] of parts.entries()) {
    if (part === '..') return 'the build directory is outside the project';
    cur = join(cur, part);
    let st = null;
    try { st = lstatSync(cur); } catch { /* missing: created below */ }
    const last = i === parts.length - 1;
    if (st && !st.isSymbolicLink() && st.isDirectory()) continue;
    if (st && !last) return `${parts.slice(0, i + 1).join('/')} is not a plain directory (a symlink is never followed)`;
    if (st) unlinkSync(cur);   // a symlink or a file: removes the entry itself, never its target
    mkdirSync(cur);
  }
  return null;
}

// Prevent path traversal; returns absolute safe path inside the project.
export function safePath(projectId, relPath) {
  const clean = normalize(String(relPath ?? '')).replace(/^([/\\])+/, '');
  if (components(clean).includes('..')) throw pathRefusal('invalid path');
  if (isReservedPath(clean)) throw pathRefusal('invalid path: a path component may not be .git, .latexmkrc, latexmkrc, or .texfleet');
  if (isOptionLikePath(clean)) throw pathRefusal('invalid path: a path component may not start with "-"');
  const base = filesDir(projectId);
  const abs = join(base, clean);
  assertNoSymlink(base, abs);
  return abs;
}

// Every real file the project has on disk, before any display filtering. This is
// "the bytes that exist"; listFiles() below is the view a human should SEE, and
// the two are not interchangeable. Anything that decides what may be DESTROYED
// belongs here: the git bridge used the display view to decide what the remote
// no longer needed, and so pushed a deletion of a figure it was merely hiding.
export function projectFiles(projectId) {
  const base = filesDir(projectId);
  const out = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      // Never report a name safePath will not address — see isUnaddressablePath.
      // This also keeps `.git` out of both views: the walk feeds the git bridge,
      // so anything it reports is a file the bridge may write into a real clone.
      if (isUnaddressablePath(name)) continue;
      const abs = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      // lstat, not stat: a symlink must never be reported as the file it points
      // at, and a symlinked DIRECTORY must never be descended into — statSync
      // did both, which is how a repo's `ln -s /etc/passwd` became readable
      // project content.
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs, r);
      else if (st.isFile() && !isBuildArtifact(r)) out.push({ path: r, size: st.size, text: isTextPath(r), mtime: st.mtimeMs });
    }
  };
  if (existsSync(base)) walk(base, '');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function listFiles(projectId) {
  const out = projectFiles(projectId);
  // hide compiled output PDFs (a .pdf whose same-base .tex exists is a build product)
  const texBases = new Set(out.filter((f) => f.path.endsWith('.tex')).map((f) => f.path.slice(0, -4)));
  return out.filter((f) => !(f.path.endsWith('.pdf') && texBases.has(f.path.slice(0, -4))));
}

export function readFileContent(projectId, relPath) {
  return readFileSync(safePath(projectId, relPath));
}

// projects.updated_at drives the project-switcher ordering (auth.js
// memberProjects): most-recently-touched project first, instead of the
// import-time created_at a 115-project Overleaf migration collapses to.
// This is the single choke point for content mutation (writeFileContent and
// deleteFile below), so a browser edit, an agent write, an import, a git pull
// and a restore all land here without any of those call sites knowing about it.
//
// Two constraints shape this: store.js is synchronous and must never let the
// database slow down or fail a write, so the UPDATE is fire-and-forget (a
// dropped touch costs nothing but a slightly stale sort position, never a
// failed write). And an import calls writeFileContent once per file — hundreds
// of times in one synchronous loop — so this coalesces to at most one UPDATE
// per project per window rather than one per file: a project already pending
// is not scheduled again, and the whole synchronous loop's calls land inside
// the same pending window and settle into a single query when it fires.
const TOUCH_DEBOUNCE_MS = 500;
const pendingTouch = new Map();
function touchProject(projectId) {
  if (pendingTouch.has(projectId)) return;
  const timer = setTimeout(() => {
    pendingTouch.delete(projectId);
    q.run("UPDATE projects SET updated_at=datetime('now') WHERE id=?", projectId)
      .catch((err) => console.error('[store] updated_at touch failed for', projectId, err.message));
  }, TOUCH_DEBOUNCE_MS);
  timer.unref?.(); // a pending touch must never keep the process alive on its own
  pendingTouch.set(projectId, timer);
}

// Cancels a debounced touch without writing anything. An import calls
// writeFileContent once per file — hundreds of times in one synchronous
// loop — which schedules exactly the touch above; importer.js then wants to
// set updated_at ITSELF at the end of the import (a decoded Overleaf date, or
// NULL for a zip/plain git import — see createProjectFromEntries there).
// Overwriting updated_at right there is not enough on its own: the still-pending timer
// fires up to TOUCH_DEBOUNCE_MS later and silently clobbers that value back
// to "now", which is indistinguishable from a project a human actually
// edited. Exported so importer.js (and the Overleaf import route in api.js,
// which sets updated_at again after importer.js returns) can cancel it first.
export function cancelPendingTouch(projectId) {
  const timer = pendingTouch.get(projectId);
  if (timer) { clearTimeout(timer); pendingTouch.delete(projectId); }
}

export function writeFileContent(projectId, relPath, buf) {
  const abs = safePath(projectId, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, buf);
  bytesCache.delete(projectId);
  touchProject(projectId);
}

// What a project path actually is on disk: 'file', 'dir', or null for nothing
// there. It lives here rather than in the route because this module owns the
// files dir, and because BOTH delete surfaces need the same answer — the REST
// route and MCP's delete_file run the identical snapshot/delete/dropDoc/audit
// sequence, so a check in one of them is a difference between the two.
//
// deleteFile's rmSync carries `force: true`, which swallows ENOENT and does not
// recurse. Without this the two failures are silent in opposite directions: a
// missing path answers 200 having written a full-project snapshot and an audit
// row for a file that never went, and a DIRECTORY throws EISDIR out of the
// route with node's message attached, which names the absolute server path.
export function pathKind(projectId, relPath) {
  let st;
  try { st = statSync(safePath(projectId, relPath)); }
  catch { return null; }
  return st.isDirectory() ? 'dir' : 'file';
}

export function deleteFile(projectId, relPath) {
  rmSync(safePath(projectId, relPath), { force: true });
  bytesCache.delete(projectId);
  touchProject(projectId);
}

// The path as this module resolves it, relative to the files dir, with '/'
// separators. Two spellings of one file (`./a.tex`, `a.tex`) compare equal
// only after this, which is what a rename needs to answer "is this the root
// file?" and "are these the same name?".
export function canonicalPath(projectId, relPath) {
  return relative(filesDir(projectId), safePath(projectId, relPath)).split(sep).join('/');
}

// Move one file's BYTES to a new path, creating the parent directories. Only
// the disk half of a rename: the caller (rename.js) owns the checks, the
// snapshot, the Y.Doc eviction and the rows that name the path. rename(2) is
// atomic within a filesystem and the whole files dir is one, so there is no
// moment at which the content exists at neither name.
export function renameFile(projectId, fromPath, toPath) {
  const from = safePath(projectId, fromPath);
  const to = safePath(projectId, toPath);
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
  bytesCache.delete(projectId);
  touchProject(projectId);
}

// What a project's source tree weighs, DERIVED on demand rather than counted.
//
// An incremental total is the obvious design and it is wrong twice over: it
// cannot be initialised for the projects that already exist, and it drifts to
// zero on the paths that rmSync a whole project directory (an import rollback,
// a project delete). A number that disagrees with the disk is worse than no
// number, because the refusal it produces cannot be argued with.
//
// Memoised, and invalidated by the only two functions that change what is on
// disk — setTextContent reaches disk through flushDoc -> writeFileContent, so
// it needs no hook of its own.
const bytesCache = new Map();
// The project size ceiling, in ONE place. It was written inline in api.js's
// PUT /file handler and nowhere else, while CLAUDE.md claimed it was "enforced
// grow-only at the two surfaces that accept new content (`PUT /file`, agent
// `write_file`)" — measured, the agent surface had no check at all, and a
// 50 KB agent write landed on a project whose 60 KB ceiling was already
// half spent. One definition, the same rule this codebase applies to
// redactSecrets, originAllowed and isTextPath.
//
// Three things here are load-bearing and were nearly lost in the lifting:
//   - `path` is a parameter, not a convenience. The check subtracts the size of
//     the file being REPLACED; without that term, saving a one-byte edit to a
//     large file in an over-budget project would be refused.
//   - `after <= current` is what makes it GROW-ONLY: a write that shrinks an
//     over-budget project is always allowed, or the project would be
//     uneditable from inside the app — which is how you would fix it.
//   - `incoming` is UTF-8 BYTES. A JavaScript string's .length is UTF-16 code
//     units, so passing one would under-count every non-ASCII character and
//     over-count nothing — a silent hole in exactly the documents this serves.
export function projectOverBudget(projectId, path, incoming, ceiling) {
  return writesOverBudget(projectId, [{ path, bytes: incoming }], ceiling);
}

// The same rule for several files landing together — a git pull — judged on
// where the WHOLE batch leaves the project. Checking each file on its own would
// let a pull of a hundred files each under the remaining headroom walk past the
// ceiling a file at a time. `what` names the batch in the refusal.
export function writesOverBudget(projectId, writes, ceiling, what = 'this write') {
  if (!ceiling || ceiling <= 0) return null;
  const current = projectBytes(projectId);
  let after = current;
  for (const { path, bytes } of writes) {
    let existing = 0;
    try { existing = statSync(safePath(projectId, path)).size; } catch { /* a new file */ }
    after += bytes - existing;
  }
  if (after <= ceiling || after <= current) return null;
  return `this project holds ${current} bytes and ${what} would take it to ${after}, over the ${ceiling}-byte limit (TEXFLEET_PROJECT_MAX_BYTES). Delete something first — a write that does not grow the project is always allowed.`;
}

export function projectBytes(projectId) {
  const hit = bytesCache.get(projectId);
  if (hit !== undefined) return hit;
  let total = 0;
  for (const f of projectFiles(projectId)) total += f.size ?? 0;
  bytesCache.set(projectId, total);
  return total;
}
