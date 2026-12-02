// Users, sessions, membership. scrypt hashing (node:crypto), cookie sessions.
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { originAllowed } from './syncws.js';
import { event } from './events.js';
import { promisify } from 'node:util';
import { nanoid } from 'nanoid';
import { q, audit } from './db.js';


// L16: async, not scryptSync. This process is the single event loop that also
// serves every live Yjs session and every compile, and scrypt is deliberately
// ~100 ms of CPU — synchronously, that is 100 ms during which no editor
// receives a keystroke. The stored format is unchanged (salt + 32-byte hash,
// both hex), so existing rows keep working; the cost parameters are node's
// scrypt defaults, which is the pre-existing limitation this does not fix.
const scryptAsync = promisify(scrypt);

// The cost this instance hashes NEW passwords at, and the format it records
// them in. Deliberately equal to node's scrypt defaults today, so a row written
// before pass_params existed verifies byte-identically against the legacy
// branch below and nobody is locked out by the migration.
//
// Raising these is now a one-line change: existing users keep verifying at
// whatever cost their own row records, and each is re-hashed at the new cost
// the next time they log in successfully. Before this, the stored format said
// nothing about algorithm or cost, so there was no way to raise it at all.
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keylen: 32 };
const KDF_STRING = `scrypt$${KDF.N}$${KDF.r}$${KDF.p}$${KDF.keylen}`;

// A stored parameter string -> usable parameters. Anything unparseable (or
// absent) is read as the defaults those rows were hashed with; refusing them
// would lock out every pre-migration account.
function parseKdf(params) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$(\d+)$/.exec(String(params ?? ''));
  if (!m) return { ...KDF, legacy: true };
  return { name: 'scrypt', N: +m[1], r: +m[2], p: +m[3], keylen: +m[4], legacy: false };
}

async function hash(password, salt, kdf = KDF) {
  // maxmem must scale with N and r or node refuses the call outright once the
  // cost is raised past the 32 MB default; the factor of 2 is headroom.
  const maxmem = Math.max(32 * 1024 * 1024, 128 * kdf.N * kdf.r * 2);
  return (await scryptAsync(password, salt, kdf.keylen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem })).toString('hex');
}

// L5: a login for an address that does not exist must cost the same as one for
// an address that does. Returning before hashing made "is this email
// registered?" answerable by anyone, unauthenticated, from response timing
// alone (~100 ms of scrypt, or none). Hashing against a throwaway salt spends
// the same work on the miss.
const ABSENT_USER_SALT = randomBytes(16).toString('hex');

export async function countUsers() {
  return Number((await q.get('SELECT COUNT(*) AS n FROM users')).n);
}

// existingUsers: the pre-insert count, passed in by callers that already had to
// take it (the registration gate) so one COUNT serves both decisions.
export async function createUser(email, name, password, existingUsers = null) {
  const before = existingUsers ?? (await countUsers());
  const salt = randomBytes(16).toString('hex');
  const id = nanoid(8);
  await q.run('INSERT INTO users (id, email, name, pass_salt, pass_hash, pass_params) VALUES (?, ?, ?, ?, ?, ?)', id, normalizeEmail(email), name.trim(), salt, await hash(password, salt), KDF_STRING);
  if (before === 0) {
    // The founding account becomes the instance administrator. Someone has to
    // be able to help a user who has lost their password, and with no mailer
    // there is no self-service path; without this the answer was editing
    // SQLite by hand.
    //
    // The NOT EXISTS is what makes "the founding account" mean ONE account.
    // `before` is read before ~100 ms of scrypt and this INSERT, so two
    // registrations landing together on a fresh database both saw zero: both
    // were promoted, countAdmins() returned 2, and both ran the adoption below.
    // Reachable on a fresh instance opened with TEXFLEET_OPEN_REGISTRATION, or
    // from two loopback clients. The condition is in SQL rather than in JS so
    // it is decided inside one statement on both backends.
    await q.run('UPDATE users SET is_admin=1 WHERE id=? AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.is_admin=1)', id);
    // Only the account that actually won adopts memberless legacy projects
    // (pre-auth prototype data); otherwise any later registrant — or the loser
    // of the race above — could claim a project that momentarily looks
    // memberless.
    const won = Number((await q.get('SELECT is_admin FROM users WHERE id=?', id))?.is_admin ?? 0) === 1;
    if (won) {
      const orphans = await q.all('SELECT id FROM projects WHERE id NOT IN (SELECT project_id FROM project_members)');
      for (const p of orphans) await addMember(p.id, id, 'owner');
    }
  }
  return getUser(id);
}

