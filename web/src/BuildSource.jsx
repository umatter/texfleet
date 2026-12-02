// Read-only view of the LaTeX pandoc generated from a Markdown root.
//
// It is not an Editor: there is no Y.Doc behind it (the build directory is a
// reserved path, so nothing can address it), and there must be no way to type
// into a file that is regenerated on every compile. It exists because compile
// errors and SyncTeX both speak in this file's coordinates, and pandoc emits no
// mapping back to Markdown line numbers — so this is where an error actually
// points.
import { useEffect, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { latex } from 'codemirror-lang-latex';

export default function BuildSource({ projectId, stamp, line, onClose }) {
  const host = useRef(null);
  const view = useRef(null);
  const [state, setState] = useState({ loading: true, error: null, path: null });

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: null, path: null });
    fetch(`/api/projects/${projectId}/build/source`)
      .then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => null) }))
      .then(({ ok, body }) => {
        if (!alive) return;
        if (!ok) { setState({ loading: false, error: body?.error ?? 'could not read the generated source', path: null }); return; }
        setState({ loading: false, error: null, path: body.path });
        view.current?.destroy();
        view.current = new EditorView({
          parent: host.current,
          state: EditorState.create({
            doc: body.text,
            extensions: [
              // Wraps for the same reason the editor does (see Editor.jsx) —
              // both render in the 01 / SOURCE zone, and a generated preamble
              // line is exactly the kind of long line that would otherwise
              // scroll sideways.
              lineNumbers(), highlightActiveLine(), EditorView.lineWrapping, latex(),
              syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
              EditorView.editable.of(false),
              EditorState.readOnly.of(true),
            ],
          }),
        });
      })
      .catch(() => { if (alive) setState({ loading: false, error: 'could not read the generated source', path: null }); });
    return () => { alive = false; view.current?.destroy(); view.current = null; };
  }, [projectId, stamp]);

  // Scroll to a requested line whenever it changes — an error row or a PDF
  // click lands here, and landing at the top of a 200-line generated preamble
  // would be no better than not navigating at all.
  //
  // `line` is {line, ts}, not a bare number: re-clicking the same log row
  // after scrolling away must jump again, and a bare number that hasn't
  // changed would make React (and this effect's dependency check) see no
  // update at all. The freshness comes from the CALLER building a new object
  // literal on every jump (Object.is on an object is always false against
  // the previous one) — `ts` itself is never read here. It exists only to
  // make that intent legible and to give two otherwise-identical jumps to
  // the same line a distinct value in devtools. Do not simplify this back to
  // a bare number.
  useEffect(() => {
    const v = view.current;
    if (!v || !line) return;
    const n = Math.max(1, Math.min(line.line, v.state.doc.lines));
    const pos = v.state.doc.line(n).from;
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
  }, [line, state.path]);

  return (
    <div className="build-source">
      <div className="build-source-head mono-label">
        <span>GENERATED · {state.path ?? '—'}</span>
        <span className="dim">read-only — regenerated on every compile; edit the Markdown instead</span>
        <button className="zone-act" onClick={onClose}>close</button>
      </div>
      {state.loading && <div className="empty">reading…</div>}
      {state.error && <div className="empty">{state.error}</div>}
      <div ref={host} className="build-source-body" style={{ display: state.error ? 'none' : 'block' }} />
    </div>
  );
}
