// pandoc dereferences three document-metadata keys as FILESYSTEM PATHS —
// `bibliography:`, `csl:` and `citation-abbreviations:` — and it does so
// without kpathsea.
//
// It was "two" here until `citation-abbreviations:` was measured against
// pandoc 3.1.3 doing exactly the same thing, in its plainest spelling, past a
// scanner that did not know the name. All 22 metadata keys that plausibly name
// a file were then probed the same way (an absolute path to a file that does
// not exist, looking for the open to fail): `template`, `reference-doc`,
// `include-in-header`, `metadata-file`, `resource-path`, `filters`,
// `lua-filter`, `css`, `syntax-definition` and the rest are all inert as
// METADATA — pandoc takes them only from argv or a defaults file, neither of
// which this server lets a project reach. Three is therefore measured, not
// assumed; re-run that probe against a new pandoc rather than trusting it.
//
// `citation-abbreviations:` is also the sharpest of the three. A traversing
// value did not merely prove a file existed: pandoc parsed it as JSON, failed,
// and quoted the offending BYTES back on stderr —
//   Error in $: Failed reading: not a valid json value at 'SECRET-SENTINEL'
// — which pandoclog.js then lifts into the compile log. That is a read of file
// content, not an existence oracle.
//
// openin_any does not govern any of this, and is a weaker control than it
// sounds even where it does apply: TeX Live ships it as `a` (measured:
// `kpsewhich -var-value openin_any` -> a), so \verbatiminput{/etc/passwd}
// works too. The mount namespace is the boundary for both surfaces. Under
// bubblewrap the reach is the existing mount set, so nothing NEW is exposed
// versus latexmk; unsandboxed it is the whole host as the server user,
// including sibling projects under TEXFLEET_DATA via
// ../../<other-project-id>/files/refs.bib — which is why a Markdown root now
// REQUIRES the sandbox (compile/sandbox.js) rather than relying on this file.
//
// No pandoc flag fixes this. --resource-path does not govern bibliography
// resolution, and --sandbox — the flag whose NAME suggests it would — does not
// either; both were measured. So the check lives here, applied to the source
// before stage 1 runs, in the same shape safePath applies to every other path
// this server accepts.
//
// This is a deliberately small scanner, not a YAML parser: the server has no
// YAML dependency. It over-scans where it can — a `---` fence inside a fenced
// code block is scanned even though pandoc would not honour it there, a block
// may open after any line that is not plain paragraph text, and a block
// scalar's lines are each checked individually as well as folded together — on
// the bias that a false positive costs a legible refusal and a false negative
// costs a file read.
//
// It is DEFENCE IN DEPTH, not the boundary, and it is knowingly incomplete.
// Reading a value off a line cannot cover YAML, and these shapes are open
// today: a plain multi-line scalar (the value on the next indented line, no
// `>`/`|` indicator), a `!!str` tag, hex escapes in a double-quoted scalar,
// and an anchor defined on an unrelated key and aliased in as
// `bibliography: *ref` — where the traversing value never appears on a scanned
// key line at all, so no line-scanner can reach it. One more, measured against
// pandoc 3.1.3: a ']' inside a QUOTED entry ends the multi-line flow-sequence
// walk early, so with a project file actually named `a].bib`,
//
//     bibliography: [
//       "a].bib",
//       ../canary.bib
//     ]
//
// passes this scanner and pandoc does dereference the traversing entry. It has
// to be the multi-line spelling: written on ONE line the whole value goes to
// pushFlow, which splits on commas and sees the path, so that form IS refused —
// both halves measured. Knowing where the quotes are means parsing YAML, which
// is the same wall as the alias. Closing any of these properly
// means a YAML parser. What actually bounds the damage is the mount namespace,
// which is why a Markdown root requires bubblewrap; see compile/sandbox.js.
// Do not weaken that requirement on the strength of this file.
//
// Four things this scanner got wrong before, each measured against pandoc 3.1.3
// and each a working read of a sibling project's files:
//
//   1. It looked at ONE block, and only if it began on line 1. pandoc's
//      yaml_metadata_block is not the "front matter" of static-site
//      generators: a block may appear ANYWHERE, and pandoc MERGES every block
//      in the document into one metadata map. A single blank line before the
//      fence walked straight past the check, and so did a second block placed
//      after a legitimate first one. Hence enumerateBlocks below.
//   2. It understood only three of YAML's value forms. A multi-line flow
//      sequence, a folded scalar (`>`) and a literal scalar (`|`) all carried
//      a traversing path that the scanner never looked at. Hence valuesFor.
//   3. It split lines where JS does, not where pandoc does. pandoc deletes
//      every '\r' before parsing, finds blocks on '\n' lines with exact fence
//      tests, and its YAML parser breaks lines at U+2028, U+2029 and NEL; a
//      key after one of those, a '\r' inside a key, and a fence that trim()
//      recognised where pandoc does not all hid a path. Hence the '\r' deletion in
//      frontMatterPathRefusal, the fence tests in enumerateBlocks and
//      splitYamlBreaks.
//   4. It opened a block only on line 1, after a blank line, or straight after
//      a terminator. pandoc opens one at every BLOCK START: straight after a
//      fenced code block, a raw TeX or HTML block, a fenced div, a setext
//      underline or a table, and inside a blockquote, a list item, a footnote
//      or a div. Hence the opener rule in enumerateBlocks, which lets a block
//      open after anything that is not a plain paragraph line. The first cut of
//      that rule looked for the `---` only past `>` markers and blanks, so a
//      block opening on its list item's own line (`* ---`, `1. ---`, `(@) ---`,
//      `:   ---`) was still not one; and it closed a block on any fence at or
//      left of its column, where pandoc reads past a fence between a list
//      item's column and the margin. Hence fenceLine and the closing rule.