// The ONE definition of "this address". It is not cosmetics: the login route's
// lockout keys and the row lookup have to agree on it, and they did not.
// `lockKeys` lowercased without trimming while this lookup lowercased AND
// trimmed, so every whitespace variant of one address resolved to the same
// account and got its own fresh failure counters. Measured: with the account
// locked after 6 wrong attempts, 40 space-padded variants each answered 401,
// and a padded address logged in with the correct password — so the per-account
// ceiling of 5 was worth 5 x (as many paddings as you care to type), and
// LOCK_MAX_EMAIL, the only thing bounding a distributed run against one
// account, was bypassed without limit.
export function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export async function verifyUser(email, password) {
  const u = await q.get('SELECT * FROM users WHERE email=?', normalizeEmail(email));
  // Verify at the cost THIS row records, not at the current policy — otherwise
  // raising the cost would invalidate every existing password.
  const kdf = parseKdf(u?.pass_params);
  // hash FIRST, unconditionally, then decide — see ABSENT_USER_SALT
  const h = Buffer.from(await hash(password, u?.pass_salt ?? ABSENT_USER_SALT, kdf), 'hex');
  if (!u) return null;
  const stored = Buffer.from(u.pass_hash, 'hex');
  if (stored.length !== h.length) return null;   // timingSafeEqual throws on a length mismatch
  if (!timingSafeEqual(h, stored)) return null;
  // Correct password and an out-of-date KDF: this is the only moment the
  // plaintext is available, so it is the only moment the row can be upgraded.
  if (u.pass_params !== KDF_STRING) await rehash(u.id, password);
  return getUser(u.id);
}

// Re-hash at the current policy. Failure is deliberately non-fatal: the login
// succeeded, and an upgrade that could not be written is a missed improvement,
// not a reason to refuse the user.
async function rehash(userId, password) {
  try {
    const salt = randomBytes(16).toString('hex');
    await q.run('UPDATE users SET pass_salt=?, pass_hash=?, pass_params=? WHERE id=?',
      salt, await hash(password, salt), KDF_STRING, userId);
  } catch (err) {
    console.error('[auth] password re-hash failed for', userId, err.message);
  }
}

export async function getUser(id) {
  const u = await q.get('SELECT id, email, name, is_admin, disabled FROM users WHERE id=?', id);
  return u ? { ...u, is_admin: !!u.is_admin, disabled: !!u.disabled } : null;
}

export async function isAdmin(userId) {
  return !!(await q.get('SELECT 1 FROM users WHERE id=? AND is_admin=1', userId));
}

export async function listUsers() {
  const rows = await q.all('SELECT id, email, name, is_admin, disabled, created_at FROM users ORDER BY created_at ASC, id ASC');
  return rows.map((u) => ({ ...u, is_admin: !!u.is_admin, disabled: !!u.disabled }));
}

// Never leave the instance with nobody who can administer it — the same reason
// the last owner of a project cannot remove themselves.
//
// `disabled=0` is load-bearing, not tidiness. Counting rows rather than USABLE
// administrators lets the guard pass while the only remaining admin cannot log
// in: with admins A (enabled) and B (deactivated), A demoting themselves sees a
// count of 2, and the instance is left with one administrator who is refused at
// the door — nobody can list users, mint a reset or promote anyone, which is
// the exact state the founding-account promotion in db.js exists to prevent.
//
// `exceptUserId` is the account the caller is about to demote or deactivate,
// and it is excluded because the filter above already excludes it when it is
// DEACTIVATED: with A an active admin and B a deactivated one, "is B the last
// admin?" asked as `countAdmins() <= 1` counted A alone and answered yes, so B
// kept the role until a third admin existed. Callers pass the target and test
// for zero — "is there anyone else who can administer this?" — which is the
// question both guards were always trying to ask.
export async function countAdmins(exceptUserId = null) {
  const row = exceptUserId
    ? await q.get('SELECT COUNT(*) AS n FROM users WHERE is_admin=1 AND disabled=0 AND id<>?', exceptUserId)
    : await q.get('SELECT COUNT(*) AS n FROM users WHERE is_admin=1 AND disabled=0');
  return Number(row.n);
}

export async function setAdmin(userId, admin) {
  await q.run('UPDATE users SET is_admin=? WHERE id=?', admin ? 1 : 0, userId);
}

export async function setUserDisabled(userId, disabled) {
  await q.run('UPDATE users SET disabled=? WHERE id=?', disabled ? 1 : 0, userId);
}

// ---- password change and reset ----

// A logged-in user changing their own password. Requires the current one, so a
// stolen session cannot lock the owner out of their own account, and drops every
// OTHER session afterwards: if the reason for changing it is that someone else
// has it, leaving their session alive defeats the exercise.
export async function changePassword(userId, current, next) {
  if (typeof next !== 'string' || next.length < MIN_PASSWORD) return { ...TOO_SHORT };
  const u = await q.get('SELECT * FROM users WHERE id=?', userId);
  if (!u) return { error: 'no such user' };
  const kdf = parseKdf(u.pass_params);
  const h = Buffer.from(await hash(current ?? '', u.pass_salt, kdf), 'hex');
  const stored = Buffer.from(u.pass_hash, 'hex');
  if (stored.length !== h.length || !timingSafeEqual(h, stored)) return { error: 'current password is incorrect' };
  await rehash(userId, next);
  // rehash only rewrites the password row. Dropping the sessions is a separate
  // act and a necessary one: if the reason for the change is that someone else
  // has the password, leaving their session alive defeats the whole exercise.
  // The caller re-issues a cookie for whoever asked.
  await destroyUserSessions(userId);
  return { ok: true };
}

