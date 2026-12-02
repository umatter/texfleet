// Stage-1 (pandoc) diagnostics, in the same shape parseLatexLog emits.
//
// Deliberately NOT parseLatexLog. That parser assumes -file-line-error, so
// every entry it recognises has a `path.ext:NNN:` shape; pandoc's messages have
// none, and feeding them through it returns zero entries — a failed compile
// that renders as an empty log panel, which is what this module exists to
// prevent.
//
// The attribution differs from stage 2 on purpose. A stage-2 error names the
// GENERATED .tex, because that is the file the line number refers to. pandoc's
// own "line N, column M" is a position in the MARKDOWN the author is looking
// at, so these entries name the root .md rather than a file nobody wrote.
//
// The line number is close but NOT exact, and the docs say so rather than
// pretending otherwise: pandoc parses the front matter with the opening `---`
// already stripped, so it counts from the line after it. Measured — a bad key
// on file line 5 of
//     ---            <- 1
//     title: A Paper  ... date: 2026-01-01
//     author: Z: bad <- 5, the actual mistake
//     ---
// is reported as "YAML parse exception at line 4, column 9". A metadata block
// further down the document restarts its own count the same way. Adding 1 here
// would be wrong as often as it was right — the offset is one per block start,
// and a document may open several — so the number is passed through as pandoc
// gave it and the log row lands one line above the mistake.
import { redactSecrets } from '../redact.js';

// pandoc reports positions as "line 3, column 0" in YAML and reader errors.
const LINE_COL = /\bline (\d+), column \d+/i;
// The tag only, and the text after it taken with slice. This was
// `/^\[WARNING\]\s*(.*)$/`, quadratic the way typstlog.js's SHORT was:
// `.` stops at U+2028, U+2029 and a lone \r, so on `[WARNING]` + n spaces +
// `a\u2028b` the `(.*)$` failed and `\s*` retried once per space. pandoc's
// own warnings put one space after the tag, so this is not a known stall; it
// is the same shape, it reads a log any compile produces, and the version
// without a regex cannot have it.
const WARNING_TAG = '[WARNING]';
const warningText = (trimmed) => (trimmed.startsWith(WARNING_TAG)
  ? trimmed.slice(WARNING_TAG.length).trimStart() : null);

export function parsePandocLog(raw, rootFile, { failed = true } = {}) {
  // Every surface that echoes user- or tool-supplied text runs it through
  // redactSecrets first (CLAUDE.md). pandoc never quotes a file's CONTENT, but
  // it does echo the PATH the caller chose, and a `scheme://user:token@host`
  // in `bibliography:` would otherwise be persisted into a log every project
  // member can read.
  const text = redactSecrets(String(raw ?? '')).trim();
  const lines = text ? text.split(/\r?\n/) : [];

  // Parse lines into blocks: a [WARNING] line opens a warning block; only
  // following indented lines belong to that block. Non-indented lines end it.
  // This captures multi-line warning detail (nested exceptions, indented output)
  // while allowing error text to be clearly identified.
  const blocks = [];
  let currentBlock = null;
  for (const line of lines) {
    const isIndented = /^\s/.test(line);
    const isWarningLine = warningText(line.trim()) !== null;

    if (isWarningLine) {
      // Start a new warning block
      currentBlock = { isWarning: true, lines: [line] };
      blocks.push(currentBlock);
    } else if (isIndented && currentBlock && currentBlock.isWarning) {
      // Indented line: continuation of the current warning block
      currentBlock.lines.push(line);
    } else {
      // Non-indented non-warning line: add to error block (ends warning block)
      if (!currentBlock || currentBlock.isWarning) {
        currentBlock = { isWarning: false, lines: [line] };
        blocks.push(currentBlock);
      } else {
        currentBlock.lines.push(line);
      }
    }
  }

  const entries = [];
  const errorLines = [];
  for (const block of blocks) {
    if (block.isWarning) {
      const first = warningText(block.lines[0].trim());
      if (first !== null) {
        // Strip the [WARNING] tag from the first line, keep any continuation lines
        const message = first + (block.lines.length > 1 ? '\n' + block.lines.slice(1).join('\n') : '');
        // citeproc reports an unresolved [@key] here and still exits 0, degrading
        // to a literal "(key?)" in the PDF under a green compile. Surfacing these
        // is the only thing that makes that visible — and the same mechanism
        // catches pandoc-crossref syntax, which is indistinguishable from a real
        // citation until it fails to resolve.
        entries.push({ severity: 'warning', file: rootFile, line: null, message, context: '' });
      }
    } else {
      errorLines.push(...block.lines);
    }
  }
  const warning = entries.length;

  if (!failed) return { entries, counts: { error: 0, warning, typesetting: 0 } };

  // Find the first non-[WARNING] line for the error message. The error's
  // context is the COMPLETE redacted stderr, so nothing is ever buried.
  // Extract the line number from error lines only (not from warnings), so a
  // warning's position doesn't hijack the error's line number.
  const errorText = errorLines.join('\n').trim();
  const firstNonWarning = errorLines.map((l) => l.trim()).find(Boolean);
  const lm = LINE_COL.exec(errorText);
  entries.unshift({
    severity: 'error',
    file: rootFile,
    line: lm ? Number(lm[1]) : null,
    // An empty stderr is possible (a signal, a timeout kill). A generic
    // sentence beats an entry whose message is the empty string, which the UI
    // would render as a blank row.
    message: firstNonWarning || 'pandoc could not convert this document',
    context: text || '',
  });
  return { entries, counts: { error: 1, warning, typesetting: 0 } };
}
