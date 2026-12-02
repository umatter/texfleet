// Which CodeMirror language a project file gets.
//
// A project is no longer only .tex: the Makefile and the R/Python that build a
// paper's tables live beside it (see isTextPath in server/src/store.js). LaTeX
// keeps its real grammar (codemirror-lang-latex); everything else is served by
// @codemirror/legacy-modes, whose CM5 stream parsers cover the whole long tail
// for a few KB each. They are loaded with dynamic import() so a .tex-only
// session never downloads a line of them.
//
// A file with no entry here is not an error — it just opens as plain text,
// which is still fully editable, collaborative and agent-readable.
import { Language, StreamLanguage, languageDataProp } from '@codemirror/language';

const legacy = (load, pick) => async () => StreamLanguage.define(pick(await load()));

const R = () => import('@codemirror/legacy-modes/mode/r');
const PY = () => import('@codemirror/legacy-modes/mode/python');
const SH = () => import('@codemirror/legacy-modes/mode/shell');
const JS = () => import('@codemirror/legacy-modes/mode/javascript');
const CLIKE = () => import('@codemirror/legacy-modes/mode/clike');

// Typst, assembled by hand from codemirror-lang-typst rather than taken as the
// package ships it. Two things forced that, and both are load-bearing:
//
//   1. The package's DEFAULT entry is WASM-backed (`import * as wasm from
//      "./typst_syntax_bg.wasm"` — the real typst-syntax crate). index.js is
//      unreachable here whatever it costs: this server's CSP is `script-src
//      'self'` with no `wasm-unsafe-eval` (see helmet's config in
//      server/src/index.js), so instantiating it is blocked. Its `/lezer`
//      entry is a hand-written, error-recovering parser in plain JS and is
//      what this imports.
//   2. That entry's own `typst_lezer()` helper installs
//      `syntaxHighlighting(TypstHighlightSytle)` — fifteen literal hex colours
//      copied from typst.app's LIGHT theme. Editor.jsx registers the editorial
//      palette with `{ fallback: true }`, which by construction applies only
//      while no ordinary highlighter is present, so that call would not add
//      colour on top of this app's — it would REPLACE it, for .typ files only,
//      with a rainbow pinned to a white ground and unreadable in dark mode.
//      Taking the parser and its styleTags directly instead keeps .typ inside
//      the design system: the tags they map to (comment, keyword, string,
//      number, function(variableName), punctuation, operator, invalid…) are
//      the standard @lezer/highlight ones editorialHighlight already covers.
//
// Deliberately NOT installed from that package: its linter (compile errors
// have one home, the LOG panel — a second, parser-flavoured error channel
// underlining the source would compete with it), its list keymap (it rebinds
// Enter, which belongs to CodeMirror here — see ACTIONS in App.jsx on why
// key ownership is kept explicit), and its fold service (no fold gutter is
// mounted, so it could not be reached).
//
// Cost, measured on this parser: it is NOT incremental — `advance()` rebuilds
// the whole tree in one call — at roughly 0.6 ms per KB of dense source
// (0.09 ms for a 24-character file, 29 ms for 59 KB). CodeMirror's viewport
// limiting keeps that off the typing path for a long document; a single .typ
// file large enough to feel it is the case to watch.
function typst() {
  return import('codemirror-lang-typst/lezer').then((m) => {
    const data = m.typstLezerLanguageData;
    return new Language(
      data,
      // The top node must carry languageDataProp or EditorState.languageDataAt
      // finds nothing — which is how `commentTokens: { line: "//" }` reaches
      // Mod-/ (toggleComment, in defaultKeymap). A '%' there would TYPESET.
      m.typstParser.configure([
        languageDataProp.add((t) => (t.isTop ? data : undefined)),
        m.typstLezerHighlighting,
      ]),
      [],
      'typst',
    );
  });
}

