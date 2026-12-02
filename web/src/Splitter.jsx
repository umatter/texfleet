import React, { useCallback, useEffect, useRef, useState } from 'react';

// Resizable layout tracks.
//
// The Editorial grid is already ruled by hairlines, so the hairline IS the
// handle — no gutters, no grips, nothing added to the composition. What changes
// is the hit area (invisible, a few px either side of the rule) and the colour
// on hover, which is how the rest of this UI signals "actionable".
//
// Sizes live in CSS custom properties on .app so the grid stays declarative,
// and persist per browser so a reload does not undo the reader's layout.

const store = {
  raw(key) {
    try { return localStorage.getItem(`tf.layout.${key}`); } catch { return null; } // private mode / blocked storage
  },
  get(key, fallback) {
    const v = Number(store.raw(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  },
  set(key, value) {
    try { localStorage.setItem(`tf.layout.${key}`, typeof value === 'number' ? String(Math.round(value)) : String(value)); } catch { /* not important enough to fail on */ }
  },
};

// For layout choices that are not track sizes — which panes are shown, whether
// the rail is folded. Same persistence, arbitrary (string) values.
export function usePersistedState(key, fallback, allowed) {
  const [value, setValue] = useState(() => {
    const v = store.raw(key);
    return v !== null && (!allowed || allowed.includes(v)) ? v : fallback;
  });
  const set = useCallback((v) => { setValue(v); store.set(key, v); }, [key]);
  return [value, set];
}

export function useLayout(defaults) {
  const [size, setSize] = useState(() =>
    Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, store.get(k, v)])));
  const set = useCallback((key, value) => {
    setSize((s) => (s[key] === value ? s : { ...s, [key]: value }));
    store.set(key, value);
  }, []);
  const reset = useCallback((key) => set(key, defaults[key]), [set, defaults]);
  return [size, set, reset];
}

// axis 'x' → a vertical rule dragged left/right; 'y' → a horizontal one dragged up/down.
export default function Splitter({ axis, onMove, onReset, label }) {
  const [dragging, setDragging] = useState(false);
  const ref = useRef(null);

  const down = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    ref.current?.setPointerCapture?.(e.pointerId);
    setDragging(true);
  };
  const move = (e) => { if (dragging) onMove(axis === 'x' ? e.clientX : e.clientY); };
  const up = (e) => {
    if (!dragging) return;
    try { ref.current?.releasePointerCapture?.(e.pointerId); } catch { /* already released */ }
    setDragging(false);
  };

  // While dragging, the pointer is over the editor/PDF; suppress their cursors
  // and text selection so the drag reads as one continuous gesture.
  useEffect(() => {
    if (!dragging) return;
    const prev = document.body.style.cursor;
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    return () => { document.body.style.cursor = prev; document.body.style.userSelect = ''; };
  }, [dragging, axis]);

  // Keyboard-reachable: the layout should not be mouse-only.
  const key = (e) => {
    const step = e.shiftKey ? 48 : 12;
    const dir = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (dir === undefined) return;
    e.preventDefault();
    const r = ref.current.getBoundingClientRect();
    onMove((axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2) + dir * step);
  };

  return (
    <div
      ref={ref}
      className={`splitter splitter-${axis}${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      title={`${label} — drag to resize, double-click to reset`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={onReset}
      onKeyDown={key}
    />
  );
}
