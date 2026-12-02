// Which parts of a suggest-mode fork are the READER'S OWN unsent text.
//
// In suggest mode the editor is bound to a fork of the shared document, and
// what you type there looks exactly like what was already in the file. That is
// the one moment you most need to be told your keystrokes are not reaching
// anybody, and the screen said the least — only the mode switch in the header
// distinguished the two states.
//
// The fork answers it for free. `Y.applyUpdate` gives the fork its own
// clientID, so every struct it creates locally is stamped with it, while an
// update forwarded in from a coauthor keeps the clientID it was authored
// under. So "text I typed" is exactly "structs this doc created" — no diff
// against the shared text, and no per-keystroke walk of anything but the
// document's own item list.
//
// Measured on the installed yjs before this was written: 0.038 ms on a 122 KB
// document pasted in whole, 0.004 ms on 60 KB typed a character at a time, and
// 0.339 ms on a deliberately fragmented 127 KB document with 10,015 items.
// Yjs coalesces sequential typing, which is why the ordinary cases are the
// cheap ones and the expensive one has to be constructed.
//
// DELETIONS need the other function below, and a different question, because
// Yjs does not record who performed a deletion: a removed run carries the id
// of whoever originally WROTE it, so the clientID that answers insertions
// cannot answer this. What answers it is the SHARED document — see
// localDeletions.
//
// Pure of React and CodeMirror on purpose, so e2e-regressions.mjs can drive it
// against real Yjs the way it drives trackedChanges.js.

/**
 * localRanges(ytext, clientID) -> Array<{from, to}>, ascending, non-overlapping.
 *
 * Character offsets into `ytext`'s current string. Adjacent runs are coalesced,
 * because Yjs splits an item whenever something is inserted inside it and two
 * touching marks would otherwise draw as two underlines with a seam.
 */
export function localRanges(ytext, clientID) {
  if (!ytext || clientID == null) return [];
  const out = [];
  let index = 0;
  // The item list, not toDelta(): a snapshot diff answers "what changed since
  // then", which is a different question — a coauthor's edit merged into the
  // draft comes back as an addition under it. Measured, not assumed.
  for (let item = ytext._start; item; item = item.right) {
    // A deleted item occupies no offsets in the current string, so it neither
    // contributes a range nor advances the index.
    if (item.deleted) continue;
    if (item.id.client === clientID) {
      const last = out[out.length - 1];
      if (last && last.to === index) last.to = index + item.length;
      else out.push({ from: index, to: index + item.length });
    }
    index += item.length;
  }
  return out;
}

/**
 * buildSharedIndex(sharedText) -> an opaque index of the SHARED document.
 *
 * Split out from localDeletions and cached by the caller, because everything
 * in it depends on the shared document alone and so changes only when a
 * COAUTHOR edits — which is orders of magnitude rarer than a keystroke.
 * Measured on a fragmented 127 KB document: `toString()` 1.692 ms and the
 * index-and-sort 4.285 ms, against 0.1 ms for the per-keystroke half. Rebuilt
 * on every remote update and on nothing else.
 *
 * Sorted by clock so the overlap search can bisect. Document order is NOT
 * clock order — a client that goes back and inserts earlier in the file writes
 * a higher clock at a lower offset — so the sort is load-bearing.
 */
export function buildSharedIndex(sharedText) {
  const byClient = new Map();
  if (!sharedText) return { byClient, str: '' };
  let at = 0;
  for (let item = sharedText._start; item; item = item.right) {
    if (item.deleted) continue;
    let list = byClient.get(item.id.client);
    if (!list) byClient.set(item.id.client, (list = []));
    list.push({ clock: item.id.clock, len: item.length, at });
    at += item.length;
  }
  for (const list of byClient.values()) list.sort((a, b) => a.clock - b.clock);
  return { byClient, str: sharedText.toString() };
}

/**
 * localDeletions(forkText, sharedIndex) -> Array<{at, text}>, ascending by `at`.
 *
 * What the reader has removed from their draft, and what it said. `at` is an
 * offset into the FORK's current string — the gap the text used to occupy.
 *
 * The test is "deleted here, still live THERE". Every coauthor deletion is
 * forwarded into the fork, so it is deleted in both and is correctly not the
 * reader's; a deletion the reader made never leaves the fork, so the shared
 * document still has both the item and its text. That second part is why the
 * shared side is a parameter rather than an implementation detail: Yjs
 * replaces a deleted item's content with a tombstone that keeps its LENGTH but
 * not its characters, so the fork cannot say what it used to hold and the text
 * has to be read from the copy that still has it.
 *
 * Item identity is what makes the two sides comparable: a fork tombstone and
 * the shared item it came from share a (client, clock) range even when one
 * side has since split the item, which happens whenever anything is inserted
 * inside it. So the ranges are intersected on clock, never matched on equality.
 */
export function localDeletions(forkText, sharedIndex) {
  if (!forkText || !sharedIndex) return [];
  const { byClient, str } = sharedIndex;
  const out = [];
  let index = 0;
  for (let item = forkText._start; item; item = item.right) {
    if (!item.deleted) { index += item.length; continue; }
    const spans = byClient.get(item.id.client);
    if (!spans) continue;                    // nothing of this author is live there
    const from = item.id.clock;
    const to = from + item.length;
    // Leftmost span whose clock range ends after `from`.
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].clock + spans[mid].len <= from) lo = mid + 1; else hi = mid;
    }
    let text = '';
    for (let k = lo; k < spans.length && spans[k].clock < to; k++) {
      const sp = spans[k];
      const a = Math.max(from, sp.clock);
      const b = Math.min(to, sp.clock + sp.len);
      if (b <= a) continue;                  // no overlap in clock space
      text += str.slice(sp.at + (a - sp.clock), sp.at + (b - sp.clock));
    }
    // Empty means the shared document has it deleted too — a coauthor removed
    // it, not this reader — so it is not theirs to be shown.
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.at === index) last.text += text;   // adjacent tombstones read as one gap
    else out.push({ at: index, text });
  }
  return out;
}
