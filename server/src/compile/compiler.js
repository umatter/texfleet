// Compile service: runs latexmk in the project's files dir with limits.
// Prototype note: sandboxing here is env-stripping + timeout + -no-shell-escape;
// production uses locked-down containers per the spec.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, copyFileSync, mkdirSync, statSync, lstatSync, readdirSync, rmSync, renameSync,
  openSync, fstatSync, readSync, closeSync, constants as fsc } from 'node:fs';
import { opendir, lstat, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { nanoid } from 'nanoid';
import { availableParallelism } from 'node:os';
import { q, audit } from '../db.js';
import { filesDir, outDir, projectFiles, listFiles, safePath, canonicalPath, ensureBuildDir, isRealDirChain } from '../store.js';
import { flushProject } from '../ydocs.js';
import { takeSnapshot } from '../history.js';
import { BUILD_DIRNAME, docFormat, rootDir, rootBaseName, outputBase, compiledRoot, buildDir, rootNameRefusal } from '../docformat.js';
import { parseLatexLog } from './latexlog.js';
import { parsePandocLog } from './pandoclog.js';
import { parseTypstLog } from './typstlog.js';
import { typstArgs, typstBin, typstExtraRo } from './typst.js';
import { sandboxed, sandboxRefusal, rlimitHint, silentFailureHint } from './sandbox.js';
import { collectCapped } from './childio.js';
import { frontMatterPathRefusal } from '../frontmatter.js';
import { opQuota, PAGE_RENDER_QUOTA } from '../importquota.js';

// H1: what the project's SOURCES looked like, so a build that rewrites them is
// not silent. `-no-shell-escape` stops TeX RUNNING programs and says nothing
// about TeX WRITING files, and the LaTeX branch runs latexmk with bare `-cd`,
// i.e. in the project directory with no output directory — so
// `\immediate\openout` lands directly on the author's sources. Measured under
// the shipped bwrap profile: a document can overwrite `analysis/run.R`,
// `refs.bib` and its own root, exit 0 and produce a PDF. The mount namespace
// confines the write to the project (correct — /work is bound read-write), but
// within the project nothing constrained it, and the writes went through none
// of store.js: no audit row, no proposal routing, no CRDT, and no snapshot
// AFTER the change to revert to.
//
// This does not PREVENT the write — `-outdir` is the structural fix and moves
// every build output with it (outputBase/compiledRoot, the .log/.pdf reads,
// synctex.js, listFiles' PDF-hiding rule). It restores the two invariants that
// were actually broken: the change is attributed, and it is revertible.
//
// mtime+size, not a content hash: projectFiles() already lstats every entry, so
// this costs nothing extra, and TeX cannot rewrite a file without moving its
// mtime. projectFiles is also the right enumerator here — it is the bytes on
// disk, not listFiles' display view.
function sourceFingerprints(projectId) {
  const m = new Map();
  try {
    for (const f of projectFiles(projectId)) m.set(f.path, `${f.size}:${f.mtime}`);
  } catch { /* a project we cannot walk is reported as unchanged, not as a throw */ }
  return m;
}

// `ignore` is this build's own output. `.pdf` is deliberately NOT in
// store.js's BUILD_EXT — a standalone/TikZ figure committed as a PDF is real
// content — so projectFiles() reports `main.pdf` like any other file, and
// without this every ordinary compile would report writing a source, fire the
// audit row and take a second snapshot. The .aux/.log/.synctex.gz siblings need
// no exclusion: isBuildArtifact already keeps them out of projectFiles.
function changedSources(before, after, ignore = null) {
  const out = [];
  for (const [path, fp] of after) {
    if (path === ignore) continue;
    const was = before.get(path);
    if (was === undefined) out.push(`+${path}`);
    else if (was !== fp) out.push(path);
  }
  for (const path of before.keys()) if (path !== ignore && !after.has(path)) out.push(`-${path}`);
  return out.sort();
}

// M9: identity of the PDF before the run, so a leftover from an EARLIER build
// is not reported as this build's output.
function pdfStamp(p) {
  try { const st = statSync(p); return `${st.size}:${st.mtimeMs}`; } catch { return null; }
}

const COMPILE_TIMEOUT_MS = 90_000;

// How long after the compile child is reaped we still wait for 'close'.
// 'close' is the event that means every inherited stdio stream has ended, and
// a grandchild can hold those open indefinitely — so it is the right event to
// resolve on and the wrong one to DEPEND on. Generous on purpose: on a healthy
// build 'close' follows 'exit' within a millisecond or two, so this only ever
// runs when something is already wrong, and resolving early is how output gets
// truncated.
const EXIT_GRACE_MS = 2_000;

// What a toolchain may say before we stop listening. latexlog.js only ever needs
// the error lines, and a build that has produced two megabytes of diagnostics is
// not going to become clearer at three. Measured: a document flooding the
// terminal writes ~22 MB of stdout and a ~22 MB .log inside the 90-second
// timeout, all of it previously accumulated in this process (twice over, since
// the log is read into a UTF-16 JS string) with nothing capping how many
// compiles do it at once. See childio.js for what was and was not reachable.
const OUTPUT_LIMIT = 2 * 1024 * 1024;

// Rasterising one page is not a build: it should answer in seconds or not at all,
// and it says nothing on success.
const RASTER_TIMEOUT_MS = 20_000;
const RASTER_OUTPUT_LIMIT = 256 * 1024;

// The head of a file the BUILD wrote, at most `limit` bytes of it. Every such
// file is read into a JS string in the process that serves every editor, and
// TeX will happily write gigabytes into any file in its output directory. Read
// the HEAD — a fatal error is near the top — rather than refusing to read at
// all, so a merely large file is still diagnosable. The length is taken from
// the open descriptor, which is opened without following a symlink (and
// without blocking on a FIFO) and must be a regular file, so the check and the
// bytes are the same file. Unreadable reads as empty.
function readHead(path, limit) {
  let fd;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return { text: '', size: 0, truncated: false };
    const want = Math.min(st.size, limit);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, got);
      if (!n) break;
      got += n;
    }
    return { text: buf.subarray(0, got).toString('utf8'), size: st.size, truncated: st.size > limit };
  } catch {
    return { text: '', size: 0, truncated: false };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to do */ }
  }
}

// The .log gets the output ceiling, and says when it was cut.
function readLogCapped(path) {
  const { text, size, truncated } = readHead(path, OUTPUT_LIMIT);
  return truncated ? `${text}\n[TexFleet: the log is ${size} bytes; the first ${OUTPUT_LIMIT} were read.]\n` : text;
}

// The .blg is read for at most five messages, and bibtex writes its errors as
// it meets them, so a quarter of a megabyte is far more than a real one holds.
// It was read WHOLE (#ORB1): the document can write `.texfleet/<base>.blg`
// itself — `\openout` is allowed in the output directory — and forge the two
// conditions that make it be read (a non-zero latexmk exit over a clean .log,
// and a `.blg` pointer in stdout), so a 380 MB file was read into a string,
// stalling every editor for seconds, and one past V8's string limit failed the
// compile with a 500. Cut at the last whole line, so a line the cap split is
// not parsed as a shorter, different one.
const BLG_LIMIT = 256 * 1024;
function readBlgHead(path) {
  const { text, truncated } = readHead(path, BLG_LIMIT);
  return truncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
}

// What the toolchain said when the LaTeX log did not say anything. Only reached
// when the run failed AND the log parsed clean, so this never competes with a
// real TeX error — it is the answer to "it failed and showed me nothing".
// Deliberately a small, named set rather than "the tail of stdout": latexmk is
// chatty, and a screenful of rule-tracing dressed as errors is its own lie.
const TOOLCHAIN_FAIL = [
  /^(?:Biber|BibTeX|biber|bibtex)\b.*?(?:error|Error).*$/,     // the bibliography stage
  /^!\s.*$/,                                                   // a TeX error that reached stdout
  /^Latexmk:\s*(?:Errors?|Failure|.*failed).*$/,
  /^.*\bfatal error\b.*$/i,
];
// bibtex reports into `<base>.blg`, not into stdout and not into the .log — so
// the best latexmk can say is `Bibtex errors: See file 'main.blg'`, and that
// file lives inside `.texfleet/`, which store.js makes unaddressable: the
// pointer is a dead end for the one person who needs it. The .blg itself names
// the author's OWN file and line ("Illegal end of database file---line 1 of
// file refs.bib"), which is what should have been shown all along.
const BIBTEX_AT = /^(.*?)---line (\d+) of file (.+?)\s*$/;
const BIBTEX_PLAIN = /^(I couldn't open (?:database|style) file .+|Sorry---you've exceeded .+)$/;
export function bibtexFailures(blg, hasFile = () => false) {
  const out = [];
  for (const raw of String(blg ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('Warning--') || line.length > 400) continue;
    let m;
    if ((m = BIBTEX_AT.exec(line))) {
      // Only claim a file:line the project can actually open. bibtex names the
      // path relative to its own working directory, and an entry pointing at
      // something the FILES rail has no row for is a jump that goes nowhere.
      // `hasFile` answers with the project path to show (a string), or a plain
      // yes meaning "as written", or no.
      const at = hasFile(m[3]);
      const file = typeof at === 'string' ? at : (at ? m[3] : null);
      out.push({ message: line, file, line: file ? Number(m[2]) : null });
    } else if (BIBTEX_PLAIN.test(line)) {
      out.push({ message: line, file: null, line: null });
    }
    if (out.length >= 5) break;
  }
  return out;
}