const RESET_TTL_MIN = Number(process.env.TEXFLEET_RESET_TTL_MIN ?? 60);
const resetHash = (t) => createHash('sha256').update(String(t)).digest('hex');

// Mint a one-time reset. The plaintext is returned ONCE and never stored, the
// same contract agent tokens have.
export async function createPasswordReset(userId, issuedBy) {
  const u = await getUser(userId);
  if (!u) return { error: 'no such user' };
  const token = 'tfr_' + randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + RESET_TTL_MIN * 60_000)
    .toISOString().replace('T', ' ').slice(0, 19);   // the schema's timestamp shape
  await q.run('INSERT INTO password_resets (id, user_id, token_hash, issued_by, expires_at) VALUES (?, ?, ?, ?, ?)',
    nanoid(10), userId, resetHash(token), issuedBy, expires);
  audit(issuedBy, null, 'issue_password_reset', u.email);
  return { token, expires_at: expires, user: { id: u.id, email: u.email } };
}

// Redeem it. Unauthenticated by necessity — the holder has lost their password —
// so everything that makes it safe is here: single use, time-limited, and every
// session of that user is dropped so a redeem also evicts whoever prompted it.
export async function redeemPasswordReset(token, newPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD) {
    return { ...TOO_SHORT };
  }
  const row = await q.get('SELECT * FROM password_resets WHERE token_hash=?', resetHash(token ?? ''));
  // One message for every failure: a distinct "expired" or "already used" would
  // tell a guesser which of their tokens had once been real.
  const bad = { error: 'this reset link is not valid — ask for a new one' };
  if (!row || row.used_at) return bad;
  const expiresMs = Date.parse(String(row.expires_at).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(expiresMs) || Date.now() > expiresMs) return bad;
  await rehash(row.user_id, newPassword);
  await q.run("UPDATE password_resets SET used_at=datetime('now') WHERE id=?", row.id);
  await destroyUserSessions(row.user_id);
  const u = await getUser(row.user_id);
  // Naming the ISSUER matters: with no mailer, recovery is out of band, so
  // whoever mints a reset holds the token and can redeem it themselves. That is
  // an account-takeover path an administrator has by design — loud rather than
  // silent, since the password stops working — and a row attributed only to the
  // account being reset would read as that person's own act.
  audit(`user:${u?.name ?? row.user_id}`, null, 'redeem_password_reset',
    `${u?.email ?? row.user_id} (reset issued by ${row.issued_by})`);
  return { ok: true };
}

export async function createSession(userId) {
  const sid = 'sess_' + randomBytes(24).toString('base64url');
  await q.run('INSERT INTO sessions (id, user_id) VALUES (?, ?)', sid, userId);
  return sid;
}

export async function destroySession(sid) {
  await q.run('DELETE FROM sessions WHERE id=?', sid);
}

// Sessions expire. Before this there was no expiry column consulted and none in
// the schema, so a session id was a permanent credential: nothing but an
// explicit logout by its own holder ever invalidated one, and there is no route
// to revoke someone else's. Combined with a data directory that a backup can
// copy outside .gitignore's reach, one leaked id was a login for good.
// Expired rows are deleted on the read that notices them, so the table does not
// grow without bound either.
const SESSION_MAX_AGE_DAYS = Number(process.env.TEXFLEET_SESSION_DAYS ?? 30);
const LAST_SEEN_THROTTLE_MS = 5 * 60_000;

// The minimum, in ONE place because it was written out at three call sites and
// a policy applied at only some of them is not a policy. Raised from 8 to 12:
// length is the only property that reliably costs an offline attacker anything,
// and it is the only rule here that does not have to be argued with a user.
//
// Deliberately NOT added: a composition rule (an uppercase or a symbol), which
// buys little and annoys much, and a common-password deny-list. The deny-list
// was considered and cut: online guessing is already bounded by the per-account
// lockout below — five failures per (email, IP), a hundred per account per 15
// minutes — so a list would only matter after the database has leaked, and that
// same database holds every session id, the git-credential key and every
// project's text. The marginal loss from `password1` cracking is small against
// what the leak already cost.
const MIN_PASSWORD = 12;
const TOO_SHORT = { error: `password must be at least ${MIN_PASSWORD} characters` };