const KEYS = ['bibliography', 'csl', 'citation-abbreviations'];

// ---- THE SCAN CONTRACT ----
//
// This module runs SYNCHRONOUSLY on the event loop that serves every editor
// socket, every other compile and every MCP call (compiler.js calls it in
// runPandoc, before the sandbox decision), on a document bounded only by
// importer.js's MAX_FILE. Six super-linear scans have been found in it, over
// five review rounds, and the exposure each time was whatever the next one cost.
//
// So every forward scan here must satisfy three things, and a new value form
// has to satisfy them too rather than rediscover them:
//
//   1. each region of a block is walked at most once,
//   2. the marker recording how far is MONOTONE — it only moves forward,
//   3. the regions different heads claim are DISJOINT.
//
// `scannedTo` (flow sequences) and `bodyTo` (block scalars) are that rule
// written twice, and they are the same bug twice: a head walks forward to a
// terminator that a LATER head can also claim, so N heads re-walk one tail.
// Note two of the six instances were not regexes at all — grepping for a
// greedy quantifier finds only the regex half of this class by construction,
// and the other half looks like an ordinary `for` loop. The four regexes were
// one shape: a whitespace quantifier against a quantifier that can also match
// whitespace, or against `(.*)$`, which a U+2028, U+2029 or lone \r inside the
// line makes fail at every split point.
//
// `enumerateBlocks` obeys the same rule: it is linear ONLY because every walk
// for a terminator starts at `covered`, the end of the last block taken, or
// later, and an opener whose walk would find nothing is dropped without one
// (`fenceMinFrom`). Anything that lets one opener's walk restart inside another
// block's, or walk again for each of many unterminated openers, makes it
// quadratic immediately — and since it now opens blocks inside blockquotes and
// list items, and judges every terminator as an opener, there are many more
// openers to tempt that than there were.
//
// And because the rule can only ever bound the instances we have FOUND, there
// is a ceiling underneath it — see MAX_METADATA_CHARS.

// The most metadata this scanner will examine, in UTF-16 code units summed over
// every block in the document.
//
// CHARACTERS, not UTF-8 bytes, and that is the opposite choice from store.js's
// projectOverBudget for a reason: that one bounds what a project COSTS on disk,
// where bytes are the truth, while this bounds what a scan costs in JS string
// operations, which are per code unit.
//
// Half a megabyte is two to three orders of magnitude above any real front
// matter — a title, a long author list, an abstract and a bibliography list
// come to a few kilobytes — and it is a 20x reduction on the 10 MB a .md root
// may be. Under it, the worst input this file's adversarial corpus can build
// costs about 200 ms (re-measured with the fifth round's inputs, which cost
// 4 ms at the ceiling once fixed); over it there is no scan to be slow.
const MAX_METADATA_CHARS = 512 * 1024;

// The two ceilings on ENUMERATION, which necessarily runs before the one above
// and was outside it. Measured: a 10 MB root that is nothing but `---\n`
// repeated cost 2,634 ms on the event loop and was ALLOWED — every block it
// opens is empty, so the character count stayed at zero and the ceiling never
// fired. Linear, so milder than the super-linear scans, but an order of
// magnitude worse than the ~200 ms the character ceiling guarantees, and
// reachable the same way: any member or write-scoped agent, a Markdown root,
// one compile.
//
// Two ceilings because the cost has two parts and one cap cannot reach both.
// On that input, `split(/\r?\n/)` was 503 ms of it and creating 2.6 M block
// arrays was the rest.
//
//   MAX_SOURCE_LINES bounds the split, and is checked BEFORE it by counting
//   newlines with indexOf — 50.6 ms on that same 10 MB worst case, 11.7 ms on
//   10 MB of ordinary prose, against the 503 ms split it decides whether to
//   spend. A 10 MB manuscript of 80-column prose is about 131,000 lines, so a
//   million is roughly eight times any real document AT THE FILE LIMIT and
//   implies an average line under ten characters.
//
//   MAX_BLOCKS bounds the enumeration itself and is enforced INSIDE the loop,
//   not after it — checking a count once the arrays are built spends exactly
//   the cost it is meant to prevent. pandoc merges every block in a document
//   into one metadata map and a real document has one or two; a thousand is
//   past any use of `---` as a thematic break as well.
//
// Both refuse rather than skip, for the reason the character ceiling does.
const MAX_SOURCE_LINES = 1_000_000;
const MAX_BLOCKS = 1024;

