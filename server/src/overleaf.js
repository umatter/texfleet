// Everything that knows Overleaf exists. Kept small on purpose: the paste
// parser is client-side (web/src/overleafParse.js) because it is pure string
// work with no secret and no DB, and what is left here is the part that is a
// security boundary — the project id — plus the error copy.
import { redactSecrets } from './redact.js';

export const OVERLEAF_ID = /^[0-9a-f]{24}$/;
export const LINK_SHARE_ID = /^[0-9]+[bcdfghjklmnpqrstvwxyz]{6,12}$/;

// Operator-set, never request-supplied. Overleaf Cloud is the default; Server
// Pro exposes the bridge at https://<site>/git, and the regression suite
// points it at a directory of local bare repos. Read at call time so a test
// run can set it per process.
export function overleafGitBase() {
  return (process.env.TEXFLEET_OVERLEAF_GIT_BASE || 'https://git.overleaf.com').replace(/\/+$/, '');
}

export function overleafGitUrl(id) {
  if (typeof id !== 'string' || !OVERLEAF_ID.test(id)) {
    throw new Error('an Overleaf project id is 24 hexadecimal characters');
  }
  return `${overleafGitBase()}/${id}`;
}

// A Mongo ObjectId's first 4 bytes are a big-endian Unix timestamp in
// SECONDS — the id's (and so the project's) creation moment on Overleaf.
// Returns null rather than throwing on anything that doesn't decode to a
// plausible date, so a caller can fall back instead of aborting. MongoDB
// (and Overleaf on it) predates 2010, so anything earlier did not come from
// a real Overleaf ObjectId — most likely a malformed id that still happens
// to match the 24-hex shape. A day of slack past "now" absorbs ordinary
// clock skew between this machine and whatever minted the id.
//
// Used by the live import route (api.js's /api/import/overleaf), which seeds
// a fresh migration's updated_at from it at import time. Anything else that
// needs the same date imports this rather than re-deriving it.
const MIN_OBJECTID_TS = Date.parse('2010-01-01T00:00:00Z');
export function decodeOverleafCreatedAt(id) {
  if (typeof id !== 'string' || !OVERLEAF_ID.test(id)) return null;
  const ms = parseInt(id.slice(0, 8), 16) * 1000;
  const maxTs = Date.now() + 24 * 3600 * 1000;
  if (ms < MIN_OBJECTID_TS || ms > maxTs) return null;
  return new Date(ms);
}

// The exact schema-timestamp shape db.js's datetime('now') / PG_NOW produce:
// UTC, second-resolution, space-separated ("2026-08-25 14:03:07") — no 'T',
// no fractional seconds, no offset. Keeps updated_at in one format whether a
// row's value came from an ordinary touch or a decoded ObjectId.
export function toSqlTimestamp(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

// NOT a classifier. Overleaf deliberately fuses "does not exist", "no git
// access" and "bad token" into one string (MissingRepositoryException's
// generic reason) as an enumeration defence, so code claiming to tell them
// apart is inventing precision — and would confidently tell a user with a
// typo'd id that their coauthor must buy a subscription. Two things ARE
// unambiguous: a rate limit, and a project that already contains a .git.
export function overleafHint(stderr) {
  const s = redactSecrets(String(stderr ?? ''));
  // two surfaces, two spellings: an HTTP 429 body and a git ERR pkt-line
  if (/rate[- ]limit exceeded/i.test(s)) {
    return { rateLimited: true, message: 'Overleaf is rate-limiting this account — pausing before the next project.' };
  }
  if (/projectHasDotGit/i.test(s)) {
    return { rateLimited: false, message: 'This Overleaf project contains a .git directory, which their bridge refuses to serve.' };
  }
  if (/no git access|authentication|could not read username|403|repository not found/i.test(s)) {
    return {
      rateLimited: false,
      message: 'Overleaf refused access, and reports one message for several causes: the project id may be wrong, the token may be wrong or expired, or nobody on the project has Overleaf premium — either you or the project\'s owner needs it.',
    };
  }
  return null;
}
