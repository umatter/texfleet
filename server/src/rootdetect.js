// Picks which \documentclass file becomes a project's root_file (the file
// handed to latexmk) when nothing has chosen one explicitly — on import only.
// Extracted as a pure module, with no filesystem access of its own, so
// e2e-regressions.mjs can drive it directly with synthetic file sets, the way
// overleafParse.js and overleafRun.js are (see web/src/overleafParse.js).
//
// Why this exists: migrating 115 real Overleaf projects showed the old rule —
// prefer `main.tex`, else shallowest path, else shortest name — picks the
// wrong file whenever a project has a short-named supplement (`SI.tex`,
// `SM.tex`), a latexdiff artefact (`diff.tex`), or a stale copy
// (`main_old.tex`, `archive/main_2024.tex`). Short names are exactly what
// supplementary/superseded files tend to have, so "shortest name" as a
// tie-break was wrong more often than right for the target user (a
// supplement-heavy academic project). See the migration write-up for the
// full before/after table.
import { isOptionLikePath } from './store.js';
import { rootNameRefusal } from './docformat.js';

// The command and its opening brace only. The argument is found with indexOf
// and trimmed in JS: this was `/\\(?:input|include)\{\s*([^}]+?)\s*\}/g`,
// whose three quantifiers all match whitespace, so an opening brace followed
// by spaces and no closing one was CUBIC — `\input{` + 2,000 spaces took 2 s,
// and 16,000 did not finish in 200 s. Any account holder reaches it with one
// zip import holding two \documentclass files (pickRootFile then reads every
// .tex), synchronously, in the request handler.
const INCLUDE_OPEN = /\\(?:input|include)\{/g;

// The positive root signals for the two formats with no \documentclass, used
// by importer.js when a project has no .tex candidate. Here, beside the rest
// of root detection, so they can be driven directly with synthetic sources.
//
//   .md  — YAML front matter on the first line.
//   .typ — a document-level `#set document(` / `#set page(` / `#set text(` as
//          the first thing on a line.
export const MD_FRONT_MATTER = /^\ufeff?---\s*\r?\n/;
// The leading class is `\s` WITHOUT the line terminators, so it cannot cross a
// line. It was `/^\s*#set\s+(document|page|text)\s*\(/m`, and with the `m` flag
// every line start is a start position: on n blank lines and no `#set`, each
// one's `\s*` ran to the end of the blank run and backed off, which is
// quadratic — 4.1 s at 64 K newlines, 16.7 s at 128 K, on every .typ in an
// import (a .typ may be 10 MB). Which documents match is unchanged: a `#set`
// with only whitespace before it back to SOME line start is one with only
// whitespace before it back to the start of its OWN line.
export const TYP_DOC_SET = /^[^\S\n\r\u2028\u2029]*#set\s+(?:document|page|text)\s*\(/m;

// Extract raw \input{...} / \include{...} targets from one file's source.
// Exported so the "does this candidate pull other files in" signal and the
// "is this candidate pulled in by someone else" signal can both be tested
// directly against known source strings.
//
// Returns exactly what the expression above captured — a differential fuzz in
// e2e-regressions.mjs (#OSD3) holds the two together: the text up to the FIRST
// '}', trimmed; nothing for an empty argument; and, for an argument of only
// whitespace, its last character (the lazy group had to take one). Linear
// because a match resumes after its '}', and a missing '}' ends the search —
// no later command can have one either, which is what stops every unclosed
// command from walking to the end of the file.
export function extractIncludes(source) {
  const out = [];
  if (!source) return out;
  INCLUDE_OPEN.lastIndex = 0;
  let m;
  while ((m = INCLUDE_OPEN.exec(source))) {
    const from = INCLUDE_OPEN.lastIndex;
    const close = source.indexOf('}', from);
    if (close === -1) break;
    if (close === from) continue;
    const arg = source.slice(from, close);
    out.push(arg.trim() || arg[arg.length - 1]);
    INCLUDE_OPEN.lastIndex = close + 1;
  }
  return out;
}

function dirOf(path) {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

function basenameNoExt(path) {
  const base = path.split('/').pop() ?? path;
  // Both compilable root extensions. Leaving .md on would put a spurious 'md'
  // token into tokenize() below and mangle every name-based signal.
  return base.replace(/\.(tex|md|typ)$/i, '');
}

// Every distinct STRING FORM an \input/\include argument could resolve to,
// liberally. LaTeX resolves \input relative to whatever directory latex
// itself runs from — which, for a NESTED root_file, is that file's own
// directory (the compiler runs latexmk -cd) — and that root is exactly what
// this scan is trying to determine, so at scan time we cannot resolve
// \input targets exactly. Matching liberally (project-root-relative,
// includer-relative, and bare basename) means a false positive here only
// costs a candidate its non-exclusive "not included" bonus below; the
// name-penalty and own-include-count signals still decide, so being liberal
// is safe in a way that being liberal about isOptionLikePath is not.
function includeForms(rawTarget, includerDir) {
  const t = rawTarget.replace(/^["']|["']$/g, '').trim();
  const withExt = /\.[a-zA-Z0-9]+$/.test(t) ? t : `${t}.tex`;
  const forms = new Set([withExt, withExt.split('/').pop()]);
  if (includerDir) forms.add(`${includerDir}/${withExt}`);
  return forms;
}

// files: [{path, source}] for every .tex file in the project (source may be
// null if it could not be read — treated as "includes nothing").
function buildIncludedForms(files) {
  const forms = new Set();
  for (const f of files) {
    const dir = dirOf(f.path);
    for (const raw of extractIncludes(f.source)) {
      for (const form of includeForms(raw, dir)) forms.add(form);
    }
  }
  return forms;
}

function isIncludedElsewhere(path, includedForms) {
  return includedForms.has(path) || includedForms.has(path.split('/').pop());
}

// A name token exactly equal to one of these, OR starting with 'supp', marks
// a file as very unlikely to be a manuscript's root even though it is
// perfectly often a standalone \documentclass file in its own right — a
// supplement is typically its own compilable document, which is exactly why
// this is a SCORE PENALTY and not a hard exclusion: a project whose only
// \documentclass file is SI.tex must still get SI.tex.
//
// These apply to BOTH extensions, unchanged from the .tex-only original —
// the 115-project migration evidence was gathered on .tex projects, so
// widening this particular set's reach without evidence is exactly what the
// #M11 fence forbids.
const NAME_PENALTY_TOKENS = new Set(['si', 'sm', 'appendix', 'diff']);
const NAME_PENALTY_PREFIXES = ['supp']; // supplement, supplementary, supp_a, ...

// Repository-furniture names. These are a penalty for MARKDOWN ONLY: a
// README.md is never the manuscript, but a readme.tex/license.tex that
// actually carries \documentclass is plausibly a real compilable document —
// there is no migration evidence that it isn't — so gate these to .md paths
// rather than folding them into NAME_PENALTY_TOKENS above.
const MD_ONLY_NAME_PENALTY_TOKENS = new Set(['readme', 'contributing', 'changelog', 'license', 'licence']);

function tokenize(name) {
  return name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function hasNamePenalty(base, isMd) {
  const tokens = tokenize(base);
  if (tokens.some((t) => NAME_PENALTY_TOKENS.has(t) || NAME_PENALTY_PREFIXES.some((p) => t.startsWith(p)))) return true;
  return isMd && tokens.some((t) => MD_ONLY_NAME_PENALTY_TOKENS.has(t));
}

// Substrings (not tokens: "main_old" and "old-draft" both count) that mark a
// file OR a directory it sits in as archival/superseded rather than current.
const STALE_SUBSTRINGS = ['old', 'archive', 'deprecated', 'backup'];

function hasStaleSignal(nameOrDir) {
  const low = nameOrDir.toLowerCase();
  return STALE_SUBSTRINGS.some((s) => low.includes(s));
}

// Score weights. Relative magnitude is what matters, chosen so that:
//  - a top-level main.tex always wins outright (the strongest positive
//    signal, preserving the old hard-coded preference exactly);
//  - the name/stale penalty (the signal that actually fixes the observed
//    cases) outweighs a realistic difference in "pulls other files in"
//    counts, so `SI.tex` cannot out-include its way back to the top;
//  - "not included by anyone" is the strongest STRUCTURAL signal, but on its
//    own does not separate a paper from its own supplement, since a
//    supplement is normally standalone too — that separation comes from the
//    name penalty, by design (see the module comment).
const MAIN_TEX_TOP_LEVEL_BONUS = 1000;
const MAIN_BASENAME_BONUS = 40;
const NOT_INCLUDED_BONUS = 200;
const INCLUDE_WEIGHT = 4;
const INCLUDE_CAP = 10;
const NAME_PENALTY = -350;
const STALE_PENALTY = -350;

function scoreCandidate(path, files, includedForms) {
  const base = basenameNoExt(path);
  const isMd = path.toLowerCase().endsWith('.md');
  const dirs = path.split('/').slice(0, -1);
  let score = 0;

  // The strongest positive signal, preserving the old hard-coded main.tex
  // preference exactly and extending it to the two names a Markdown manuscript
  // conventionally uses, plus Typst's. 'index' is here and not in the .tex
  // branch because it is a Markdown convention, not a LaTeX one; `main.typ` is
  // what `typst init` produces, so it is the Typst equivalent of `main.tex`.
  const low = path.toLowerCase();
  if (low === 'main.tex' || low === 'main.md' || low === 'index.md' || low === 'main.typ') score += MAIN_TEX_TOP_LEVEL_BONUS;
  else if (base.toLowerCase() === 'main') score += MAIN_BASENAME_BONUS;

  if (!isIncludedElsewhere(path, includedForms)) score += NOT_INCLUDED_BONUS;

  const own = files.find((f) => f.path === path);
  const ownIncludes = own ? extractIncludes(own.source).length : 0;
  score += Math.min(ownIncludes, INCLUDE_CAP) * INCLUDE_WEIGHT;

  if (hasNamePenalty(base, isMd)) score += NAME_PENALTY;
  if (hasStaleSignal(base) || dirs.some(hasStaleSignal)) score += STALE_PENALTY;

  return score;
}

// Total, deterministic tie-break: shallower path, then shorter name, then a
// plain string compare. Paths within one project are unique strings, so the
// string compare always resolves whatever the first two steps do not — this
// function never returns 0, which is what "total order" requires. Relying on
// Array.sort's stability instead would make the final answer depend on the
// engine's sort algorithm and on candidate discovery order, neither of which
// should matter.
function compareTiebreak(a, b) {
  const depthDiff = a.split('/').length - b.split('/').length;
  if (depthDiff !== 0) return depthDiff;
  const lenDiff = a.length - b.length;
  if (lenDiff !== 0) return lenDiff;
  return a < b ? -1 : a > b ? 1 : 0;
}

// files: [{path, source}] every .tex file in the project, or every .md file
// when the project has no .tex candidate at all — the caller decides which
// pool this is, and never mixes them (see importer.js).
// candidates: paths (a subset of files' paths) known to contain
// \documentclass — the caller's pool of plausible roots.
// Returns the chosen path, or null if candidates has nothing usable.
export function pickRootFile(files, candidates) {
  // Defence in depth. root_file becomes a latexmk argv element, and a name
  // starting with '-' there is argument injection — real RCE in this
  // project's history (see isOptionLikePath in store.js). importer.js
  // already filters candidates through isOptionLikePath before calling this,
  // but re-filtering here means THIS function's own contract is "never
  // returns an option-like path" regardless of what any future caller passes
  // in, rather than depending on every call site remembering to do it first.
  //
  // The same for a name a shell would act on (a backtick, a quote, `;` — see
  // ROOT_NAME_RE in docformat.js): latexmk hands the root to /bin/sh, so an
  // archive whose only \documentclass file is `a`cmd`.tex` would otherwise run
  // `cmd` on the importer's first Compile.
  const safe = candidates.filter((p) => typeof p === 'string' && !isOptionLikePath(p) && !rootNameRefusal(p));
  if (safe.length === 0) return null;
  // A single candidate has no rival for a score to outrank it. This is the
  // literal reason a project whose only \documentclass file is `SI.tex`
  // still gets `SI.tex`: the name penalty demotes it in a contest, but there
  // is no contest to lose, and no other file exists to fall back to.
  if (safe.length === 1) return safe[0];

  const includedForms = buildIncludedForms(files);
  const scored = safe.map((path) => ({ path, score: scoreCandidate(path, files, includedForms) }));
  scored.sort((a, b) => (b.score - a.score) || compareTiebreak(a.path, b.path));
  return scored[0].path;
}
