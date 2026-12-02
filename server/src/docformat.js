// Which toolchain a project's root document goes through, and where the
// generated intermediate lives.
//
// The format is derived from the root file's EXTENSION and is deliberately
// NEVER STORED. A column would be a second source of truth, and this schema
// has no migration framework to keep it honest: renaming a root from .tex to
// .md would leave the stored value lying, and the compiler would hand the
// wrong file to the wrong program. Deriving it means the two can never
// disagree.
//
// Every path returned here is PROJECT-relative with '/' separators, because
// that is what the API, the UI, the audit log and every agent tool address.
// The compiler runs latexmk with a working directory of its own and builds its
// argv from these values plus BUILD_DIRNAME; it is the one place that needs
// both coordinate systems, so it is the one place that converts.
import { isOptionLikePath } from './store.js';

// The single reserved directory a compile may write into.
//
// '.texfleet' is in store.js's RESERVED_COMPONENTS, which is what makes this
// design safe rather than merely tidy: safePath refuses any path running
// through it, so nothing can create, read, edit, comment on, snapshot, push,
// pull or import a file inside it, and no Y.Doc can exist for one. That is
// what lets the compiler overwrite its contents freely — there is provably no
// user content to destroy — and it is why the generated .tex can never collide
// with a real project file. The rejected alternative (a hidden-by-regex
// filename beside the .md) was reproduced as silent, unrecoverable data loss;
// see §4.1 of the design doc.
export const BUILD_DIRNAME = '.texfleet';

const MARKDOWN_RE = /\.md$/i;
const LATEX_RE = /\.tex$/i;
const TYPST_RE = /\.typ$/i;
// The three compilable root extensions as one alternation — see rootBaseName.
const ROOT_EXT_RE = /\.(md|tex|typ)$/i;

const str = (v) => String(v ?? '');

export function isMarkdownRoot(rootFile) {
  return MARKDOWN_RE.test(str(rootFile));
}

export function isTypstRoot(rootFile) {
  return TYPST_RE.test(str(rootFile));
}

// Anything not recognisably Markdown or Typst is treated as LaTeX, so an
// unexpected root_file degrades into today's behaviour rather than into a
// pandoc (or typst) invocation on a file that program was never meant to see.
export function docFormat(project) {
  const rf = project?.root_file;
  if (isMarkdownRoot(rf)) return 'markdown';
  if (isTypstRoot(rf)) return 'typst';
  return 'latex';
}

// The two questions callers were actually asking when they asked "is this
// markdown?", now separated — because with a third format the answers stop
// agreeing, and every site that tests the format NAME has to be re-read to
// work out which of these it meant.
//
//   hasGeneratedSource — a compile produces an intermediate the author did not
//     write, so errors name that file, `GET /build/source` has something to
//     serve, and the SOURCE zone offers a toggle. True for Markdown alone:
//     LaTeX and Typst both compile the file you are looking at.
//
//   hasSourceMap — the build emits a PDF<->source mapping, so `locate in PDF`,
//     click-to-source and the `locate_in_pdf` tool can answer. True for LaTeX
//     and Markdown (SyncTeX, via latexmk either way) and false for Typst,
//     which has no SyncTeX equivalent at all.
//
// Written as positive lists rather than as `!== 'markdown'`: the negation is
// what silently granted a capability to every format added afterwards.
export function hasGeneratedSource(project) {
  return docFormat(project) === 'markdown';
}

export function hasSourceMap(project) {
  const f = docFormat(project);
  return f === 'latex' || f === 'markdown';
}

// What a human (PATCH /api/projects/:id) or an import may choose as a root.
//
// .rmd and .qmd are deliberately absent. They stay editable, readable,
// searchable and agent-visible — they are simply not COMPILABLE, because
// knitting them means executing the project's R, and "Nothing ever executes
// project code" is the invariant that keeps a write-scoped agent from having
// an interpreter. The caller is expected to say so in its refusal message.
export function isSelectableRoot(rootFile) {
  const rf = str(rootFile);
  if (!LATEX_RE.test(rf) && !MARKDOWN_RE.test(rf) && !TYPST_RE.test(rf)) return false;
  if (rf.startsWith('/')) return false;
  if (rootNameRefusal(rf)) return false;
  // A leading '-' on any component is argument injection into latexmk; see
  // isOptionLikePath in store.js. Re-checked here so this predicate's own
  // contract holds regardless of what a future caller does first.
  return !isOptionLikePath(rf);
}