export async function userFromSession(sid) {
  if (!sid) return null;
  // last_seen_at is in the SELECT because the throttle below reads it: without
  // it row.last_seen_at was undefined, so the "is it stale?" test was NaN and
  // the UPDATE fired on every request and every 60 s socket recheck — the
  // serialized write in front of everything that the throttle exists to avoid.
  const row = await q.get('SELECT user_id, created_at, last_seen_at FROM sessions WHERE id=?', sid);
  if (!row) return null;
  // created_at is the fixed "YYYY-MM-DD HH:MM:SS" UTC shape db.js writes on both
  // backends; parse it as UTC rather than trusting the host's local zone.
  const startedMs = Date.parse(String(row.created_at ?? '').replace(' ', 'T') + 'Z');
  if (Number.isFinite(startedMs) && Date.now() - startedMs > SESSION_MAX_AGE_DAYS * 86400_000) {
    await q.run('DELETE FROM sessions WHERE id=?', sid);
    return null;
  }
  // Throttled hard: this function runs on every request and on the sync
  // socket's 60 s recheck, and db.js's pg pool is max=1 on purpose, so a write
  // per request would put a serialized round trip in front of everything.
  // Minute-resolution staleness is all the session list needs.
  const seenMs = Date.parse(String(row.last_seen_at ?? '').replace(' ', 'T') + 'Z');
  if (!Number.isFinite(seenMs) || Date.now() - seenMs > LAST_SEEN_THROTTLE_MS) {
    q.run("UPDATE sessions SET last_seen_at=datetime('now') WHERE id=?", sid)
      .catch(() => { /* a missed touch costs a stale timestamp, nothing else */ });
  }
  const user = await getUser(row.user_id);
  // Deactivation is enforced HERE rather than only at the login gate, because
  // this is the function every surface actually consults — the REST preHandler
  // below, and index.js's sync-WebSocket authorizer, which re-runs it every
  // 60 s and so closes an open editor socket on its next recheck for free.
  //
  // Dropping the account's sessions is then cleanup rather than the mechanism,
  // which matters because a session can be re-minted during the drop:
  // POST /api/auth/password issues a fresh cookie to whoever holds a valid one,
  // and it awaits two scrypt operations first, so the window is ~200 ms wide
  // and the route's own limit allows 30 attempts a minute. Without this check
  // one such call lands a working credential good for TEXFLEET_SESSION_DAYS.
  if (user?.disabled) {
    await q.run('DELETE FROM sessions WHERE id=?', sid);
    return null;
  }
  return user;
}

// The session list, and the handle it is addressed by.
//
// `sessions.id` IS the bearer credential — it is the cookie value — so the list
// must never contain one. Handing them to page JavaScript would defeat
// HttpOnly outright: any XSS, or any log that captures a response body, would
// yield working credentials for every device the user owns. The handle is a
// SHA-256 of the id instead: stable, comparable, and useless to anyone holding
// it, so "end this session" can be addressed without the value ever leaving.
const sessionHandle = (sid) => createHash('sha256').update(sid).digest('hex').slice(0, 16);

export async function listSessions(userId, currentSid) {
  const rows = await q.all(
    'SELECT id, created_at, last_seen_at FROM sessions WHERE user_id=? ORDER BY created_at DESC', userId);
  return rows.map((r) => ({
    handle: sessionHandle(r.id),
    created_at: r.created_at,
    last_seen_at: r.last_seen_at,
    current: r.id === currentSid,
  }));
}

// Addressed by handle, and scoped to the caller's own rows — a bare
// `DELETE FROM sessions WHERE id=?` would let anyone end anyone's session if
// they ever learned an id, which is the same mistake as returning them.
export async function destroySessionByHandle(userId, handle) {
  const rows = await q.all('SELECT id FROM sessions WHERE user_id=?', userId);
  const match = rows.find((r) => sessionHandle(r.id) === handle);
  if (!match) return false;
  await q.run('DELETE FROM sessions WHERE id=? AND user_id=?', match.id, userId);
  return true;
}

// Every session of one user — used when access is revoked rather than given up.
export async function destroyUserSessions(userId) {
  await q.run('DELETE FROM sessions WHERE user_id=?', userId);
}

export async function removeMember(projectId, userId) {
  await q.run('DELETE FROM project_members WHERE project_id=? AND user_id=?', projectId, userId);
}

// Enabled owners only, for the reason countAdmins() gives: a deactivated owner
// still holds the row, so counting rows would let the last usable owner leave a
// project whose only remaining owner cannot log in — unshareable, undeletable,
// with no member who can be removed or promoted. That is the stranding this
// whole step exists to close, reached through the feature meant to close it.
//
// `exceptUserId` is the member about to be removed or demoted, excluded for the
// reason countAdmins() gives: a DEACTIVATED owner is not in this count to begin
// with, so `<= 1` refused removing them as "the only owner" while naming the
// one enabled owner who was doing the removing.
export async function countOwners(projectId, exceptUserId = null) {
  const sql = `SELECT COUNT(*) AS n FROM project_members m JOIN users u ON u.id = m.user_id
      WHERE m.project_id=? AND m.role=? AND u.disabled=0`;
  const row = exceptUserId
    ? await q.get(`${sql} AND m.user_id<>?`, projectId, 'owner', exceptUserId)
    : await q.get(sql, projectId, 'owner');
  return Number(row.n);
}

// The projects this user is the ONLY enabled owner of. Deactivation refuses
// while this is non-empty: the alternative is a project nobody can administer,
// recoverable only with database access.
export async function soleOwnerProjects(userId) {
  return await q.all(
    `SELECT p.id, p.name FROM projects p
       JOIN project_members m ON m.project_id = p.id AND m.user_id = ? AND m.role = 'owner'
      WHERE (SELECT COUNT(*) FROM project_members m2 JOIN users u2 ON u2.id = m2.user_id
              WHERE m2.project_id = p.id AND m2.role = 'owner' AND u2.disabled = 0 AND m2.user_id <> ?) = 0
      ORDER BY p.name`, userId, userId);
}

