// Clean-room LaTeX log parser (no Overleaf code — AGPL).
// Assumes the engine ran with -file-line-error so errors carry file:line.
// Emits structured entries: { severity, file, line, message, context }

const FILE_LINE_ERR = /^(\.?\/?[^\s:]+\.\w+):(\d+):\s?(.*)$/;
const BANG_ERR = /^!\s?(.*)$/;
const LATEX_WARN = /^(?:LaTeX|Class \S+|Package \S+)\s+Warning:\s?(.*)$/;
const ON_INPUT_LINE = /on input line (\d+)\.?\s*$/;
const OVERFULL = /^(Overfull|Underfull) \\[hv]box \((.+?)\) (?:in paragraph )?(?:at|detected at) lines? (\d+)(?:--(\d+))?/;
const MISSING_CHAR = /^Missing character:.*$/;

// TeX hard-wraps its log at max_print_line — 79 columns by default — and the
// continuation carries NO indent at all. Measured against TeX Live on a real
// document: `Package natbib Warning: Citation \`averylong…2024xy` is exactly 79
// characters and the next line is `z' on page 1 undefined on input line 4.`
// with no leading space. Joining only INDENTED continuations, which is what
// this did, therefore truncated the message mid-token AND lost the
// `on input line N` that makes the entry clickable — on exactly the warnings an
// author clicks most, undefined citations and undefined references.
//
// So there are two kinds of continuation and they join differently: a hard wrap
// is a split mid-token and takes no space, an indented continuation is a new
// word and takes one.
// A parsed log becomes three things at once: a row in `compiles.log_json`, an
// HTTP response, and a React list. A file of undefined control sequences makes
// all three unbounded, and the panel shows a fraction of them anyway.
//
// The entries are capped and the COUNTS are not — deliberately. `counts.error`
// is what decides `success_with_errors` in compiler.js, so a build with ten
// thousand errors must not start reporting plain success because the list was
// trimmed. `truncated` and `total` let the panel say how many it is not showing.
export const MAX_ENTRIES = 500;
export function capEntries(entries, counts) {
  if (entries.length <= MAX_ENTRIES) return { entries, counts };
  return {
    entries: entries.slice(0, MAX_ENTRIES),
    counts: { ...counts, truncated: true, total: entries.length },
  };
}

const WRAP_COLUMNS = 79;
function unwrap(lines, i, seed) {
  let text = seed;
  let j = i + 1;
  while (j < lines.length) {
    if (lines[j - 1].length === WRAP_COLUMNS) text += lines[j].replace(/\s+$/, '');
    else if (/^\s{2,}\S/.test(lines[j])) text += ' ' + lines[j].trim();
    else break;
    j++;
  }
  return { text, next: j };
}

export function parseLatexLog(log, { includeBoxes = true } = {}) {
  const lines = log.split(/\r?\n/);
  const entries = [];
  // Track the file stack from parenthesis-noise: '(' + path pushes, ')' pops.
  // This is heuristic (the log interleaves parens freely) but good enough to
  // attribute warnings that lack an explicit file.
  const fileStack = [];

  const pushEntry = (e) => entries.push(e);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // maintain heuristic file stack
    for (const m of line.matchAll(/\((\.?\/?[^\s()]+\.(?:tex|sty|cls|bib|def|cfg|ltx))/g)) {
      fileStack.push(m[1]);
    }
    const closes = (line.match(/\)/g) || []).length;
    for (let c = 0; c < closes && fileStack.length; c++) {
      // only pop when the log line plausibly closes a file group
      if (!/\(/.test(line) || c > 0) fileStack.pop();
    }

    let m;
    if ((m = FILE_LINE_ERR.exec(line)) && !/\.(log|aux|out|toc)$/.test(m[1])) {
      const context = [];
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        if (lines[j].startsWith('l.') || lines[j].trim() === '' ) { context.push(lines[j]); if (lines[j].trim() === '') break; }
        else context.push(lines[j]);
      }
      pushEntry({
        severity: 'error',
        file: m[1].replace(/^\.\//, ''),
        line: Number(m[2]),
        message: m[3] || (lines[i + 1] ?? '').trim(),
        context: context.join('\n').trim(),
      });
    } else if ((m = BANG_ERR.exec(line))) {
      // fallback errors without file:line (e.g. emergency stop)
      const lm = /^l\.(\d+)/.exec(lines[i + 2] ?? '');
      pushEntry({
        severity: 'error',
        file: fileStack[fileStack.length - 1]?.replace(/^\.\//, '') ?? null,
        line: lm ? Number(lm[1]) : null,
        message: m[1].trim(),
        context: (lines[i + 1] ?? '').trim(),
      });
    } else if ((m = LATEX_WARN.exec(line))) {
      const { text: msg, next } = unwrap(lines, i, m[1]);
      const lineM = ON_INPUT_LINE.exec(msg);
      pushEntry({
        severity: 'warning',
        file: fileStack[fileStack.length - 1]?.replace(/^\.\//, '') ?? null,
        line: lineM ? Number(lineM[1]) : null,
        message: msg.trim(),
        context: '',
      });
      i = next - 1; // skip the continuation lines this warning already consumed
    } else if (includeBoxes && (m = OVERFULL.exec(line))) {
      pushEntry({
        severity: 'typesetting',
        file: fileStack[fileStack.length - 1]?.replace(/^\.\//, '') ?? null,
        line: Number(m[3]),
        message: line.trim(),
        context: '',
      });
    } else if (MISSING_CHAR.test(line)) {
      pushEntry({ severity: 'warning', file: null, line: null, message: line.trim(), context: '' });
    }
  }

  // de-dup identical consecutive entries (reruns repeat warnings)
  const seen = new Set();
  const unique = entries.filter((e) => {
    const k = `${e.severity}|${e.file}|${e.line}|${e.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const counts = { error: 0, warning: 0, typesetting: 0 };
  for (const e of unique) counts[e.severity] = (counts[e.severity] ?? 0) + 1;
  return capEntries(unique, counts);
}
