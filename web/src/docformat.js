// The root document's format, and the capabilities that follow from it.
//
// This MIRRORS server/src/docformat.js — docFormat / hasGeneratedSource /
// hasSourceMap, same names, same answers — which stays the authority; change
// these three functions whenever those change. The client re-derives rather
// than reading a field off the project because the server derives it the same
// way, from root_file's extension and nothing else: a stored `format` column
// would be a second place for the same fact to be wrong the moment someone
// repoints the root, and root_file is already in every project payload and
// already mutated from the workspace (chooseRootFile in App.jsx).
//
// It lives in its own module rather than inline in App.jsx because the
// PROJECTS panel labels every row with its format too, and a second copy of
// the regex is exactly how a fourth format ends up recognised in one place and
// not the other.

// One format plus two POSITIVE capability lists, deliberately not a second
// boolean. `!isMarkdownProject` — what stood here — read as "not Markdown,
// therefore LaTeX, therefore SyncTeX", and so handed a source map to every
// format added after it: a .typ root shipped with `locate in PDF` enabled,
// Alt+L live, and a debounced /synctex/view fired on every text selection,
// each one 404ing into a swallowed catch. Typst has no SyncTeX and no
// equivalent, so the answer has to be named rather than inferred.
export function docFormatOf(rootFile) {
  const root = rootFile ?? '';
  if (/\.md$/i.test(root)) return 'markdown';
  if (/\.typ$/i.test(root)) return 'typst';
  return 'latex';
}

// a compile produces an intermediate the author did not write (pandoc's .tex)
export const hasGeneratedSource = (format) => format === 'markdown';

// the build emits a PDF <-> source mapping — SyncTeX, via latexmk either way
export const hasSourceMap = (format) => format === 'latex' || format === 'markdown';

// Whether the server will take this path as a root: one of the three
// extensions, and only characters a shell does not act on. MIRRORS
// isSelectableRoot / ROOT_NAME_RE in server/src/docformat.js, which stays the
// authority — latexmk hands the root to /bin/sh, so a backtick in its name ran a
// command on the next compile. The root menu shows a file that fails only the
// character rule as a row that says why, rather than hiding it: the file is
// still there in FILES, and a menu that silently omits it reads as a bug.
export const hasRootExtension = (path) => /\.(tex|md|typ)$/i.test(path ?? '');
// The second test is ROOT_NAME_EDGE_RE: no space at either end of a folder or
// file name, nor just before the extension, which latexmk's hardening refuses.
export const isRootName = (path) => /^[\p{L}\p{N}\p{M} ._+/-]+$/u.test(path ?? '')
  && !/(^|\/) | (\/|$)| \.(md|tex|typ)$/i.test(path ?? '');