// Ownership transfer. addMember is DO NOTHING on conflict (re-sharing must
// never demote), so promoting an existing member needs its own writer.
export async function setMemberRole(projectId, userId, role) {
  await q.run('UPDATE project_members SET role=? WHERE project_id=? AND user_id=?', role, projectId, userId);
}

// Atomic upsert: a DELETE+INSERT would leave a window where the project has
// no members at all (and an orphan-adoption path that watches for exactly that).
// DO NOTHING, not DO UPDATE: re-adding an existing member must never lower
// their role. Sharing a project back to its own owner would otherwise demote
// them to editor and leave the project with no owner at all, permanently.
export async function addMember(projectId, userId, role = 'editor') {
  await q.run(`INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)
     ON CONFLICT (project_id, user_id) DO NOTHING`, projectId, userId, role);
}

export async function isMember(projectId, userId) {
  return !!(await q.get('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', projectId, userId));
}

export async function isOwner(projectId, userId) {
  return !!(await q.get(
    'SELECT 1 FROM project_members WHERE project_id=? AND user_id=? AND role=?', projectId, userId, 'owner'));
}

// untouched = imported (or created) but never edited inside TexFleet since.
// Deliberately derived, never a stored column: a column can drift out of step
// with the two timestamps it would be computed from, and this can't — every
// import now sets updated_at explicitly at its end (importer.js: the decoded
// Overleaf creation date, or NULL for a zip/plain git import — see
// api.js's /api/import/overleaf for the Overleaf case), and store.js's
// touchProject only ever moves updated_at to "now", strictly after
// created_at. So NULL, or a value that (by some clock anomaly or a decoded
// Overleaf date predating the row's own created_at) still sorts before
// created_at, is exactly and only "nothing has touched this row since the
// import finished". String comparison is safe here because both columns are
// always written in the one fixed schema-timestamp shape db.js's
// datetime('now') / PG_NOW / overleaf.js's toSqlTimestamp all produce
// ("YYYY-MM-DD HH:MM:SS"), which sorts lexicographically the same as
// chronologically.
export function isUntouched(project) {
  return project.updated_at == null || project.updated_at < project.created_at;
}

export async function memberProjects(userId) {
  // Most-recently-touched first: updated_at (store.js's touch on every write/
  // delete) is unset until a project is first written to after this migration,
  // so COALESCE falls back to created_at and a freshly created project still
  // sorts to the top. Without the fallback, a 115-project Overleaf import
  // would list everything as NULL and the order would collapse to whatever
  // the database feels like — the fallback keeps "just created, never edited"
  // behaving the same as before this column existed. An untouched Overleaf
  // import instead sorts by its decoded Overleaf date (imports set updated_at
  // to that directly, so it need not be a special case here); only an
  // untouched zip/git import — updated_at left NULL, no meaningful source
  // timestamp — actually falls back to created_at.
  //
  // created_at (and updated_at) are second-resolution, so a migration that
  // creates thirty projects inside one second leaves them tied — and three
  // matrix suites depend on "projects[0] is the newest". nanoid ids are not
  // ordered, but they are a stable tiebreaker, which is what the reshuffling
  // needed.
  const rows = await q.all(`SELECT p.*, m.role FROM projects p JOIN project_members m ON m.project_id = p.id
     WHERE m.user_id=? ORDER BY COALESCE(p.updated_at, p.created_at) DESC, p.id DESC`, userId);
  return rows.map((p) => ({ ...p, untouched: isUntouched(p) }));
}

export async function projectMembers(projectId) {
  return await q.all(`SELECT u.id, u.email, u.name, m.role FROM users u
     JOIN project_members m ON m.user_id = u.id WHERE m.project_id=?`, projectId);
}

export async function findUserByEmail(email) {
  return await q.get('SELECT id, email, name FROM users WHERE email=?', normalizeEmail(email)) ?? null;
}

// Compare fixed-width digests rather than the raw strings: timingSafeEqual
// throws on unequal lengths, and screening the length first would leak how long
// the configured code is through response timing. sha256 is always 32 bytes.
function inviteMatches(code, supplied) {
  const digest = (s) => createHash('sha256').update(String(s ?? ''), 'utf8').digest();
  return timingSafeEqual(digest(code), digest(supplied));
}

// Registration is the front door to every logged-in primitive (git clone,
// project import). A fresh instance must be bootstrappable; after that, opening
// it back up is an explicit act by whoever runs the server.
const isLoopback = (ip = '') =>
  ip === '::1' || ip === '::ffff:127.0.0.1' || /^127\./.test(ip) || /^::ffff:127\./.test(ip);

// The headers a proxy adds. Their PRESENCE is the signal, whatever they say:
// a request that went through a proxy is not a request from this machine,
// even though a proxy on the same host connects from 127.0.0.1.
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'via'];

// A Host (or Origin host) that can only name this machine: `localhost`, an
// address in 127.0.0.0/8, or [::1], with or without a port.
function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host) return false;
  let name;
  try { name = new URL(`http://${host}`).hostname; } catch { return false; }
  return name === 'localhost' || name === '[::1]' || /^127(\.\d{1,3}){3}$/.test(name);
}

