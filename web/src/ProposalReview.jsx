import React, { useEffect, useRef, useState } from 'react';
import { useDialog } from './Dialog.jsx';

// Per-hunk review overlay — Editorial grid style. Every hunk defaults to
// accept; the reviewer flips individual hunks, then applies the decisions.
export default function ProposalReview({ projectId, proposal, onClose, onResolved, onReload }) {
  const { ask, notify } = useDialog();
  const fail = (title, message) => notify({ label: 'REVIEW', title, message, tone: 'error' });

  const commentOnHunk = async (hunkId) => {
    const body = await ask({
      label: 'REVIEW', title: 'Comment on this hunk', message: `${proposal.title} · ${hunkId}`,
      multiline: true, placeholder: 'What should the author change?', confirmLabel: 'Post comment',
    });
    if (!body) return;
    try {
      const r = await fetch(`/api/projects/${projectId}/proposals/${proposal.id}/comment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hunk_id: hunkId, body }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => null);
        return await fail('Could not post the comment', j?.error || r.statusText || `HTTP ${r.status}`);
      }
    } catch (e) {
      return await fail('Could not post the comment', e.message);
    }
    onReload?.();
  };
  // hunk ids are opaque strings — never parsed, sorted or indexed by position
  const allHunks = proposal.files.flatMap((f) => f.hunks.map((h) => h.id));
  const [decisions, setDecisions] = useState(() =>
    Object.fromEntries(allHunks.map((id) => [id, 'accept'])));
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState(proposal.resolution);
  const resolved = proposal.status !== 'open' || outcome;

  // The hunk set changes under us: another proposal (PROPOSAL chip in COMMENTS)
  // or a reload that added hunks. A stale map means apply() omits the live hunks
  // and the server rejects every one of them, so reseed on switch, merge new ids
  // in as accept, drop vanished ones — the reviewer's own calls survive a reload.
  const idsKey = JSON.stringify(allHunks);
  // Someone else can resolve THIS SAME proposal id while it is open here (a
  // second reviewer applies it, or a hunk comment triggers onReload after the
  // fact) — `resolutionKey` catches that so `outcome` is reseeded even though
  // `proposal.id` never changed. Without it, `resolved` (below) flips true from
  // `proposal.status`/`.resolution` alone while `outcome` stays null, and the
  // render falls back to `outcome?.[h.id] ?? 'rejected'` for every hunk.
  const resolutionKey = JSON.stringify(proposal.resolution);
  const pidRef = useRef(proposal.id);
  useEffect(() => {
    const fresh = pidRef.current !== proposal.id;
    pidRef.current = proposal.id;
    setOutcome(proposal.resolution);
    setDecisions((d) => {
      const next = {};
      let same = Object.keys(d).length === allHunks.length;
      for (const id of allHunks) {
        next[id] = (fresh ? undefined : d[id]) ?? 'accept';
        if (next[id] !== d[id]) same = false;
      }
      return same ? d : next;
    });
  }, [proposal.id, idsKey, resolutionKey]);

  const decisionOf = (id) => decisions[id] ?? 'accept';

  const flip = (id) =>
    setDecisions((d) => ({ ...d, [id]: (d[id] ?? 'accept') === 'accept' ? 'reject' : 'accept' }));

  const apply = async () => {
    setBusy(true);
    try {
      // build from the hunks on screen, never from the map: only ids that belong
      // to THIS proposal may be sent, and anything unseen defaults to accept
      const payload = Object.fromEntries(allHunks.map((id) => [id, decisionOf(id)]));
      const r = await fetch(`/api/projects/${projectId}/proposals/${proposal.id}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // the version of the diff actually on screen: the server refuses the
        // apply if the proposal changed while it was being reviewed
        body: JSON.stringify({ decisions: payload, version: proposal.version }),
      });
      const j = await r.json().catch(() => null);
      if (r.ok) {
        setOutcome(j?.outcome);
        onResolved?.(j);
      } else {
        await fail('Could not apply the decisions', j?.error || r.statusText || `HTTP ${r.status}`);
      }
    } catch (e) {
      await fail('Could not apply the decisions', e.message);
    } finally {
      setBusy(false);
    }
  };

  const accepted = allHunks.filter((id) => decisionOf(id) === 'accept').length;

  return (
    <div className="review">
      <div className="review-head">
        <span className="zone-num">R</span>
        <span className="zone-name">REVIEW</span>
        <span className="zone-meta">{proposal.title} · by {proposal.author} · {proposal.status}</span>
        <div className="spacer" />
        {!resolved && (
          <button className="primary" onClick={apply} disabled={busy}>
            {busy ? 'Applying…' : `Apply — ${accepted}/${allHunks.length} accepted`}
          </button>
        )}
        <button className="ghost" onClick={onClose}>close ×</button>
      </div>
      <div className="review-body">
        {proposal.files.map((f) => (
          <div key={f.path} className="review-file">
            <div className="review-file-head mono-label">{f.path.toUpperCase()} — {f.hunks.length} HUNK{f.hunks.length > 1 ? 'S' : ''}</div>
            {f.hunks.map((h, i) => {
              const state = resolved ? (outcome?.[h.id] ?? 'rejected')
                : decisionOf(h.id);
              return (
                <div key={h.id} className={`hunk ${state}`}>
                  <div className="hunk-bar">
                    <span className="mono-label">HUNK {String(i + 1).padStart(2, '0')} · L{h.oldStart}</span>
                    <div className="spacer" />
                    {resolved ? (
                      <span className={`hunk-state ${state}`}>{state.toUpperCase()}</span>
                    ) : (
                      <button className={`hunk-toggle ${state}`} onClick={() => flip(h.id)}>
                        {state === 'accept' ? 'ACCEPT ✓' : 'REJECT ✕'}
                      </button>
                    )}
                  </div>
                  <pre className="hunk-lines">
                    {h.lines.map((l, j) => (
                      <div key={j} className={
                        l[0] === '+' ? 'ln add' : l[0] === '-' ? 'ln del' : 'ln ctx'
                      }>{l.slice(1) || ' '}</div>
                    ))}
                  </pre>
                  <div className="hunk-comments">
                    {h.comments?.messages?.map((m, k) => (
                      <div key={k} className={`msg ${m.author.startsWith('agent') ? 'ai' : 'human'}`}>
                        <b>{m.author.replace(/^(user|agent):/, '')}</b>{m.body}
                        <span className="ts">{m.created_at}</span>
                      </div>
                    ))}
                    <button className="hunk-comment-btn" onClick={() => commentOnHunk(h.id)}>
                      {h.comments ? '+ reply' : '+ comment on this hunk'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
