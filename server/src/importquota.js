// One budget per principal, shared by every import route, following the
// compile-quota pattern in compile/compiler.js. It lives here rather than in a
// route's rateLimit config for two reasons: a route-level keyGenerator runs at
// onRequest, before req.user exists, so it can only key on the session cookie —
// and createSession mints a fresh session id on every login with no cap, so
// that key is resettable at will. A migration is legitimately dozens of
// requests, so the number is well above the old 10.
const QUOTA = Number(process.env.TEXFLEET_IMPORT_QUOTA ?? 60);
const WINDOW_MS = 10 * 60 * 1000;
const recent = new Map(); // principal -> [timestamps]

// The same sliding window, for any other expensive per-principal operation.
// `name` keeps the buckets separate so an assistant run cannot spend a
// project's snapshot budget. Used by the assistant route (which drives a model
// and writes a snapshot per run, and had no limit at all) and the manual
// snapshot route (one small POST writes a full copy of every text file into the
// database, and nothing prunes).
const others = new Map(); // `${name}:${principal}` -> [timestamps]

export function opQuota(name, principal, max, windowMs = WINDOW_MS, now = Date.now()) {
  const key = `${name}:${principal}`;
  const ts = (others.get(key) ?? []).filter((t) => now - t < windowMs);
  if (ts.length >= max) {
    others.set(key, ts);
    return { ok: false, retry_after: Math.ceil((windowMs - (now - ts[0])) / 1000) };
  }
  ts.push(now);
  others.set(key, ts);
  return { ok: true };
}

// Suggest mode saves on a debounce, so this is a repeating write from a human
// rather than a one-off. Same shape as TEXFLEET_PROPOSE_QUOTA, which bounds the
// agent surface of the identical primitive.
export const SUGGEST_QUOTA = Number(process.env.TEXFLEET_SUGGEST_QUOTA ?? 240);

// Deciding hunks one at a time (POST /proposals/:pid/resolve-hunks). An
// ACCEPT takes a pre-write snapshot, which writes the full text of every file
// in the project into the database — the same amplification that put the
// manual snapshot route behind a budget, reached through the review UI's own
// button. Wider than that route's 60 because this one is a per-hunk gesture
// rather than a deliberate "save a copy of everything": a reviewer working
// through a long copy-edit presses it many times, and 120 in ten minutes is
// one decision every five seconds sustained, which nobody reading the hunks
// does. Narrower than SUGGEST_QUOTA because that one is driven by a debounce
// and this one by a human finger.
export const RESOLVE_QUOTA = Number(process.env.TEXFLEET_RESOLVE_QUOTA ?? 120);

// Comments: every add, reply and hunk comment is a row nothing can delete, and
// the comments panel reloads every thread with every message on each poll. Per
// TOKEN on MCP and per USER on REST and the assistant, one bucket for all three
// writers, so an agent in a loop cannot make the panel or the database
// unusable. 240 in ten minutes is a long agent review in one burst — well
// above what a person typing comments reaches.
export const COMMENT_QUOTA = Number(process.env.TEXFLEET_COMMENT_QUOTA ?? 240);

// Page renders and SyncTeX lookups. Each uncached page is a sandboxed poppler
// child and each lookup a synctex child. The REST routes had these budgets;
// MCP and the assistant reached the same children with none, so the constants
// live here and every surface charges the same bucket name — keyed on the
// token for MCP and on the user for REST and the assistant.
export const PAGE_RENDER_QUOTA = 600;
export const SYNCTEX_QUOTA = 600;

export function importQuota(principal, now = Date.now()) {
  const ts = (recent.get(principal) ?? []).filter((t) => now - t < WINDOW_MS);
  if (ts.length >= QUOTA) {
    recent.set(principal, ts);
    return { ok: false, retry_after: Math.ceil((WINDOW_MS - (now - ts[0])) / 1000) };
  }
  ts.push(now);
  recent.set(principal, ts);
  return { ok: true };
}
