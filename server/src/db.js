// Storage layer. Two backends behind one async API:
//   - default: node:sqlite (zero-dependency dev mode)
//   - DATABASE_URL=postgres://... : Postgres via pg (production)
// Call sites use `q.run/get/all(sql, ...params)` with sqlite-style `?`
// placeholders; the adapter translates placeholders and the few dialect
// idioms (datetime('now'), rowid ordering is handled by a real rowid column
// on the pg side).
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.TEXFLEET_DATA || join(__dirname, '..', 'data');
// 0700: this directory holds password hashes, session ids (a session is a
// bearer credential), the AES key for git credentials, and every project's
// files. Default permissions (0755 under a typical umask) made all of that
// readable by any other local account on the machine.
mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
// mkdirSync's mode applies only on CREATION, so tighten an existing directory
// too — most installs already have one.
try { chmodSync(DATA_DIR, 0o700); } catch { /* not ours to change; leave it */ }

export const IS_PG = !!process.env.DATABASE_URL;

// ---------------------------------------------------------------- sqlite
const SQLITE_SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_file TEXT NOT NULL DEFAULT 'main.tex',
  root_file_candidates INTEGER,
  engine TEXT NOT NULL DEFAULT 'pdflatex',
  proposals_default INTEGER NOT NULL DEFAULT 0,
  git_remote TEXT,
  git_branch TEXT,
  git_base_sha TEXT,
  git_unresolved_json TEXT,
  imported_from TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- touched by store.js on every write/delete (writeFileContent/deleteFile).
  -- May instead be SEEDED from an Overleaf project's ObjectId creation time
  -- (the Overleaf import route, overleaf.js's decodeOverleafCreatedAt) as a LOWER BOUND
  -- on activity, not true last-modified — a real edit inside TexFleet
  -- overwrites it either way.
  updated_at TEXT,
  -- When a gitPull last put the remote's contents in front of the user.
  -- gitPush mirrors remote deletions only after this is set: "the project does
  -- not have it" may only mean "the project removed it" once the project has
  -- actually seen what the remote holds. Inferring that from the bridge
  -- directory's existence made the SECOND push delete every remote-only file.
  git_pulled_at TEXT
);
CREATE TABLE IF NOT EXISTS git_credentials (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  kind TEXT NOT NULL,
  username TEXT,
  secret_enc TEXT NOT NULL,
  -- The origin (scheme://host[:port]) this credential was issued for, as
  -- gitcreds.js's credentialScope() spells it. gitremote.js clears the row when
  -- the remote moves off it. Without this the clear could only compare against
  -- the PREVIOUS git_remote, which is NULL for every project created by
  -- /api/import/git -- so the first repoint kept the token and handed it to
  -- whatever host the new remote named. NULL on legacy rows: treated as unknown.
  origin TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  scopes TEXT NOT NULL,
  -- The user who minted it. NULL on rows written before this column, and on
  -- rows the migration below could not attribute unambiguously -- which is why
  -- every surface that consumes it reports "unknown" rather than guessing.
  -- It records the MINTER, not the holder: a token minted by an owner and
  -- handed to a collaborator is still the owner's row, so removal reports
  -- every surviving token on the project rather than only this user's.
  created_by TEXT,
  -- When this token stops working, in the same 'YYYY-MM-DD HH:MM:SS' UTC shape
  -- everything else here uses. NULL means never, which is what every token
  -- written before this column keeps -- an upgrade must not silently kill a
  -- running agent. Compared in JS, never in SQL: the pg adapter's translate()
  -- rewrites only the literal datetime('now'), so any date arithmetic in a
  -- query would be sqlite-only and would pass CI's sqlite leg unnoticed.
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS compiles (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  principal TEXT NOT NULL,
  status TEXT NOT NULL,
  engine TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  duration_ms INTEGER,
  pdf_path TEXT,
  log_json TEXT,
  -- how long this compile waited behind others before it started. NULL for
  -- rows from before the column existed: backfilling zero would make historical
  -- queue-wait look uniformly instant, a worse answer than no answer.
  queue_wait_ms INTEGER
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  label TEXT,
  principal TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  content_json TEXT NOT NULL,
  binary_json TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  principal TEXT NOT NULL,
  project_id TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  -- The KDF and its cost parameters, e.g. 'scrypt$16384$8$1$32'. NULL means a
  -- row written before this column existed, which is read as node's scrypt
  -- defaults -- the parameters those rows were actually hashed with. Without
  -- it the stored format described no algorithm and no cost, so raising the
  -- cost later could only be done by invalidating every password.
  pass_params TEXT,
  -- Instance administrator. There was no such thing: roles were per-project
  -- ('owner'/'editor'), so nobody could list users or help someone who had lost
  -- their password, and there is no mailer to do it self-service. The FIRST
  -- account created gets it, which is the same account that adopts memberless
  -- legacy projects.
  is_admin INTEGER NOT NULL DEFAULT 0,
  -- Deactivation. The account keeps everything it authored -- attribution is
  -- the point of the audit log -- and loses the ability to act: login refused,
  -- sessions dropped, and every token it minted SUSPENDED (mcp.js consults the
  -- minter, so re-enabling restores the agents rather than orphaning them).
  -- countAdmins() and countOwners() both filter on it, or the guards that keep
  -- an instance administered would count someone who cannot log in.
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One-time password resets. There is no email in this system, so a reset is
-- handed over out of band: an admin mints a token, gives it to the person, and
-- they redeem it for a new password. Hashed at rest exactly like an agent token
-- (the plaintext is shown once and never stored), single-use, and short-lived.
CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  issued_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  -- Last time this session was seen on a request, so the session list can say
  -- which one is stale. Updated at most once every few minutes rather than on
  -- every request: userFromSession runs on EVERY call and on the sync socket's
  -- 60 s recheck, and the pg pool is deliberately max=1.
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'editor',
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  -- 'author' is the DISPLAY principal (agent:bot, user:Ana). It was also the
  -- lookup key for "the open proposal of this author", which made a display
  -- string an authorization key: two accounts may share a display name, and a
  -- token could be named 'assistant', so distinct principals shared one
  -- proposal slot. 'author_key' is the stable identity behind it
  -- (token:<token id>, the assistant's constant, git:origin) and is what
  -- proposeEdit now matches on. NULL on rows predating the column, which the
  -- lookup falls back to matching by 'author' -- see proposals.js.
  author TEXT NOT NULL,
  author_key TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  base_json TEXT NOT NULL,
  proposed_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolution_json TEXT,
  hunks_json TEXT,
  -- the file LIST, so listProposals never has to parse proposed_json.
  -- proposeEdit is the only writer of proposed_json and must stay the only
  -- writer of this, or the panel's file list drifts silently.
  files_json TEXT
);
CREATE TABLE IF NOT EXISTS comment_threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  quote TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT,
  proposal_id TEXT,
  hunk_id TEXT,
  end_line INTEGER,
  excerpt TEXT
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES comment_threads(id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Indexes. There were none on either backend beyond primary keys, so every
-- project-scoped read was a full table scan of a table that grows forever.
-- Each was chosen by measuring EXPLAIN QUERY PLAN before and after on a
-- realistic corpus, and each names the query it serves. An index that changed
-- no plan is not in this list.
--
-- The trailing sort column is load-bearing, not decoration: without it the plan
-- keeps its temporary b-tree for the ORDER BY and most of the win disappears
-- (measured on compiles, where project_id alone left the sort in place).
-- These lines ARE the migration: both schema strings run on every boot and
-- IF NOT EXISTS is idempotent, so nothing goes in the column-backfill block.
CREATE INDEX IF NOT EXISTS idx_snapshots_project ON snapshots(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log(project_id, id);
CREATE INDEX IF NOT EXISTS idx_compiles_project ON compiles(project_id, started_at);
CREATE INDEX IF NOT EXISTS idx_proposals_project ON proposals(project_id, status);
CREATE INDEX IF NOT EXISTS idx_threads_project ON comment_threads(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments(thread_id, created_at);
-- comments.js authorTotalRefusal, run before every MCP comment: with only the
-- thread index the check walked every message in the project (2.6 ms on 2,000
-- threads x 5 messages), and keyed on (author, thread_id) it reads the agent's own
-- rows (0.4 ms).
CREATE INDEX IF NOT EXISTS idx_comments_author ON comments(author, thread_id);
CREATE INDEX IF NOT EXISTS idx_members_user ON project_members(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- The blob GC's survivor set. It exists because binary_json sits BEHIND
-- content_json in the snapshots row, so SQLite walks every row's overflow chain
-- to reach it: several hundred ms for 200 rows against 0.3 ms here (recorded
-- at 503.9 ms and 615 ms on different runs — the three orders of magnitude are
-- the point, the exact figure is not). snapshots keeps its own binary_json as
-- the authority. This is a narrow mirror, and pruneSnapshots refuses to delete
-- anything when the two disagree.
CREATE TABLE IF NOT EXISTS snapshot_binaries (
  snapshot_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  binary_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshot_binaries_project ON snapshot_binaries(project_id);
`;

// pg: same tables; TEXT timestamps formatted like sqlite's datetime('now') so
// UI/tests see one format; explicit rowid sequences where ordering needs them.
const PG_NOW = "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";
const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_file TEXT NOT NULL DEFAULT 'main.tex',
  root_file_candidates INTEGER,
  engine TEXT NOT NULL DEFAULT 'pdflatex',
  proposals_default INTEGER NOT NULL DEFAULT 0,
  git_remote TEXT,
  git_branch TEXT,
  git_base_sha TEXT,
  git_unresolved_json TEXT,
  imported_from TEXT,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  -- touched by store.js on every write/delete (writeFileContent/deleteFile).
  -- May instead be SEEDED from an Overleaf project's ObjectId creation time
  -- (the Overleaf import route, overleaf.js's decodeOverleafCreatedAt) as a LOWER BOUND
  -- on activity, not true last-modified — a real edit inside TexFleet
  -- overwrites it either way.
  updated_at TEXT,
  -- When a gitPull last put the remote's contents in front of the user.
  -- gitPush mirrors remote deletions only after this is set: "the project does
  -- not have it" may only mean "the project removed it" once the project has
  -- actually seen what the remote holds. Inferring that from the bridge
  -- directory's existence made the SECOND push delete every remote-only file.
  git_pulled_at TEXT
);
CREATE TABLE IF NOT EXISTS git_credentials (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  kind TEXT NOT NULL,
  username TEXT,
  secret_enc TEXT NOT NULL,
  -- The origin (scheme://host[:port]) this credential was issued for, as
  -- gitcreds.js's credentialScope() spells it. gitremote.js clears the row when
  -- the remote moves off it. Without this the clear could only compare against
  -- the PREVIOUS git_remote, which is NULL for every project created by
  -- /api/import/git -- so the first repoint kept the token and handed it to
  -- whatever host the new remote named. NULL on legacy rows: treated as unknown.
  origin TEXT,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW}
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  scopes TEXT NOT NULL,
  created_by TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS compiles (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  principal TEXT NOT NULL,
  status TEXT NOT NULL,
  engine TEXT,
  started_at TEXT NOT NULL DEFAULT ${PG_NOW},
  finished_at TEXT,
  duration_ms INTEGER,
  pdf_path TEXT,
  log_json TEXT,
  rowid BIGINT GENERATED ALWAYS AS IDENTITY,
  -- how long this compile waited behind others before it started. NULL for
  -- rows from before the column existed: backfilling zero would make historical
  -- queue-wait look uniformly instant, a worse answer than no answer.
  queue_wait_ms INTEGER
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  label TEXT,
  principal TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  content_json TEXT NOT NULL,
  binary_json TEXT,
  rowid BIGINT GENERATED ALWAYS AS IDENTITY
);
-- legacy-db migration (CREATE TABLE IF NOT EXISTS above skips existing tables)
ALTER TABLE snapshots ADD COLUMN IF NOT EXISTS binary_json TEXT;
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT ${PG_NOW},
  principal TEXT NOT NULL,
  project_id TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  pass_params TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW}
);
CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  issued_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW}
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW}
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'editor',
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  author TEXT NOT NULL,
  author_key TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  base_json TEXT NOT NULL,
  proposed_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  resolved_at TEXT,
  resolution_json TEXT,
  hunks_json TEXT,
  -- the file LIST, so listProposals never has to parse proposed_json.
  -- proposeEdit is the only writer of proposed_json and must stay the only
  -- writer of this, or the panel's file list drifts silently.
  files_json TEXT
);
-- legacy-db migration (CREATE TABLE IF NOT EXISTS above skips existing tables)
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS hunks_json TEXT;
CREATE TABLE IF NOT EXISTS comment_threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  quote TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  resolved_at TEXT,
  resolved_by TEXT,
  proposal_id TEXT,
  hunk_id TEXT,
  end_line INTEGER,
  excerpt TEXT
);
-- legacy-db migration (CREATE TABLE IF NOT EXISTS above skips existing tables)
ALTER TABLE comment_threads ADD COLUMN IF NOT EXISTS end_line INTEGER;
ALTER TABLE comment_threads ADD COLUMN IF NOT EXISTS excerpt TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS imported_from TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS root_file_candidates INTEGER;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS updated_at TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS git_pulled_at TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS git_branch TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS git_base_sha TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS git_unresolved_json TEXT;
ALTER TABLE compiles ADD COLUMN IF NOT EXISTS queue_wait_ms INTEGER;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS files_json TEXT;
ALTER TABLE git_credentials ADD COLUMN IF NOT EXISTS origin TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pass_params TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled INTEGER NOT NULL DEFAULT 0;
-- Promote the founding account, the counterpart to the sqlite branch's
-- migration below. ADD COLUMN IF NOT EXISTS cannot tell "I just added this"
-- from "it was already there", so the condition is stated instead of inferred:
-- with no admin at all, the oldest account becomes one. Without this, a
-- Postgres instance that predates is_admin upgraded to ZERO administrators --
-- every /api/admin/* route 403 for everyone, with host-side texfleet-admin.mjs
-- as the only exit. CI's pg leg starts from an empty database and never sees
-- it. Both schema strings run on EVERY boot, so this has to be safe to re-run:
-- the NOT EXISTS makes it a no-op once any admin exists, and the subselect
-- matches nothing on a fresh instance with no users -- where auth.js's
-- createUser does the promoting instead.
UPDATE users SET is_admin=1 WHERE id = (SELECT id FROM users ORDER BY created_at ASC, id ASC LIMIT 1) AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.is_admin=1);
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS author_key TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TEXT;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS expires_at TEXT;
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES comment_threads(id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${PG_NOW},
  rowid BIGINT GENERATED ALWAYS AS IDENTITY
);

-- Indexes. There were none on either backend beyond primary keys, so every
-- project-scoped read was a full table scan of a table that grows forever.
-- Each was chosen by measuring EXPLAIN QUERY PLAN before and after on a
-- realistic corpus, and each names the query it serves. An index that changed
-- no plan is not in this list.
--
-- The trailing sort column is load-bearing, not decoration: without it the plan
-- keeps its temporary b-tree for the ORDER BY and most of the win disappears
-- (measured on compiles, where project_id alone left the sort in place).
-- These lines ARE the migration: both schema strings run on every boot and
-- IF NOT EXISTS is idempotent, so nothing goes in the column-backfill block.
CREATE INDEX IF NOT EXISTS idx_snapshots_project ON snapshots(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log(project_id, id);
CREATE INDEX IF NOT EXISTS idx_compiles_project ON compiles(project_id, started_at);
CREATE INDEX IF NOT EXISTS idx_proposals_project ON proposals(project_id, status);
CREATE INDEX IF NOT EXISTS idx_threads_project ON comment_threads(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments(thread_id, created_at);
-- comments.js authorTotalRefusal, run before every MCP comment: with only the
-- thread index the check walked every message in the project (2.6 ms on 2,000
-- threads x 5 messages), and keyed on (author, thread_id) it reads the agent's own
-- rows (0.4 ms).
CREATE INDEX IF NOT EXISTS idx_comments_author ON comments(author, thread_id);
CREATE INDEX IF NOT EXISTS idx_members_user ON project_members(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- The blob GC's survivor set. It exists because binary_json sits BEHIND
-- content_json in the snapshots row, so SQLite walks every row's overflow chain
-- to reach it: several hundred ms for 200 rows against 0.3 ms here (recorded
-- at 503.9 ms and 615 ms on different runs — the three orders of magnitude are
-- the point, the exact figure is not). snapshots keeps its own binary_json as
-- the authority. This is a narrow mirror, and pruneSnapshots refuses to delete
-- anything when the two disagree.
CREATE TABLE IF NOT EXISTS snapshot_binaries (
  snapshot_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  binary_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshot_binaries_project ON snapshot_binaries(project_id);
`;

let backend;

if (IS_PG) {
  const { default: pgpkg } = await import('pg');
  // max 1 keeps statement order FIFO, which the fire-and-forget audit writes rely on
  const pool = new pgpkg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const translate = (sql) => {
    let n = 0;
    return sql
      .replaceAll("datetime('now')", "(to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'))")
      .replace(/\?/g, () => `$${++n}`);
  };
  for (const stmt of PG_SCHEMA.split(';')) {
    if (stmt.trim()) await pool.query(stmt);
  }
  backend = {
    async run(sql, ...params) { await pool.query(translate(sql), params); },
    async get(sql, ...params) { return (await pool.query(translate(sql), params)).rows[0]; },
    async all(sql, ...params) { return (await pool.query(translate(sql), params)).rows; },
    async close() { await pool.end(); },
  };
  console.log('db: postgres');
} else {
  const { DatabaseSync } = await import('node:sqlite');
  const sdb = new DatabaseSync(join(DATA_DIR, 'texfleet.db'));
  sdb.exec(SQLITE_SCHEMA);
  // legacy-db migrations (fresh DBs already carry these columns)
  const cols = (t) => sdb.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const pcols = cols('projects');
  if (!pcols.includes('proposals_default')) sdb.exec('ALTER TABLE projects ADD COLUMN proposals_default INTEGER NOT NULL DEFAULT 0');
  if (!pcols.includes('git_remote')) sdb.exec('ALTER TABLE projects ADD COLUMN git_remote TEXT');
  if (!pcols.includes('imported_from')) sdb.exec('ALTER TABLE projects ADD COLUMN imported_from TEXT');
  if (!pcols.includes('root_file_candidates')) sdb.exec('ALTER TABLE projects ADD COLUMN root_file_candidates INTEGER');
  if (!pcols.includes('updated_at')) sdb.exec('ALTER TABLE projects ADD COLUMN updated_at TEXT');
  if (!pcols.includes('git_pulled_at')) sdb.exec('ALTER TABLE projects ADD COLUMN git_pulled_at TEXT');
  if (!pcols.includes('git_branch')) sdb.exec('ALTER TABLE projects ADD COLUMN git_branch TEXT');
  if (!pcols.includes('git_base_sha')) sdb.exec('ALTER TABLE projects ADD COLUMN git_base_sha TEXT');
  if (!pcols.includes('git_unresolved_json')) sdb.exec('ALTER TABLE projects ADD COLUMN git_unresolved_json TEXT');
  if (!cols('compiles').includes('queue_wait_ms')) sdb.exec('ALTER TABLE compiles ADD COLUMN queue_wait_ms INTEGER');
  if (!cols('proposals').includes('files_json')) sdb.exec('ALTER TABLE proposals ADD COLUMN files_json TEXT');
  if (!cols('git_credentials').includes('origin')) sdb.exec('ALTER TABLE git_credentials ADD COLUMN origin TEXT');
  if (!cols('users').includes('pass_params')) sdb.exec('ALTER TABLE users ADD COLUMN pass_params TEXT');
  if (!cols('users').includes('is_admin')) {
    sdb.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
    // An existing instance has no admin at all, which would leave it exactly as
    // stuck as before. Promote the founding account — the same one createUser
    // gives it to on a fresh database.
    sdb.exec("UPDATE users SET is_admin=1 WHERE id = (SELECT id FROM users ORDER BY created_at ASC, id ASC LIMIT 1)");
  }
  const tcols = cols('comment_threads');
  if (!tcols.includes('proposal_id')) sdb.exec('ALTER TABLE comment_threads ADD COLUMN proposal_id TEXT');
  if (!tcols.includes('hunk_id')) sdb.exec('ALTER TABLE comment_threads ADD COLUMN hunk_id TEXT');
  if (!tcols.includes('end_line')) sdb.exec('ALTER TABLE comment_threads ADD COLUMN end_line INTEGER');
  if (!tcols.includes('excerpt')) sdb.exec('ALTER TABLE comment_threads ADD COLUMN excerpt TEXT');
  if (!cols('proposals').includes('hunks_json')) sdb.exec('ALTER TABLE proposals ADD COLUMN hunks_json TEXT');
  if (!cols('snapshots').includes('binary_json')) sdb.exec('ALTER TABLE snapshots ADD COLUMN binary_json TEXT');
  if (!cols('users').includes('disabled')) sdb.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  if (!cols('tokens').includes('created_by')) sdb.exec('ALTER TABLE tokens ADD COLUMN created_by TEXT');
  if (!cols('proposals').includes('author_key')) sdb.exec('ALTER TABLE proposals ADD COLUMN author_key TEXT');
  if (!cols('sessions').includes('last_seen_at')) sdb.exec('ALTER TABLE sessions ADD COLUMN last_seen_at TEXT');
  if (!cols('tokens').includes('expires_at')) sdb.exec('ALTER TABLE tokens ADD COLUMN expires_at TEXT');
  backend = {
    async run(sql, ...params) { sdb.prepare(sql).run(...params); },
    async get(sql, ...params) { return sdb.prepare(sql).get(...params); },
    async all(sql, ...params) { return sdb.prepare(sql).all(...params); },
    // Closing checkpoints the WAL, so a backup taken after a clean shutdown is
    // the .db file alone rather than the .db plus its -wal and -shm siblings.
    async close() { sdb.close(); },
  };
}

// Attribute the tokens that predate `tokens.created_by`.
//
// Without this the whole revocation story is a no-op on every instance that
// exists today: `created_by` would be NULL on every row, so "removing a member
// revokes the tokens they minted" and "deactivating an account suspends them"
// both match nothing, and a departed member's agent keeps its full scopes.
//
// The mint is already recorded. api.js writes one audit row per mint whose
// principal is `user:<display name>` and whose detail is `<name> [<scopes>]`,
// against the token's own project -- enough to identify the minter exactly.
// MIN() under HAVING COUNT(DISTINCT)=1 is the "exactly one candidate" test:
// where two accounts share a display name, or two mints match, the subquery
// returns no row and the column stays NULL. Unattributed is a state every
// consumer of this column already reports honestly; a guess is not.
async function backfillTokenMinters() {
  try {
    const pending = Number((await backend.get('SELECT count(*) n FROM tokens WHERE created_by IS NULL'))?.n ?? 0);
    if (!pending) return;   // the ordinary case after the first boot
    await backend.run(`UPDATE tokens SET created_by = (
        SELECT MIN(u.id) FROM audit_log a JOIN users u ON a.principal = 'user:' || u.name
         WHERE a.project_id = tokens.project_id AND a.action = 'mint_token'
           AND a.detail = tokens.name || ' [' || tokens.scopes || ']'
         HAVING COUNT(DISTINCT u.id) = 1)
      WHERE created_by IS NULL`);
    const left = Number((await backend.get('SELECT count(*) n FROM tokens WHERE created_by IS NULL'))?.n ?? 0);
    if (pending - left > 0) console.log(`db: attributed ${pending - left} pre-existing agent token(s) to their minter`);
    if (left > 0) console.log(`db: ${left} agent token(s) have no attributable minter and are reported as unknown`);
  } catch (err) {
    // A backfill that fails must not stop the server: the column is already
    // there, every consumer treats NULL as "unknown", and the next boot retries.
    console.error('[db] token minter backfill skipped:', err.message);
  }
}
await backfillTokenMinters();

export const q = backend;

// Shut the storage backend down. Called only from the signal handlers in
// index.js, after every Y.Doc has been flushed and in-flight compiles have been
// given their window -- a compile that is still running when this lands will
// fail its final UPDATE, which is why it goes last.
export async function closeDb() {
  try { await backend.close?.(); } catch (err) { console.error('[db] close failed:', err.message); }
}

// fire-and-forget by design; pool max=1 keeps ordering ahead of later queries
export function audit(principal, projectId, action, detail = '') {
  q.run(
    'INSERT INTO audit_log (principal, project_id, action, detail) VALUES (?, ?, ?, ?)',
    principal, projectId, action, typeof detail === 'string' ? detail : JSON.stringify(detail)
  ).catch((err) => console.error('audit failed:', err.message));
}