export function toolchainFailures(out) {
  const seen = new Set();
  for (const raw of String(out ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length > 400) continue;
    if (TOOLCHAIN_FAIL.some((re) => re.test(line))) seen.add(line);
    if (seen.size >= 8) break;    // enough to diagnose; not a transcript
  }
  return [...seen];
}
// Stop a build and everything it forked.
//
// `child.kill()` signals latexmk alone, and latexmk forks pdflatex, which
// inherits stdout/stderr — and node's 'close' does not fire until every stdio
// stream ends. Measured here against real latexmk on the UNSANDBOXED path (the
// only one that can reach this: under bwrap --die-with-parent and the PID
// namespace already do it): SIGKILL to the child gave 'exit' at 3.0 s and no
// 'close' at all 15 s later, with pdflatex still spinning on the pipe. The
// promise below therefore never settled, so the per-project chain in `running`
// and the global semaphore slot were held for the life of the process.
//
// The child is spawned `detached`, which makes it a process-group leader, so
// the negative pid addresses the whole tree. Resolution still happens on
// 'close', so a normal run's output is collected in full — measured
// byte-identical with and without `detached`, sandboxed and not.
//
// The cost of detaching, in full. The build no longer shares the server's
// process group, so a terminal Ctrl-C no longer kills it along with the
// foreground group: the drain then waits on inFlightCompiles() for a compile
// that is still running, the TEXFLEET_SHUTDOWN_MS deadline fires, and the
// process takes the hard process.exit — which is the path that skips the
// SECOND flushAllDocs() and closeDb(). That is a dev-terminal shape only:
// Docker and systemd both signal the whole cgroup — note deploy/texfleet.service
// sets no KillMode, so that is systemd's DEFAULT of control-group and not
// something a reader will find in the shipped unit — and under bwrap
// --die-with-parent covers it regardless of any of that. A
// hard kill of the server can still leave an unsandboxed build running until
// it finishes on its own.
//
// NEVER call this once the child has been REAPED. node guards child.kill()
// against a recycled pid and returns false; process.kill(-pid) has no such
// guard and would signal whatever group has that pid now, under the server's
// own uid — and the exit-to-close gap is precisely the multi-second window
// this whole fix exists for. The call sites check first.
function killTree(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone, or never grouped */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

const running = new Map(); // projectId -> Promise (serialize per project)

// Whatever compiles are in flight, for the shutdown path. A compile holds a
// latexmk child and finishes by UPDATEing its row, so closing the database
// underneath one turns a successful build into a lost result.
export function inFlightCompiles() {
  return Promise.allSettled([...running.values()]);
}

// Per-principal compile quota: a sliding window over the last QUOTA_WINDOW_MS.
// It lives here rather than on the REST route so that REST, MCP and the
// assistant draw on ONE budget — a 90 s latexmk is the most expensive thing a
// caller can ask this process for, and nothing else stops a member from
// pinning the CPU by asking in a loop. 60 per 10 minutes is far above any
// human's rate and above an assistant run's, which compiles a handful of times.
const QUOTA = Number(process.env.TEXFLEET_COMPILE_QUOTA ?? 60);
const QUOTA_WINDOW_MS = 10 * 60 * 1000;
const recent = new Map(); // principal -> [timestamps]

function overQuota(principal, now = Date.now()) {
  const ts = (recent.get(principal) ?? []).filter((t) => now - t < QUOTA_WINDOW_MS);
  if (ts.length >= QUOTA) { recent.set(principal, ts); return true; }
  ts.push(now);
  recent.set(principal, ts);
  return false;
}

// `identity` is WHO is being metered; `principal` is what gets written to the
// audit log. They are deliberately different strings. principal is a display
// name the caller chooses — `user:${req.user.name}` or `agent:${token.name}` —
// which is neither unique nor validated, so keying the quota on it meant two
// users who picked the same display name shared one budget and could exhaust
// each other's, an agent multiplied its own budget by minting N tokens (each
// name being a fresh bucket), and the embedded assistant metered every user on
// the instance through the single constant `agent:assistant`. Callers pass a
// stable id; the default keeps the old behaviour for any caller that has none.
export async function compileProject(project, principal, { draft = false, identity = null } = {}) {
  if (overQuota(identity ?? principal)) {
    // the same shape every caller already handles for "root file not found"
    const parsed = parseLatexLog(`! TexFleet: compile quota reached (${QUOTA} per 10 minutes for ${principal}) — try again shortly`);
    return { id: null, status: 'rate_limited', durationMs: 0, pdf: false, log: parsed };
  }
  // The row is INSERTed HERE, at enqueue, not when the build starts. Measured
  // before this: a compile fired one second behind another had no row, no id and
  // no queue position for five seconds, and then recorded duration_ms 251 for a
  // 5.3 s wait the user actually experienced. A concurrency ceiling without this
  // would have made an already-invisible wait longer.
  const id = nanoid(10);
  const enqueuedAt = Date.now();
  await q.run('INSERT INTO compiles (id, project_id, principal, status, engine) VALUES (?, ?, ?, ?, ?)',
    id, project.id, principal, 'queued', project.engine);
  const prev = running.get(project.id) ?? Promise.resolve();
  const job = prev.catch(() => {})
    .then(() => withCompileSlot(() => runCompile(project, principal, { draft, id, enqueuedAt })))
    .catch(async (err) => {
      // The row exists from here on, and every ORDINARY exit from runCompile
      // UPDATEs it. A throw before the first one — takeSnapshot, flushProject
      // or the mkdirSync — left it 'running' forever, so lastCompile reported
      // "compiling…" to the panel until a restart's abandoned-row sweep. The
      // semaphore slot is released in makeSemaphore's finally, so unlike the
      // kill path above nothing leaks; only the row lies.
      //
      // finished_at IS NULL so this can never overwrite a row a later stage
      // already completed. The message is deliberately generic: err carries
      // server-side paths, and this text is shown to project members.
      const parsed = parseLatexLog('! TexFleet: the compile could not start — see the server log.');
      try {
        await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, log_json=? WHERE id=? AND finished_at IS NULL',
          'failed', 0, JSON.stringify(parsed), id);
      } catch { /* the database is what just failed; the throw below still reports it */ }
      throw err;
    });
  running.set(project.id, job);
  // Drop the entry once it settles. Without this the map kept one resolved
  // promise per project the process had EVER compiled, for its whole lifetime —
  // small, but unbounded, and it also made inFlightCompiles() drain a pile of
  // already-settled promises at every shutdown instead of the handful actually
  // in flight.
  //
  // Two details, both borrowed from proposals.js's withLock, which solves the
  // same problem for its own map. The identity check is required: a compile of
  // the same project that arrives before this one settles replaces the entry,
  // and deleting then would cut the chain the next job is serializing against.
  // And the cleanup hangs off a branch that swallows both outcomes, because
  // `job` REJECTS when runCompile threw — attaching a bare .then here would
  // make that rejection unhandled a second time, in a place with no caller.
  const settled = job.then(() => {}, () => {});
  settled.then(() => { if (running.get(project.id) === job) running.delete(project.id); });
  return job;
}