// Keyed on the lowercased extension (with its dot) or, for files whose whole
// name is the type, on the lowercased basename.
const BY_TYPE = {
  '.r': legacy(R, (m) => m.r),
  '.py': legacy(PY, (m) => m.python),
  '.stan': legacy(PY, (m) => m.python),      // no stan mode; C-ish with # comments
  '.sh': legacy(SH, (m) => m.shell),
  '.bash': legacy(SH, (m) => m.shell),
  '.zsh': legacy(SH, (m) => m.shell),
  // No Makefile mode exists in legacy-modes. Shell is the honest approximation:
  // recipe bodies ARE shell, and # comments and quoting come out right.
  makefile: legacy(SH, (m) => m.shell),
  gnumakefile: legacy(SH, (m) => m.shell),
  justfile: legacy(SH, (m) => m.shell),
  '.mk': legacy(SH, (m) => m.shell),
  snakefile: legacy(PY, (m) => m.python),    // Snakemake is Python
  dockerfile: legacy(() => import('@codemirror/legacy-modes/mode/dockerfile'), (m) => m.dockerFile),
  containerfile: legacy(() => import('@codemirror/legacy-modes/mode/dockerfile'), (m) => m.dockerFile),
  '.js': legacy(JS, (m) => m.javascript),
  '.mjs': legacy(JS, (m) => m.javascript),
  '.cjs': legacy(JS, (m) => m.javascript),
  '.jsx': legacy(JS, (m) => m.javascript),
  '.ts': legacy(JS, (m) => m.typescript),
  '.tsx': legacy(JS, (m) => m.typescript),
  '.json': legacy(JS, (m) => m.json),
  '.lock': legacy(JS, (m) => m.json),        // renv.lock and friends are JSON
  '.jl': legacy(() => import('@codemirror/legacy-modes/mode/julia'), (m) => m.julia),
  '.sql': legacy(() => import('@codemirror/legacy-modes/mode/sql'), (m) => m.standardSQL),
  '.yaml': legacy(() => import('@codemirror/legacy-modes/mode/yaml'), (m) => m.yaml),
  '.yml': legacy(() => import('@codemirror/legacy-modes/mode/yaml'), (m) => m.yaml),
  '.toml': legacy(() => import('@codemirror/legacy-modes/mode/toml'), (m) => m.toml),
  '.ini': legacy(() => import('@codemirror/legacy-modes/mode/properties'), (m) => m.properties),
  '.cfg': legacy(() => import('@codemirror/legacy-modes/mode/properties'), (m) => m.properties),
  '.conf': legacy(() => import('@codemirror/legacy-modes/mode/properties'), (m) => m.properties),
  '.editorconfig': legacy(() => import('@codemirror/legacy-modes/mode/properties'), (m) => m.properties),
  '.rs': legacy(() => import('@codemirror/legacy-modes/mode/rust'), (m) => m.rust),
  '.go': legacy(() => import('@codemirror/legacy-modes/mode/go'), (m) => m.go),
  '.lua': legacy(() => import('@codemirror/legacy-modes/mode/lua'), (m) => m.lua),
  '.pl': legacy(() => import('@codemirror/legacy-modes/mode/perl'), (m) => m.perl),
  '.rb': legacy(() => import('@codemirror/legacy-modes/mode/ruby'), (m) => m.ruby),
  '.sas': legacy(() => import('@codemirror/legacy-modes/mode/sas'), (m) => m.sas),
  '.m': legacy(() => import('@codemirror/legacy-modes/mode/octave'), (m) => m.octave),
  '.f': legacy(() => import('@codemirror/legacy-modes/mode/fortran'), (m) => m.fortran),
  '.f90': legacy(() => import('@codemirror/legacy-modes/mode/fortran'), (m) => m.fortran),
  '.cmake': legacy(() => import('@codemirror/legacy-modes/mode/cmake'), (m) => m.cmake),
  '.c': legacy(CLIKE, (m) => m.c),
  '.h': legacy(CLIKE, (m) => m.c),
  '.cc': legacy(CLIKE, (m) => m.cpp),
  '.cpp': legacy(CLIKE, (m) => m.cpp),
  '.hpp': legacy(CLIKE, (m) => m.cpp),
  // Markdown is a real grammar rather than a legacy stream parser, so it is
  // imported directly rather than through legacy().
  '.md': () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  '.rmd': () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  '.qmd': () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  '.typ': typst,
};

// .tex and its dialects: the real parser, loaded with the main bundle.
const TEX = new Set(['.tex', '.ltx', '.sty', '.cls', '.bst', '.bib', '.rnw']);

function typeKey(path) {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (base in BY_TYPE) return base;
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i) : base;
}

