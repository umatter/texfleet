import React, { useEffect, useMemo, useRef, useState } from 'react';
import { docFormatOf } from './docformat.js';

// The PROJECTS panel: everything you can do to a project as a whole — open it,
// rename it, delete it — in one list.
//
// It replaces the masthead's `find` popover rather than sitting beside it. That
// popover was a filterable switcher and nothing more, and the masthead has no
// room to grow a second control: `share` already sits within ~90px of falling
// off a 1400px viewport, which is why the import buttons lost the word
// "import". A modal costs no masthead width at all and has room for the facts
// that make a 115-project Overleaf migration navigable — role, format, root
// file — none of which fit on a popover row.
//
// Built on the .dlg-* classes, like Account.jsx and for the same reason: this
// is the same shape as a dialog (head, body, foot, scrim, Escape closes), and
// reusing them keeps it inside the design system by construction rather than
// by review.
//
// Rename and delete are deliberately INLINE — the row turns into its own
// editor or its own confirmation — rather than opening a Dialog over this one.
// A modal over a modal traps focus twice and has to decide which Escape wins.
const FOCUSABLE = 'button:not([disabled]), input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])';

const FORMAT_LABEL = { latex: 'LaTeX', markdown: 'Markdown', typst: 'Typst' };

export default function Projects({ projects, current, onOpen, onRenamed, onDeleted, onClose }) {
  const [filter, setFilter] = useState('');
  // Exactly one row may be in a non-idle state at a time: `mode` is
  // 'rename' | 'delete' and `acting` the project it applies to. Two rows both
  // half-open would leave a typed name and an unsaved rename racing each other
  // for the same list.
  const [acting, setActing] = useState(null);
  const [mode, setMode] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const panelRef = useRef(null);
  const filterRef = useRef(null);
  const actingRef = useRef(null);

  useEffect(() => {
    const prev = document.activeElement;
    filterRef.current?.focus();
    return () => {
      if (prev && prev !== document.body && document.contains(prev)) prev.focus?.();
    };
  }, []);

  // Focus whatever the row just opened, so a rename can be typed straight away
  // and a delete confirmation cannot be completed without the pointer or the
  // keyboard landing in the field that spells out what is about to happen.
  useEffect(() => { if (mode) actingRef.current?.focus(); }, [mode, acting]);

  // Escape closes; Tab cycles inside the panel. Bound to the document rather
  // than the panel because clicking chrome that cannot hold focus moves focus
  // to <body>, and a panel-bound handler would then go dead exactly after the
  // user interacted with it. (Same handler as Account.jsx, with one addition:
  // an open row takes the first Escape, so backing out of a delete does not
  // also close the panel the user is still working in.)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (mode) { setMode(null); setActing(null); setErr(null); } else onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = Array.from(panelRef.current?.querySelectorAll(FOCUSABLE) ?? []);
      if (!nodes.length) return;
      if (!panelRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? nodes[nodes.length - 1] : nodes[0]).focus();
        return;
      }
      const edge = e.shiftKey ? nodes[0] : nodes[nodes.length - 1];
      if (document.activeElement === edge) {
        e.preventDefault();
        (e.shiftKey ? nodes[nodes.length - 1] : nodes[0]).focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose, mode]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    // Filtered on name AND root file: on an imported corpus a project's root
    // is often the only thing distinguishing two identically-named chapters.
    return projects.filter((p) => !needle
      || p.name.toLowerCase().includes(needle)
      || (p.root_file ?? '').toLowerCase().includes(needle));
  }, [projects, filter]);

  const begin = (p, m) => { setActing(p.id); setMode(m); setDraft(m === 'rename' ? p.name : ''); setErr(null); };
  const cancel = () => { setActing(null); setMode(null); setDraft(''); setErr(null); };

  const rename = async (p) => {
    const name = draft.trim();
    if (!name || name === p.name) return cancel();
    setBusy(true); setErr(null);
    try {
      const r = await fetch(`/api/projects/${p.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      onRenamed(j);
      cancel();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p) => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch(`/api/projects/${p.id}`, { method: 'DELETE' });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      onDeleted(p.id);
      cancel();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dlg-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="dlg dlg-projects" tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby="proj-title">
        <div className="dlg-head">
          <span className="mono-label dlg-label">PROJECTS</span>
          <h2 className="dlg-title" id="proj-title">
            {projects.length} project{projects.length === 1 ? '' : 's'}
          </h2>
        </div>

        <div className="dlg-body proj-body">
          <div className="dlg-field">
            <label className="mono-label" htmlFor="proj-filter">FILTER</label>
            <input id="proj-filter" ref={filterRef} value={filter} autoComplete="off"
              onChange={(e) => setFilter(e.target.value)} placeholder="name or root file…" />
          </div>

          <div className="proj-list">
            {shown.length === 0 && <div className="dlg-msg">No project matches that.</div>}
            {shown.map((p) => {
              const open = acting === p.id ? mode : null;
              const fmt = docFormatOf(p.root_file);
              return (
                <div key={p.id} className={`proj-row ${p.id === current ? 'on' : ''}`}>
                  <div className="proj-line">
                    {/* the name is the switch: the largest target in the row
                        does the thing the row is most often opened for */}
                    <button type="button" className="proj-name" onClick={() => onOpen(p)}
                      title={p.id === current ? 'Already open' : 'Open this project'}>{p.name}</button>
                    <span className="cmd-usage">{p.role}</span>
                    <span className="cmd-usage">{FORMAT_LABEL[fmt]}</span>
                  </div>
                  <div className="proj-line proj-sub">
                    <span className="proj-root mono">{p.root_file ?? '—'}</span>
                    {p.untouched && <span className="cmd-usage">untouched</span>}
                    <div className="spacer" />
                    {!open && (
                      <div className="proj-actions">
                        <button type="button" onClick={() => onOpen(p)}>open</button>
                        <button type="button" onClick={() => begin(p, 'rename')}>rename</button>
                        {/* Only an owner may delete — the server refuses anyone
                            else — so an editor is shown why the action is
                            missing rather than a button that always 403s.
                            Rename is offered to every member: it is reversible,
                            audited with both spellings, and every other field
                            of PATCH /api/projects/:id is already member-writable. */}
                        {p.role === 'owner'
                          ? <button type="button" className="danger" onClick={() => begin(p, 'delete')}>delete</button>
                          : <span className="cmd-usage">owner deletes</span>}
                      </div>
                    )}
                  </div>

                  {open === 'rename' && (
                    <form className="proj-edit" onSubmit={(e) => { e.preventDefault(); rename(p); }}>
                      <div className="proj-edit-row">
                        <input ref={actingRef} value={draft} maxLength={120} autoComplete="off"
                          aria-label={`New name for ${p.name}`}
                          onChange={(e) => setDraft(e.target.value)} />
                        <button type="button" className="dlg-cancel" onClick={cancel}>Cancel</button>
                        <button type="submit" className="primary" disabled={busy || !draft.trim()}>
                          {busy ? 'Saving…' : 'Rename'}
                        </button>
                      </div>
                    </form>
                  )}

                  {open === 'delete' && (
                    <form className="proj-edit proj-danger" onSubmit={(e) => { e.preventDefault(); remove(p); }}>
                      {/* Type-to-confirm, not a yes/no. Deleting takes the
                          files, every snapshot, every comment thread and every
                          agent token with it — and since the snapshots go too,
                          there is no revert path afterwards. The typing is the
                          only moment left to notice it is the wrong row. */}
                      <p className="dlg-msg">
                        Deleting <b>{p.name}</b> removes its files, its whole snapshot history,
                        its comments and its agent tokens. Nothing can restore it. Type the
                        project’s name to confirm.
                      </p>
                      <div className="proj-edit-row">
                        <input ref={actingRef} value={draft} autoComplete="off"
                          aria-label={`Type ${p.name} to confirm deletion`}
                          placeholder={p.name}
                          onChange={(e) => setDraft(e.target.value)} />
                        <button type="button" className="dlg-cancel" onClick={cancel}>Cancel</button>
                        <button type="submit" className="primary danger-btn" disabled={busy || draft !== p.name}>
                          {busy ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>
                    </form>
                  )}

                  {open && err && <div className="auth-err" role="alert">{err}</div>}
                </div>
              );
            })}
          </div>
        </div>

        <div className="dlg-foot">
          <span className="dlg-hint">ESC CLOSE</span>
          <div className="spacer" />
          <button type="button" className="dlg-cancel" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
