// Where each hunk of an open change-set sits in the CURRENT document text.
//
// This is the renderer's half of a contract whose other half is applyHunk in
// server/src/proposals.js: both find a hunk by matching its old block outward
// from oldStart, bounded the same way — 500 lines, and never further than the
// document itself is long (findBlock, below). If they ever disagree, a
// reviewer accepts a change somewhere other than where it was shown to them,
// which is the one failure this feature cannot have.
//
// Pure on purpose — no React, no CodeMirror — so e2e-regressions.mjs can drive
// it in process the way it already drives fileTree.js.
//
// locateHunks(text, files, opts) -> Array<{
//   path, hunkId, from, to, inserted, removed, conflict,
//   author, proposalId, version, since,
//   noNewlineNew,
// }>
// `from`/`to` are character offsets into `text`, spanning only the lines
// that actually change — not the bracketing context the search below also
// matches against. The line-offset table assumes every line is followed by a
// newline, so a hunk covering the LAST line of a file that does not end in one
// reports `to` as exactly `text.length + 1` — one past the end, the phantom
// newline. A consumer must clamp to `text.length` rather than treat it as out
// of range; Editor.jsx does, and #TC6 pins the number.
// `inserted` is the text the hunk adds and `removed` the
// text it takes away, likewise trimmed to the real edit; `conflict` is true
// when the hunk's context could not be found within the drift bound.
// `author`, `proposalId`, `version` and `since` are not derived from the
// hunk at all — they are carried straight through from `opts` onto every
// record this call produces, because Task 5 (the CodeMirror decoration
// layer) needs all four back per hunk: `author` for the gutter marker and
// hover card, `proposalId` and `version` because accepting a hunk through
// the resolve route requires both, and `since` to show a suggestion's age.
const MAX_DRIFT = 500;

// The full old-side block (context + removed, in order) that findBlock
// matches against — this is what applyHunk also matches against, and the
// span the search agreement in the module comment above is about.
const oldBlock = (h) => h.lines.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => l.slice(1));

// A hunk's `lines` bracket the real edit with unchanged context (structuredPatch's
// own convention — up to `context` lines on each side, so applyHunk's search has
// something to anchor on even right at a file's edge). That bracketing context is
// exactly what findBlock/applyHunk both match against — see below — but it is
// NOT what a reader wants underlined or struck through: the context is already
// sitting in the document, unchanged, on either side of the highlighted span.
// changeExtent finds where inside the old-side block (the same context+removed
// sequence findBlock matches, in the same order) the actual change starts and
// ends, so from/to/removed/inserted can be trimmed to just that.
//
// `leadOld` counts the old-side (context or removed) lines before the first
// changed line — the offset to add to a match position `at` to land on the
// real edit rather than its leading context. `oldCore`/`newCore` are the
// old/new text of the changed region itself. A hunk with two separate edits
// close enough to share one context window still returns a single span: the
// core runs from the first changed line to the last, so any context sitting
// between two edits is swept in along with them rather than split into two
// ranges — this module's contract is one span per hunk id.
//
// A changed line is one prefixed '-' or '+' — NOT merely "not context". The
// difference is `\ No newline at end of file`, which structuredPatch emits as
// a '\'-prefixed pseudo-line inside any hunk touching the end of a file that
// does not end in a newline (measured, jsdiff via server/node_modules):
//
//   base 'one\ntwo\nthree' -> 'ONE\ntwo\nthree'
//     [ '-one', '+ONE', ' two', ' three', '\\ No newline at end of file' ]
//
// Read as a change, that trailing marker made the backward scan below run to
// the end of the hunk, so a one-word edit to line 1 reported the WHOLE file as
// removed and the span overran the document — after which the renderer's own
// range guard dropped the hunk and drew nothing at all. The three filters
// further down already ignore the marker (it is neither ' ', '-' nor '+'), and
// so does oldBlock above, which is why the applier never shared this: its own
// search filters the marker out and noNewlineSides handles it explicitly.
const isChanged = (l) => l[0] === '-' || l[0] === '+';

// Which SIDE of this hunk lacks a trailing newline, read off the same
// `\ No newline at end of file` pseudo-line the comment above tells you to
// ignore for the purpose of finding the changed extent. It is ignorable there
// and load-bearing here, so it is read once and carried on the record.
//
// The rule is `noNewlineSides` in server/src/proposals.js, and it is copied
// rather than re-derived because that function and this one must agree: the
// server's applyToBase decides the whole result's trailing newline from it, and
// a consumer of these records that guessed differently would write back a file
// whose last byte disagrees with what the reviewer accepted. jsdiff emits the
// marker as its own array element immediately after the content line it
// comments on, and that line's prefix says which side it is about — ' ' means
// both sides share the ending, '-' the old side only, '+' the new side only,
// and jsdiff emits it twice when both lack one and the content changed too.
// At most one hunk in a file can carry it, since only the hunk covering the
// last line can.
function noNewlineSides(lines) {
  let old = false, next = false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i][0] !== '\\') continue;
    const prev = lines[i - 1][0];
    if (prev === ' ') { old = true; next = true; }
    else if (prev === '-') old = true;
    else if (prev === '+') next = true;
  }
  return { old, next };
}