// A GLOBAL ceiling, which `running` is not: that map is keyed by project, so N
// projects compile in parallel with nothing bounding N. The per-principal quota
// does not help — it bounds a RATE, and overQuota() pushes a timestamp at
// request time and never removes one at completion, so it is structurally blind
// to overlap.
//
// Measured, and this is the honest justification: eight simultaneous compiles
// left /healthz almost untouched (p50 2.4 -> 2.9 ms), so this is NOT about the
// event loop. It is about the other two numbers — a bystander's ordinary compile
// went from 3.08 s to 5.38 s at nine-way concurrency, and ONE user inside the
// shipped default quota held about 40 latexmk and 80-93 bwrap processes at once.
const COMPILE_CONCURRENCY = Math.max(2, Number(process.env.TEXFLEET_COMPILE_CONCURRENCY
  ?? Math.floor((availableParallelism?.() ?? 4) / 3)));
// The slot is HANDED OVER, never released into a window. The obvious shape —
// increment on release and let the woken waiter decrement — races: a fresh
// caller arriving between the increment and the waiter's microtask sees a free
// slot and takes it, the waiter then decrements past zero, both run, and a later
// caller waits for a release that never comes. Measured before this rewrite:
// with a ceiling of one, three concurrent compiles left one hung forever.
export function makeSemaphore(width) {
  let inUse = 0;
  const waiters = [];
  return async function withSlot(fn) {
    if (inUse < width) inUse += 1;
    else await new Promise((resolve) => waiters.push(resolve));   // woken already owning the slot
    try { return await fn(); }
    finally {
      const next = waiters.shift();
      if (next) next();          // pass it on: inUse is unchanged, so nothing can steal it
      else inUse -= 1;
    }
  };
}
const withCompileSlot = makeSemaphore(COMPILE_CONCURRENCY);

// Per-compile PDFs kept per project. Every produced compile writes BOTH
// out/<compileId>.pdf and out/latest.pdf, and nothing was ever removed except
// by the project-delete route — so the out dir grew by one PDF per compile,
// forever, at up to TEXFLEET_COMPILE_QUOTA (60) per principal per 10 minutes.
// That is TEXFLEET_SNAPSHOT_KEEP's problem on disk instead of in the database,
// and this is the same knob in the same shape: 0 disables pruning.
//
// The number can be small because nothing in this server, the UI or MCP ever
// OPENS an <id>.pdf: latestPdfPath / GET /pdf / pdfPageImage all read
// latest.pdf, and pdf_path is only ever written and echoed back in a compile
// row. The per-compile copies are kept at all so that a recent compile's own
// output is still there to be served if one of them ever becomes readable.
const PDF_KEEP = Number(process.env.TEXFLEET_COMPILE_PDF_KEEP ?? 50);

// Drop the oldest per-compile PDFs, and NULL the pdf_path of every row whose
// file went with it. The column is what GET /api/compiles/:cid hands a client,
// so leaving it naming a deleted file would be a compile row lying about its
// own output — the one thing the finding's fix must not introduce.
// latest.pdf is never a candidate: it is the copy that is actually served.
async function prunePdfs(projectId) {
  if (!(PDF_KEEP > 0)) return;
  const dir = outDir(projectId);
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  const pdfs = [];
  for (const f of entries) {
    if (f === 'latest.pdf' || !f.endsWith('.pdf')) continue;
    try { pdfs.push({ f, m: statSync(join(dir, f)).mtimeMs }); } catch { /* raced with another prune */ }
  }
  if (pdfs.length <= PDF_KEEP) return;
  pdfs.sort((a, b) => b.m - a.m);
  for (const { f } of pdfs.slice(PDF_KEEP)) {
    rmSync(join(dir, f), { force: true });
    // project_id as well as id: the filename comes off the disk, and a row is
    // only this project's to rewrite.
    await q.run('UPDATE compiles SET pdf_path=NULL WHERE id=? AND project_id=?', f.slice(0, -4), projectId);
  }
}

// The build directory's ceiling. `.texfleet` is the one place a compile may
// write (-outdir for LaTeX and Markdown, the single writable bind for Typst),
// and nothing bounded it: TEXFLEET_COMPILE_FSIZE_MB caps each FILE, but a
// document may `\immediate\openout` as many as it likes, the directory was never
// cleaned, and projectBytes() never sees it (the component is reserved, so
// projectFiles skips it) — so TEXFLEET_PROJECT_MAX_BYTES did not apply either.
// One member or compile-scoped agent could fill the volume that also holds the
// database and every other project.
//
// Enforced three ways, because each alone leaves a gap:
//   - during the run, a watchdog samples the directory every BUILD_POLL_MS and
//     stops the build once it passes the ceiling (the overshoot is what a build
//     can write in one interval, still capped per file);
//   - after the run, the same measure decides; an over-ceiling build is failed,
//     its PDF is not published, and the directory is CLEARED — it is reserved,
//     so there is nothing in it to lose but warm latexmk state;
//   - before the run, a directory already over (left by an older server) is
//     cleared, and every other `.texfleet` in the project — beside a previous
//     root — is removed, so a project holds at most one build directory and the
//     ceiling bounds what it keeps on disk between compiles.
// A file count rides along with the bytes: a hundred thousand empty files cost
// inodes and every later walk, and no real build writes more than a few hundred.
// 0 (or less) disables the ceiling; the sweep of stale build directories stays.
const BUILD_MAX_MB = Number(process.env.TEXFLEET_COMPILE_BUILD_MAX_MB ?? 1024);
const BUILD_MAX_BYTES = BUILD_MAX_MB * 1024 * 1024;
const BUILD_MAX_ENTRIES = 10_000;
const BUILD_POLL_MS = 1_000;

// How much the build directory holds, stopping as soon as either ceiling is
// passed. Async on purpose: it runs every second for every compile in flight,
// and a synchronous walk of a directory a document has just filled with files
// would stall the event loop that serves every editor. Never follows a symlink
// (a Dirent for one is neither a file nor a directory), and a directory that
// vanishes mid-walk is simply not counted.
export async function buildUsage(dir, { maxBytes = BUILD_MAX_BYTES, maxEntries = BUILD_MAX_ENTRIES } = {}) {
  let bytes = 0;
  let entries = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let handle;
    try { handle = await opendir(d); } catch { continue; }
    try {
      // for-await closes the handle on every exit from the loop, early returns included
      for await (const e of handle) {
        entries += 1;
        if (entries > maxEntries) return { bytes, entries, over: 'files' };
        const p = join(d, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) {
          try { bytes += (await lstat(p)).size; } catch { /* removed under us */ }
          if (bytes > maxBytes) return { bytes, entries, over: 'bytes' };
        }
      }
    } catch { /* the directory went away mid-read */ }
  }
  return { bytes, entries, over: null };
}

const buildBudgetOn = () => BUILD_MAX_MB > 0;

async function clearBuildDir(abs) {
  // rm never follows a symlink inside the tree; the directory itself was
  // checked to be a real one by ensureBuildDir before the build ran.
  await rm(abs, { recursive: true, force: true });
  mkdirSync(abs, { recursive: true });
}

function overBudgetMessage(over) {
  const what = over === 'files' ? `more than ${BUILD_MAX_ENTRIES} files` : `more than ${BUILD_MAX_MB} MB`;
  return `The build wrote ${what} into its build directory and was stopped (TEXFLEET_COMPILE_BUILD_MAX_MB). The directory has been cleared, so the next compile starts from scratch; a document that writes files in a loop does this.`;
}

// Every `.texfleet` in the project other than the current root's. A project
// whose root moved from a/main.tex to b/main.tex kept a/.texfleet forever, so
// a per-directory ceiling bounded nothing: point the root at a fresh folder,
// compile, repeat. The directories are reserved (safePath refuses any path
// through one; imports, the bridge and snapshots skip them), so none can hold
// user content. Symlinks are never descended, and `.git` is not walked.
//
// The live directory is recognised by where it IS (join normalises), never by
// comparing spellings: a root stored as './main.tex' made `keepRel`
// './.texfleet' while the walk said '.texfleet', and the directory the build
// was about to use was deleted as stale on every compile (#ORB4). PATCH now
// stores the canonical path and runCompile canonicalises too; this is the
// backstop that does not depend on either.
export function staleBuildDirs(base, keepRel) {
  const keep = join(base, keepRel);
  const out = [];
  const walk = (abs) => {
    let ents;
    try { ents = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const p = join(abs, e.name);
      if (e.name === BUILD_DIRNAME) { if (p !== keep) out.push(p); continue; }
      walk(p);
    }
  };
  walk(base);
  return out;
}