// "This request was made on the machine the server runs on", for the one rule
// that depends on it. All four, because each closes a different door:
// - the socket peer, not req.ip, which follows X-Forwarded-For under trustProxy
//   (an attacker once sent `X-Forwarded-For: 127.0.0.1` and claimed the
//   instance);
// - no forwarding header: the documented nginx and Caddy configs run on the
//   same host and connect from 127.0.0.1, so the socket alone let the first
//   internet visitor through the proxy claim a fresh host install;
// - a loopback Host: the shipped proxies preserve Host (originAllowed needs
//   it), and a DNS-rebinding page reaches a laptop instance from loopback with
//   the attacker's hostname in Host — and in Origin, so the cross-origin rule
//   passes it;
// - an Origin, if one is sent, that is loopback too.
// texfleet-register.mjs posts to 127.0.0.1 with none of these headers, and a
// browser on the machine itself sends Host and Origin `localhost:<port>`.
function isLocalRequest(req) {
  if (!isLoopback(req?.socket?.remoteAddress)) return false;
  const h = req.headers ?? {};
  if (FORWARDING_HEADERS.some((name) => h[name] !== undefined)) return false;
  if (!isLoopbackHost(h.host)) return false;
  if (h.origin !== undefined) {
    let originHost;
    try { originHost = new URL(h.origin).host; } catch { return false; }
    if (!isLoopbackHost(originHost)) return false;
  }
  return true;
}

function registrationRefusal(existingUsers, body, req) {
  // Explicit operator intent first, so these work on a fresh DB too.
  if (process.env.TEXFLEET_OPEN_REGISTRATION === '1') return null;
  const code = process.env.TEXFLEET_INVITE_CODE;
  if (code && inviteMatches(code, body?.invite)) return null;
  // Bootstrap: a fresh instance must be claimable, but on a reachable instance
  // that is a land-grab — the first stranger to arrive becomes owner. So the
  // exemption only holds from the machine the server runs on.
  if (existingUsers === 0) {
    // isLocalRequest, not the socket peer alone: see its comment for the three
    // ways a loopback peer was still someone else.
    return isLocalRequest(req) ? null
      : 'this instance has no accounts yet: create the first one on the machine it runs on with server/bin/texfleet-register.mjs (not through a proxy), or set TEXFLEET_OPEN_REGISTRATION=1 / TEXFLEET_INVITE_CODE';
  }
  return code
    ? 'registration is closed: a valid "invite" code is required'
    : 'registration is closed on this instance (the operator can set TEXFLEET_INVITE_CODE, or TEXFLEET_OPEN_REGISTRATION=1 to reopen it)';
}

// @fastify/cookie v11 resolves secure:'auto' to the Secure flag only over TLS,
// which keeps plain-http localhost logins working. req.protocol behind a
// TLS-terminating proxy is only truthful with Fastify trustProxy, so
// TEXFLEET_SECURE_COOKIES=1 forces the flag for that deployment.
function sessionCookieOpts() {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.TEXFLEET_SECURE_COOKIES === '1' ? true : 'auto',
  };
}

// GET/HEAD/OPTIONS change nothing, and refusing them would break an ordinary
// cross-origin read the operator enabled through TEXFLEET_ORIGIN.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Fastify decorators/hooks
// ---- login throttling ----
// Two layers. The per-route `rateLimit` config below is a blunt per-IP ceiling
// on the auth endpoints. This is the precise one: it counts FAILED logins, per
// email and per IP, so a legitimate user who mistypes twice is untouched while
// a guesser is shut out after a handful of tries. In-memory: a restart clears
// it, which is fine — the point is to make brute force slower than useless,
// not to keep a ledger.
// Per-account the threshold is tight; per-IP it is loose on purpose: one
// guesser behind an office NAT must not lock the whole office out, and the
// per-account count already stops them from getting anywhere.
// L4: the account threshold is keyed on (email, IP), not on the email alone.
// A bare per-email counter is a denial-of-service primitive rather than a
// defence: anyone who knows an address could hold that account locked out
// indefinitely, from anywhere, at five requests every fifteen minutes, and the
// victim had no way to clear it. Keyed per source, an attacker locks only
// themselves out; a much higher per-email ceiling still stops a distributed
// guessing run, at a volume no single actor reaches by accident.
const LOCK_MAX = Number(process.env.TEXFLEET_LOGIN_MAX_FAILURES ?? 5);
const LOCK_MAX_IP = LOCK_MAX * 10;
const LOCK_MAX_EMAIL = LOCK_MAX * 20;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const failures = new Map(); // key -> { n, until }

