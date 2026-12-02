import React, { useEffect, useRef, useState } from 'react';

// The account panel: who you are signed in as, and the one thing you can
// change about it.
//
// `POST /api/auth/password` has existed since the admin/recovery work, but
// nothing in the UI reached it — a logged-in user could not change their own
// password without curl, and the first symptom of that gap was someone asking
// where the setting was. This is that setting.
//
// Deliberately NOT the admin surface. `GET /api/admin/users` and the reset/
// promote routes are a different screen with a different audience, and folding
// them in here would make "my account" and "everyone's accounts" one page.
//
// Built on the .dlg-* classes rather than new ones: it is the same shape as a
// dialog — a modal over the workspace with a head, a body and a footer — and
// reusing them is what keeps it inside the design system by construction
// instead of by review.
const FOCUSABLE = 'button:not([disabled]), input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])';

export default function Account({ user, onClose }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(false);
  // Your own sessions. There was no way to see them and no way to end ONE:
  // changing your password already signs out every other session, but that is
  // an all-or-nothing tool for "I left myself logged in on a shared machine".
  const [sessions, setSessions] = useState(null);
  useEffect(() => {
    fetch('/api/auth/sessions', { headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : []))
      .then(setSessions)
      .catch(() => setSessions([]));
  }, []);
  const endSession = async (handle) => {
    try {
      const r = await fetch(`/api/auth/sessions/${handle}`, { method: 'DELETE' });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
      setSessions((list) => list.filter((x) => x.handle !== handle));
    } catch (e) { setErr(e.message); }
  };
  const panelRef = useRef(null);
  const firstRef = useRef(null);

  // Autofocus the first field and hand focus back to whatever opened the panel
  // — the same contract Dialog.jsx keeps, so closing this does not dump the
  // user at the top of the document.
  useEffect(() => {
    const prev = document.activeElement;
    firstRef.current?.focus();
    return () => {
      if (prev && prev !== document.body && document.contains(prev)) prev.focus?.();
    };
  }, []);

  // Escape closes; Tab cycles inside the panel. Bound to the document rather
  // than the panel because clicking chrome that cannot hold focus moves focus
  // to <body>, and a panel-bound handler would then go dead exactly after the
  // user interacted with it.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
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
  }, [onClose]);

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    // Checked here as well as on the server, so the two mistakes people
    // actually make come back instantly instead of after a round trip. The
    // server remains the authority — these are not the only rules it applies.
    if (next.length < 12) return setErr('The new password must be at least 12 characters.');
    if (next !== confirm) return setErr('The new password and its confirmation do not match.');
    setBusy(true);
    try {
      const r = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ current, next }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      // The server drops every session this user had and re-issues the
      // caller's cookie, so we stay signed in here and everywhere else is
      // signed out. Say so — otherwise the next person to find their phone
      // logged out reads it as a bug.
      setDone(true);
      setCurrent(''); setNext(''); setConfirm('');
    } catch (e2) {
      setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dlg-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="dlg" tabIndex={-1} data-tone={done ? 'success' : 'info'}
        role="dialog" aria-modal="true" aria-labelledby="acct-title">
        <form className="dlg-form" onSubmit={submit}>
          <div className="dlg-head">
            <span className="mono-label dlg-label">ACCOUNT</span>
            <h2 className="dlg-title" id="acct-title">{user.name}</h2>
          </div>

          <div className="dlg-body">
            <dl className="acct-facts">
              <dt className="mono-label">EMAIL</dt><dd>{user.email}</dd>
              <dt className="mono-label">ROLE</dt>
              <dd>{user.is_admin ? 'Instance administrator' : 'Member'}</dd>
            </dl>

            {/* There is no mailer, so an administrator minting a one-time reset
                is the whole recovery path. Saying it here is the difference
                between a locked-out colleague asking someone and assuming the
                account is gone. */}
            {user.is_admin && (
              <p className="dlg-msg">
                You can list users and mint one-time password resets over the API
                (<code>/api/admin/users</code>). There is no mailer, so recovery is
                deliberately out of band.
              </p>
            )}

            <hr className="acct-rule" />

            <div className="acct-sessions">
              <div className="mono-label">SIGNED IN ON</div>
              {sessions === null ? <p className="dlg-msg dim">loading…</p>
                : sessions.length === 0 ? <p className="dlg-msg dim">no other sessions</p>
                : sessions.map((sn) => (
                  <div key={sn.handle} className="acct-session">
                    <span>
                      {sn.current ? <b>this device</b> : 'another device'}
                      {' · since '}{String(sn.created_at ?? '').split(' ')[0]}
                      {sn.last_seen_at && ` · last seen ${sn.last_seen_at.split(' ')[0]}`}
                    </span>
                    {/* Ending the current one is a logout by another name, so
                        it is offered only for the others. */}
                    {!sn.current && (
                      <button type="button" className="acct-end" onClick={() => endSession(sn.handle)}>
                        end
                      </button>
                    )}
                  </div>
                ))}
            </div>

            <hr className="acct-rule" />

            {done ? (
              <p className="dlg-msg" role="status">
                Password changed. Every other session you had was signed out — this
                one was re-issued, so you stay logged in here.
              </p>
            ) : (
              <>
                <p className="dlg-msg">
                  Changing your password signs out every other session you have. That is
                  deliberate: the usual reason to change it is that someone else may
                  know the old one.
                </p>
                <div className="dlg-field">
                  <label className="mono-label" htmlFor="acct-cur">CURRENT PASSWORD</label>
                  <input id="acct-cur" ref={firstRef} type="password" autoComplete="current-password"
                    value={current} onChange={(e) => setCurrent(e.target.value)} required />
                </div>
                <div className="dlg-field">
                  <label className="mono-label" htmlFor="acct-new">NEW PASSWORD</label>
                  <input id="acct-new" type="password" autoComplete="new-password" minLength={12}
                    value={next} onChange={(e) => setNext(e.target.value)} required
                    placeholder="at least 12 characters" />
                </div>
                <div className="dlg-field">
                  <label className="mono-label" htmlFor="acct-cnf">REPEAT NEW PASSWORD</label>
                  <input id="acct-cnf" type="password" autoComplete="new-password"
                    value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
                </div>
                {err && <div className="auth-err" role="alert">{err}</div>}
              </>
            )}
          </div>

          <div className="dlg-foot">
            <span className="dlg-hint">ESC CLOSE</span>
            <div className="spacer" />
            <button type="button" className="dlg-cancel" onClick={onClose}>
              {done ? 'Close' : 'Cancel'}
            </button>
            {!done && (
              <button type="submit" className="primary" disabled={busy}>
                {busy ? 'Changing…' : 'Change password'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