function changeExtent(h) {
  const n = h.lines.length;
  let fi = h.lines.findIndex(isChanged);
  let li = -1;
  if (fi < 0) {
    // Degenerate: a hunk with no changed lines at all. Nothing to highlight;
    // park the (zero-width) span at the end of the old-side block.
    fi = n;
  } else {
    for (let i = n - 1; i >= fi; i--) if (isChanged(h.lines[i])) { li = i; break; }
  }
  const before = h.lines.slice(0, fi);
  const core = li < 0 ? [] : h.lines.slice(fi, li + 1);
  const after = li < 0 ? h.lines.slice(fi) : h.lines.slice(li + 1);
  const leadOld = before.filter((l) => l[0] === ' ' || l[0] === '-').length;
  const oldCore = core.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => l.slice(1));
  const newCore = core.filter((l) => l[0] === ' ' || l[0] === '+').map((l) => l.slice(1));
  // How many lines follow the core — the TRAILING context. A non-zero count
  // means the core does not reach the end of the file, so the newline
  // `oldCore`/`newCore` put after their last line is a real separator and not
  // the fabricated one the no-newline marker is about.
  //
  // ONE count, not one per side, and that is a fact about the shape rather
  // than a simplification: `li` is the LAST changed line, so everything after
  // it is context — ' ' lines, plus the '\' marker the filter ignores — and a
  // context line belongs to both sides. Measured over 4,000 generated pairs, a
  // per-side pair never once differed. Two counts implied an asymmetry
  // `structuredPatch` cannot produce, which is the kind of comment this file
  // has already been wrong about twice.
  const tailContext = after.filter((l) => l[0] === ' ').length;
  return { leadOld, oldCore, newCore, tailContext };
}

function findBlock(lines, want, near) {
  if (!want.length) return Math.min(Math.max(near, 0), lines.length);
  // The radius is capped by the document's own length as well as by MAX_DRIFT,
  // because applyHunk caps it that way (`Math.min(MAX_DRIFT,
  // Math.max(lines.length, 1))`) and the two must ask the same question.
  // Searching the full 500 unconditionally is not merely wasted work on a
  // short file: measured against a heavily truncated document, the renderer
  // located a hunk at a distance the applier's narrower loop never reaches, so
  // the reader saw an underline over text that accepting would refuse. It
  // fails safe — the accept comes back 'conflict' and the card says so, and
  // nothing is written — but "fails safe" is not "agrees", and agreement is
  // the contract this module's header states.
  const maxDrift = Math.min(MAX_DRIFT, Math.max(lines.length, 1));
  for (let d = 0; d <= maxDrift; d++) {
    for (const at of d === 0 ? [near] : [near - d, near + d]) {
      if (at < 0 || at + want.length > lines.length) continue;
      let ok = true;
      for (let i = 0; i < want.length && ok; i++) if (lines[at + i] !== want[i]) ok = false;
      if (ok) return at;
    }
  }
  return -1;
}

// The key a rendered hunk is addressed by — in the DOM (`data-hunk`) and in
// the card lookup — and NOT the hunk id on its own. `mintHunkId` hashes the
// hunk's own lines and scopes uniqueness to ONE proposal, so two people
// suggesting a byte-identical edit to one path mint the same `<path>#<hash>`;
// keyed on that alone, a click on either resolved to whichever record the
// lookup happened to find first, and the card named one of the two authors
// arbitrarily. Attribution is the whole point of the card, so the proposal is
// part of its address. Exported so the renderer and the card cannot spell it
// differently, which is the way this bug comes back.
export function hunkKey(h) {
  return `${h.proposalId ?? ''}#${h.hunkId}`;
}

export function locateHunks(text, files, opts = {}) {
  const lines = text.split('\n');
  // character offset of the start of each line
  const offset = [0];
  for (let i = 0; i < lines.length; i++) offset.push(offset[i] + lines[i].length + 1);

  const out = [];
  for (const f of files ?? []) {
    for (const h of f.hunks ?? []) {
      const want = oldBlock(h);
      const at = findBlock(lines, want, h.oldStart - 1);
      if (at < 0) {
        out.push({
          path: f.path, hunkId: h.id, from: 0, to: 0, inserted: '', removed: '',
          author: opts.author ?? null, authorKey: opts.authorKey ?? null,
          proposalId: opts.proposalId ?? null,
          version: opts.version ?? null, since: opts.since ?? null, conflict: true,
          // Nothing was located, so there is no text whose ending this could
          // describe. False rather than absent, so every record has the shape.
          noNewlineNew: false,
        });
        continue;
      }
      const { leadOld, oldCore, newCore, tailContext } = changeExtent(h);
      // The marker describes the HUNK's last line; `inserted`/`removed` hold
      // only the changed CORE. When trailing context follows the core, the
      // core's final newline separates it from that context and is real, so
      // the marker says nothing about the text this record actually carries.
      const noNl = noNewlineSides(h.lines);
      out.push({
        path: f.path,
        hunkId: h.id,
        from: offset[at + leadOld],
        to: offset[at + leadOld + oldCore.length],
        inserted: newCore.map((l) => l + '\n').join(''),
        removed: oldCore.map((l) => l + '\n').join(''),
        author: opts.author ?? null,
        authorKey: opts.authorKey ?? null,
        proposalId: opts.proposalId ?? null,
        version: opts.version ?? null,
        since: opts.since ?? null,
        conflict: false,
        // `inserted` above ends EVERY line with '\n', including the last one,
        // whether or not the draft actually does. This says when it is lying
        // ABOUT THE TEXT ON THIS RECORD — the marker, plus "the core runs to
        // the end of the file". seedEdits trims that final newline exactly
        // when this is true AND the span reaches the end of the text it is
        // splicing into, which is a separate question about the FORK.
        //
        // There is deliberately no `noNewlineOld`. `removed` is rendered as a
        // strike-through and never written back, so nothing needs to know
        // whether ITS last newline is real; carrying the answer anyway left a
        // field every consumer ignored, which reads as a contract and is not.
        noNewlineNew: noNl.next && tailContext === 0,
      });
    }
  }
  return out;
}