// Every metadata block pandoc might honour, as arrays of their content lines.
//
// The lines are pandoc's MARKDOWN lines: the source has had every '\r' deleted
// (frontMatterPathRefusal does that, as pandoc does before it parses) and is
// split on '\n' alone. U+2028, U+2029 and NEL are line breaks to the YAML
// parser that reads a block's CONTENT, not to the markdown reader that finds
// the block, so they are split later, inside each block (splitYamlBreaks).
//
// WHERE A BLOCK OPENS. pandoc tries its YAML block at every BLOCK START, and a
// block start is not only "after a blank line". A fenced code block, a raw TeX
// or HTML block, a fenced div, a setext underline, a table or a line block ends
// with no blank line after it; and a blockquote, a list item, a footnote, a
// definition or a div is a container whose content pandoc parses for blocks in
// the same way. Measured against pandoc 3.1.3, a block straight after each of
// those, and inside each of those, read a canary outside the project past a
// scanner that opened a block only on line 1, after a blank line or after a
// terminator (#ORF1 in e2e-regressions.mjs lists every shape).
//
// Telling block starts from the rest exactly means parsing markdown, so this
// decides it from the other side. A line that is `---` once any blockquote
// markers, list or definition markers and indentation are set aside (fenceLine),
// with nothing after it but spaces and tabs, whose NEXT line is not blank
// (pandoc reads `---` and a blank line as a thematic break), opens a block
// UNLESS the line before it is a plain paragraph line (isParagraphLine) — the
// case where pandoc takes the `---` as a setext underline, or as a lazy
// continuation of a list item or a quote. That test is kept deliberately
// narrow, so a line it does not recognise lets a block open: what it cannot
// tell apart costs a scan, never a read. Line 1 always opens, and so does a
// `---` behind a list or definition marker whatever precedes it: pandoc opens
// a block there after a list item line and after a lazy line inside a list
// (measured), and only a paragraph outside any list absorbs it, which a test
// of one line cannot tell from a lazy line inside one.
//
// WHERE IT CLOSES. On the next line that is `---` or `...`, again followed only
// by spaces and tabs, and either behind FEWER `>` markers than the opener, at
// any column, or behind as many AND at the opener's column or at column 0.
// pandoc's own test is column 0 of the container's content, and depth and
// column carry that through the containers. A deeper fence does not close
// (measured: `   ---` inside a top-level block, and a list item's `---` two
// columns right of its opener, are both read past), and nor does one between
// the opener's column and the margin (measured: in `* ---`, a ` ---` is read
// past, and so is `  ---` in a four-column item; the scanner once closed there
// and dropped the rest of the block, a read). Nor does one behind more `>`
// markers (measured: `> ---` at column 0 inside a top-level block's multi-line
// quoted scalar is YAML text to pandoc). A fence behind fewer `>` markers is a
// lazy line, whose indentation the blockquote throws away, so it closes at any
// column (measured, seventeen shapes from ` ---` to `\t\t---`, after `> ---`,
// `> * ---`, `> > ---` and `- > ---`; the scanner once took those blocks for
// unterminated, a read). Column 0 of an enclosing list item that is not the
// margin (`  ---` closing a nested item at column 4) does close for pandoc
// (measured) and does not here — an over-read, never a hidden key. Tabs count to the next
// multiple of four, as pandoc's do (`\t---` closed by `    ---`, measured).
// These tests were JS trim() once, which is wrong in both directions: it closed
// on an indented `---` and on `---` + U+2028, where pandoc read on.
//
// AN EXTRA OPENER CANNOT SHIFT THE BLOCKS AFTER IT. Opening where pandoc does
// not takes the next fence as a terminator, and that fence may be pandoc's real
// opener — that is how a thematic break once hid the block after it. So every
// terminator is judged as an opener too, by the same rule on its own
// neighbours: opening too often costs a scan of some body text, never the next
// block. The exception is a block pandoc CERTAINLY reads — the one on line 1, or
// one opening straight after such a block's terminator — whose terminator pandoc
// certainly consumes: not reopening there keeps the body that directly follows
// ordinary front matter out of the scan.
//
// UNTERMINATED. pandoc renders the `---` as a thematic break and reads the lines
// after it as body, so there is no block — and the next opener is still judged.
// When no fence at or left of its column, and none behind fewer `>` markers,
// follows anywhere, that is known without a walk (fenceMinFrom,
// fenceMinDepthFrom). When fences do follow but none that closes it, the walk
// has already reached the end of the document, and the rest is taken as one
// block rather than walked again for each later opener — which is the
// quadratic shape below. That is an over-read, of a shape no real document
// has: quote markers and columns that never line up.
//
// COST. Every per-line fact is computed once, in one backward pass. The forward
// loop looks at each line once; a walk for a terminator starts at the later of
// the opener and `covered`, the end of the last block taken, so the walked
// regions are disjoint and `covered` only moves forward — this file's scan
// contract. An opener nested inside a block taken already (a list item's fence
// inside an over-read region) is closed by that block's terminator, or else
// extends it from `covered`; it never walks the block again.
const isSpaceOrTab = (c) => c === 32 || c === 9;
function stripQuotes(line, maxDepth) {
  // pandoc's blockquote prefix: `>` and one optional space, each `>` optionally
  // indented. One pass; a run of spaces is walked once, whether a `>` follows it
  // or not.
  let pos = 0;
  let depth = 0;
  while (depth < maxDepth) {
    let k = pos;
    while (isSpaceOrTab(line.charCodeAt(k))) k++;
    if (line.charCodeAt(k) !== 62 /* > */) break;
    pos = k + 1;
    if (line.charCodeAt(pos) === 32) pos++;
    depth++;
  }
  return { pos, depth };
}

// The end of a list or definition marker starting at `k` and followed by a
// space or a tab (which it does not include), or -1: a bullet, `1.`, `1)`,
// `#.`, `a.`, `ii.`, `(1)`, `(a)`, `(@)` or `(@label)`, or a definition's `:` or
// `~`. Every run it walks is bounded, so one call costs a few dozen characters
// at most; it is written out rather than as a sticky regex because a line of
// markers calls it once per marker, and the regex cost five times as much
// (measured: 670 ms against a 10 MB line of `* `). It is wider than pandoc's
// own markers (`B. ---` with one space, `: ---` with the content two columns
// in): a line it takes for a list item that pandoc does not costs a scan,
// never a read.
const isDigit = (c) => c >= 48 && c <= 57;
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const ROMAN = new Uint8Array(128);
for (const ch of 'ivxlcdmIVXLCDM') ROMAN[ch.charCodeAt(0)] = 1;
const isRoman = (c) => c < 128 && ROMAN[c] === 1;
const isDotOrParen = (c) => c === 46 || c === 41;
function markerEnd(line, k) {
  const c = line.charCodeAt(k);
  let e = -1;
  if (c === 45 || c === 43 || c === 42 || c === 58 || c === 126) e = k + 1;   // - + * : ~
  else if (isDigit(c)) {
    let m = k + 1;
    while (m < k + 9 && isDigit(line.charCodeAt(m))) m++;
    if (isDotOrParen(line.charCodeAt(m))) e = m + 1;
  } else if (c === 35 /* # */ || isLetter(c)) {
    if (isDotOrParen(line.charCodeAt(k + 1))) e = k + 2;
    else if (isRoman(c)) {
      let m = k + 1;
      while (m < k + 12 && isRoman(line.charCodeAt(m))) m++;
      if (isDotOrParen(line.charCodeAt(m))) e = m + 1;
    }
  } else if (c === 40 /* ( */) {
    let m = k + 1;
    const d = line.charCodeAt(m);
    if (d === 64 /* @ */ || d === 35 /* # */) m++;
    const stop = m + 32;
    for (; m < stop; m++) {
      const w = line.charCodeAt(m);
      if (!(isDigit(w) || isLetter(w) || w === 95 || w === 45)) break;
    }
    if (line.charCodeAt(m) === 41 /* ) */) e = m + 1;
  }
  return e !== -1 && isSpaceOrTab(line.charCodeAt(e)) ? e : -1;
}