function lockKeys(req, email) {
  // normalizeEmail, not a local spelling of it: the keys must name the same
  // account the lookup will find, or the ceiling is per-spelling, not per-account.
  const e = email ? normalizeEmail(email) : null;
  return [
    `ip:${req.ip}`,
    ...(e ? [`pair:${e}|${req.ip}`, `email:${e}`] : []),
  ];
}
function lockCeiling(key) {
  if (key.startsWith('ip:')) return LOCK_MAX_IP;
  if (key.startsWith('email:')) return LOCK_MAX_EMAIL;
  return LOCK_MAX;                                   // pair: — the tight one
}
function lockedFor(keys, now = Date.now()) {
  let wait = 0;
  for (const k of keys) {
    const f = failures.get(k);
    if (!f) continue;
    if (f.until <= now) { failures.delete(k); continue; }
    if (f.n >= lockCeiling(k)) wait = Math.max(wait, f.until - now);
  }
  return wait;
}
function noteFailure(keys, now = Date.now()) {
  for (const k of keys) {
    const f = failures.get(k);
    if (!f || f.until <= now) failures.set(k, { n: 1, until: now + LOCK_WINDOW_MS });
    else { f.n++; f.until = now + LOCK_WINDOW_MS; } // each failure extends the window
  }
}
function clearFailures(keys) {
  for (const k of keys) failures.delete(k);
}
// tests reset this between groups; nothing else should call it
export function _resetLoginThrottle() { failures.clear(); }

// The auth endpoints' per-IP ceiling. Generous enough that a busy office NAT
// never notices; tight enough that the ceiling itself makes guessing pointless.
// The per-IP ceiling on /api/auth/*, which is the bound on credential guessing
// from one address (the per-ACCOUNT failed-login lockout below is a different
// mechanism and is not affected by this). Tunable for the same reason every
// other limit in this server is: 30 a minute is right for an instance in
// steady use and wrong for a workshop signing up a room of people, and the
// regression suite legitimately registers dozens of accounts in seconds.
const AUTH_LIMIT = { rateLimit: { max: Number(process.env.TEXFLEET_AUTH_RATE ?? 30), timeWindow: '1 minute' } };