// The characters a root file's path may contain: letters, digits and combining
// marks in any script, the space, `.`, `_`, `-`, `+`, and `/` between
// directories. An ALLOW-list, and a short one, because the name reaches a SHELL.
// latexmk expands its engine command line (`-pdflatex=… %O %S`) through
// /bin/sh with the root substituted for %S inside double quotes, and inside
// double quotes a backtick still runs a command: a root named
// a`touch PWNED`.tex created PWNED on its first compile — sandboxed, code in
// the namespace with /work writable; unsandboxed, code as the server user.
// latexmk's own filter refuses `$` and `\` and strips balanced double quotes,
// which is why the backtick was the live vector, and why a deny-list of "the
// characters we know about" is the wrong shape: the next one is whichever the
// list forgot. The root is NOT the only name latexmk turns into a command:
// \bibliography names, \@input lines in the .aux and file names in the log
// all came from the document and reached a shell or a two-argument Perl open
// from an ordinary main.tex. Those sinks are closed in the compiler
// (LATEXMK_HARDENING in compile/compiler.js, #OSC5), which also stops the root
// itself reaching /bin/sh; this rule stays as defence in depth, and because
// the root is the one name the SERVER hands over and can refuse up front.
//
// It applies to every format, Typst included, which spawns without a shell:
// one rule for "may this be a root" keeps the predicate, its refusal sentence
// and the UI's root menu from disagreeing per format. A FILE may still carry
// any name safePath accepts — the rule is about what gets compiled.
const ROOT_NAME_RE = /^[\p{L}\p{N}\p{M} ._+/-]+$/u;
// …and no space at either end of a folder or file name, nor just before the
// extension. Not a shell hazard: LATEXMK_HARDENING refuses any name that
// starts or ends with ASCII whitespace (a leading space is how a shell word or a
// two-argument open is shifted), and latexmk checks the root's own name and its
// base on every run — so ' lead.tex' and 'x .tex' passed this rule, were offered
// in the root menu and accepted by PATCH, and then failed every compile with
// "refused the file name … a shell or a Perl open would act on a character in
// it", about characters the name does not contain (#ORB5). The two rules must
// agree, and this one is the side that can say so up front. They agree only
// because the hardening's tests are ASCII: a Unicode \s on latexmk's byte
// strings refused 'voilà.tex' (à ends in byte 0xA0), which this rule rightly
// accepts as letters (#ORB7) — fix the hardening, never refuse the letter.
const ROOT_NAME_EDGE_RE = /(^|\/) | (\/|$)| \.(md|tex|typ)$/i;

// The one refusal sentence, so PATCH, rename, the compile-time re-check and
// any future caller say the same thing about the same rule.
export const ROOT_NAME_RULE = 'a root file\'s path may contain only letters, digits, spaces and . _ - + (and / between folders), with no space at the start or end of a name or just before its extension, because compiling builds command lines from it — rename the file, then choose it';

// null when the name passes, else the sentence above.
export function rootNameRefusal(rootFile) {
  const rf = str(rootFile);
  return ROOT_NAME_RE.test(rf) && !ROOT_NAME_EDGE_RE.test(rf) ? null : ROOT_NAME_RULE;
}

export function rootDir(project) {
  const rf = str(project?.root_file);
  const i = rf.lastIndexOf('/');
  return i === -1 ? '' : rf.slice(0, i);
}

export function rootBaseName(project) {
  const rf = str(project?.root_file);
  const base = rf.slice(rf.lastIndexOf('/') + 1);
  // ONE extension, not each in turn. Chaining `.replace(MD).replace(TEX).replace(TYP)`
  // strips twice on a name that ends in two of them: `a.typ.tex` lost `.tex` and
  // then `.typ` and came back as `a`, so latexmk (which takes its jobname from
  // the real filename) wrote `.texfleet/a.typ.pdf` while the server looked for
  // `.texfleet/a.pdf` — a compile reported as failed with an empty log, over a
  // perfectly good PDF sitting on disk. A single alternation anchored at the end
  // can only ever match the last suffix.
  return base.replace(ROOT_EXT_RE, '');
}

// The build directory sits BESIDE the root file, not at the project root, so
// that latexmk's working directory (the root file's own directory, matching
// what -cd does for LaTeX) can address it as a plain relative path.
export function buildDir(project) {
  const d = rootDir(project);
  return d ? `${d}/${BUILD_DIRNAME}` : BUILD_DIRNAME;
}

// The file actually handed to the typesetter. For LaTeX and for Typst that is
// the root itself; for Markdown it is the .tex pandoc generates.
export function compiledRoot(project) {
  if (!hasGeneratedSource(project)) return str(project?.root_file);
  return `${buildDir(project)}/${rootBaseName(project)}.tex`;
}

// Where the build's outputs land, without the extension: callers append '.log'
// and '.pdf'. This replaces the root_file.replace(/\.tex$/, '') that
// compiler.js and synctex.js each derived independently — a .md root made both
// of them look for 'paper.md.log' and 'paper.md.pdf'.
//
// BOTH formats now write into the reserved build directory, which is what
// confines a LaTeX compile's writes. `-no-shell-escape` stops TeX RUNNING
// programs and says nothing about TeX WRITING files: with latexmk's bare `-cd`
// the working directory WAS the author's source tree, so
// `\immediate\openout\w=analysis/run.R` overwrote a sibling source, exited 0
// and produced a PDF — no audit row, no proposal routing, no CRDT, nothing.
// Under `-outdir` that same document fails outright ("Fatal error occurred, no
// output PDF file produced") and the source survives, because TeX will only
// open an output stream inside the output directory. `.texfleet` is in
// store.js's RESERVED_COMPONENTS, so whatever a build writes there is provably
// not user content.
//
// The distinction this function now carries: compiledRoot() is what latexmk is
// HANDED (the author's .tex, or the generated one), outputBase() is where its
// products LAND. For Markdown the two already shared a directory; for LaTeX
// they no longer do, and every consumer must take the one it actually means.
export function outputBase(project) {
  return `${buildDir(project)}/${rootBaseName(project)}`;
}
