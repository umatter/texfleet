// Typst diagnostics -> the same {entries, counts} shape latexlog.js produces.
//
// A separate parser rather than a reuse of parseLatexLog, for the reason
// pandoclog.js is separate: the formats only look similar. Fed typst's output,
// parseLatexLog produces a PLAUSIBLE WRONG answer — measured,
// `main.typ:2:6: error: unknown variable: x` parses as
// {file:'main.typ', line:2, message:'6: error: unknown variable: x'}, i.e. the
// column swallowed into the message — and fed typst's default framed output it
// returns nothing at all, which is an empty log panel over a failed build.
//
// The compiler invokes typst with `--diagnostic-format short`, which is a
// single line per diagnostic and the only machine-readable shape typst offers:
//
//   paper.typ:3:7: error: file not found (searched at /work/missing.png)
//   paper.typ:1:16: warning: unknown font family: nosuchfontxyz
//   .texfleet/../paper.typ:2:6: error: unclosed delimiter
//
// Two properties of typst's own behaviour are worth knowing before reading the
// output, because both look like parser bugs and are not:
//
//   * Parse errors are reported ALL AT ONCE; evaluation and layout errors are
//     FAIL-FAST. A document with a missing image, a second missing image and a
//     bad #read reports exactly one error. So a single-entry log does not mean
//     a single mistake, and the UI must not imply that it does.
//   * A warning alone exits 0 and still produces a PDF. `unknown font family`
//     is the common one and it silently changes how the document looks, which
//     is exactly the class the Markdown pipeline surfaces citeproc warnings for.
import { redactSecrets } from '../redact.js';
import { capEntries } from './latexlog.js';
import { WORK_MOUNT } from './sandbox.js';

// file:line:col: severity: message
// The file part is lazy up to the first `:line:col: severity:` that follows it,
// so a path containing a colon does not shift the line number by one field.
//
// The PREFIX only, ending at the severity's colon; the message is whatever
// follows, taken with slice. It used to end `\s*:\s*(.*)$`, and that tail was
// quadratic: `.` stops at U+2028, U+2029 and a lone \r (a line is split on \n
// only), so on `x:1:1: error:` + n spaces + `a\u2028b` the `(.*)$` failed and
// `\s*` gave back one space at a time, each retry re-walking the rest. Real
// typst output from `#panic("q:1:1: error:" + " " * 128000 + "x\u{2028}y")`
// took 23 s here, on the event loop. Without the tail nothing in the
// expression can re-walk a region: the whitespace runs are bounded by the
// fixed tokens on both sides, and `(.*?)` stops at the first line terminator.
// The one behaviour that changes is the pathological one: a diagnostic whose
// message carries such a character is now an entry rather than dropped.
const SHORT = /^(.*?):(\d+):(\d+):\s+(error|warning)\s*:/;

// Paths typst prints for a not-found read are ABSOLUTE INSIDE THE SANDBOX, so
// they name /work — an implementation detail no author asked about and one that
// makes an error look like it is about the server. Rewritten to the
// project-relative form every other surface uses.
const unwork = (s) => String(s).split(`${WORK_MOUNT}/`).join('').split(WORK_MOUNT).join('.');

/**
 * @param text     combined stdout+stderr from `typst compile`
 * @param opts.failed  whether the process exited non-zero
 * @param opts.rebase  prefix to put back on a reported path (the root file's
 *                     directory), because typst reports paths relative to its
 *                     working directory while the API addresses them from the
 *                     project root — the same rebase the Markdown branch does.
 */
export function parseTypstLog(text, { failed = true, rebase = '' } = {}) {
  const raw = redactSecrets(unwork(String(text ?? '')));
  const entries = [];
  let error = 0, warning = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = SHORT.exec(trimmed);
    if (!m) continue;
    const [, file, ln, col, severity] = m;
    // What `\s*(.*)$` captured: the rest after its leading whitespace. The line
    // is already trimmed, so trimStart is the whole of it.
    const message = trimmed.slice(m[0].length).trimStart();
    // A path typst printed as absolute (after unwork, one that still starts
    // with '/') is not ours to rebase — it is outside the project.
    const rel = file.startsWith('/') || !rebase ? file : `${rebase}/${file}`;
    entries.push({
      severity,
      file: rel,
      line: Number(ln),
      // The column is real information typst gives and TeX does not; it goes in
      // the message rather than into a new field, because every consumer (UI
      // log rows, MCP compile results, the assistant's tool output) reads
      // {file,line,message} and a fourth key would be invisible to all of them.
      message: col === '0' ? message : `${message} (column ${col})`,
      context: '',
    });
    if (severity === 'error') error++; else warning++;
  }

  // A failure with nothing parseable is possible: a SIGKILL from the compile
  // timeout, a binary that is not there, a panic. An entry saying so beats a
  // green-looking empty log over a build that did not produce a PDF.
  if (failed && error === 0) {
    entries.unshift({
      severity: 'error',
      file: null,
      line: null,
      message: raw.trim().split('\n').map((l) => l.trim()).find(Boolean)
        || 'typst could not compile this document',
      context: raw,
    });
    error = 1;
  }
  // 'typesetting' is latexlog's Overfull/Underfull bucket. Typst has no
  // equivalent — it reports no box-fit diagnostics at all — so it is always 0
  // rather than being folded into warnings, which would make the UI's counts
  // mean different things for different formats.
  return capEntries(entries, { error, warning, typesetting: 0 });
}