// Folders inside the build directory, one component at a time, never through
// anything but a real directory: a missing component is created, a real
// directory is entered, and anything else (a symlink, a file) ends that path
// without touching it. Paths with an empty, `.` or `..` component are skipped.
export function makeDirsUnder(base, rels) {
  for (const rel of rels) {
    const parts = String(rel ?? '').split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) continue;
    let cur = base;
    for (const part of parts) {
      cur = join(cur, part);
      let st = null;
      try { st = lstatSync(cur); } catch { /* missing: created below */ }
      if (st && !st.isSymbolicLink() && st.isDirectory()) continue;
      if (st) break;
      try { mkdirSync(cur); } catch { break; }
    }
  }
}

// \include{chapters/intro} makes TeX write `chapters/intro.aux` into the output
// directory, and TeX cannot create a folder. latexmk does it for us only when
// the log says `! I can't write on file`, and -file-line-error — which
// latexlog.js depends on — turns that `! ` into `./main.tex:3:`, so every
// project that \includes a file in a folder failed with an emergency stop
// (#ORB6; measured with latexmk 4.83, the same with the hardening off). So the
// folders are made first: every folder under the root's own directory (where
// TeX runs, for LaTeX and Markdown alike) that holds a .tex file, which is all
// \include can name. Bounded, because each is an entry the build directory's
// ceiling counts.
const INCLUDE_DIRS_MAX = 1000;
function includeDirs(project, sourcePaths) {
  const rd = rootDir(project);
  const prefix = rd ? `${rd}/` : '';
  const dirs = new Set();
  for (const p of sourcePaths) {
    if (!/\.tex$/i.test(p) || !p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    const i = rel.lastIndexOf('/');
    if (i > 0) dirs.add(rel.slice(0, i));
    if (dirs.size >= INCLUDE_DIRS_MAX) break;
  }
  return [...dirs];
}

const PANDOC_TIMEOUT_MS = 30_000;

// The generated .tex's path as pandoc and latexmk each see it from INSIDE the
// sandbox's own chdir (rootDir(project), not the project root). Three call
// sites need this to agree — pandoc's -o argument, latexmk's root-file
// argument, and recognising (to rebase) latexmk's own attribution of that file
// in its log — so it is one function rather than three inline template
// literals that would otherwise have to be kept in lockstep by hand.
function localGeneratedPath(project) {
  return `${BUILD_DIRNAME}/${rootBaseName(project)}.tex`;
}

// Stage 1 of a Markdown compile: pandoc converts the root .md into a .tex that
// stage 2 compiles exactly as it compiles a hand-written one.
//
// Two flags here are load-bearing, and both close holes that were measured
// rather than imagined:
//
//   --data-dir=/nonexistent  is the pandoc equivalent of latexmk's -norc, and
//     it must be ABSOLUTE. sandbox.js sets HOME=/work, so pandoc's user data
//     directory resolves to /work/.local/share/pandoc — INSIDE the project. A
//     project-supplied .local/share/pandoc/templates/default.latex silently
//     replaces the entire generated preamble, and a \verbatiminput{/etc/passwd}
//     in one typesets a host file into the PDF: the \input{/etc/hostname}
//     precedent, reborn on a new tool, and invisible to anyone reviewing the
//     Markdown diff. A RELATIVE value re-opens it, because the working
//     directory IS the project.
//
//   -f markdown  explicitly, never gfm or commonmark_x: those escape raw
//     LaTeX, which destroys \label/\ref cross-references, and both drop
//     citations and table captions.
//
// And two flags are forbidden forever. NEVER pass --defaults/-d, --filter or
// --lua-filter, and never derive any pandoc flag from project content. pandoc
// resolves a BARE NAME for those three against the working directory — the
// project — so any one of them is arbitrary code execution as the server user,
// with --data-dir already pinned. If a filter is ever needed (pandoc-crossref
// is the obvious request) it must be an absolute, server-owned path outside
// the project. --data-dir alone does NOT make filters safe; a reader who stops
// at the paragraph above will conclude that it does.
//
// --citeproc resolves [@key] against the front matter's `bibliography:`. Note
// it bypasses latexmk's bibtex/biber pass entirely, so a .md root cannot use
// \bibliography{}.
async function runPandoc(project, filesRoot) {
  const dir = rootDir(project);
  const localDir = dir ? join(filesRoot, dir) : filesRoot;
  const localOut = localGeneratedPath(project);
  mkdirSync(join(localDir, BUILD_DIRNAME), { recursive: true });
  // Clearing the intermediate first is what makes a stage-1 failure impossible
  // to miss. latexmk cannot tell that pandoc failed: left in place, the
  // PREVIOUS run's .tex rebuilds cleanly and exits 0, so a broken document
  // serves the old PDF as a fresh success. Measured — the PDF still read
  // "Version ONE" after the source said "Version TWO". Only this one file is
  // removed: the rest of the directory is latexmk's incremental state, and
  // .texfleet is reserved, so nothing here can be user content.
  rmSync(join(localDir, localOut), { force: true });

  // Checked against the file on disk, which the sync barrier in runCompile has
  // already flushed — the same bytes pandoc is about to read.
  let source = '';
  try { source = readFileSync(join(localDir, basename(project.root_file)), 'utf8'); } catch { /* stage 1 will report it */ }
  const refusal = frontMatterPathRefusal(source);
  if (refusal) return { code: 1, out: refusal };

  const args = [
    '-f', 'markdown',
    '-s',
    '--citeproc',
    '--data-dir=/nonexistent',
    './' + basename(project.root_file),
    '-o', './' + localOut,
  ];
  const run = sandboxed({
    cmd: 'pandoc', args, cwd: filesRoot, chdirRel: dir,
    env: { PATH: process.env.PATH, HOME: filesRoot, SOURCE_DATE_EPOCH: '1700000000' },
  });
  return new Promise((resolve) => {
    const child = spawn(run.cmd, run.args, { cwd: run.cwd, env: run.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const io = collectCapped(child, { limit: OUTPUT_LIMIT });
    const killer = setTimeout(() => child.kill('SIGKILL'), PANDOC_TIMEOUT_MS);
    child.on('close', (code) => { clearTimeout(killer); resolve({ code, out: io.finish().text }); });
    child.on('error', (err) => { clearTimeout(killer); resolve({ code: -1, out: String(err) }); });
  });
}

// Perl handed to latexmk with -e, after -norc, so that no file name taken from
// the DOCUMENT reaches /bin/sh or a two-argument Perl open. latexmk (4.83 was
// measured) builds names from what the build writes — \bibdata and \@input
// lines in the .aux, "No file X.bbl." and "Writing index file X.idx" lines in
// the log, which \typeout can forge — and hands them to three kinds of sink:
//   kpsewhich        `open $fh, "kpsewhich \"NAME\"|"`, a shell pipe;
//   Run / Run_subst  system() on one string with the name in double quotes, so
//                    bibtex, biber and makeindex all run through a shell, where
//                    a backtick or $( ) still substitutes;
//   parse_aux1, parse_bcf, incomplete_bcf
//                    `open($fh, $name)`, where a trailing | runs the name.
// kpsewhich, the .aux open, bibtex and makeindex were each made to run a
// command from an ordinary main.tex with this argv (#OSC5); biber and the two
// .bcf readers sit on the same sinks and are covered by the same wrappers.
// The root's name is the one name the server chooses; these it does not.
// The fix replaces the sinks, not the names: kpsewhich becomes a list-form
// pipe with the names after `--`; Run runs a list-form system() over latexmk's
// own parse_quotes (its 'internal'/'start'/'NONE' forms go to the original);
// and a name holding a character a shell or a two-argument open would act on —
// control characters, " ` $ \ | < > & ; or a leading space or dash — is
// refused with one line on stderr before Run_subst or any of the three
// readers sees it, which also keeps a " in a name from splitting the argv.
// The layers are not redundant: list-form Run alone still lets a " in a name
// shift arguments, and the name check alone would leave kpsewhich a shell.
// It is written against latexmk's INTERNAL sub names, so it fails closed: a
// latexmk without one of them dies on the -e (the build fails, naming the
// sub) instead of silently defining a wrapper nobody calls.
// The whitespace tests are ASCII-only (/a): latexmk handles names as bytes,
// and a Unicode \s matched 0x85 and 0xA0 (NEL, NBSP), which END the UTF-8 of
// ordinary letters — à is C3 A0, Р is D0 A0, ą is C4 85 — so 'voilà.tex' and
// \bibliography{refs-voilà} were refused on every compile (#ORB7). The shell's
// IFS and a two-argument open trim only ASCII whitespace, so nothing is lost.
// Exported for #ORB7, which runs it against the host's latexmk.
// The perl avoids backticks and `${` so it can live in a String.raw template.
export const LATEXMK_HARDENING = String.raw`no warnings q(redefine);
for (qw(kpsewhich Run Run_subst parse_quotes parse_aux1 parse_bcf incomplete_bcf)) { die qq(TexFleet: this latexmk has no sub $_, so the file-name hardening cannot be applied; refusing to build\n) unless defined &{qq(main::$_)} }
my $ok = sub { my $f = shift; !defined($f) || $f eq q() || ($f !~ /[\x00-\x1f\x7f\x22\x24\x5c\x60|<>&;]/ && $f !~ /^[\s-]/a && $f !~ /\s\z/a) };
my $no = sub { warn qq(Latexmk: TexFleet refused the file name '$_[0]': a shell or a Perl open would act on a character in it\n) };
*main::kpsewhich = sub { my (@o, @n); for (@_) { if (/^-format=[\w ]+\z/ && !@n) { push @o, $_ } elsif ($ok->($_)) { push @n, $_ } else { $no->($_) } } return () unless @n; open(my $fh, q(-|), q(kpsewhich), @o, q(--), @n) or return (); my @f = <$fh>; close $fh; s/\r?\n\z// for @f; return @f };
my $run = \&main::Run;
*main::Run = sub { my $c = $_[0]; return $run->(@_) if $c =~ /^\s*(start|nostart|internal|NONE)\b/; my @a = parse_quotes($c); return (0, 1) unless @a; return (0, system { $a[0] } @a) };
my $rs = \&main::Run_subst;
*main::Run_subst = sub { my (undef, undef, undef, $s, $d, $b) = @_; for my $v ($s || ($Psource ? $$Psource : $texfile_name), $d || ($Pdest ? $$Pdest : ($view_file || q())), $b || ($Pbase ? $$Pbase : $root_filename), $texfile_name, $root_filename) { unless ($ok->($v)) { $no->($v); return 256 } } goto &$rs };
for my $n (qw(parse_aux1 parse_bcf incomplete_bcf)) { my $o = \&{qq(main::$n)}; *{qq(main::$n)} = sub { unless ($ok->($_[0])) { $no->($_[0]); if ($n eq q(parse_bcf)) { my $st = $_[1]; $$st = 0 } return 0 } goto &$o } }
`;

async function runCompile(project, principal, { draft, id, enqueuedAt }) {
  // every compile path (REST, MCP, assistant) gets the pre-compile snapshot the spec promises
  await takeSnapshot(project.id, principal, 'pre-compile');
  flushProject(project.id); // sync barrier: CRDT -> disk
  // The row already exists (compileProject INSERTed it as 'queued'); this is
  // where it becomes a build, and where the wait it just served is recorded.
  await q.run('UPDATE compiles SET status=?, queue_wait_ms=? WHERE id=?',
    'running', Math.max(0, Date.now() - enqueuedAt), id);
  audit(principal, project.id, 'compile', id);

  const cwd = filesDir(project.id);
  // A build that never starts, with the reason as its one log line.
  const refuse = async (message) => {
    const parsed = parseLatexLog(`! TexFleet: ${message}`);
    await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, pdf_path=?, log_json=? WHERE id=?', 'failed', 0, null, JSON.stringify(parsed), id);
    return { id, status: 'failed', durationMs: 0, pdf: false, log: parsed };
  };
  // The root's NAME, re-judged here, right before it reaches an argv. PATCH,
  // rename and import all refuse a name a shell would act on (docformat.js),
  // but a row written before that rule existed still holds one, and a Markdown
  // root's name becomes the generated .tex's, which is what latexmk then hands
  // to /bin/sh. This is the backstop that does not depend on how the row got
  // there — the same reason the root goes in as './<path>' below.
  const nameRefusal = rootNameRefusal(project.root_file);
  if (nameRefusal) return refuse(`this root file cannot be compiled: ${nameRefusal}.`);
  // safePath's refusals, too: a root reached through a symlinked directory is a
  // HOST file — latexmk would compile it, and the build directory would be
  // created beside it, outside the project. Nothing in the API can make one,
  // which is why it is checked here rather than assumed.
  try { safePath(project.id, project.root_file); } catch (err) {
    return refuse(`this root file cannot be compiled: ${String(err.message ?? err).replace(/^invalid path:?\s*/, '') || 'invalid path'}.`);
  }
  // Every path below is derived from root_file by string, so it is compiled by
  // its canonical spelling: a row stored as './main.tex' before PATCH
  // canonicalised made buildDir() './.texfleet', which the stale-directory
  // walk did not recognise as the live one (#ORB4).
  project = { ...project, root_file: canonicalPath(project.id, project.root_file) };
  // without this the run fails with an opaque "no pdf produced" instead of naming the cause
  if (!existsSync(join(cwd, project.root_file))) {
    const parsed = parseLatexLog(`! TeXFleet: root file not found: ${project.root_file}`);
    await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, pdf_path=?, log_json=? WHERE id=?', 'failed', 0, null, JSON.stringify(parsed), id);
    return { id, status: 'failed', durationMs: 0, pdf: false, log: parsed };
  }
  // Both formats write into it now, and only the Markdown path used to create
  // it (as a side effect of pandoc's -o). latexmk creates a missing -outdir
  // itself, but the .log and .pdf reads below address it directly, so make the
  // directory's existence this function's business rather than latexmk's — and
  // make it a REAL directory: every read below happens in this process, outside
  // bwrap, and a symlinked `.texfleet` turned them into reads (and, for
  // Markdown, a deletion) of whatever host directory it named. ensureBuildDir
  // replaces a symlink with a fresh directory without following it.
  const buildRel = buildDir(project);
  const buildAbs = join(cwd, buildRel);
  const dirRefusal = ensureBuildDir(cwd, buildRel);
  if (dirRefusal) return refuse(`the build directory cannot be prepared: ${dirRefusal}.`);
  for (const stale of staleBuildDirs(cwd, buildRel)) await rm(stale, { recursive: true, force: true });
  if (buildBudgetOn() && (await buildUsage(buildAbs)).over) await clearBuildDir(buildAbs);
  const sourcesBefore = sourceFingerprints(project.id);
  const pdfBefore = pdfStamp(join(cwd, `${outputBase(project)}.pdf`));

  const fmt = docFormat(project);
  const md = fmt === 'markdown';
  const typ = fmt === 'typst';
  if (!typ) makeDirsUnder(buildAbs, includeDirs(project, sourcesBefore.keys()));

  // Derived BEFORE the sandbox check, because the check depends on it: Markdown
  // and Typst roots refuse wherever the sandbox is not actually in use, while a
  // LaTeX one keeps the loopback degradation. See sandbox.js.
  const refusal = sandboxRefusal({ format: fmt });
  if (refusal) {
    const parsed = parseLatexLog(`! TexFleet: ${refusal}`);
    await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, pdf_path=?, log_json=? WHERE id=?', 'failed', 0, null, JSON.stringify(parsed), id);
    return { id, status: 'failed', durationMs: 0, pdf: false, log: parsed };
  }

  const t0 = Date.now();

  // Stage 1, for a Markdown root only. It runs AFTER takeSnapshot and
  // flushProject above — the sync barrier must have landed the author's
  // keystrokes on disk before pandoc reads the file.
  let pandocWarnings = [];
  if (md) {
    const stage1 = await runPandoc(project, cwd);
    if (stage1.code !== 0) {
      // Abort before latexmk. Also drop the previous run's PDF: without this
      // the copy below would serve a stale document for a failed compile.
      rmSync(join(cwd, `${outputBase(project)}.pdf`), { force: true });
      const parsed = parsePandocLog(stage1.out, project.root_file);
      const durationMs = Date.now() - t0;
      await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, pdf_path=?, log_json=? WHERE id=?', 'failed', durationMs, null, JSON.stringify(parsed), id);
      return { id, status: 'failed', durationMs, pdf: false, log: parsed };
    }
    // Stage 1 succeeded, but pandoc warns on stderr and still exits 0 — an
    // unresolved [@key] degrades to a literal "(key?)" in the PDF. Carry those
    // into the final log or they are invisible.
    pandocWarnings = parsePandocLog(stage1.out, project.root_file, { failed: false }).entries;
  }

  const args = [
    // FIRST, as latexmk requires. Project directories now legitimately hold
    // build files (Makefile, R, Python), and latexmk reads ./latexmkrc,
    // ./.latexmkrc and $HOME/.latexmkrc as PERL — with HOME pointed at the
    // project below, any of those would be arbitrary code execution on every
    // compile, authorable by a merely write-scoped agent.
    '-norc',
    // Second, before latexmk reads anything the build wrote: see
    // LATEXMK_HARDENING. The root-name rule (rootNameRefusal) is defence in
    // depth beside it, not a substitute — every other name comes from the
    // document.
    '-e', LATEXMK_HARDENING,
    '-pdf',
    `-pdflatex=${project.engine} -interaction=nonstopmode -file-line-error -synctex=1 -no-shell-escape %O %S`,
    '-f',
    // LaTeX: -cd chdirs into the root file's dir, so outputs land next to it
    // and relative \input paths resolve the way authors expect.
    // Markdown: the sandbox already chdirs there (the generated .tex is in a
    // subdirectory of it), so -cd would chdir a second time into .texfleet and
    // break every relative figure path. -outdir keeps the whole build inside
    // the reserved directory while TeX still runs beside the author's sources.
    // -cd chdirs into the root file's directory so relative \input paths resolve
    // the way authors expect; -outdir then keeps every product of the build
    // inside the reserved directory beside it. The Markdown branch needs no -cd
    // (the sandbox already chdirs there) but the same -outdir.
    ...(md ? [`-outdir=${BUILD_DIRNAME}`] : ['-cd', `-outdir=${BUILD_DIRNAME}`]),
    ...(draft ? ['-e', '$max_repeat=1'] : []),
    // './'-prefixed, and it must stay that way. latexmk's option regexes are
    // anchored at ^-, so a root file named `-pdflatex=<shell command> #.tex`
    // would otherwise be parsed as an OPTION, override the engine set above and
    // run through /bin/sh — arbitrary code as the server user, and unsandboxed
    // wherever bwrap is absent. store.js refuses to create such a filename and
    // both writers of root_file re-validate; this is the argv-level backstop, so
    // no single one of the three has to be perfect.
    md ? './' + localGeneratedPath(project) : './' + project.root_file,
  ];

  // paths inside the sandbox are /work-relative; the same relative root_file
  // and -cd work in both, since cwd IS the project dir either way.
  //
  // Typst is a different program with a different contract, so it is built
  // separately rather than bent into the latexmk argv above: one pass, no rc
  // file, no engine, no -outdir (the output path is an argument), and — the
  // part that earns its own branch — the project bound READ-ONLY. Typst's
  // language has no file-writing primitive at all, so the only thing a compile
  // can write is the output it was handed; making that structural is strictly
  // stronger than the -outdir confinement LaTeX needs, and it is the one format
  // that can have it. The build directory is the single writable exception.
  const run = typ
    ? sandboxed({
      cmd: typstBin()?.path ?? 'typst',
      args: typstArgs(project),
      cwd,
      readOnlyProject: true,
      writableRel: [buildDir(project)],
      extraRo: typstExtraRo(),
      env: { PATH: process.env.PATH, HOME: cwd, SOURCE_DATE_EPOCH: '1700000000' },
    })
    : sandboxed({
      cmd: 'latexmk', args, cwd, chdirRel: md ? rootDir(project) : '',
      env: { PATH: process.env.PATH, HOME: cwd, SOURCE_DATE_EPOCH: '1700000000' },
    });
  const result = await new Promise((resolve) => {
    const child = spawn(run.cmd, run.args, {
      cwd: run.cwd,
      env: run.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // its own process group, so killTree can reach what latexmk forked
      detached: true,
    });
    let overflowed = false;
    let timedOut = false;
    let overBudget = null;
    let reaped = false;
    let settled = false;
    let killer = null;
    let grace = null;
    let watchdog = null;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      clearTimeout(grace);
      clearInterval(watchdog);
      resolve({ ...r, overBudget });
    };
    // 'exit' means the pid has been reaped and may be recycled; after it the
    // group kill is not ours to send, because process.kill(-pid) has no guard
    // against a recycled pid the way node's child.kill() does.
    const stop = () => { if (!reaped) killTree(child); };
    // collectCapped kills the child itself on overflow, which is the same
    // insufficient kill as the timeout's — take the group down from here first.
    const io = collectCapped(child, { limit: OUTPUT_LIMIT, onOverflow: () => { overflowed = true; stop(); } });
    killer = setTimeout(() => { timedOut = true; stop(); }, COMPILE_TIMEOUT_MS);
    // The build directory's ceiling, while the build is still writing. One
    // sample at a time: a walk that outlasts the interval skips the next tick
    // rather than stacking walks over a directory being filled.
    if (buildBudgetOn()) {
      let sampling = false;
      watchdog = setInterval(async () => {
        if (sampling || settled) return;
        sampling = true;
        try {
          const u = await buildUsage(buildAbs);
          if (u.over && !settled) { overBudget = u.over; stop(); }
        } finally { sampling = false; }
      }, BUILD_POLL_MS);
    }
    // Settlement must not depend on a signal that may never be sent. Once the
    // child is reaped `stop()` is a no-op, so if a grandchild is still holding
    // the inherited pipes there is nothing left to make 'close' fire — the
    // promise would never settle and the wedge this whole change exists to fix
    // would be back, entered a different way. Measured with a grandchild that
    // outlives its parent: without this, no 'close' at 6 s and none coming.
    // So 'exit' arms a short grace, and if 'close' has not overtaken it the
    // run is finished from what was collected. It never fires on a healthy
    // build, where 'close' follows 'exit' within a millisecond or two.
    child.on('exit', (code, signal) => {
      reaped = true;
      grace = setTimeout(() => {
        // nothing is going to read these again, and leaving them open holds
        // an fd against a process we can no longer signal
        child.stdout?.destroy();
        child.stderr?.destroy();
        // `cutShort`, because anything that grandchild wrote after this instant
        // is not in what we collected — and io.finish()'s own `truncated` is
        // about the OUTPUT_LIMIT cap, so it reports false here. A short
        // transcript handed over as a complete one is the one thing this path
        // must not do quietly.
        done({ code, signal, ...io.finish(), timedOut, overflowed, cutShort: true });
      }, EXIT_GRACE_MS);
    });
    child.on('close', (code, signal) => done({ code, signal, ...io.finish(), timedOut, overflowed }));
    child.on('error', (err) => done({ code: -1, text: String(err), bytes: 0, truncated: false, timedOut, overflowed }));
  });

  const durationMs = Date.now() - t0;
  // One shared derivation (docformat.js) rather than a .tex suffix strip: for a
  // Markdown root the outputs are the GENERATED file's, inside .texfleet.
  const base = outputBase(project);
  const logPath = join(cwd, `${base}.log`);
  // Measured again now the build is over — a fast one can finish inside a
  // single watchdog interval and never be sampled at all.
  const overBudget = result.overBudget ?? (buildBudgetOn() ? (await buildUsage(buildAbs)).over : null);
  // And the directory re-checked before anything is read through it: it was a
  // real directory when the build started, and the reads below must not take
  // that on trust (see ensureBuildDir in store.js).
  const buildReal = isRealDirChain(cwd, buildRel);
  // The build outputs are addressed by raw join, not through safePath, so
  // assertNoSymlink never sees them — and these two reads happen in the SERVER
  // process, outside bwrap, where a symlink resolves against the real host root.
  // A `main.pdf` symlinked at a host file therefore had that file copied to
  // out/latest.pdf and served by GET /pdf; a symlinked `main.log` had its lines
  // parsed into the compile log. Nothing can currently plant a symlink in a
  // project, which is exactly why this must not be the one surface that assumes
  // so. A build output is always a regular file: anything else is not ours.
  const plainFile = (p) => { if (!buildReal) return false; try { return lstatSync(p).isFile(); } catch { return false; } };
  // Typst writes no log file — every diagnostic is on stderr, already captured
  // in result.out. Reading a `${base}.log` here would be worse than useless:
  // switching a project's root from paper.tex to paper.typ is supported and
  // leaves the LaTeX build's paper.log in place, so the typst compile would
  // report the previous toolchain's errors.
  const rawLog = typ ? result.text : (plainFile(logPath) ? readLogCapped(logPath) : result.text);
  const parsed = typ
    // typst reports paths relative to its working directory, which is the
    // project root, so a root at ms/paper.typ yields 'ms/paper.typ' already —
    // no rebase, unlike the Markdown branch below, where latexmk runs one
    // directory down.
    ? parseTypstLog(rawLog, { failed: result.code !== 0 })
    : parseLatexLog(rawLog);
  if (md) {
    // latexlog reports paths relative to latexmk's working directory, which for
    // a Markdown root is the root file's own directory — so a root at
    // ms/paper.md yields '.texfleet/paper.tex' where every API, tool and UI
    // addresses 'ms/.texfleet/paper.tex'. Only the generated file is rebased:
    // an error inside a user-owned .tex reached by a raw \input comes back
    // correct and must not be rewritten.
    const localGenerated = localGeneratedPath(project);
    const projectRelative = compiledRoot(project);
    for (const e of parsed.entries) if (e.file === localGenerated) e.file = projectRelative;
    if (pandocWarnings.length) {
      parsed.entries = [...pandocWarnings, ...parsed.entries];
      parsed.counts.warning += pandocWarnings.length;
    }
  }

  // A failed build whose log names no error is a LIE, and there were two ways to
  // produce one. A run killed at COMPILE_TIMEOUT_MS leaves a truncated .log with
  // no error in it, so the panel showed `failed` over an empty list and the tab
  // read CLEAN. And latexmk's own stdout — which is where biber and bibtex
  // report — is discarded whenever a .log exists, which is always: measured, a
  // refs.bib with one malformed entry gives latexmk exit 12 and
  // `Biber error: ... syntax error` on stdout while main.log carries nothing.
  // The author was told the build failed and shown no reason.
  //
  // These entries are synthesized rather than parsed: they did not come from the
  // LaTeX log and must not pretend to a file:line they do not have.
  //
  // The build-directory ceiling first, and for every format: Typst writes into
  // the same directory, and a build stopped by the watchdog otherwise reads as a
  // bare non-zero exit.
  if (overBudget) {
    parsed.entries.unshift({ severity: 'error', file: null, line: null, message: overBudgetMessage(overBudget), context: '' });
    parsed.counts.error += 1;
  }
  if (!typ) {
    if (result.overflowed) {
      parsed.entries.unshift({
        severity: 'error', file: null, line: null,
        message: `The build produced more than ${Math.round(OUTPUT_LIMIT / (1024 * 1024))} MB of output and was stopped. A document that writes to the log in a loop does this; so does a missing font asked for on every page.`,
        context: '',
      });
      parsed.counts.error += 1;
    }
    const limitHint = result.timedOut ? null : rlimitHint({ signal: result.signal, out: result.text });
    if (limitHint) {
      parsed.entries.unshift({ severity: 'error', file: null, line: null, message: limitHint, context: '' });
      parsed.counts.error += 1;
    }
    if (result.timedOut) {
      parsed.entries.unshift({
        severity: 'error', file: null, line: null,
        message: `The compile was stopped after ${Math.round(COMPILE_TIMEOUT_MS / 1000)} seconds. Anything below this line is from a build that did not finish.`,
        context: '',
      });
      parsed.counts.error += 1;
    } else if (result.code !== 0 && parsed.counts.error === 0) {
      const lines = toolchainFailures(result.text);
      // If the toolchain only pointed at the .blg, follow the pointer: bibtex's
      // own message names the author's file and line, and `See file 'main.blg'`
      // names a file they cannot open.
      //
      // The .blg is the document's to write, so neither its size nor the paths
      // in it are trusted. A path is resolved the way bibtex resolved it —
      // from the root's own directory, where it ran — and answered only with a
      // file the project's FILES list has. It used to be lstat'd as written,
      // in this process and unconfined, so `---line 1 of file ../../etc/passwd`
      // came back with a file:line exactly when that host file existed (#ORB1).
      const blgPath = join(cwd, `${base}.blg`);
      const rd = rootDir(project);
      let listed = null;
      const projectPathOf = (f) => {
        if (!f || f.startsWith('/') || f.includes('\\')) return null;
        let rel;
        try { rel = canonicalPath(project.id, rd ? `${rd}/${f}` : f); } catch { return null; }
        try { listed ??= new Set(listFiles(project.id).map((x) => x.path)); } catch { return null; }
        return listed.has(rel) ? rel : null;
      };
      const fromBlg = lines.some((l) => /\.blg\b/.test(l)) && plainFile(blgPath)
        ? bibtexFailures(readBlgHead(blgPath), projectPathOf)
        : [];
      for (const b of fromBlg) {
        parsed.entries.unshift({ severity: 'error', file: b.file, line: b.line, message: b.message, context: '' });
        parsed.counts.error += 1;
      }
      for (const m of lines) {
        if (fromBlg.length && /\.blg\b/.test(m)) continue;   // superseded by the real message
        parsed.entries.unshift({ severity: 'error', file: null, line: null, message: m, context: '' });
        parsed.counts.error += 1;
      }
      // Every source exhausted and still nothing: the .log parsed clean, the
      // .blg said nothing, the toolchain said nothing. An address-space kill
      // looks exactly like this — measured, it produces no output at all — so
      // say what happened and name the one setting that could explain it,
      // rather than showing `failed` over an empty list.
      if (!limitHint && parsed.counts.error === 0) {
        parsed.entries.unshift({ severity: 'error', file: null, line: null, message: silentFailureHint(result.code), context: '' });
        parsed.counts.error += 1;
      }
    }
  }

  // The grace path finished a run whose child had been reaped while something
  // it forked still held the pipes, so this transcript stops where the grace
  // did. Both formats get it: for LaTeX and Markdown the real log comes off
  // disk and only toolchainFailures/rlimitHint read this text, but for Typst
  // this text IS the log. A warning, not an error — the build's own outcome is
  // whatever it was, and only the record of it is short.
  if (result.cutShort) {
    parsed.entries.unshift({
      severity: 'warning', file: null, line: null,
      message: `Output was still arriving ${Math.round(EXIT_GRACE_MS / 1000)} seconds after the compiler itself exited, so this log may be incomplete. A process the build left running behind it does this.`,
      context: '',
    });
    parsed.counts.warning += 1;
  }

  const pdfSrc = join(cwd, `${base}.pdf`);
  // M9: a PDF sitting here is not proof THIS run made one. latexmk builds in
  // place, so an earlier build's output survives a failed run — and a member
  // can simply upload `main.pdf` through PUT /api/projects/:id/file, which
  // listFiles then hides (a .pdf with a .tex sibling reads as a build product).
  // Either way the old code saw a file, reported `success`, and served it.
  // Exit 0 with an unchanged PDF is the legitimate warm no-op ("All targets are
  // up-to-date"), so freshness alone cannot decide it either: a run counts as
  // having produced output when latexmk succeeded, or when the file actually
  // changed under it.
  const pdfFresh = pdfStamp(pdfSrc) !== pdfBefore;
  // `pdfFresh` alone is not enough for a run we KILLED: latexmk may have
  // rewritten the PDF before the cap was passed, so a stopped build would report
  // success on output nobody should trust.
  const produced = plainFile(pdfSrc) && (result.code === 0 || pdfFresh) && !result.overflowed && !result.timedOut && !overBudget;
  let pdfPath = null;
  if (produced) {
    mkdirSync(outDir(project.id), { recursive: true });
    pdfPath = join(outDir(project.id), `${id}.pdf`);
    copyFileSync(pdfSrc, pdfPath);
    // keep a stable "latest" pointer too — renamed into place, never written
    // in place: GET /pdf streams from an open descriptor, and an in-place copy
    // would rewrite the inode under a download in progress.
    const latestTmp = join(outDir(project.id), `latest.pdf.${id}.tmp`);
    try {
      copyFileSync(pdfSrc, latestTmp);
      renameSync(latestTmp, join(outDir(project.id), 'latest.pdf'));
    } finally { rmSync(latestTmp, { force: true }); }
    // page rasters are keyed on latest.pdf's mtime, so every one of them is now
    // stale; without this they accumulate one file per page per compile forever
    for (const f of readdirSync(outDir(project.id))) {
      if (/^page-.*\.png$/.test(f)) rmSync(join(outDir(project.id), f), { force: true });
    }
    await prunePdfs(project.id);
  }
  // Read everything it needed from the directory; now give the space back.
  if (overBudget && buildReal) await clearBuildDir(buildAbs);

  const status = pdfPath ? (parsed.counts.error > 0 ? 'success_with_errors' : 'success') : 'failed';

  // H1: did the BUILD rewrite the project's sources? Snapshot after, and say so
  // in the audit log and the result — otherwise the change is silent, and the
  // pre-compile snapshot above is a restore point nobody knows to use.
  const wrote = changedSources(sourcesBefore, sourceFingerprints(project.id), `${base}.pdf`);
  if (wrote.length) {
    const shown = wrote.slice(0, 20).join(', ') + (wrote.length > 20 ? ` (+${wrote.length - 20} more)` : '');
    audit(principal, project.id, 'compile_wrote_sources', shown);
    await takeSnapshot(project.id, principal, `post-compile (build wrote ${wrote.length} source file(s))`);
  }
  await q.run('UPDATE compiles SET status=?, finished_at=datetime(\'now\'), duration_ms=?, pdf_path=?, log_json=? WHERE id=?', status, durationMs, pdfPath, JSON.stringify(parsed), id);

  return { id, status, durationMs, pdf: !!pdfPath, log: parsed,
    ...(wrote.length ? { sources_changed: wrote } : {}) };
}

export function latestPdfPath(projectId) {
  const p = join(outDir(projectId), 'latest.pdf');
  return existsSync(p) ? p : null;
}

export async function getCompile(compileId) {
  const row = await q.get('SELECT * FROM compiles WHERE id=?', compileId);
  if (!row) return null;
  return { ...row, log: row.log_json ? JSON.parse(row.log_json) : null };
}

export async function lastCompile(projectId) {
  const row = await q.get('SELECT * FROM compiles WHERE project_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1', projectId);
  if (!row) return null;
  return { ...row, log: row.log_json ? JSON.parse(row.log_json) : null };
}

// Rasterize one PDF page to PNG via poppler's pdftoppm (for agents' eyes).
// Where a page's raster lives, if it has one. Shared by the render below and by
// renderPdfPage, so "is this already rendered?" and "render it" cannot disagree
// about the name.
function pageRaster(projectId, page) {
  const pdf = latestPdfPath(projectId);
  if (!pdf) return null;
  // key the raster on the pdf's mtime: the client's cache-buster would otherwise
  // re-shell out to pdftoppm on every request for an unchanged pdf
  const prefix = join(outDir(projectId), `page-${page}-${Math.round(statSync(pdf).mtimeMs)}`);
  // pdftoppm names output <prefix>-<page#>.png (zero-padded) — find it
  const cands = [`${prefix}-${page}.png`, `${prefix}-${String(page).padStart(2, '0')}.png`, `${prefix}-${String(page).padStart(3, '0')}.png`];
  return { pdf, prefix, cands, cached: cands.find((c) => existsSync(c)) ?? null };
}

// How many pages the latest PDF has, or null when poppler cannot say. Cached on
// the PDF's mtime like the rasters, so it costs one child per compiled PDF, not
// one per request. It exists to refuse a page past the end BEFORE pdftoppm is
// spawned: pageRaster only ever finds pages pdftoppm actually produced, so a
// page that does not exist was never cached and every request for it spawned
// a fresh child — the "caller walking page numbers" case the render budget is
// for, reachable without spending it.
const pageCounts = new Map(); // projectId -> { stamp, pages: Promise<number|null> }
export function pdfPageCount(projectId) {
  const pdf = latestPdfPath(projectId);
  if (!pdf) return Promise.resolve(null);
  const stamp = Math.round(statSync(pdf).mtimeMs);
  const hit = pageCounts.get(projectId);
  if (hit?.stamp === stamp) return hit.pages;
  // Sandboxed for pdftoppm's reason below: poppler is parsing bytes a member
  // controls. A failure is cached as null too, so a malformed PDF does not
  // re-spawn pdfinfo on every request; the render path then falls back to the
  // budget alone.
  const run = sandboxed({ cmd: 'pdfinfo', args: [basename(pdf)], cwd: outDir(projectId), env: { PATH: process.env.PATH } });
  const pages = new Promise((resolve) => {
    let child;
    try { child = spawn(run.cmd, run.args, { cwd: run.cwd, env: run.env }); }
    catch { resolve(null); return; }
    const io = collectCapped(child, { limit: RASTER_OUTPUT_LIMIT, tailBytes: 0, streams: 'stdout' });
    collectCapped(child, { limit: RASTER_OUTPUT_LIMIT, tailBytes: 0, streams: 'stderr' });
    const killer = setTimeout(() => child.kill('SIGKILL'), RASTER_TIMEOUT_MS);
    child.on('close', (c) => {
      clearTimeout(killer);
      const n = Number(/^Pages:\s+(\d+)/m.exec(io.finish().text)?.[1]);
      resolve(c === 0 && Number.isInteger(n) && n > 0 ? n : null);
    });
    child.on('error', () => { clearTimeout(killer); resolve(null); });
  });
  pageCounts.set(projectId, { stamp, pages });
  return pages;
}

// The one way a surface gets a page image: REST, MCP and the assistant all call
// this, so the checks below cannot drift apart again. `meterKey` is the bucket
// owner (`user:<id>` or `token:<id>`). Answers { path } or { status, error }.
//   - the page must be a positive integer: REST handed Number(param) straight
//     through, so 1.5 or 1e9 reached pdftoppm's argv and a raster file name;
//   - an already-rastered page is a file read and costs nothing;
//   - a page past the end is refused before the budget, naming the count;
//   - only then is a render charged, on the same bucket name REST always used.
export async function renderPdfPage(projectId, page, meterKey) {
  if (!Number.isInteger(page) || page < 1) {
    return { status: 400, error: 'page must be a whole number, 1 or more' };
  }
  const raster = pageRaster(projectId, page);
  if (!raster) return { status: 404, error: 'no pdf yet — compile first' };
  if (raster.cached) return { path: raster.cached };
  const pages = await pdfPageCount(projectId);
  if (pages !== null && page > pages) {
    return { status: 404, pages, error: `page ${page} is past the end — the PDF has ${pages} page${pages === 1 ? '' : 's'}` };
  }
  const budget = opQuota('pdfpage', meterKey, PAGE_RENDER_QUOTA);
  if (!budget.ok) return { status: 429, retry_after: budget.retry_after, error: 'page-render quota reached — try again shortly' };
  const path = await pdfPageImage(projectId, page);
  return path ? { path } : { status: 404, error: 'no pdf yet — compile first' };
}

export async function pdfPageImage(projectId, page = 1) {
  // Defence in depth for any future caller: renderPdfPage is the only one now.
  if (!Number.isInteger(page) || page < 1) return null;
  const raster = pageRaster(projectId, page);
  if (!raster) return null;
  const { pdf, prefix, cands, cached } = raster;
  if (cached) return cached;
  // Sandboxed like the compile itself. poppler parses bytes a member fully
  // controls — the PDF can be uploaded directly through PUT …/file — and it was
  // the one parser in the pipeline running on the host with no namespace around
  // it. Both arguments are basenames because sandboxed() chdirs to /work, which
  // is this project's out dir; nothing else is bound.
  const dir = outDir(projectId);
  const run = sandboxed({
    cmd: 'pdftoppm',
    args: ['-png', '-r', '110', '-f', String(page), '-l', String(page), basename(pdf), basename(prefix)],
    cwd: dir,
    env: { PATH: process.env.PATH },
  });
  await new Promise((resolve, reject) => {
    // stdio defaults to 'pipe', and NOTHING read those pipes. Measured: a child
    // writing 1 MB with no listener never emits 'close' — it blocks on a full
    // OS pipe buffer, so the promise never settles and the Fastify request hangs
    // permanently. poppler is chatty on a malformed PDF, and any member can put
    // one here through PUT …/file, so this was a request-hanging primitive.
    const child = spawn(run.cmd, run.args, { cwd: run.cwd, env: run.env });
    const io = collectCapped(child, { limit: RASTER_OUTPUT_LIMIT, tailBytes: 0 });
    const killer = setTimeout(() => child.kill('SIGKILL'), RASTER_TIMEOUT_MS);
    child.on('close', (c) => {
      clearTimeout(killer);
      if (c === 0) return resolve();
      reject(new Error(`pdftoppm failed: ${io.finish().text.trim().slice(0, 200) || `exit ${c}`}`));
    });
    child.on('error', (e) => { clearTimeout(killer); reject(e); });
  });
  return cands.find((c) => existsSync(c)) ?? null;
}
