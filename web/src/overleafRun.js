// The per-row state machine that drives one Overleaf project through
// POST /api/import/overleaf to a terminal status. Pulled out of
// OverleafMigrate.jsx so it can be driven with a stubbed fetch and asserted
// on without a DOM or a live server: this loop (the 429 backoff, and the
// skip/success/error branching over the route's three response shapes) is
// where three separate UI bugs turned out to live, and none of them needed a
// browser to catch.
//
// TexFleet's own per-user import quota can hand back a retry_after up to
// 600s (its window is ten minutes); Overleaf's own rate-limit hint is a flat
// 60s. Cap generously, not tightly — retrying before the real quota window
// closes just earns another 429 and burns the attempt budget for nothing.
export const MAX_BACKOFF = 600;
export const MAX_ATTEMPTS = 3;

// Every status a row can end the run in. Anything else (queued, cloning,
// waiting) is mid-flight — used both to classify a resumed run's leftover
// rows and to let a test assert "every row ended somewhere terminal".
export const TERMINAL_STATUSES = new Set(['done', 'warned', 'skipped', 'failed', 'interrupted']);

// Whether a project's Overleaf provenance is still CURRENT, not just whether
// it once existed. imported_from is written once, by an import route, and
// never mutated afterward — so provenance alone can't tell "this project WAS
// migrated from Overleaf" apart from "this project's remote is STILL that
// Overleaf project": one repointed to GitHub keeps imported_from forever.
// importGit always sets git_remote to exactly <base>/<overleaf id>, so
// comparing the remote's last path segment against the id in imported_from
// settles it without this needing to know the operator's configured Overleaf
// git base (Cloud vs. Server Pro). Pulled out of App.jsx for the same reason
// the rest of this file was: pure logic, cheap to assert on directly.
export function isFromOverleaf(project) {
  const overleafId = (project?.imported_from ?? '').match(/^overleaf:([0-9a-f]{24})$/)?.[1];
  return !!overleafId && (project?.git_remote ?? '').split('/').pop() === overleafId;
}

// Drives ONE project to a terminal status. Calls onUpdate(patch) after every
// transition (the caller is expected to have already moved the row to
// 'cloning' before calling this). Returns the imported project body on a
// success or a success-with-warning, null otherwise (skip, error, or a
// network throw).
export async function migrateOneProject(row, token, { fetchImpl, sleep, isCancelled, onUpdate }) {
  let attempts = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let res, body;
    try {
      res = await fetchImpl('/api/import/overleaf', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ overleaf_id: row.id, name: row.name, token: token.trim() }),
      });
      body = await res.json().catch(() => ({}));
    } catch (err) {
      onUpdate({ status: 'failed', message: err.message });
      return null;
    }
    if (res.status === 429 && attempts < MAX_ATTEMPTS) {
      attempts++;
      onUpdate({ status: 'waiting', message: body.error ?? '' });
      await sleep(Math.min(MAX_BACKOFF, Number(body.retry_after) || 30));
      if (isCancelled()) return null;
      continue;
    }
    if (!res.ok) {
      onUpdate({ status: 'failed', message: body.hint || body.error || `HTTP ${res.status}` });
      return null;
    }
    // Branch on `skipped` FIRST. The route returns three shapes: a flat
    // project object on success, {skipped:true, reason, project} when it was
    // already migrated (the project nested here, unlike success), and
    // (handled above) an error body. Checking `skipped` first is what keeps
    // the nested and flat shapes from being read as one another.
    if (body.skipped) {
      onUpdate({ status: 'skipped', message: body.reason ?? '', project: body.project });
      return null;
    }
    const files = `${body.imported_files} file${body.imported_files === 1 ? '' : 's'}`;
    const skippedNote = body.skipped_files?.length ? ` — ${body.skipped_files.length} file(s) not imported` : '';
    // A successful clone can still carry a `warning` instead of a `note` (the
    // clone worked, but the Overleaf remote could not be recorded) — a real
    // partial success, not noise, so it gets its own terminal status rather
    // than being folded silently into "done".
    if (body.warning) {
      onUpdate({ status: 'warned', message: `${files}${skippedNote} — ${body.warning}`, project: body });
    } else {
      onUpdate({ status: 'done', message: `${files}${skippedNote}`, project: body });
    }
    return body;
  }
}

// Walks every row in order — Overleaf rate-limits per client IP, so a
// migration cannot fire these in parallel — calling onRowUpdate(index, patch)
// for every transition, including the initial cloning move, so a caller
// merging patches into its own row list sees every step and none are
// skipped. Returns the projects that actually landed (done or warned).
export async function runMigration(rows, token, { fetchImpl, sleep, isCancelled, onRowUpdate }) {
  const created = [];
  for (let i = 0; i < rows.length && !isCancelled(); i++) {
    onRowUpdate(i, { status: 'cloning' });
    const result = await migrateOneProject(rows[i], token, {
      fetchImpl, sleep, isCancelled,
      onUpdate: (patch) => onRowUpdate(i, patch),
    });
    if (result) created.push(result);
  }
  return created;
}
