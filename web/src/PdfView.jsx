import React, { useEffect, useRef, useState } from 'react';

const DPI = 110; // must match server-side pdftoppm -r

// Page-image PDF viewer with SyncTeX both ways.
//   click        -> onJumpToSource({file, line})            (put the caret there)
//   double-click -> onJumpToSource({..., select: true})     (select the line)
// `locate` {page, x, y, w, h, ts} is the reverse direction: a box resolved from
// the editor's selection, drawn over the page and scrolled into view.
//
// The pane renders page IMAGES, so there is no text layer to select in — the
// PDF side of this is point-and-box, not text selection.
//
// BOTH directions need `sourceMap`, which the caller derives from the root
// document's format (App.jsx's hasSourceMap, mirroring server/src/docformat.js).
// A Typst build emits no SyncTeX and nothing standing in for one, so without
// this every click on the page fired a /synctex/edit that could only 404 —
// swallowed by the `r.ok` test below — under a crosshair cursor and a tooltip
// promising a caret that was never going to move. It has NO default on
// purpose: a call site that forgets it loses click-to-source, which is the
// harmless direction to fail in; defaulting it to true is the same "absence
// means capable" inference that shipped `locate in PDF` enabled on Typst.
export default function PdfView({ projectId, stamp, onJumpToSource, locate, sourceMap }) {
  const [info, setInfo] = useState(null);
  const [sizes, setSizes] = useState({}); // page -> {w, h} natural px
  const scrollRef = useRef(null);
  const pageRefs = useRef({});

  useEffect(() => {
    let alive = true;
    fetch(`/api/projects/${projectId}/pdf/info?t=${stamp}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((i) => alive && setInfo(i));
    return () => { alive = false; };
  }, [projectId, stamp]);

  useEffect(() => {
    if (!locate || !pageRefs.current[locate.page]) return;
    const el = pageRefs.current[locate.page];
    const nat = sizes[locate.page];
    if (!nat) {
      // Pages load lazily now, so the target may not have been fetched yet and
      // its natural size is unknown. Bring the page itself into view — that is
      // what makes the browser load it — and let this effect run again when
      // its size arrives (the second dependency) to land on the exact line.
      scrollRef.current?.scrollTo({ top: Math.max(0, el.offsetTop - 20) });
      return;
    }
    const yFrac = (locate.y * DPI / 72) / nat.h;
    const target = el.offsetTop + yFrac * el.offsetHeight - 120;
    scrollRef.current?.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [locate, sizes[locate?.page]]);

  // The shape an unloaded page is held open at. Without it every lazy image is
  // zero-height, all of them sit inside the viewport at once, and the browser
  // loads the whole document anyway. Any page already loaded is the best guess
  // for the rest (a paper is one page size throughout); A4 until then.
  const known = Object.values(sizes)[0];
  const placeholderRatio = known ? `${known.w} / ${known.h}` : '210 / 297';

  // A double-click also emits two clicks. Fired immediately, all three race on
  // the network and a single-click caret can land AFTER the double-click's
  // range, wiping the selection it was asked for. Hold the single click until
  // the double-click window has passed.
  const clickTimer = useRef(null);
  useEffect(() => () => clearTimeout(clickTimer.current), []);

  if (!info) return <div className="empty">compile to see the PDF</div>;

  const resolve = async (page, img, clientX, clientY, select) => {
    const rect = img.getBoundingClientRect();
    const nat = sizes[page];
    if (!nat) return;
    const xPt = ((clientX - rect.left) / rect.width) * nat.w * 72 / DPI;
    const yPt = ((clientY - rect.top) / rect.height) * nat.h * 72 / DPI;
    const r = await fetch(
      `/api/projects/${projectId}/synctex/edit?page=${page}&x=${xPt.toFixed(2)}&y=${yPt.toFixed(2)}`
    );
    if (r.ok) onJumpToSource({ ...(await r.json()), select });
  };

  const onSingle = (page, e) => {
    const { currentTarget: img, clientX, clientY } = e;
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => resolve(page, img, clientX, clientY, false), 250);
  };
  const onDouble = (page, e) => {
    clearTimeout(clickTimer.current);
    resolve(page, e.currentTarget, e.clientX, e.clientY, true);
  };

  return (
    <div className="pdf-scroll" ref={scrollRef}>
      {Array.from({ length: info.pages }, (_, i) => i + 1).map((n) => (
        <div key={n} className="pdf-page" ref={(el) => (pageRefs.current[n] = el)}>
          {/* src keyed on the compile alone: `stamp` changes on every unrelated
              re-render and would re-fetch (and re-rasterize) each page */}
          <img
            src={`/api/projects/${projectId}/pdf/page/${n}?c=${info.compileId}`}
            alt={`page ${n}`}
            // Only the pages on screen are fetched. Each fetch of a page not
            // yet rastered for this PDF is a poppler child on the server and
            // a unit of the per-user render quota, and loading all of them
            // after every compile is what exhausted it on a long paper.
            loading="lazy"
            title={sourceMap ? 'click to put the caret on this line · double-click to select it' : undefined}
            onLoad={(e) => setSizes((s) => ({ ...s, [n]: { w: e.target.naturalWidth, h: e.target.naturalHeight } }))}
            // .pdf-page img carries `cursor: crosshair` in style.css, which is
            // the page ADVERTISING that a click resolves to a point in the
            // source. Overridden inline rather than by a class because the
            // stylesheet is not this component's to extend.
            style={{
              ...(sourceMap ? null : { cursor: 'default' }),
              // `auto <ratio>`: the image's own shape once it has one, the
              // placeholder's until then
              aspectRatio: `auto ${placeholderRatio}`,
            }}
            onClick={sourceMap ? (e) => onSingle(n, e) : undefined}
            onDoubleClick={sourceMap ? (e) => onDouble(n, e) : undefined}
          />
          {locate?.page === n && sizes[n] && (
            // the real extent of the line, from synctex's W/H — a bare tick at
            // the baseline could not show WHICH text the selection maps to
            <div className="synctex-box" style={{
              top: `${((locate.y * DPI / 72) / sizes[n].h) * 100}%`,
              left: `${((locate.x * DPI / 72) / sizes[n].w) * 100}%`,
              width: `${Math.max(((locate.w * DPI / 72) / sizes[n].w) * 100, 0.6)}%`,
              height: `${Math.max(((locate.h * DPI / 72) / sizes[n].h) * 100, 0.4)}%`,
            }} />
          )}
        </div>
      ))}
    </div>
  );
}
