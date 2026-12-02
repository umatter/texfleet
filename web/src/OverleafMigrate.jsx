import React, { useEffect, useMemo, useRef, useState } from 'react';
import { parseProjectList } from './overleafParse.js';
import { runMigration, TERMINAL_STATUSES } from './overleafRun.js';

const STORE_KEY = 'texfleet.overleaf.run';
const LIST_URL = 'https://www.overleaf.com/user/projects';

// The run is client-driven and strictly sequential. Overleaf rate-limits per
// client IP, so a server firing N clones at once is the shape their docs warn
// about; walking the list one at a time also makes partial failure legible and
// makes a whole-run re-press the retry (the route is idempotent). The actual
// per-row state machine (429 backoff, the three response shapes) lives in
// overleafRun.js so it can be tested without a DOM.
export default function OverleafMigrate({ onDone, onClose }) {
  const [text, setText] = useState('');
  const [token, setToken] = useState('');
  const [rows, setRows] = useState(null);       // null = composing, array = running
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(0);    // seconds left in a backoff
  // True only for a run restored from sessionStorage: `text`/`token` are not
  // persisted (see below), so the "pressing Migrate again retries only those"
  // footer copy would be a promise the UI cannot keep — the paste box is
  // empty and Migrate is disabled until the list is pasted again.
  const [resumed, setResumed] = useState(false);
  const cancelled = useRef(false);
  const parsed = useMemo(() => parseProjectList(text), [text]);

  // Resume after a refresh. The token is deliberately NOT stored: it is
  // account-wide, and sessionStorage is readable by anything running in this
  // origin. Re-typing it is the price of not keeping it. Any row that was
  // still mid-flight (queued/cloning/waiting) when the page went away is
  // relabelled 'interrupted' rather than left as-is: nothing is actually
  // running any more, and showing a live-looking status next to a finished
  // footer would be exactly the misleading combination this overlay exists
  // to avoid on the server side.
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
      if (saved?.rows?.length) {
        setRows(saved.rows.map((r) => (TERMINAL_STATUSES.has(r.status) ? r
          : { ...r, status: 'interrupted', message: 'the run was interrupted before this finished' })));
        setResumed(true);
      }
    } catch { /* nothing to resume */ }
  }, []);
  useEffect(() => {
    try {
      if (rows) sessionStorage.setItem(STORE_KEY, JSON.stringify({ rows }));
      else sessionStorage.removeItem(STORE_KEY);
    } catch { /* private mode; the run still works, it just cannot resume */ }
  }, [rows]);

  useEffect(() => () => { cancelled.current = true; }, []);

  // Escape closes the overlay, matching Dialog.jsx. Capture phase (like
  // Dialog.jsx's own listener) means this always fires before Docs' own
  // bubble-phase listener, and stopPropagation() is enough to stop it from
  // ever reaching that one. It is NOT enough against Dialog.jsx, though:
  // Dialog registers its own capture-phase keydown listener directly on
  // `document`, and stopPropagation() only stops an event reaching OTHER
  // NODES — it does nothing for a second listener on the very same node in
  // the same phase. Only stopImmediatePropagation() does that, and it only
  // protects against listeners registered AFTER this one. That ordering is
  // exactly what's reachable here: Dialog is itself modal, so a Dialog
  // cannot already be showing when this overlay is opened by a click (the
  // scrim blocks the click) — the only reachable case is this overlay
  // mounting (and registering this listener) first, then an unrelated async
  // notify() opening a Dialog on top of it later (e.g. a zip import's error
  // landing while the Overleaf overlay is still open). In that order, this
  // listener fires first on Escape and stopImmediatePropagation() keeps
  // Dialog's cancel() from also firing — this overlay closes, the Dialog
  // does not.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); onClose(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const sleep = async (secs) => {
    for (let s = secs; s > 0 && !cancelled.current; s--) {
      setWaiting(s);
      await new Promise((r) => setTimeout(r, 1000));
    }
    setWaiting(0);
  };

  const start = async () => {
    const initial = parsed.projects.map((p) => ({ ...p, status: 'queued', message: '', project: null }));
    setRows(initial);
    setResumed(false);
    setBusy(true);
    const created = await runMigration(initial, token, {
      fetchImpl: fetch,
      sleep,
      isCancelled: () => cancelled.current,
      onRowUpdate: (i, patch) => setRows((rs) => rs.map((r, n) => (n === i ? { ...r, ...patch } : r))),
    });
    setBusy(false);
    if (created.length) onDone(created);
  };

  const done = rows && !busy;
  const migrated = rows?.filter((r) => r.status === 'done' || r.status === 'warned') ?? [];
  const failed = rows?.filter((r) => r.status === 'failed') ?? [];
  const interrupted = rows?.filter((r) => r.status === 'interrupted') ?? [];

  return (
    <div className="ol-scrim" role="dialog" aria-modal="true" aria-label="Import from Overleaf"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ol">
        <div className="ol-head">
          <span className="mono-label">IMPORT · OVERLEAF</span>
          <button className="ghost" onClick={onClose}>close</button>
        </div>

        {!rows && (
          <div className="ol-body">
            <ol className="ol-steps">
              <li>
                Open <a href={LIST_URL} target="_blank" rel="noreferrer">{LIST_URL}</a> in a tab where you
                are signed in to Overleaf, select all, and copy. What loads is a dense wall of JSON starting
                with <code>{'{"projects":[…'}</code> — that is correct, not an error page; select all of it
                and copy even though it looks like machine output. There is still no code to run, only text
                to copy.
              </li>
              <li>Paste it below. Archived and trashed projects are not in that list; see the docs for those.</li>
            </ol>
            <textarea className="ol-paste" rows={8} value={text} spellCheck={false}
              placeholder={'{"projects":[{"_id":"…","name":"…"}]}   — or a list of project URLs, or ids'}
              onChange={(e) => setText(e.target.value)} />
            {parsed.notice && <p className="ol-warn">{parsed.notice}</p>}
            <p className="dim">
              {parsed.projects.length} project{parsed.projects.length === 1 ? '' : 's'} found
              {parsed.skipped.length ? ` · ${parsed.skipped.length} line(s) skipped` : ''}
            </p>
            {parsed.skipped.length > 0 && (
              <ul className="ol-skipped">
                {parsed.skipped.slice(0, 3).map((s, i) => (
                  <li key={i}>
                    <code>{s.line.length > 80 ? `${s.line.slice(0, 80)}…` : s.line}</code>
                    <span className="dim"> — {s.reason}</span>
                  </li>
                ))}
                {parsed.skipped.length > 3 && (
                  <li className="dim">…and {parsed.skipped.length - 3} more line(s) skipped</li>
                )}
              </ul>
            )}
            {parsed.projects.length > 0 && (
              <ul className="ol-list">
                {parsed.projects.map((p) => (
                  <li key={p.id}>
                    <span className="ol-name">{p.name}</span>
                    {p.accessLevel && p.accessLevel !== 'owner' && <span className="dim"> shared with you</span>}
                  </li>
                ))}
              </ul>
            )}
            <label className="mono-label dlg-label" htmlFor="ol-token">OVERLEAF GIT TOKEN</label>
            <input id="ol-token" className="ol-token" type="password" value={token} autoComplete="off"
              placeholder="olp_…" onChange={(e) => setToken(e.target.value)} />
            <p className="dim">
              Overleaf → Account Settings → Git integration. One token reaches every project your account
              can see. Git access needs an Overleaf premium plan — either yours, or the project owner's —
              so a project shared with you may still work. It is used for these clones and not stored.
            </p>
            <div className="ol-foot">
              <button disabled={!parsed.projects.length || !token.trim()} onClick={start}>
                Migrate {parsed.projects.length} project{parsed.projects.length === 1 ? '' : 's'}
              </button>
            </div>
          </div>
        )}

        {rows && (
          <div className="ol-body">
            <ul className="ol-run">
              {rows.map((r) => (
                <li key={r.id} className={`ol-row ol-${r.status}`}>
                  <span className="ol-state">{r.status}</span>
                  <span className="ol-name">{r.name}</span>
                  <span className="dim">{r.message}</span>
                </li>
              ))}
            </ul>
            {waiting > 0 && <p className="ol-warn">Overleaf is rate-limiting — retrying in {waiting}s.</p>}
            {done && (
              <div className="ol-foot">
                <p className="dim">
                  {migrated.length} migrated
                  {resumed
                    ? (failed.length || interrupted.length
                      ? ` · ${failed.length + interrupted.length} not finished — this run was interrupted (the page was reloaded or closed); paste the project list again to pick up the rest`
                      : '')
                    : (failed.length
                      ? ` · ${failed.length} failed — pressing Migrate again retries only those, since finished projects are skipped`
                      : '')}
                </p>
                <button onClick={() => { setRows(null); setResumed(false); }}>back to the list</button>
                <button onClick={onClose}>done</button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