// A `---` or `...` fence line: what is in front of the fence, and where.
//
// The fence is the line's last three characters before any trailing spaces and
// tabs, which is how most lines are rejected — from the END, without a walk of
// their start. In front of it may stand any mix of blanks, `>` markers (each
// with one optional space after it) and list or definition markers: pandoc
// opens a block inside a list item whose `---` is on the marker's own line, as
// it does inside a blockquote. `col` is the fence's column counted from just
// after the last `>` marker, tabs to the next multiple of four, so a list
// marker's width is part of it: `* ---` is at column 2, the column its item's
// content lines and its aligned terminator are at. `depth` counts the `>`
// markers. `marker` says a list or definition marker was set aside.
//
// A `-` marker whose rest of the line is nothing but dashes, spaces and tabs is
// not a list item: pandoc reads `- ---`, `- - ---`, `-\t---` and `> - ---` as
// thematic breaks (measured), so the line is no fence. Where that dash-only
// tail starts is found once, from the end, so the test is O(1) per marker.
function fenceLine(line) {
  let e = line.length;
  while (e > 0 && isSpaceOrTab(line.charCodeAt(e - 1))) e--;
  if (e < 3) return null;
  const c = line.charCodeAt(e - 1);
  if ((c !== 45 /* - */ && c !== 46 /* . */) || line.charCodeAt(e - 2) !== c || line.charCodeAt(e - 3) !== c) return null;
  const at = e - 3;
  let dashTail = at;
  if (c === 45) {
    while (dashTail > 0) {
      const d = line.charCodeAt(dashTail - 1);
      if (d !== 45 && !isSpaceOrTab(d)) break;
      dashTail--;
    }
  }
  let k = 0;
  let col = 0;
  let depth = 0;
  let marker = false;
  for (;;) {
    for (; k < at; k++) {
      const ch = line.charCodeAt(k);
      if (ch === 32) col++;
      else if (ch === 9) col += 4 - (col % 4);
      else break;
    }
    if (k === at) return { col, depth, dash: c === 45, marker };
    const ch = line.charCodeAt(k);
    if (ch === 62 /* > */) {
      depth++;
      k++;
      if (line.charCodeAt(k) === 32) k++;
      col = 0;
      continue;
    }
    if (ch === 45 && k >= dashTail) return null;   // a thematic break
    // A bullet followed by a blank is most markers and is taken here, in line.
    if ((ch === 42 || ch === 45 || ch === 43) && isSpaceOrTab(line.charCodeAt(k + 1))) {
      k++;
      col++;
      marker = true;
      continue;
    }
    const m = markerEnd(line, k);
    if (m === -1 || m > at) return null;
    col += m - k;
    k = m;
    marker = true;
  }
}

// Whether the line after an opener is blank inside the opener's blockquotes.
// List markers are NOT set aside here, unlike in fenceLine: a line that is only
// `*` after a top-level `---` is the block's first YAML line to pandoc, not a
// thematic break's neighbour (measured: a YAML parse exception), so calling it
// blank could drop a block pandoc opens, while calling an empty list item
// non-blank costs at most a scan.
function isBlankAt(line, depth) {
  const { pos } = stripQuotes(line, depth);
  for (let k = pos; k < line.length; k++) if (!isSpaceOrTab(line.charCodeAt(k))) return false;
  return true;
}

// A plain paragraph line: unindented once quote markers are gone, optionally a
// list item, beginning like prose and carrying none of the characters that end
// a raw or tabular block. Measured against pandoc 3.1.3, the lines a block
// opened straight after include `</div>`, `\end{center}`, `bar\end{x}`, `b}` (a
// TeX argument spanning lines), `foo -->`, `| 1 | 2 |`, `1 | 2`, `+---+---+`,
// a closing fence, `:::`, `====` and an indented line-block continuation `  b`
// (or `  - b`) — every one of them fails this test. The lines a `---` was
// ABSORBED by — `Intro`, `"Hello"`, `- a`, `1. a`, `> a`, `***` — pass it.
//
// A line that is nothing but list markers is an EMPTY list item, whose content
// starts on the next line, and it is not a paragraph line even where its first
// character could begin prose: measured, `(@)` followed by an indented block,
// and `*` followed by an unindented one, each put a traversing bibliography in
// pandoc's metadata while this test called the marker prose.
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])[ \t]/;
const PARAGRAPH_START = /^[\p{L}\p{N}"'(*_]/u;
const ENDS_RAW_OR_TABLE = /[|<>\\}\]]/;
function isEmptyItem(s) {
  const t = `${s} `;
  const last = t.length - 1;
  let k = 0;
  let any = false;
  for (;;) {
    while (k < last && isSpaceOrTab(t.charCodeAt(k))) k++;
    if (k >= last) return any;
    const m = markerEnd(t, k);
    if (m === -1) return false;
    k = m;
    any = true;
  }
}
function isParagraphLine(line) {
  const { pos } = stripQuotes(line, Infinity);
  let s = pos ? line.slice(pos) : line;
  if (isEmptyItem(s)) return false;
  const marker = LIST_MARKER.exec(s);
  if (marker) s = s.slice(marker[0].length);
  return PARAGRAPH_START.test(s) && !ENDS_RAW_OR_TABLE.test(s);
}

