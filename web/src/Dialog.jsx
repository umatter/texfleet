import React, {
  createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState,
} from 'react';

// In-app replacement for prompt()/alert()/confirm(). One dialog is rendered at a
// time from provider state; every opener is a promise that settles the way the
// native call did — null / false on cancel, so `if (!x) return` guards still hold.
const DialogContext = createContext(null);

export function useDialog() {
  const ctx = useContext(DialogContext);
  if (!ctx) throw new Error('useDialog() used outside <DialogProvider>');
  return ctx;
}

const FOCUSABLE = 'button:not([disabled]), input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])';

export function DialogProvider({ children }) {
  const [req, setReq] = useState(null);
  const pending = useRef(null);
  const seq = useRef(0);

  // resolve off the ref, not inside the state updater: StrictMode invokes
  // updaters twice and would settle the promise twice
  const settle = useCallback((value) => {
    const p = pending.current;
    pending.current = null;
    setReq(null);
    p?.resolve(value);
  }, []);

  const open = useCallback((kind, opts) => new Promise((resolve) => {
    pending.current?.resolve(null); // a second open() would strand the first promise
    pending.current = { resolve };
    setReq({ kind, opts: opts ?? {}, id: ++seq.current });
  }), []);

  // an awaited dialog must never outlive the provider: settle as a cancel
  useEffect(() => () => { pending.current?.resolve(null); pending.current = null; }, []);

  const dialog = useMemo(() => ({
    // one field, unwrapped — string (possibly empty) on submit, null on cancel
    ask: async (o = {}) => {
      const vals = await open('form', {
        ...o,
        fields: [{
          name: 'value', label: o.fieldLabel, defaultValue: o.defaultValue ?? '',
          placeholder: o.placeholder, multiline: o.multiline,
        }],
      });
      return vals ? vals.value : null;
    },
    askFields: (o) => open('form', o), // multi-field variant of ask()
    notify: async (o) => { await open('notify', o); },
    confirm: async (o) => (await open('confirm', o)) === true,
  }), [open]);

  return (
    <DialogContext.Provider value={dialog}>
      {children}
      {req && <DialogSurface key={req.id} kind={req.kind} opts={req.opts} settle={settle} />}
    </DialogContext.Provider>
  );
}

function DialogSurface({ kind, opts, settle }) {
  const uid = useId();
  const titleId = `${uid}-t`;
  const msgId = `${uid}-m`;
  const fields = kind === 'form' ? (opts.fields ?? []) : [];
  const [values, setValues] = useState(() =>
    Object.fromEntries(fields.map((f) => [f.name, f.defaultValue ?? ''])));
  const panelRef = useRef(null);
  const firstRef = useRef(null);

  const cancel = () => settle(kind === 'confirm' ? false : null);
  const accept = () => settle(kind === 'form' ? values : kind === 'confirm' ? true : undefined);

  // autofocus the first control (default value selected, as prompt() did) and
  // hand focus back to whatever opened us
  useEffect(() => {
    const prev = document.activeElement;
    const el = firstRef.current;
    el?.focus();
    el?.select?.();
    return () => {
      if (prev && prev !== document.body && document.contains(prev)) prev.focus?.();
    };
  }, []);

  // Bound to the document, not the panel: clicking dialog chrome that cannot
  // hold focus (the head, the hint) moves focus to <body>, and a panel-bound
  // handler would then never see the keystroke — Escape and the trap would go
  // dead exactly when the user had just interacted with the dialog.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
      if (e.key !== 'Tab') return;
      const nodes = Array.from(panelRef.current?.querySelectorAll(FOCUSABLE) ?? []);
      if (!nodes.length) return;
      const inside = panelRef.current?.contains(document.activeElement);
      if (!inside) { // focus escaped the panel — pull it back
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
  });

  const confirmLabel = opts.confirmLabel
    ?? (kind === 'notify' ? 'Dismiss' : kind === 'confirm' ? 'Confirm' : 'OK');
  const hint = kind === 'notify' ? '⏎ DISMISS'
    : `${fields[0]?.multiline ? '⌘⏎' : '⏎'} ${kind === 'confirm' ? 'CONFIRM' : 'SUBMIT'} · ESC CANCEL`;

  return (
    <div className="dlg-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div ref={panelRef} className="dlg" tabIndex={-1}
        data-tone={opts.tone ?? (kind === 'confirm' ? 'error' : 'info')}
        role="dialog" aria-modal="true" aria-labelledby={titleId}
        aria-describedby={opts.message ? msgId : undefined}>
        <form className="dlg-form" onSubmit={(e) => { e.preventDefault(); accept(); }}>
          <div className="dlg-head">
            <span className="mono-label dlg-label">{opts.label ?? 'TEXFLEET'}</span>
            <h2 className="dlg-title" id={titleId}>{opts.title ?? ''}</h2>
          </div>
          {(opts.message || fields.length > 0) && (
            <div className="dlg-body">
              {opts.message && <p className="dlg-msg" id={msgId}>{opts.message}</p>}
              {fields.map((f, i) => {
                const fid = `${uid}-f${i}`;
                const set = (v) => setValues((s) => ({ ...s, [f.name]: v }));
                return (
                  <div key={f.name} className="dlg-field">
                    {f.label && <label className="mono-label" htmlFor={fid}>{f.label}</label>}
                    {f.type === 'select' ? (
                      <select id={fid} ref={i === 0 ? firstRef : undefined}
                        aria-label={f.label ? undefined : (opts.title || 'Input')}
                        value={values[f.name] ?? ''} onChange={(e) => set(e.target.value)}>
                        {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    ) : f.multiline ? (
                      <textarea id={fid} ref={i === 0 ? firstRef : undefined} rows={4}
                        // callers may omit fieldLabel; fall back to the title so
                        // the control is never left without an accessible name
                        aria-label={f.label ? undefined : (opts.title || 'Input')}
                        value={values[f.name] ?? ''} placeholder={f.placeholder}
                        onChange={(e) => set(e.target.value)}
                        // Enter is a newline in a textarea, so submit moves to ⌘/Ctrl+Enter
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); accept(); }
                        }} />
                    ) : (
                      <input id={fid} ref={i === 0 ? firstRef : undefined}
                        aria-label={f.label ? undefined : (opts.title || 'Input')}
                        value={values[f.name] ?? ''} placeholder={f.placeholder}
                        onChange={(e) => set(e.target.value)} />
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className="dlg-foot">
            <span className="dlg-hint">{hint}</span>
            <div className="spacer" />
            {kind !== 'notify' && (
              <button type="button" className="dlg-cancel" onClick={cancel}>Cancel</button>
            )}
            <button type="submit" className="primary"
              ref={fields.length ? undefined : firstRef}>{confirmLabel}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
