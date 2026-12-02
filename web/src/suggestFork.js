// Turning a saved draft back into edits on a freshly seeded fork.
//
// Entering suggest mode seeds the fork from the SHARED document — a true fork,
// sharing every struct, which is what makes a coauthor's arriving edit merge
// and their caret render. But if you already have an open change-set on this
// path, the fork then holds the shared text and not your draft, and the first
// debounced save would send that fork text as your new proposed content —
// wiping every suggestion you had already made on this file.
//
// So the draft is re-applied after seeding, and it is re-applied from the
// LOCATED hunks rather than from the stored proposed text. That is the whole
// reason this module takes locateHunks' output: the base of a change-set is
// frozen at first touch, so the stored proposed text is written in a coordinate
// system that may have moved, while locateHunks is precisely the function that
// re-anchors a hunk to the text as it is right now. Seeding and rendering then
// use one answer instead of two that can disagree.
//
// Pure on purpose — no Yjs, no React, no CodeMirror — so e2e-regressions.mjs
// can drive it in process the way it already drives trackedChanges.js.

/**
 * seedEdits(text, hunks) -> Array<{from, to, insert}>, descending by `from`.
 *
 * `hunks` are locateHunks() records for ONE path — the reader's own change-set.
 * The result is applied bottom-up, which is why it comes back sorted that way:
 * applying an edit changes every offset after it, and going backwards means no
 * edit ever has to be remapped. A conflicted hunk, a hunk whose span cannot fit
 * `text` at all, and an edit that would neither delete nor insert anything are
 * all left out rather than passed through.
 */
export function seedEdits(text, hunks) {
  const len = text.length;
  const edits = [];
  for (const h of hunks ?? []) {
    // A hunk whose context could not be found reports from/to of 0 and no
    // text. Applying it would splice its insertion over the head of the file,
    // which is the "shown somewhere other than where it is" failure in its
    // most literal form. The applier refuses such a hunk too.
    if (h.conflict) continue;
    // A record whose span cannot fit this text at all — more than the one
    // phantom newline past the end that a newline-less last line accounts
    // for — is not a stale offset to clamp, it is a hunk located against a
    // DIFFERENT text than the one it is about to be applied to (draftHunks
    // are located against the copy the last fetch returned; this fork can
    // have moved since). Editor.jsx's decoration pass refuses the same
    // record the same way, before it ever clamps (Editor.jsx:176) — mirror
    // that here rather than clamp something that was never about this text.
    if (h.from < 0 || h.to > len + 1 || h.to < h.from) continue;
    // locateHunks reports `to` as text.length + 1 for a hunk covering the last
    // line of a file that does not end in a newline — the phantom newline its
    // line-offset table assumes. Y.Text.delete throws on a length past the end,
    // so clamp here rather than at three call sites.
    //
    // Only the `to` side of this can still fire. The guard above already
    // refuses every record outside `[0, len + 1]`, so `Math.max(0, …)` and
    // `Math.max(from, …)` are unreachable defence in depth — kept because the
    // guard and the clamp answer different questions and a later edit to one
    // should not silently remove the floor under the other.
    const from = Math.max(0, Math.min(h.from, len));
    const to = Math.max(from, Math.min(h.to, len));
    // `inserted` ends EVERY line with a newline, the last one included,
    // whether or not the draft actually ends in one — so it has to be trimmed
    // for a draft that does not. The question is about the DRAFT, and the only
    // thing that answers it is jsdiff's `\ No newline at end of file` marker,
    // which `locateHunks` now reads and carries as `noNewlineNew`.
    //
    // Keying this on the clamp instead — `h.to > len`, which is a fact about
    // the BASE — was measured wrong in both directions over 41,511 generated
    // pairs: it over-fired on "base has no trailing newline, draft does",
    // dropping a newline the author typed by pressing Enter at the end of the
    // file, and it never fired on "base has one, draft does not", putting back
    // a newline the author had deleted. The two sides are independent, and
    // `inserted` on its own carries no information about either.
    //
    // The server decides the same question the same way: `noNewlineSides` in
    // proposals.js feeds `applyToBase`, which sets the whole result's trailing
    // newline from it. This is the client's half of that agreement.
    //
    // And it is trimmed only when this SPAN reaches the end of the text being
    // spliced. `noNewlineNew` is a property of the base->draft patch; whether
    // that final newline is fabricated in THIS splice is a property of the
    // FORK, and the two coincide only when the span ends at the fork's end of
    // text. They come apart exactly where this module says they do — the hunks
    // are located against the copy the last fetch returned while the fork has
    // moved on — and there the trim deleted a line break present in both the
    // fork and the draft, gluing the suggested line to the one after it.
    // Measured: base 'one\ntwo\nthree' with a draft editing the last line, a
    // fork that has since gained 'four', produced 'one\ntwo\nTHREEfour'.
    //
    // `>=`, not `>`: `to === len` is the legitimate "the base ended with a
    // newline, the draft removes it" case and must still trim.
    let insert = h.inserted ?? '';
    if (h.noNewlineNew && to >= len && insert.endsWith('\n')) insert = insert.slice(0, -1);
    // An edit that neither deletes nor inserts is not an edit. Keeping it
    // would let it claim the overlap floor below and silently drop a real
    // edit behind it — a fork the next flush sends as the unchanged shared
    // text, the exact data loss this module exists to prevent.
    if (to === from && !insert) continue;
    edits.push({ from, to, insert });
  }
  edits.sort((a, b) => b.from - a.from);
  // Two hunks of one change-set do not normally overlap — structuredPatch
  // produces disjoint hunks and locateHunks trims each to its own changed
  // lines — and clamping above cannot manufacture an overlap either: both
  // clamps are monotone, so two spans disjoint before clamping stay disjoint
  // after. The real source of a genuine overlap is that `hunks` can be
  // located against a DIFFERENT snapshot than `text`: draftHunks are located
  // against the copy the last fetch returned, while this function runs
  // against the live fork text at the moment suggest mode is entered, and a
  // coauthor's edit in that window can move offsets underneath the located
  // spans. Keep the first of any overlapping pair, scanning bottom-up so
  // "first" means the later one in the document, whose offsets are still
  // valid. `>`, not `>=`: two edits that only touch at a shared boundary
  // (one's `to` equals the next's `from`) are adjacent, not overlapping, and
  // both must survive.
  const kept = [];
  let floor = Infinity;
  for (const e of edits) {
    if (e.to > floor) continue;
    kept.push(e);
    floor = e.from;
  }
  return kept;
}