function enumerateBlocks(src) {
  const lines = src.split('\n');
  if (lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
  const n = lines.length;

  // fenceCol[j] is the column of line j's fence (-1: not a fence), fenceDepth[j]
  // its quote depth, fenceMarker[j] whether a list or definition marker stands
  // in front of it; fenceMinFrom[j] the leftmost fence column on lines >= j and
  // fenceMinDepthFrom[j] the shallowest quote depth of one.
  const fenceCol = new Int32Array(n).fill(-1);
  const fenceDepth = new Int32Array(n);
  const fenceDash = new Uint8Array(n);
  const fenceMarker = new Uint8Array(n);
  const fenceMinFrom = new Int32Array(n + 1).fill(0x7fffffff);
  const fenceMinDepthFrom = new Int32Array(n + 1).fill(0x7fffffff);
  for (let j = n - 1; j >= 0; j--) {
    fenceMinFrom[j] = fenceMinFrom[j + 1];
    fenceMinDepthFrom[j] = fenceMinDepthFrom[j + 1];
    const f = fenceLine(lines[j]);
    if (!f) continue;
    fenceCol[j] = f.col;
    fenceDepth[j] = f.depth;
    fenceDash[j] = f.dash ? 1 : 0;
    fenceMarker[j] = f.marker ? 1 : 0;
    if (f.col < fenceMinFrom[j]) fenceMinFrom[j] = f.col;
    if (f.depth < fenceMinDepthFrom[j]) fenceMinDepthFrom[j] = f.depth;
  }

  const runs = [];
  let covered = 0;     // the end of the last block taken; only moves forward
  let certain = 0;     // the line on which pandoc certainly starts a block
  let consumed = -1;   // the terminator of a block pandoc certainly read
  for (let i = 0; i < n; i++) {
    if (fenceCol[i] < 0 || !fenceDash[i] || i === consumed) continue;
    const depth = fenceDepth[i];
    const col = fenceCol[i];
    if (i + 1 >= n || isBlankAt(lines[i + 1], depth)) continue;
    if (i !== certain && !fenceMarker[i] && isParagraphLine(lines[i - 1])) continue;
    const from = Math.max(i + 1, covered);
    // Unterminated, and known to be: no fence at or left of its column, and
    // none behind fewer `>` markers.
    if (fenceMinFrom[from] > col && fenceMinDepthFrom[from] >= depth) continue;
    let end = n;
    for (let j = from; j < n; j++) {
      if (fenceCol[j] < 0) continue;
      if (fenceDepth[j] < depth || (fenceDepth[j] === depth && (fenceCol[j] === col || fenceCol[j] === 0))) { end = j; break; }
    }
    if (i < covered) {
      runs[runs.length - 1][1] = end;   // nested: closes at `covered` or extends it
    } else {
      runs.push([i + 1, end]);
      // Enforced HERE rather than on the count after the loop: the cost being
      // bounded is the enumeration, and a check after the loop has already paid
      // it. null means "too many" and is distinct from [] meaning "none".
      if (runs.length > MAX_BLOCKS) return null;
      if (i === certain && end < n) { consumed = end; certain = end + 1; }
    }
    covered = end;
    if (end === n) break;
  }
  // Content lines lose their quote markers, so a key inside a blockquote reads
  // as a key. Each line belongs to one block at most, so this is one pass too.
  return runs.map(([s, e]) => lines.slice(s, e).map((l) => {
    const { pos } = stripQuotes(l, Infinity);
    return pos ? l.slice(pos) : l;
  }));
}

// One whitespace character. No quantifier, so a test is O(1) and can never be
// the overlapping-quantifier shape behind the super-linear scans found
// in this file.
const WS = /\s/;
// The line terminators JS regex `.` refuses to match and `$` (no `m`) sits
// after -- \u2028 and \u2029 count too, not just \n and \r. Also unquantified.
const TERM = /[\n\r\u2028\u2029]/;

function unquote(v) {
  // Strip a trailing YAML comment — whitespace, then '#', to end of line.
  //
  // NOT `/\s+#.*$/`, which is the fourth super-linear regex found in this file
  // and the cheapest of them to trigger: `\s+` is greedy and `.replace` retries
  // at every start position, so a run of n spaces with no '#' after it costs
  // n backtracks from each of n positions. Measured through
  // frontMatterPathRefusal on a single front-matter line of
  // `bibliography: a` + n spaces + `b`: 295 ms at 20 KB, 7.8 s at 98 KB,
  // 29.7 s at 195 KB. The loop below is one pass with an unquantified
  // single-character test, and removes exactly what the old expression did:
  // the leftmost '#' preceded by whitespace, and the whole whitespace run in
  // front of it (trimEnd).
  //
  // The scan starts after the last LINE TERMINATOR because that is where the
  // old expression could match: `.` never crosses one and `$` (no `m` flag) is
  // the end of the string, so only a '#' on the last line was ever a comment.
  // Values reaching here are built from single lines, so this never differs in
  // practice; it is here so the two are exactly interchangeable, which a
  // differential fuzz then checks rather than assumes.
  const s = v.trim();
  let from = 0;
  for (let i = s.length - 1; i >= 0; i--) if (TERM.test(s[i])) { from = i + 1; break; }
  let cut = -1;
  for (let i = Math.max(from, 1); i < s.length; i++) {
    if (s[i] === '#' && WS.test(s[i - 1])) { cut = i; break; }
  }
  const t = (cut === -1 ? s : s.slice(0, cut)).trimEnd();
  const m = /^(['"])(.*)\1$/.exec(t);
  return (m ? m[2] : t).trim();
}

function indentOf(line) {
  return /^[ \t]*/.exec(line)[0].length;
}

// A flow sequence — [a, b] — whether written on one line or spread over
// several. `raw` is everything from the '[' to the ']' with newlines already
// collapsed to spaces.
function pushFlow(out, raw) {
  for (const part of raw.replace(/^\[/, '').replace(/\]\s*$/, '').split(',')) {
    const v = unquote(part);
    if (v) out.push(v);
  }
}

// A block-scalar header: '|', '>', and their chomping/indentation indicators
// ('>-', '|+', '>2', '|2-'), optionally followed by a comment. Nothing else
// may be on the line — YAML forbids it, and a value that merely STARTS with
// '>' is a bare scalar we still want checked as one.
const BLOCK_SCALAR = /^[|>][-+0-9]*\s*(?:#.*)?$/;

// Every scalar a key's value could contain: a bare scalar, a flow sequence
// (single- or multi-line), a '>'/'|' block scalar, or the block-list items
// indented beneath it.
function valuesFor(lines, key) {
  const out = [];
  // The key's head ends at its colon; the value is the rest of the line, taken
  // with slice. This was `^(\s*)['"]?key['"]?\s*:\s*(.*)$`, and the tail made it
  // the fifth super-linear scan in this file: `.` stops at U+2028, U+2029 and a
  // lone \r — which then stayed INSIDE a line, since lines split on \r?\n only —
  // so on `bibliography:` + n spaces + `a\u2028b` the `(.*)$` failed and `\s*`
  // gave back one space at a time, each retry re-walking the rest of the line.
  // Measured through frontMatterPathRefusal: 1.0 s at 32 K, 5.0 s at 64 K,
  // 16.5 s at 128 K, quadratic to about four minutes at MAX_METADATA_CHARS —
  // and the line was then ALLOWED, because the failed match meant the key was
  // never seen — and pandoc did read it: those characters are LINE BREAKS to
  // its YAML parser (U+2028, U+2029) or deleted before it parses (\r), so the
  // path in front of one is a whole value. Every quantifier left here is
  // bounded by a fixed token on both sides, so none can re-walk what another
  // walked. The lines reaching here no longer hold any of those characters
  // (frontMatterPathRefusal deletes \r and splitYamlBreaks splits on the
  // rest), but the expressions stay safe without that.
  const head = new RegExp(`^(\\s*)['"]?${key}['"]?\\s*:`, 'i');
  // The last line of the block that carries a ']', found once. A flow sequence
  // opened after it cannot close, and one opened before it cannot need to be
  // followed past it — which is what turns the scan below from a per-head walk
  // to the end of the block into a bounded one. See the flow branch.
  let lastClose = -1;
  for (let k = lines.length - 1; k >= 0; k--) if (lines[k].includes(']')) { lastClose = k; break; }
  let scannedTo = -1;   // how far a flow-sequence scan has already walked
  let bodyTo = 0;       // how far a block scalar's body has already been walked
  for (let i = 0; i < lines.length; i++) {
    const m = head.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const inline = lines[i].slice(m[0].length).trim();
    if (inline.startsWith('[')) {
      // Keep taking lines until the sequence closes: `bibliography: [` with
      // the entries on the lines beneath it is the same value as [a, b].
      //
      // Two things here are about cost, not about YAML, and both were measured
      // on this file. The loop used to re-test the ACCUMULATED buffer for ']'
      // on every iteration, which is O(length) per line, and it ran to the end
      // of the block for every head that never closes — so a block of repeated
      // `bibliography: [` lines was CUBIC: 75 ms at 8 KB, 1.2 s at 24 KB, and
      // 22.6 s at 64 KB, on the Fastify event loop, from one ordinary compile
      // of a Markdown root. Test the newly appended LINE instead, and use the
      // block's last ']' to know in advance whether there is anything to scan
      // towards.
      //
      // `scannedTo` bounds the OTHER shape, which the two changes above do not
      // reach: many heads that all run to ONE closing ']' late in the block.
      // Each of those re-walks and re-splits the same tail, which is quadratic
      // in BYTES rather than in lines — measured after the two fixes above,
      // 873 ms at 64 KB, 3.8 s at 128 KB, and at 400 KB it exhausted the 4 GB
      // heap and aborted the process, which is worse than a slow scan.
      //
      // The skip fires ONLY when one key's unclosed flow sequence runs over
      // another key's head — and that block is not one pandoc will read.
      // Measured against pandoc 3.1.3: two `bibliography: [` heads before the
      // closing ']' give `YAML parse exception ... did not find expected ','
      // or ']'` and the canary bibliography is not dereferenced, while the
      // single-head spelling of the same value IS read — and that one is the
      // first head, so it is never skipped. The skipped head's own line is
      // still checked on its own, which is the part the earlier scan glues to
      // its neighbours rather than splitting cleanly at a comma.
      if (inline.includes(']')) {
        pushFlow(out, inline);
      } else if (lastClose > i) {
        if (i < scannedTo) {
          pushFlow(out, inline);
        } else {
          let raw = inline;
          let j = i + 1;
          for (; j <= lastClose; j++) {
            raw += ` ${lines[j]}`;
            if (lines[j].includes(']')) break;
          }
          scannedTo = j;
          pushFlow(out, raw);
        }
      }
      // else: the sequence never closes inside this block, and that is not an
      // over-scan we are giving up — it is not a value that can ever be read.
      // Measured against pandoc 3.1.3: an unterminated flow sequence fails the
      // whole block with `YAML parse exception ... did not find expected ','
      // or ']'`, the canary bibliography is NOT dereferenced, and the compile
      // stops in stage 1 with pandoc's own message. The terminated spelling of
      // the same value IS read, and is still scanned above.
    } else if (BLOCK_SCALAR.test(inline)) {
      // The value is the lines indented beneath the key, until a dedent.
      //
      // `bodyTo` is the flow branch's `scannedTo` argument in its other form,
      // and it was needed for the same reason: heads at RISING indent each
      // scanned to the end of the block and then built an O(n) folded string,
      // which is quadratic — measured on this file, 95 ms at 48 KB, 677 ms at
      // 250 KB, 3.8 s at 978 KB and 11.4 s at 2 MB, on the event loop, from
      // one ordinary compile of a Markdown root.
      //
      // A head that falls inside an earlier block scalar's body is not a key
      // at all: it is a line of that scalar's TEXT, which is exactly why the
      // earlier scan did not stop at it (its indent was deeper). Its lines
      // were therefore already checked individually by that scan, and the only
      // thing skipping it gives up is a second folded join of a suffix of the
      // same text. Measured against pandoc 3.1.3: a nested `bibliography:`
      // inside a folded scalar is read as characters of the outer value and
      // dereferences nothing.
      if (i >= bodyTo) {
        const parts = [];
        let j = i + 1;
        for (; j < lines.length; j++) {
          if (lines[j].trim() === '') continue;
          if (indentOf(lines[j]) <= indent) break;
          parts.push(lines[j].trim());
        }
        bodyTo = j;
        // Check each line on its own AND the folded value, since '>' joins them
        // with spaces and either form can be the path that gets opened.
        for (const p of parts) out.push(unquote(p));
        if (parts.length > 1) out.push(parts.join(' '));
      }
    } else if (inline) {
      out.push(unquote(inline));
    }
    // Block list: '- item' lines that follow, until a line that is not one.
    // A COMMENT line does not end the list — it is neither an item nor blank,
    // so stopping there let `bibliography:` / `# note` / `- ../refs.bib` hide
    // a traversing path from the scan entirely.
    //
    // The item is matched up to the first character after its dash and the
    // rest is sliced, for the reason the head above is: `/^\s*-\s+(.*)$/` was
    // the sixth super-linear scan, the same overlap (`\s+` against `(.*)$`)
    // with the same trigger — `- ` + n spaces + `a\rb` cost what the head did.
    // unquote trims, so the value is what `(.*)` captured.
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^\s*-\s/.exec(lines[j]);
      if (!item) { const t = lines[j].trim(); if (t === '' || t.startsWith('#')) continue; break; }
      const v = unquote(lines[j].slice(item[0].length));
      if (v) out.push(v);
    }
  }
  return out;
}

// A flow MAPPING — `{title: T, bibliography: ../refs.bib}` — is a whole
// metadata map written on one line, and pandoc honours it. valuesFor's head
// regex is anchored at the start of the line (`^\s*['"]?key`), so a leading
// '{' hid every key inside the braces from the scan. Rather than teach that
// regex about braces, flatten the mapping into one synthetic line per entry
// and let the existing scanner see them unchanged.
//
// The original line is kept as well, so a key whose VALUE is a flow mapping is
// still read the way it was. Nested maps, quoted commas and a mapping spread
// over several lines are not handled — this stays the small line scanner the
// header describes, and an entry split wrongly costs a refusal, not a read.
//
// The shape of the line is decided with string operations and NOT with a
// regex, and that is the whole point of how this reads. The first spelling of
// it was `/^(\s*)(?:[^{}#]*?:\s*)?\{(.*)\}\s*$/`, whose leading `\s*` and
// `[^{}#]*?` can both match a space: on a line of n spaces, a colon and n more
// spaces the engine backtracks quadratically. Measured here through
// frontMatterPathRefusal — 32 KB took 1.0 s and 128 KB took 16.2 s, against
// 0.3-0.7 ms for the scanner it replaced. This function runs on the Fastify
// event loop (compiler.js calls it before the sandbox decision), so those are
// seconds in which no editor socket, no other compile and no MCP call is
// served, and any member or write-scoped agent can put such a line in a .md
// root and press compile. Every test below is a single pass over the line.
function expandFlowMaps(lines) {
  const out = [];
  for (const line of lines) {
    out.push(line);
    const open = line.indexOf('{');
    if (open === -1) continue;
    const body = line.trimEnd();
    if (!body.endsWith('}')) continue;
    // What precedes the '{' must be nothing, or a single `key:`. The character
    // class has no quantifier, so it is one scan and cannot backtrack.
    const head = line.slice(0, open).trim();
    if (head !== '' && !(head.endsWith(':') && !/[{}#:]/.test(head.slice(0, -1)))) continue;
    const indent = line.slice(0, line.length - line.trimStart().length);
    for (const entry of body.slice(open + 1, -1).split(',')) out.push(`${indent}${entry.trim()}`);
  }
  return out;
}

// U+0085 (NEL), U+2028 and U+2029 are line breaks to pandoc's YAML parser —
// YAML 1.1's set, which pandoc 3.1.3 still honours. A key after one of them is
// a key of its own: measured, `title: t` + U+2028 + `bibliography: ../x.bib`
// on ONE markdown line gave pandoc a separate bibliography entry and it cited
// the canary from outside the project, and the same with U+2029 and NEL, and
// with a block-list item after the separator. So the scanner sees each piece
// as a line. A piece that is not a key only adds a line to scan, so this can
// only add refusals; one split per line, so each character is walked once.
const YAML_BREAK = /[\u0085\u2028\u2029]/;
function splitYamlBreaks(lines) {
  const out = [];
  for (const line of lines) {
    // A loop, not out.push(...pieces): a spread passes every piece as a call
    // argument, and V8 bounds those — measured, ~120,000 U+2028 on one line, a
    // 260 KB block under the metadata ceiling, threw `RangeError: Maximum call
    // stack size exceeded` out of frontMatterPathRefusal, and the compile failed
    // as "could not start" with a stack trace in the log instead of scanning.
    if (YAML_BREAK.test(line)) for (const piece of line.split(YAML_BREAK)) out.push(piece);
    else out.push(line);
  }
  return out;
}

export function frontMatterPathRefusal(source) {
  // pandoc deletes every '\r' before it parses, a lone one included, so
  // `bibli\rography:` is a bibliography key to it and `.\r./x.bib` is `../x.bib`
  // (both measured against pandoc 3.1.3: each read a canary outside the
  // project past this scanner, which kept the '\r'). Do the same, first.
  // CRLF is just the commonest case of it.
  //
  // The line count is before the split, because the split is what this bounds.
  // indexOf allocates nothing, and the split is on '\n' alone, so counting '\n'
  // counts the lines it produces.
  const src = String(source ?? '').replaceAll('\r', '');
  let lineCount = 1;
  for (let i = src.indexOf('\n'); i !== -1; i = src.indexOf('\n', i + 1)) lineCount++;
  if (lineCount > MAX_SOURCE_LINES) {
    return `this document has ${lineCount} lines, more than the ${MAX_SOURCE_LINES} the `
      + 'front-matter check will read — refusing to compile. Finding the metadata blocks means '
      + 'reading every line of the document, so the length is bounded before that read rather '
      + 'than after it, and the check is not skipped for a long document. A manuscript at the '
      + 'file-size limit is on the order of a hundred thousand lines; a document over this one '
      + 'averages fewer than ten characters a line.';
  }
  const blocks = enumerateBlocks(src);
  if (blocks === null) {
    return `this document opens more than ${MAX_BLOCKS} YAML metadata blocks — refusing to `
      + 'compile. pandoc merges every "---" block in a document into one metadata map, and a '
      + 'real document has one or two. If these are thematic breaks rather than metadata, write '
      + 'them as "***", or put a blank line after each: a "---" line with text straight after '
      + 'it opens a metadata block for this check unless the line before it is plain prose.';
  }
  if (!blocks.length) return null;
  // Over the ceiling, REFUSE — do not skip the scan. Skipping would be a
  // bypass, and a bypass reachable by padding is exactly what a length cap on
  // any one of the scans above would have been; this is the same posture
  // sandbox.js takes for a Markdown root, which fails closed rather than
  // degrading. The check itself is one pass over lines already in memory.
  let chars = 0;
  for (const block of blocks) for (const line of block) chars += line.length + 1;
  if (chars > MAX_METADATA_CHARS) {
    return `this document's YAML metadata blocks total ${chars} characters, more than the `
      + `${MAX_METADATA_CHARS} the front-matter check will examine — refusing to compile. That `
      + 'check is what keeps bibliography:, csl: and citation-abbreviations: from pointing '
      + 'outside the project, so it is not skipped for a large document and the compile stops '
      + 'instead. Real front matter is a small fraction of this. If this document has no '
      + 'metadata that large, the likely cause is two "---" lines far apart in the body: a '
      + '"---" line with text straight after it opens a metadata block for this check unless '
      + 'the line before it is plain prose, so write thematic breaks as "***", or put a blank '
      + 'line after them.';
  }
  for (const block of blocks) {
    const lines = expandFlowMaps(splitYamlBreaks(block));
    for (const key of KEYS) {
      for (const value of valuesFor(lines, key)) {
        // file: is the ONLY scheme that denotes a local filesystem path. Other
        // schemes (http, https, ftp, etc) are network URLs that the sandbox blocks;
        // pandoc fails to fetch them with its own message. But file:, file://, or
        // file:/// are all resolved as local paths by pandoc, and any of them
        // defeat the absolute-path check by spelling it differently:
        //   file:/etc/passwd bypasses startsWith('/') (no slash after colon)
        //   file:///etc/passwd bypasses startsWith('/') (scheme prefix)
        // Refuse file: in any slash form, case-insensitively. The existing
        // startsWith('/') and include('..') checks correctly leave alone
        // relative names like 'my:file.bib' and 'C:\refs.bib' that happen to
        // contain colons or backslashes but are not file: URIs — neither
        // check matches them, and pandoc resolves them relative to the
        // project like any other relative path.
        if (/^file:/i.test(value)) {
          return `${key}: "${value}" — file: URIs are refused because pandoc `
            + 'resolves them as local filesystem paths, which must be inside the project.';
        }
        // https: and http: URLs are not filesystem paths, and the sandbox has no
        // network anyway — pandoc will fail to fetch them with its own message.
        const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
        if (schemeMatch) {
          const scheme = schemeMatch[1].toLowerCase();
          if (scheme === 'https' || scheme === 'http') continue;
          return `${key}: "${value}" — scheme "${scheme}:" is refused because pandoc `
            + 'resolves it as a local filesystem path, which must be inside the project.';
        }
        const bad = value.startsWith('/')
          || value.split(/[/\\]/).includes('..')
          || value.startsWith('~');
        if (bad) {
          return `${key}: "${value}" must be a path inside the project — `
            + 'absolute paths, "~" and ".." are refused, because pandoc reads this '
            + 'file directly and TeX\'s own path restrictions do not apply to it.';
        }
      }
    }
  }
  return null;
}