export function isTexPath(path) {
  return TEX.has(typeKey(path));
}

// Returns a promise for the language extension, or null when the file has no
// mode — the caller then leaves the compartment empty (plain text).
export function loadLanguage(path) {
  const loader = BY_TYPE[typeKey(path)];
  return loader ? loader() : null;
}

// Short label for the file rail. Derived from the same key so the badge can
// never disagree with the highlighting.
const LABELS = {
  '.r': 'R', '.py': 'PY', '.jl': 'JL', '.do': 'DO', '.ado': 'DO', '.sas': 'SAS',
  '.m': 'M', '.stan': 'STAN', '.sql': 'SQL', '.gms': 'GMS',
  '.sh': 'SH', '.bash': 'SH', '.zsh': 'SH', makefile: 'MAKE', gnumakefile: 'MAKE',
  '.mk': 'MAKE', justfile: 'JUST', snakefile: 'SMK',
  dockerfile: 'DOCK', containerfile: 'DOCK',
  '.c': 'C', '.h': 'C', '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++',
  '.rs': 'RS', '.go': 'GO', '.lua': 'LUA', '.pl': 'PL', '.rb': 'RB',
  '.f': 'F', '.f90': 'F90',
  '.js': 'JS', '.mjs': 'JS', '.cjs': 'JS', '.jsx': 'JS', '.ts': 'TS', '.tsx': 'TS',
  '.json': 'JSON', '.lock': 'JSON', '.yaml': 'YML', '.yml': 'YML', '.toml': 'TOML',
  '.ini': 'CFG', '.cfg': 'CFG', '.conf': 'CFG',
  '.csv': 'CSV', '.tsv': 'TSV',
};

export function fileTag(path) {
  return LABELS[typeKey(path)] ?? null;
}

// Comment syntax for a new empty file. '%' is right for TeX and wrong almost
// everywhere else — an R script opening with a stray '%' is a syntax error, so
// the seed has to know what it is seeding.
const HASH = (p) => `# ${p}\n`;
const PCT = (p) => `% ${p}\n`;
const SLASH = (p) => `// ${p}\n`;
const NONE = () => '';

const SEEDS = {
  '.r': HASH, '.py': HASH, '.sh': HASH, '.bash': HASH, '.zsh': HASH, '.rb': HASH,
  '.pl': HASH, '.yaml': HASH, '.yml': HASH, '.toml': HASH, '.jl': HASH, '.stan': HASH,
  '.mk': HASH, '.cmake': HASH, makefile: HASH, gnumakefile: HASH, justfile: HASH,
  snakefile: HASH, dockerfile: HASH, containerfile: HASH, '.gitignore': HASH,
  '.gitattributes': HASH, '.dockerignore': HASH, '.rprofile': HASH, '.editorconfig': HASH,
  '.m': PCT, '.do': PCT, '.ado': PCT, '.sas': PCT,
  '.c': SLASH, '.h': SLASH, '.cc': SLASH, '.cpp': SLASH, '.hpp': SLASH,
  '.rs': SLASH, '.go': SLASH, '.js': SLASH, '.mjs': SLASH, '.cjs': SLASH,
  '.jsx': SLASH, '.ts': SLASH, '.tsx': SLASH,
  // Typst comments are '//' and '/* */'. The default '%' is not a comment
  // there at all — it is markup, so a seeded '% sections/intro.typ' would
  // TYPESET at the top of the page (and, in a file included into a root, at
  // the top of whatever page it lands on).
  '.typ': SLASH,
  '.sql': (p) => `-- ${p}\n`,
  '.lua': (p) => `-- ${p}\n`, '.f': (p) => `! ${p}\n`, '.f90': (p) => `! ${p}\n`,
  // Formats with no comment syntax at all, or where a header would be wrong.
  // .rmd/.qmd are here with .md: the default seed is '% <path>', which is not a
  // comment in any of the three — it renders as body text.
  '.json': NONE, '.lock': NONE, '.csv': NONE, '.tsv': NONE,
  '.md': NONE, '.rmd': NONE, '.qmd': NONE, '.txt': NONE,
};

export function seedFor(path) {
  return (SEEDS[typeKey(path)] ?? PCT)(path);
}