export function registerAuth(app) {
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req, reply) => {
    req.user = (await userFromSession(req.cookies?.tf_sess)) ?? null;
    // Every decision below is made on the route the router MATCHED, never on
    // the raw URL. The two disagree: find-my-way percent-decodes the path
    // before matching, so `/%61pi/projects/<id>/file` is served by
    // `/api/projects/:id/file` while the raw string does not start with
    // `/api`. Deciding on req.raw.url made that spelling an anonymous read,
    // write and delete of any project, and `/api/%70rojects/<id>/...` full
    // editor rights for any logged-in non-member. The route pattern and
    // req.params are exactly what the handler will run with, so no encoding,
    // case, dot segment or doubled slash can split the gate from the handler.
    // `null` is a request no route matched; it falls through to the 404.
    const route = req.routeOptions?.url ?? null;
    // MCP is bearer-authenticated and not a browser, so a cross-origin page has
    // no ambient credential to spend there. Exempted BY NAME: it used to be
    // exempt only as a side effect of the `req.user &&` test below, which is
    // not the same thing and stopped being true the moment that test went.
    const isMcp = route === '/mcp' || (route?.startsWith('/mcp/') ?? false);
    // Cross-origin state change, refused. SameSite=Lax is the only thing that
    // stood between a hostile page and a state-changing request carrying this
    // cookie, and Lax separates SITES, not ORIGINS — a page on another port of
    // the same host, or a sibling subdomain of the same registrable domain, is
    // same-site and its cookies ARE sent. That is a live shape on a deployment
    // that shares a domain with other services behind one reverse proxy. The
    // rule is syncws.js's, imported rather than restated, so TEXFLEET_ORIGIN
    // means one thing on both surfaces.
    //
    // Deliberately NOT gated on `req.user`. The routes that CREATE a session
    // are exactly the ones where there is no session yet — /api/auth/login,
    // /register, /reset — so gating on an existing one left login CSRF wide
    // open: a page on a sibling origin could log the victim's browser into an
    // account it controls, and everything the victim then wrote, uploaded or
    // imported landed in that account. A client that sends no Origin at all
    // (curl, the test suites, node's fetch) is unaffected: originAllowed
    // answers true for an absent Origin, and such a client carries no ambient
    // credential to abuse.
    if (!isMcp && !SAFE_METHODS.has(req.method) && !originAllowed(req)) {
      event('origin_refused', { method: req.method, path: req.raw.url, origin: req.headers.origin, host: req.headers.host });
      return reply.code(403).send({
        error: `refusing a cross-origin ${req.method}: Origin ${req.headers.origin} does not match this server (${req.headers.host}). `
          + 'If this is a deliberate cross-origin client, list its origin in TEXFLEET_ORIGIN; if it is a proxy, make it preserve the Host header.',
      });
    }
    const isApi = route !== null && (route === '/api' || route.startsWith('/api/'));
    const open = !isApi || route.startsWith('/api/auth/');
    if (!open && !req.user) return reply.code(401).send({ error: 'login required' });
    // Project-scoped routes: enforce membership on the id the HANDLER will
    // read (req.params, already decoded by the router), named by the route's
    // own parameter so a route spelled `:pid` some day is not silently open.
    const m = route === null ? null : /^\/api\/projects\/:([^/]+)/.exec(route);
    if (m) {
      const projectId = req.params?.[m[1]];
      if (typeof projectId !== 'string' || !projectId) return reply.code(400).send({ error: 'project id required' });
      if (!(await isMember(projectId, req.user.id))) {
        return reply.code(403).send({ error: 'not a member of this project' });
      }
    }
  });

  app.post('/api/auth/register', { config: AUTH_LIMIT }, async (req, reply) => {
    const { email, name, password } = req.body ?? {};
    const existingUsers = await countUsers();
    const refusal = registrationRefusal(existingUsers, req.body, req);
    if (refusal) return reply.code(403).send({ error: refusal });
    if (!email || !name || !password || password.length < MIN_PASSWORD) {
      return reply.code(400).send({ error: `email, name, and password (at least ${MIN_PASSWORD} characters) required` });
    }
    let user;
    try {
      user = await createUser(email, name, password, existingUsers);
    } catch {
      return reply.code(409).send({ error: 'email already registered' });
    }
    const sid = await createSession(user.id);
    reply.setCookie('tf_sess', sid, sessionCookieOpts());
    audit(`user:${user.name}`, null, 'register', user.email);
    return user;
  });

  app.post('/api/auth/login', { config: AUTH_LIMIT }, async (req, reply) => {
    const { email, password } = req.body ?? {};
    // Typed first: an array password reached scrypt and came back as a 500
    // carrying node's TypeError. Refused before the lockout, which counts
    // guesses, and this is not one.
    if ((email !== undefined && typeof email !== 'string') || (password !== undefined && typeof password !== 'string')) {
      return reply.code(400).send({ error: 'email and password must be strings' });
    }
    const keys = lockKeys(req, email);
    const wait = lockedFor(keys);
    if (wait > 0) {
      const retry = Math.ceil(wait / 1000);
      reply.header('retry-after', String(retry));
      event('login_locked', { email: normalizeEmail(email), ip: req.ip, retry_after: retry });
      return reply.code(429).send({ error: `too many failed logins — try again in ${Math.ceil(retry / 60)} min`, retry_after: retry });
    }
    const user = await verifyUser(email ?? '', password ?? '');
    if (!user) {
      noteFailure(keys);
      // The one event with no other record anywhere: noteFailure is an
      // in-memory Map that a restart clears, and the audit table holds what
      // people DID once inside, not what was refused at the door.
      event('login_failed', { email: normalizeEmail(email), ip: req.ip });
      return reply.code(401).send({ error: 'invalid email or password' });
    }
    // Deliberately AFTER the credential check and NOT counted as a failure: it
    // is not a wrong password, and answering before verifying would turn the
    // login form into an oracle for which accounts are deactivated.
    if (user.disabled) {
      clearFailures(keys);
      event('login_disabled', { email: normalizeEmail(email), ip: req.ip });
      return reply.code(403).send({ error: 'this account has been deactivated — ask an administrator to re-enable it' });
    }
    clearFailures(keys);
    const sid = await createSession(user.id);
    reply.setCookie('tf_sess', sid, sessionCookieOpts());
    return user;
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.cookies?.tf_sess) await destroySession(req.cookies.tf_sess);
    reply.clearCookie('tf_sess', { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', (req, reply) => req.user ?? reply.code(401).send({ error: 'not logged in' }));

  // Change your own password. NOTE the explicit req.user check: the preHandler
  // above treats everything under /api/auth/ as open (register and login must
  // be), so this route is not gated by it and has to gate itself.
  // Both of these sit under `/api/auth/`, which the preHandler above declares
  // OPEN — it has to, so login and reset are reachable without a session — so
  // they check `req.user` themselves. A route added here that forgets to is
  // unauthenticated, and these two list and destroy credentials.
  app.get('/api/auth/sessions', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'login required' });
    return listSessions(req.user.id, req.cookies?.tf_sess);
  });

  app.delete('/api/auth/sessions/:handle', { config: AUTH_LIMIT }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'login required' });
    const ok = await destroySessionByHandle(req.user.id, String(req.params.handle ?? ''));
    // Scoped to the caller's own sessions, so a handle that is not theirs is
    // indistinguishable from one that does not exist.
    if (!ok) return reply.code(404).send({ error: 'no such session' });
    audit(`user:${req.user.name}`, null, 'end_session', req.params.handle);
    return { ok: true };
  });

  app.post('/api/auth/password', { config: AUTH_LIMIT }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'login required' });
    const { current, next } = req.body ?? {};
    const res = await changePassword(req.user.id, current, next);
    if (res.error) return reply.code(400).send(res);
    // changePassword drops every session of this user, including the caller's,
    // so hand back a fresh cookie — changing a password should not look like
    // being logged out by an error.
    const sid = await createSession(req.user.id);
    reply.setCookie('tf_sess', sid, sessionCookieOpts());
    audit(`user:${req.user.name}`, null, 'change_password', req.user.email);
    return { ok: true };
  });

  // Redeem a reset. Necessarily unauthenticated — the holder has lost their
  // password — so it carries the auth rate limit and the token does the rest.
  app.post('/api/auth/reset', { config: AUTH_LIMIT }, async (req, reply) => {
    const { token, password } = req.body ?? {};
    const res = await redeemPasswordReset(token, password);
    return res.error ? reply.code(400).send(res) : res;
  });
}
