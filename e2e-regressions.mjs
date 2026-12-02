// Regression suite: one group per bug fixed or behaviour pinned, named by an
// id (`#V13`, `#MD12`, …) that the pages in docs/internals/ cite.
//
// Unlike the numbered e2e-v0*.mjs suites, this one is self-provisioning and
// order-independent: it registers its own users and builds its own projects,
// so it can be run alone, repeatedly, against a fresh or a dirty data dir.
// No browser — everything here is reachable over REST, MCP or the sync socket.
//
// The server must be started with registration and file:// clones reopened —
// this suite registers a second "stranger" user to prove the authz fixes, and
// its git-bridge group points a remote at a local bare repo:
//
//   TEXFLEET_OPEN_REGISTRATION=1 TEXFLEET_ALLOW_FILE_IMPORT=1 \
//     TEXFLEET_DATA=/tmp/tf PORT=3998 node server/src/index.js &
//   node e2e-regressions.mjs
//
// TF_URL overrides the base URL (default http://localhost:3998).
//
// Also needs outbound DNS: #V13 resolves github.com live, and it is not
// alone — roughly 15 checks across 6 groups resolve real hostnames as part of
// exercising the SSRF/credential-scope gates, and fail on an offline machine
// — presenting as security regressions (credential-clear, SSRF gate) rather
// than a network problem. Do not "fix" this by hardcoding an IP literal for
// #V13 specifically: a bare IP resolves with no DNS at all, which would stop
// it exercising the resolve-then-classify path that is the actual gate.
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const { default: WebSocket } = await import('./server/node_modules/ws/index.js');
const { typstBin } = await import('./server/src/compile/typst.js');

const BASE = process.env.TF_URL ?? 'http://localhost:3998';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

// ---------------------------------------------------------------- harness
let passed = 0, failed = 0, skipped = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
function skip(name, why) { skipped++; console.log(`  SKIP  ${name} — ${why}`); }

async function group(name, fn) {
  console.log(`\n### ${name}`);
  try { await fn(); }
  catch (err) { failed++; failures.push(`${name} threw: ${err.message}`); console.log(`  FAIL  ${name} threw: ${err.stack}`); }
}

// ---------------------------------------------------------------- clients
async function raw(path, opts = {}, cookie) {
  return fetch(BASE + path, {
    ...opts,
    // content-type ONLY when there is a body: Fastify answers a bodyless
    // request that claims application/json with 400 FST_ERR_CTP_EMPTY_JSON_BODY
    // before the route runs, which would make every DELETE below untested.
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

// A logged-in user: `.get/.post/...` return parsed JSON; `.status()` returns the code.
async function newUser(label) {
  const email = `${label}-${uniq}@example.com`;
  const r = await raw('/api/auth/register', {
    method: 'POST',
    body: { email, name: `${label}-${uniq}`, password: 'texfleet-dev-1' },
  });
  if (!r.ok) throw new Error(`register ${label} failed: ${r.status} ${await r.text()}`);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  const call = async (path, opts = {}) => {
    const res = await raw(path, opts, cookie);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
    return { status: res.status, ok: res.ok, json };
  };
  return {
    email, cookie, name: `${label}-${uniq}`,
    call,
    api: async (path, opts) => (await call(path, opts)).json,
    status: async (path, opts) => (await call(path, opts)).status,
  };
}

// A fresh session for an account that already exists. Deactivation drops every
// session it has, so re-enabling restores the ability to log in — not the
// cookie that was dropped — and a test that re-enables someone must log them
// back in before that account can do anything.
async function relogin(user) {
  const r = await raw('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'texfleet-dev-1' } });
  if (!r.ok) throw new Error(`relogin ${user.email} failed: ${r.status}`);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  const call = async (path, opts = {}) => {
    const res = await raw(path, opts, cookie);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
    return { status: res.status, ok: res.ok, json };
  };
  return { ...user, cookie, call, api: async (p, o) => (await call(p, o)).json, status: async (p, o) => (await call(p, o)).status };
}

function mcpClient(token) {
  let id = 0;
  const send = async (method, params) => {
    const r = await fetch(BASE + '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const t = await r.text();
    const line = t.split('\n').find((l) => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : JSON.parse(t || '{}');
  };
  return {
    listTools: async () => {
      const res = await send('tools/list', {});
      return (res.result?.tools ?? []).map((t) => t.name);
    },
    call: async (name, args = {}) => send('tools/call', { name, arguments: args }),
    // tool results come back as a JSON string in the first text block
    callJson: async (name, args = {}) => {
      const res = await send('tools/call', { name, arguments: args });
      const txt = res.result?.content?.find((c) => c.type === 'text')?.text;
      if (txt === undefined) return { _res: res };
      try { return JSON.parse(txt); } catch { return { _text: txt }; }
    },
  };
}

const alive = async () => (await fetch(BASE + '/api/auth/me').catch(() => null))?.status !== undefined;

// Ordinary valid LaTeX that takes a measurable moment to typeset — 60k boxes is
// about 1.3 s here, against ~0.6 s for the article class alone. It WIDENS the
// window the groups below act in; it is deliberately not what makes them
// correct, because compile speed is a property of the CI machine and an earlier
// version of these tests that slept for a fixed 700 ms passed locally and failed
// on CI, where the run had already finished. They synchronise on observable
// state instead — see runInFlight.
const SLOW_DOC = `\\documentclass{article}
\\begin{document}
\\newcount\\n \\n=0
\\loop\\advance\\n by 1 \\hbox to 3cm{\\hrulefill}\\ifnum\\n<60000\\repeat
\\end{document}
`;

// Poll until `fn` returns something truthy, or give up. Used where the thing
// being observed is written by a run continuing after the request returned.
// "This project has an assistant run going right now", read from the audit log:
// the opening row is written before the run's first model call and the closing
// row after its last. No side effects, unlike probing the route (which would
// START a run whenever the answer was no).
const runInFlight = (user, pid) => async () => {
  const log = await user.api(`/api/projects/${pid}/audit?limit=50`);
  return log.some((r) => r.action === 'assistant_run') && !log.some((r) => r.action === 'assistant_done');
};

// The closing row, once it exists.
const runOutcome = (user, pid) => async () =>
  (await user.api(`/api/projects/${pid}/audit?limit=50`)).find((r) => r.action === 'assistant_done');

async function waitFor(fn, ms = 20000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}

const DOC = (body) => `\\documentclass{article}
\\begin{document}
${body}
\\end{document}
`;

// The probe used to be /pandoc/i over the failed compile's log, labelled
// "pandoc is not installed". But pandoclog.js's synthesized entry is literally
// `pandoc could not convert this document` and every error line pandoc writes
// starts with `pandoc:` — so ANY Markdown compile failure (a dropped sandbox
// bind, a mis-set data dir, a real regression) was reported as a skip and the
// suite exited 0. Ask the BINARY instead — see markdownUnavailable below, which
// is where the rest of that lesson had still not been applied.
const pandocAbsent = (() => {
  let known;
  return () => (known ??= spawnSync('pandoc', ['--version'], { encoding: 'utf8' }).error != null);
})();
// Whether this machine can actually build a namespace, asked exactly the way
// sandbox.js asks it — not `bwrap --version`, which answers "is it installed"
// and says yes inside a container that has no permission to unshare.
const sandboxUnusable = (() => {
  let known;
  return () => (known ??= (() => {
    const v = spawnSync('bwrap', ['--version'], { stdio: 'ignore' });
    if (v.error || v.status !== 0) return true;
    const probe = spawnSync('bwrap', [
      '--unshare-all', '--die-with-parent',
      '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (!probe.error && probe.status === 0) return false;
    // sandbox.js treats an execvp failure as "the namespace was built fine,
    // `true` just wasn't on PATH inside it" and calls the sandbox usable.
    return !/execvp/.test(String(probe.stderr ?? ''));
  })());
})();
// Why a Markdown compile did not succeed, when the answer is "this machine
// cannot run one" — and NULL for every other reason, so a real regression FAILS
// rather than silently skipping six #MD groups.
//
// Both branches used to accept a LOG SHAPE as proof of an absent dependency,
// and a log shape is exactly what a regression produces:
//   - the sandbox refusal is also what a broken sandboxDecision emits on a
//     machine where bubblewrap works perfectly, so the binary is asked instead,
//     with sandbox.js's own namespace probe rather than `--version`;
//   - `execvp ... not found` under bwrap is what a sandbox that lost its /usr
//     bind says about a pandoc that is demonstrably installed, so that
//     alternative is gone: the only accepted evidence of a missing pandoc is a
//     missing pandoc.
function markdownUnavailable(status, logText) {
  if (status?.startsWith('success')) return null;
  // The sandbox refusal names pandoc too — it has to, pandoc is what reads
  // those metadata keys as paths — so match sandbox.js's own wording FIRST or a
  // missing bwrap is reported as a missing pandoc.
  if (/a Markdown root requires (the compile sandbox|it)/.test(logText)) {
    return sandboxUnusable()
      ? 'bubblewrap is not installed, and a Markdown root requires the compile sandbox'
      : null;
  }
  if (pandocAbsent()) return 'pandoc is not installed in this environment';
  return null;
}

// ---------------------------------------------------------------- setup
console.log(`TexFleet regression suite against ${BASE}`);
const owner = await newUser('owner');
const stranger = await newUser('stranger');

const mkProject = async (name, files = {}) => {
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}` } });
  for (const [path, content] of Object.entries(files)) {
    await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
  }
  return p;
};

// ================================================================ schema integrity guard
// There is no migration framework. SQLITE_SCHEMA and PG_SCHEMA are hand-maintained
// mirror strings — a column added to one and not the other is the classic failure
// here, and it does not show up until someone runs the other backend. This static
// guard verifies the dual-schema invariant directly, since no local run can test
// the Postgres leg (CI is the only place it actually executes).
const dbJsPath = './server/src/db.js';
const dbJs = readFileSync(dbJsPath, 'utf-8');

// Extract CREATE TABLE projects blocks by matching up to closing `);\n` not just first `)`
const sqliteMatch = dbJs.match(/const SQLITE_SCHEMA = `[\s\S]*?(CREATE TABLE IF NOT EXISTS projects \([\s\S]*?\n\);)/);
const pgMatch = dbJs.match(/const PG_SCHEMA = `[\s\S]*?(CREATE TABLE IF NOT EXISTS projects \([\s\S]*?\n\);)/);
const sqliteCreateProjects = sqliteMatch ? sqliteMatch[1] : '';
const pgCreateProjects = pgMatch ? pgMatch[1] : '';
const pgSchema = dbJs.match(/const PG_SCHEMA = `([\s\S]*?)`;/)[1];
const sqliteSchema = dbJs.match(/const SQLITE_SCHEMA = `([\s\S]*?)`;/)[1];
const sqliteBackfill = dbJs.slice(dbJs.indexOf('// legacy-db migrations'));

// PG_SCHEMA is executed by splitting the string on ';', so a semicolon ANYWHERE
// in it — including inside a `--` comment — cuts a statement in half and boots
// Postgres into a syntax error. It has no effect on the sqlite path at all, so
// it ships green locally and dies only on CI's postgres leg. That is not
// hypothetical: it happened to the index comment block below, on the commit that
// added it, having been warned about exactly this.
{
  const comments = pgSchema.split('\n').filter((l) => l.trim().startsWith('--'));
  const offenders = comments.filter((l) => l.includes(';'));
  check('no semicolon hides in a PG_SCHEMA comment', offenders.length === 0,
    offenders.slice(0, 3).map((l) => l.trim().slice(0, 70)).join(' | '));
}

// A backtick inside either schema string CLOSES the template literal, so the
// file stops parsing and the server does not start at all. Same family as the
// semicolon above and caught the same way: it happened while writing the
// author_key comment below, where naming a column in `backticks` was the
// natural thing to do. The regex captures up to the first unescaped backtick,
// so a stray one truncates what these checks see rather than being visible in
// it — which is why this asserts on the FILE, not on the captured strings.
{
  const literalStarts = [dbJs.indexOf('const SQLITE_SCHEMA = `'), dbJs.indexOf('const PG_SCHEMA = `')];
  const bothClosed = literalStarts.every((i) => i > 0) &&
    /const SQLITE_SCHEMA = `[\s\S]*?`;\s*\n/.test(dbJs) && /const PG_SCHEMA = `[\s\S]*?`;\s*\n/.test(dbJs);
  check('neither schema literal is cut short by a stray backtick',
    bothClosed && sqliteSchema.length > 2000 && pgSchema.length > 2000,
    `sqlite ${sqliteSchema.length} chars, pg ${pgSchema.length} chars — a backtick in a SQL comment truncates these`);
}

// The identity-and-revocation columns. Three tables, so three different backfill
// guards — `pcols` is the projects-table shortcut and does not apply to any of
// them, which is exactly the kind of copy-paste this block exists to catch.
for (const [table, col, type] of [['users', 'disabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['tokens', 'created_by', 'TEXT'], ['proposals', 'author_key', 'TEXT'],
  ['sessions', 'last_seen_at', 'TEXT'], ['tokens', 'expires_at', 'TEXT']]) {
  const sqliteCreate = sqliteSchema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`))?.[1] ?? '';
  const pgCreate = pgSchema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`))?.[1] ?? '';
  check(`${table}.${col} in sqlite schema`, new RegExp(`${col} ${type}`).test(sqliteCreate),
    `SQLITE_SCHEMA ${table} must declare ${col}`);
  check(`${table}.${col} in postgres schema`, new RegExp(`${col} ${type}`).test(pgCreate),
    `PG_SCHEMA ${table} must declare ${col}`);
  check(`postgres ALTER TABLE ${table}.${col}`,
    new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type};`).test(pgSchema),
    `PG_SCHEMA must backfill ${table}.${col} on an existing database`);
  check(`sqlite backfill guard for ${table}.${col}`,
    new RegExp(`if \\(!cols\\('${table}'\\)\\.includes\\('${col}'\\)\\)`).test(sqliteBackfill),
    `db.js sqlite branch must add ${table}.${col} to a legacy database`);
}

// The eight indexes. There were none on either backend beyond primary keys, and
// the same dual-schema drift that threatens a column threatens these — with the
// extra trap that an index missing on ONE backend is invisible until that
// backend is slow, not until it is broken.
for (const idx of ['idx_snapshots_project', 'idx_audit_project', 'idx_compiles_project',
  'idx_proposals_project', 'idx_threads_project', 'idx_comments_thread',
  'idx_members_user', 'idx_sessions_user']) {
  check(`${idx} in sqlite schema`, new RegExp(`CREATE INDEX IF NOT EXISTS ${idx} ON`).test(sqliteSchema),
    `SQLITE_SCHEMA must declare ${idx}`);
  check(`${idx} in postgres schema`, new RegExp(`CREATE INDEX IF NOT EXISTS ${idx} ON`).test(pgSchema),
    `PG_SCHEMA must declare ${idx}`);
}
// IF NOT EXISTS is what makes these lines their own migration: both strings run
// on every boot, so an index without it would throw on the second start.
check('every index is declared IF NOT EXISTS',
  (dbJs.match(/CREATE INDEX(?! IF NOT EXISTS)/g) ?? []).length === 0,
  'a CREATE INDEX without IF NOT EXISTS breaks the second boot');

// The three git-bridge columns. git_pulled_at was added with no guard entry at
// all, so the dual-schema invariant has been unenforced for it since — these
// three do not repeat that: a column added to one dialect and forgotten in the
// other passes `pnpm test` on sqlite and dies only in CI's postgres leg.
for (const col of ['git_branch', 'git_base_sha', 'git_unresolved_json']) {
  check(`${col} in sqlite schema`, sqliteCreateProjects.includes(`${col} TEXT`),
    `SQLITE_SCHEMA projects table must have ${col} TEXT column`);
  check(`${col} in postgres schema`, pgCreateProjects.includes(`${col} TEXT`),
    `PG_SCHEMA projects table must have ${col} TEXT column`);
  check(`postgres ALTER TABLE ${col}`,
    new RegExp(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS ${col} TEXT;`).test(pgSchema),
    `PG_SCHEMA must have ALTER TABLE projects ADD COLUMN IF NOT EXISTS ${col} TEXT`);
  check(`sqlite backfill guard for ${col}`,
    new RegExp(`if \\(!pcols\\.includes\\('${col}'\\)\\)`).test(sqliteBackfill),
    `db.js sqlite branch must backfill ${col} on a legacy database`);
}

check('imported_from in sqlite schema', sqliteCreateProjects.includes('imported_from TEXT'),
  'SQLITE_SCHEMA projects table must have imported_from TEXT column');
check('imported_from in postgres schema', pgCreateProjects.includes('imported_from TEXT'),
  'PG_SCHEMA projects table must have imported_from TEXT column');
check('postgres ALTER TABLE imported_from', /ALTER TABLE projects ADD COLUMN IF NOT EXISTS imported_from TEXT;/.test(pgSchema),
  'PG_SCHEMA must have ALTER TABLE projects ADD COLUMN IF NOT EXISTS imported_from TEXT statement');
check('sqlite backfill guard for imported_from', /if \(!pcols\.includes\('imported_from'\)\)/.test(sqliteBackfill),
  'sqlite legacy-db migration must guard imported_from column');
check('root_file_candidates in sqlite schema', sqliteCreateProjects.includes('root_file_candidates INTEGER'),
  'SQLITE_SCHEMA projects table must have root_file_candidates INTEGER column');
check('root_file_candidates in postgres schema', pgCreateProjects.includes('root_file_candidates INTEGER'),
  'PG_SCHEMA projects table must have root_file_candidates INTEGER column');
check('postgres ALTER TABLE root_file_candidates', /ALTER TABLE projects ADD COLUMN IF NOT EXISTS root_file_candidates INTEGER;/.test(pgSchema),
  'PG_SCHEMA must have ALTER TABLE projects ADD COLUMN IF NOT EXISTS root_file_candidates INTEGER statement');
check('sqlite backfill guard for root_file_candidates', /if \(!pcols\.includes\('root_file_candidates'\)\)/.test(sqliteBackfill),
  'sqlite legacy-db migration must guard root_file_candidates column');
check('updated_at in sqlite schema', sqliteCreateProjects.includes('updated_at TEXT'),
  'SQLITE_SCHEMA projects table must have updated_at TEXT column');
check('updated_at in postgres schema', pgCreateProjects.includes('updated_at TEXT'),
  'PG_SCHEMA projects table must have updated_at TEXT column');
check('postgres ALTER TABLE updated_at', /ALTER TABLE projects ADD COLUMN IF NOT EXISTS updated_at TEXT;/.test(pgSchema),
  'PG_SCHEMA must have ALTER TABLE projects ADD COLUMN IF NOT EXISTS updated_at TEXT statement');
check('sqlite backfill guard for updated_at', /if \(!pcols\.includes\('updated_at'\)\)/.test(sqliteBackfill),
  'sqlite legacy-db migration must guard updated_at column');
// Check that no segment in PG_SCHEMA contains multiple major statement keywords (CREATE TABLE, ALTER TABLE, etc.)
// This catches statements glued together when a terminator is accidentally dropped
const noMergedStmts = pgSchema.split(';').every(stmt => {
  // Strip SQL comments (-- ...) before checking
  const stmtNoComments = stmt.replace(/--[^\n]*/g, '').trim().toUpperCase();
  const createTableCount = (stmtNoComments.match(/\bCREATE TABLE/g) || []).length;
  const alterTableCount = (stmtNoComments.match(/\bALTER TABLE/g) || []).length;
  const createIndexCount = (stmtNoComments.match(/\bCREATE INDEX/g) || []).length;
  // Each segment should have at most one of each statement type
  return createTableCount <= 1 && alterTableCount <= 1 && createIndexCount <= 1 && (createTableCount + alterTableCount + createIndexCount) <= 1;
});
check('no merged statements in PG_SCHEMA', noMergedStmts,
  'PG_SCHEMA segments must not contain multiple major statement keywords (indicates statements glued together)');

// ================================================================ tests

await group('#1a  token revocation is project-scoped (auth.js preHandler gap)', async () => {
  const p = await mkProject('authz-tokens');
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'victim-agent', scopes: 'read,compile' },
  });
  const list = await owner.api(`/api/projects/${p.id}/tokens`);
  const tid = list.find((t) => t.name === 'victim-agent')?.id;
  check('token was minted', !!tid);

  const st = await stranger.status(`/api/tokens/${tid}`, { method: 'DELETE' });
  check('stranger cannot delete another project\'s token', st === 403 || st === 404, `got ${st}`);

  const still = await owner.api(`/api/projects/${p.id}/tokens`);
  check('token survives the attempt', still.some((t) => t.id === tid));

  const own = await owner.call(`/api/tokens/${tid}`, { method: 'DELETE' });
  check('owner can still delete their own token', own.ok, `got ${own.status}`);
});

await group('#1b  compile logs are not readable cross-project', async () => {
  const p = await mkProject('authz-compiles', { 'main.tex': DOC('hello') });
  const c = await owner.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('compile produced an id', !!c.id, JSON.stringify(c).slice(0, 200));

  const st = await stranger.status(`/api/compiles/${c.id}`);
  check('stranger gets 404/403 for another project\'s compile', st === 404 || st === 403, `got ${st}`);

  const mine = await owner.call(`/api/compiles/${c.id}`);
  check('owner can still read their own compile', mine.ok && mine.json?.id === c.id, `got ${mine.status}`);
});

await group('#8  MCP read-class tools require the read scope', async () => {
  const p = await mkProject('scopes', { 'main.tex': DOC('secret manuscript text') });

  const compileOnly = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'ci-agent', scopes: 'compile' },
  });
  check('compile-only token minted', !!compileOnly.token, JSON.stringify(compileOnly));
  if (compileOnly.token) {
    const m = mcpClient(compileOnly.token);
    const tools = await m.listTools();
    check('read_file hidden from a compile-only token', !tools.includes('read_file'), tools.join(','));
    check('list_files hidden from a compile-only token', !tools.includes('list_files'));
    check('search_project hidden from a compile-only token', !tools.includes('search_project'));
    check('compile still offered', tools.includes('compile'), tools.join(','));
    check('locate_in_pdf hidden from a compile-only token', !tools.includes('locate_in_pdf'));

    const leak = await m.callJson('read_file', { path: 'main.tex' });
    const leaked = JSON.stringify(leak).includes('secret manuscript text');
    check('compile-only token cannot exfiltrate source', !leaked);
  }

  const reader = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'reader', scopes: 'read,compile' },
  });
  const tools2 = await mcpClient(reader.token).listTools();
  check('read scope restores the read tools',
    tools2.includes('read_file') && tools2.includes('list_files') && tools2.includes('locate_in_pdf'),
    tools2.join(','));
});

await group('#8b  token scopes are validated at mint time', async () => {
  const p = await mkProject('scope-validation');
  const bad = await owner.call(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'typo', scopes: 'read,wirte' },
  });
  check('unknown scope rejected with 400', bad.status === 400, `got ${bad.status} ${JSON.stringify(bad.json)}`);

  const empty = await owner.call(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'empty', scopes: '  ' },
  });
  check('empty scope set rejected with 400', empty.status === 400, `got ${empty.status}`);

  const good = await owner.call(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'fine', scopes: 'read, propose ,compile' },
  });
  check('valid scopes (with whitespace) accepted', good.ok, `got ${good.status} ${JSON.stringify(good.json)}`);
});

await group('#8c  a propose-only token sees only the proposals it authored', async () => {
  // `list_proposals`/`get_proposal` are gated on `read` OR `propose`, and
  // proposalDetail returns every hunk's before/after lines. For a `read` token
  // that is no disclosure — `read` grants read_file over the same text — but a
  // `propose`-only agent has no other way to see project content, and it was
  // being handed every other agent's change-set, `git:origin` conflict
  // proposals included. The scope exists so an agent can offer an edit and read
  // the feedback on ITS OWN, which is what get_proposal's description tells it
  // to do.
  const p = await mkProject('propose-scope', { 'main.tex': DOC('shared baseline') });
  const mint = async (name, scopes) => (await owner.api(`/api/projects/${p.id}/tokens`,
    { method: 'POST', body: { name, scopes } })).token;

  const aTok = await mint('prop-alpha', 'propose');
  const bTok = await mint('prop-bravo', 'propose');
  check('setup: two propose-only tokens minted', !!aTok && !!bTok);
  if (!aTok || !bTok) return;

  const a = mcpClient(aTok);
  const b = mcpClient(bTok);
  const aRes = await a.callJson('propose_edit', { path: 'main.tex', content: DOC('SENTINEL-ALPHA-EDIT') });
  const bRes = await b.callJson('propose_edit', { path: 'main.tex', content: DOC('SENTINEL-BRAVO-EDIT') });
  check('setup: alpha opened a proposal', !!aRes.proposal_id, JSON.stringify(aRes).slice(0, 160));
  check('setup: bravo opened a proposal', !!bRes.proposal_id, JSON.stringify(bRes).slice(0, 160));
  if (!aRes.proposal_id || !bRes.proposal_id) return;

  const aList = await a.callJson('list_proposals', {});
  const aIds = Array.isArray(aList) ? aList.map((r) => r.id) : [];
  check('alpha lists its own proposal', aIds.includes(aRes.proposal_id), JSON.stringify(aIds));
  check("alpha does not list bravo's proposal", !aIds.includes(bRes.proposal_id), JSON.stringify(aIds));

  // The disclosure itself: the hunk text, not merely the row.
  const peek = await a.callJson('get_proposal', { proposal_id: bRes.proposal_id });
  const raw = JSON.stringify(peek);
  check("alpha cannot read bravo's hunk text", !raw.includes('SENTINEL-BRAVO-EDIT'), raw.slice(0, 200));
  // Answered as absent rather than forbidden: confirming the id exists is
  // itself a disclosure, and the agent has no business distinguishing them.
  check('...and it reads as not found', !!peek.error, raw.slice(0, 200));

  const own = await a.callJson('get_proposal', { proposal_id: aRes.proposal_id });
  check('alpha still reads its OWN proposal in full',
    JSON.stringify(own).includes('SENTINEL-ALPHA-EDIT'), JSON.stringify(own).slice(0, 200));

  // Control: `read` is the scope that grants the manuscript, so it keeps
  // seeing every proposal — narrowing that would break a reviewer agent.
  const rTok = await mint('prop-reader', 'read,propose');
  const rList = await mcpClient(rTok).callJson('list_proposals', {});
  const rIds = Array.isArray(rList) ? rList.map((r) => r.id) : [];
  check('a read-scoped token still sees both proposals',
    rIds.includes(aRes.proposal_id) && rIds.includes(bRes.proposal_id), JSON.stringify(rIds));
});

await group('#7  restore_snapshot respects proposals-by-default', async () => {
  const p = await mkProject('restore-gate', { 'main.tex': DOC('original human text') });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'restorer', scopes: 'read,write,compile' },
  });
  const m = mcpClient(tok.token);

  const snap = await m.callJson('snapshot', { label: 'agent-baseline' });
  check('agent took a snapshot', !!snap.id, JSON.stringify(snap).slice(0, 200));

  // a human then edits — this is the work the restore must not silently destroy
  await owner.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'main.tex', content: DOC('IMPORTANT human edit') },
  });
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });

  const res = await m.callJson('restore_snapshot', { snapshot_id: snap.id });
  const after = (await owner.api(`/api/projects/${p.id}/file?path=main.tex`)).content;
  check('human edit survives an agent restore under proposals-by-default',
    after.includes('IMPORTANT human edit'), after.slice(0, 120));
  check('restore was routed into a proposal', res.routed_to_proposal === true, JSON.stringify(res).slice(0, 200));

  const props = await owner.api(`/api/projects/${p.id}/proposals`);
  check('a reviewable proposal exists for the restore', props.some((x) => x.status === 'open'));
});

await group('#9  a deleted file stays deleted (no Y.Doc resurrection)', async () => {
  const p = await mkProject('delete', { 'main.tex': DOC('main'), 'doomed.tex': '% doomed\n' });
  // PUT through the text path caches a Y.Doc for doomed.tex — that is the bug's precondition
  const before = await owner.api(`/api/projects/${p.id}/files`);
  check('file exists before delete', before.some((f) => f.path === 'doomed.tex'));

  const snapsBefore = await owner.api(`/api/projects/${p.id}/snapshots`);
  const del = await owner.call(`/api/projects/${p.id}/file?path=doomed.tex`, { method: 'DELETE' });
  check('delete returns ok', del.ok, `got ${del.status}`);

  // force a project-wide flush: this is what used to rewrite the file from the cached doc
  await owner.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'post-delete-flush' } });

  const after = await owner.api(`/api/projects/${p.id}/files`);
  check('file does not come back after a flush', !after.some((f) => f.path === 'doomed.tex'),
    after.map((f) => f.path).join(','));

  const readBack = await owner.call(`/api/projects/${p.id}/file?path=doomed.tex`);
  check('reading the deleted file 404s', readBack.status === 404, `got ${readBack.status}`);

  const snapsAfter = await owner.api(`/api/projects/${p.id}/snapshots`);
  // match 'pre-delete' specifically: a looser 'delete' match is satisfied by the
  // post-delete-flush snapshot this test just took, i.e. it passes vacuously
  check('a pre-delete snapshot was taken',
    snapsAfter.some((s) => (s.label ?? '').startsWith('pre-delete')),
    JSON.stringify(snapsAfter.map((s) => s.label)));

  // and the delete is revertible, which is the point of snapshotting it
  const preDelete = snapsAfter.find((s) => (s.label ?? '').includes('pre-delete'));
  if (preDelete) {
    await owner.api(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: preDelete.id } });
    const restored = await owner.api(`/api/projects/${p.id}/files`);
    check('restoring the pre-delete snapshot brings the file back',
      restored.some((f) => f.path === 'doomed.tex'));
  } else {
    skip('restore of pre-delete snapshot', 'no pre-delete snapshot found');
  }
});

await group('#2  a malformed sync frame does not kill the server', async () => {
  const p = await mkProject('ws-garbage', { 'main.tex': DOC('sync') });
  const wsUrl = BASE.replace(/^http/, 'ws') + `/sync/${p.id}/main.tex`;
  await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: { cookie: owner.cookie } });
    ws.on('open', () => {
      ws.send(Buffer.from([0x02]));                       // valid varuint, invalid sync body
      ws.send(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff])); // not a decodable varuint stream
      ws.send(Buffer.from([0x01, 0xff, 0x7f]));           // awareness type, corrupt payload
      setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 700);
    });
    ws.on('error', () => resolve());
    setTimeout(resolve, 4000);
  });

  const up = await fetch(BASE + '/api/auth/me', { headers: { cookie: owner.cookie } }).catch(() => null);
  check('server still serving after garbage frames', !!up && up.status === 200, `got ${up?.status}`);
});

await group('#3  a filename containing % does not kill the server', async () => {
  const p = await mkProject('ws-percent');
  const weird = 'results-50%.tex';
  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: weird, content: '% 50%\n' } });

  const open = (roomPath) => new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + `/sync/${p.id}/${roomPath}`,
      { headers: { cookie: owner.cookie } });
    ws.on('open', () => setTimeout(() => { try { ws.close(); } catch {} resolve('open'); }, 500));
    ws.on('error', () => resolve('error'));
    ws.on('close', () => resolve('closed'));
    setTimeout(() => resolve('timeout'), 4000);
  });

  await open(encodeURIComponent(weird));  // what the fixed client sends
  await open(weird);                      // legacy raw form
  await open('sections%2Fintro.tex');     // encoded subdirectory path

  const up = await fetch(BASE + '/api/auth/me', { headers: { cookie: owner.cookie } }).catch(() => null);
  check('server still serving after %-named room connects', !!up && up.status === 200, `got ${up?.status}`);

  const files = await owner.api(`/api/projects/${p.id}/files`);
  check('the %-named file is intact', files.some((f) => f.path === weird));
});

await group('#4  a nested root_file compiles, and SyncTeX resolves', async () => {
  // control first: if a plain top-level compile fails, the TeX toolchain is the problem
  const flat = await mkProject('compile-control', { 'main.tex': DOC('Control document.') });
  const ctl = await owner.api(`/api/projects/${flat.id}/compile`, { method: 'POST', body: {} });
  const toolchainOk = ctl.status?.startsWith('success');
  check('control: a top-level project compiles', toolchainOk, `status=${ctl.status}`);

  if (!toolchainOk) { skip('nested root_file compile', 'TeX toolchain unavailable in this environment'); return; }

  const p = await mkProject('compile-nested', {
    'paper/main.tex': `\\documentclass{article}
\\begin{document}
\\section{Nested}
Body of the nested document.
\\input{extra}
\\end{document}
`,
    'paper/extra.tex': 'An included sibling paragraph.\n',
  });
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper/main.tex' } });
  const res = await owner.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('nested root compiles to a PDF', res.status?.startsWith('success'),
    `status=${res.status} errors=${JSON.stringify(res.log?.entries?.slice(0, 3))}`);

  const pdf = await fetch(BASE + `/api/projects/${p.id}/pdf`, { headers: { cookie: owner.cookie } });
  check('the compiled PDF is served', pdf.ok, `got ${pdf.status}`);

  const page = await fetch(BASE + `/api/projects/${p.id}/pdf/page/1`, { headers: { cookie: owner.cookie } });
  check('page 1 rasterizes', page.ok, `got ${page.status}`);

  const view = await owner.call(
    `/api/projects/${p.id}/synctex/view?file=${encodeURIComponent('paper/main.tex')}&line=4`);
  check('SyncTeX forward-maps a nested source line', view.ok && view.json?.page >= 1,
    `got ${view.status} ${JSON.stringify(view.json)}`);

  // Reverse synctex: PDF click-through to source — this was broken on sandboxed instances
  // because /work paths were not re-rooted before relative() conversion.
  const pageNum = view.json?.page ?? 1;
  const x = view.json?.x ?? 72;
  const y = view.json?.y ?? 72;
  const edit = await owner.call(`/api/projects/${p.id}/synctex/edit?page=${pageNum}&x=${Math.round(x)}&y=${Math.round(y)}`);
  check('SyncTeX reverse-maps a PDF point back to nested source',
    edit.ok && typeof edit.json?.file === 'string', `got ${edit.status} ${JSON.stringify(edit.json)}`);
  check('and resolves the correct nested file', edit.ok && edit.json?.file === 'paper/main.tex',
    `got ${JSON.stringify(edit.json?.file)}`);
});

await group('#4b  root_file cannot escape the project (latexmk runs with -cd)', async () => {
  const p = await mkProject('root-file-validation', { 'main.tex': DOC('root') });
  for (const bad of ['../../../etc/passwd.tex', '/etc/passwd.tex', 'notes.txt']) {
    const r = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: bad } });
    check(`root_file "${bad}" rejected`, r.status === 400, `got ${r.status}`);
  }
  // .rmd/.qmd are editable but not compilable: knitting them means executing
  // the project's R, which nothing here does.
  for (const bad of ['notes.rmd', 'notes.qmd']) {
    const r = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: bad } });
    check(`root_file "${bad}" rejected`, r.status === 400, `got ${r.status}`);
    check(`the "${bad}" refusal explains that knitr is not run here`,
      /knit/i.test(r.json?.error ?? ''), r.json?.error);
  }
  const still = await owner.api(`/api/projects/${p.id}`);
  check('root_file unchanged after rejected attempts', still.root_file === 'main.tex', still.root_file);
  const good = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper/main.tex' } });
  check('a legitimate nested root_file is still accepted', good.ok && good.json.root_file === 'paper/main.tex',
    `${good.status} ${JSON.stringify(good.json?.root_file)}`);

  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'notes.md', content: '# notes\n' } });
  const mdRoot = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'notes.md' } });
  check('a markdown root_file is accepted', mdRoot.ok && mdRoot.json.root_file === 'notes.md',
    `${mdRoot.status} ${JSON.stringify(mdRoot.json?.root_file)}`);
  const back = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper/main.tex' } });
  check('and switching back to a .tex root still works', back.ok && back.json.root_file === 'paper/main.tex');
});

await group('#5  hunk ids are stable when a proposal grows', async () => {
  // The gap between edits must EXCEED 2*context: structuredPatch runs at
  // context 2 and merges two changes separated by <= 4 unchanged lines, so
  // 4 fillers would yield one hunk and the ids below would have nothing to
  // stay stable across. 6 keeps the three paragraphs in three hunks.
  const body = [
    'Paragraph ALPHA stays put.',
    'filler a1', 'filler a2', 'filler a3', 'filler a4', 'filler a5', 'filler a6',
    'Paragraph BRAVO gets edited.',
    'filler b1', 'filler b2', 'filler b3', 'filler b4', 'filler b5', 'filler b6',
    'Paragraph CHARLIE gets edited too.',
  ].join('\n');
  const p = await mkProject('hunk-ids', { 'main.tex': DOC(body) });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'proposer', scopes: 'read,propose,compile' },
  });
  const m = mcpClient(tok.token);
  const base = (await owner.api(`/api/projects/${p.id}/file?path=main.tex`)).content;

  const v1 = base
    .replace('Paragraph BRAVO gets edited.', 'Paragraph BRAVO was edited (v1).')
    .replace('Paragraph CHARLIE gets edited too.', 'Paragraph CHARLIE was edited (v1).');
  const opened = await m.callJson('propose_edit', { path: 'main.tex', content: v1, title: 'two edits' });
  const pid = opened.proposal_id;
  check('proposal opened', !!pid, JSON.stringify(opened).slice(0, 200));

  let detail = await m.callJson('get_proposal', { proposal_id: pid });
  let hunks = detail.files?.[0]?.hunks ?? [];
  check('two hunks before the proposal grows', hunks.length === 2, `got ${hunks.length}`);

  const charlie = hunks.find((h) => h.lines.some((l) => l.includes('CHARLIE')));
  check('found the CHARLIE hunk', !!charlie);
  if (!charlie) return;

  await m.callJson('comment_on_hunk', { proposal_id: pid, hunk_id: charlie.id, body: 'Why change CHARLIE?' });

  // the agent extends the proposal with an edit EARLIER in the file: under the old
  // positional scheme every later hunk's index shifted underneath the stored comment
  const v2 = v1.replace('Paragraph ALPHA stays put.', 'Paragraph ALPHA was edited late (v2).');
  await m.callJson('propose_edit', { path: 'main.tex', content: v2 });

  detail = await m.callJson('get_proposal', { proposal_id: pid });
  hunks = detail.files?.[0]?.hunks ?? [];
  check('three hunks after the proposal grows', hunks.length === 3, `got ${hunks.length}`);

  const charlieNow = hunks.find((h) => h.lines.some((l) => l.includes('CHARLIE')));
  const alphaNow = hunks.find((h) => h.lines.some((l) => l.includes('ALPHA')));
  const bravoNow = hunks.find((h) => h.lines.some((l) => l.includes('BRAVO')));
  const commentText = (h) => JSON.stringify(h?.comments ?? null);

  check('the comment still hangs on the CHARLIE hunk',
    commentText(charlieNow).includes('Why change CHARLIE?'), commentText(charlieNow));
  check('the comment did NOT migrate to the ALPHA hunk', !commentText(alphaNow).includes('Why change CHARLIE?'));
  check('the comment did NOT migrate to the BRAVO hunk', !commentText(bravoNow).includes('Why change CHARLIE?'));
  check('the CHARLIE hunk kept its id', charlieNow?.id === charlie.id, `${charlie.id} -> ${charlieNow?.id}`);
});

await group('#E2  concurrent propose_edit keeps one open proposal per author', async () => {
  const p = await mkProject('propose-race', { 'main.tex': DOC('race base') });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'racer', scopes: 'read,propose' },
  });
  const m = mcpClient(tok.token);
  await Promise.all([1, 2, 3, 4, 5].map((n) =>
    m.callJson('propose_edit', { path: `f${n}.tex`, content: `% file ${n}\n`, title: 'concurrent' })));
  const props = await owner.api(`/api/projects/${p.id}/proposals`);
  const open = props.filter((x) => x.status === 'open');
  check('exactly one open proposal after 5 concurrent proposes', open.length === 1, `got ${open.length}`);
});

await group('#D3  every compile path snapshots first', async () => {
  const p = await mkProject('snapshot-parity', { 'main.tex': DOC('parity') });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'compiler-agent', scopes: 'read,compile' },
  });
  const before = (await owner.api(`/api/projects/${p.id}/snapshots`)).length;
  await mcpClient(tok.token).callJson('compile', {});
  const after = await owner.api(`/api/projects/${p.id}/snapshots`);
  check('an MCP-initiated compile leaves a pre-compile snapshot',
    after.length === before + 1 && (after[0].label ?? '').includes('compile'),
    `${before} -> ${after.length}, newest label=${after[0]?.label}`);

  const before2 = after.length;
  await owner.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const after2 = (await owner.api(`/api/projects/${p.id}/snapshots`)).length;
  check('a REST compile snapshots exactly once (not twice)', after2 === before2 + 1, `${before2} -> ${after2}`);
});

await group('#A4  binary writes are attributed in the audit log', async () => {
  const p = await mkProject('binary-audit');
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'figure.png', content: png } });
  const rows = await owner.api(`/api/projects/${p.id}/audit`);
  check('binary upload appears in the audit log',
    rows.some((r) => (r.detail ?? '').includes('figure.png')),
    JSON.stringify(rows.slice(0, 5)));
});

await group('#10  git pull applies remote deletions but keeps unpushed local files', async () => {
  let bare, clone;
  try {
    bare = mkdtempSync(join(tmpdir(), 'tf-reg-bare-'));
    clone = mkdtempSync(join(tmpdir(), 'tf-reg-clone-'));
    execSync(`git init -q --bare -b main ${bare}`);

    const p = await mkProject('gitbridge', {
      'main.tex': DOC('git bridge'),
      'keep.tex': '% keep me\n',
      'remote-deletes-me.tex': '% doomed remotely\n',
    });
    await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });
    const push = await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'seed' } });
    check('initial push succeeded', push.pushed === true, JSON.stringify(push).slice(0, 200));

    execSync(`git clone -q file://${bare} ${clone}`);
    execSync(`git -C ${clone} rm -q remote-deletes-me.tex`);
    execSync(`git -C ${clone} -c user.name=ext -c user.email=e@x commit -qm 'delete a file' && git -C ${clone} push -q origin main`);

    // a local file that has never been pushed — a pull must NOT delete this
    await owner.api(`/api/projects/${p.id}/file`, {
      method: 'PUT', body: { path: 'local-only.tex', content: '% never pushed\n' },
    });

    const pull = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    check('pull succeeded', pull.ok === true, JSON.stringify(pull).slice(0, 200));

    const files = (await owner.api(`/api/projects/${p.id}/files`)).map((f) => f.path);
    check('remotely deleted file is gone locally', !files.includes('remote-deletes-me.tex'), files.join(','));
    check('unpushed local file survives the pull', files.includes('local-only.tex'), files.join(','));
    check('untouched file survives the pull', files.includes('keep.tex'), files.join(','));

    // and the deletion must not be resurrected on the next push
    await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'after pull' } });
    execSync(`git -C ${clone} pull -q`);
    const remoteFiles = execSync(`git -C ${clone} ls-files`).toString().split('\n');
    check('the next push does not resurrect the deleted file',
      !remoteFiles.includes('remote-deletes-me.tex'), remoteFiles.join(','));
    check('the local-only file reaches the remote on push', remoteFiles.includes('local-only.tex'));
  } finally {
    for (const d of [bare, clone]) if (d) rmSync(d, { recursive: true, force: true });
  }
});

await group('#V11  code files are first-class text sources', async () => {
  // A paper's repo is not only .tex: the Makefile and the R/Python that build
  // its tables have to be editable, searchable and agent-readable, or the
  // consistency between prose and pipeline cannot be checked at all.
  const p = await mkProject('code-sources', {
    'main.tex': DOC('\\input{tables/t1.tex}'),
    'code/build.R': '# build.R\nfit <- lm(y ~ x + z, data = d)  # SENTINEL_SPEC\n',
    'code/clean.py': '# clean.py\nMIN_AGE = 18\n',
    'Makefile': 'all: tables/t1.tex\n\ttab: Rscript code/build.R\n',
    '.gitignore': '*.aux\n',
    'renv.lock': '{"R": {"Version": "4.3.1"}}\n',
    'tables/t1.csv': 'term,estimate\nx,0.42\n',
  });

  const files = await owner.api(`/api/projects/${p.id}/files`);
  const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
  for (const path of ['code/build.R', 'code/clean.py', 'Makefile', '.gitignore', 'renv.lock']) {
    check(`${path} is a text file`, byPath[path]?.text === true, JSON.stringify(byPath[path]));
  }

  // round-trip through the CRDT path, not just disk
  const got = await owner.api(`/api/projects/${p.id}/file?path=${encodeURIComponent('code/build.R')}`);
  check('a code file reads back through the CRDT', got.text === true && got.content.includes('SENTINEL_SPEC'),
    JSON.stringify(got).slice(0, 120));
  await owner.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'code/build.R', content: '# build.R\nfit <- glm(y ~ x, family = binomial)\n' },
  });
  const after = await owner.api(`/api/projects/${p.id}/file?path=${encodeURIComponent('code/build.R')}`);
  check('a code file is writable as text', after.content.includes('glm'), after.content);

  // and the agent surface sees them
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'code-reader', scopes: 'read,write' },
  });
  const mcp = mcpClient(tok.token);
  // MCP read_file answers with the file's raw text, so callJson hands it back
  // as _text rather than a parsed object
  const read = await mcp.callJson('read_file', { path: 'Makefile' });
  check('MCP read_file reaches the Makefile',
    String(read._text ?? read.content ?? '').includes('Rscript'), JSON.stringify(read).slice(0, 120));
  const hits = await mcp.callJson('search_project', { query: 'binomial' });
  check('search_project searches code files',
    Array.isArray(hits) && hits.some((h) => h.file === 'code/build.R'), JSON.stringify(hits).slice(0, 200));

  // .latexmkrc is deliberately NOT text: latexmk reads it as Perl, so an
  // agent-writable one would be arbitrary code execution on the next compile
  const rc = await mcp.callJson('write_file', { path: '.latexmkrc', content: 'system("touch /tmp/pwned");' });
  check('.latexmkrc is refused as a text write', !!rc.error, JSON.stringify(rc).slice(0, 160));
});

await group('#V11b  slash commands include the code/prose consistency audit', async () => {
  const cmds = await owner.api('/api/commands');
  const names = cmds.map((c) => c.name);
  check('/check_method is registered', names.includes('check_method'), names.join(','));
  check('every command carries a summary and usage',
    cmds.every((c) => c.summary && c.usage), JSON.stringify(cmds).slice(0, 200));
});

await group('#V12  security headers, CORS, login lockout, compile quota', async () => {
  // headers on the HTML shell
  const home = await fetch(BASE + '/');
  const csp = home.headers.get('content-security-policy') ?? '';
  check('CSP is set', csp.length > 0);
  check("CSP: scripts are 'self' only", /script-src 'self'(;|$)/.test(csp), csp);
  check("CSP: no upgrade-insecure-requests (would break plain-http localhost)", !/upgrade-insecure-requests/.test(csp));
  check('CSP: frame-ancestors none', /frame-ancestors 'none'/.test(csp));
  check('X-Content-Type-Options: nosniff', home.headers.get('x-content-type-options') === 'nosniff');

  // CORS: a foreign origin must not be reflected with credentials
  const x = await fetch(BASE + '/api/auth/me', { headers: { origin: 'https://evil.example' } });
  check('foreign Origin gets no Access-Control-Allow-Origin', !x.headers.get('access-control-allow-origin'),
    String(x.headers.get('access-control-allow-origin')));
  check('foreign Origin gets no Access-Control-Allow-Credentials', !x.headers.get('access-control-allow-credentials'));

  // login lockout: failures are counted per account, so a fresh account
  // isolates this from the rest of the suite (and from re-runs)
  const victim = await newUser('lockme');
  const bad = () => raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'not-it' } });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await bad()).status);
  check('first 5 failures answer 401', codes.every((c) => c === 401), codes.join(','));
  const sixth = await bad();
  check('6th attempt is locked out (429)', sixth.status === 429, String(sixth.status));
  check('lockout carries retry-after', Number(sixth.headers.get('retry-after')) > 0, String(sixth.headers.get('retry-after')));
  const right = await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'texfleet-dev-1' } });
  check('the correct password is refused while locked', right.status === 429, String(right.status));
  // and the lock is per account: another user logs in fine from the same IP
  const other = await raw('/api/auth/login', { method: 'POST', body: { email: owner.email, password: 'texfleet-dev-1' } });
  check('a different account is unaffected', other.status === 200, String(other.status));

  // Per ACCOUNT, not per spelling. lockKeys lowercased without trimming while
  // the row lookup lowercased AND trimmed, so every whitespace variant of one
  // address reached the same account with its own fresh counters. Measured on
  // the shipped code: with the account locked after 6 attempts, 40 space-padded
  // variants each answered 401, and a padded address logged in with the correct
  // password — so the ceiling of 5 was worth 5 x however many paddings you care
  // to type, and the per-account ceiling that bounds a distributed run was
  // bypassed without limit. This group pinned only the exact string, so it
  // shipped green.
  for (const variant of [` ${victim.email}`, `${victim.email} `, `\t${victim.email}`, `  ${victim.email.toUpperCase()}  `]) {
    const r = await raw('/api/auth/login', { method: 'POST', body: { email: variant, password: 'not-it' } });
    check(`a padded spelling (${JSON.stringify(variant).slice(0, 24)}…) is locked out too`, r.status === 429,
      `got ${r.status} — padding must not buy a fresh lockout bucket for the same account`);
  }

  // compile quota: shared across REST/MCP/assistant, keyed on the principal.
  // The default (60 per 10 min) would take too long to exhaust here, so this
  // runs only when the server was started with a small TEXFLEET_COMPILE_QUOTA
  // that the test is told about.
  const quota = Number(process.env.TF_COMPILE_QUOTA ?? 0);
  if (!quota) {
    skip('compile quota', 'set TEXFLEET_COMPILE_QUOTA=12 on the server and TF_COMPILE_QUOTA=12 here (smaller starves the earlier groups)');
  } else {
    const u = await newUser('quota');
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `quota ${uniq}` } });
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('hi') } });
    const statuses = [];
    for (let i = 0; i < quota + 1; i++) {
      statuses.push(await u.status(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } }));
    }
    check(`${quota} compiles go through`, statuses.slice(0, quota).every((c) => c === 200), statuses.join(','));
    check('the next one is 429', statuses[quota] === 429, statuses.join(','));
    const last = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } });
    check('refusal is compile-shaped with a readable log entry',
      last.status === 'rate_limited' && /quota/.test(last.log?.entries?.[0]?.message ?? ''), JSON.stringify(last).slice(0, 160));
    // a different principal still compiles (a fresh one: `owner` has been
    // compiling all suite long and may itself be near a small test quota)
    const u2 = await newUser('quota2');
    const p2 = await u2.api('/api/projects', { method: 'POST', body: { name: `quota-other ${uniq}` } });
    await u2.api(`/api/projects/${p2.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('hi') } });
    check('quota is per principal', (await u2.status(`/api/projects/${p2.id}/compile`, { method: 'POST', body: { draft: true } })) === 200);
  }
});

await group('#V13  compile sandbox, git SSRF guard, imports default to proposals', async () => {
  // Sandbox: TeX may read the project and TeX Live, nothing else. Before bwrap,
  // \input{/etc/hostname} typeset the host name into the PDF.
  const secret = await mkProject('sandbox-victim', { 'secret.tex': 'THE-OTHER-PROJECTS-SECRET' });
  // one document per probe: the first missing \input is a fatal stop, so a
  // second probe in the same file would never be evaluated
  const probe = async (label, body) => {
    const p = await mkProject(label, { 'main.tex': DOC(body) });
    const c = await owner.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } });
    return (c.log?.entries ?? []).map((e) => e.message).join('\n');
  };
  const m1 = await probe('sandbox-etc', 'a \\input{/etc/hostname} b');
  check('/etc/hostname is not readable from a compile', /hostname/.test(m1) && /not found/i.test(m1), m1.slice(0, 200));
  const m2 = await probe('sandbox-other', `a \\input{../../${secret.id}/files/secret.tex} b`);
  check("another project's files are not readable from a compile", /secret\.tex/.test(m2) && /not found/i.test(m2), m2.slice(0, 200));

  // SSRF: the server must not fetch from private hosts on a user's say-so
  for (const url of ['https://127.0.0.1/x.git', 'https://169.254.169.254/latest', 'git@192.168.1.9:o/r.git']) {
    const r = await owner.call('/api/import/git', { method: 'POST', body: { url, name: 'ssrf' } });
    check(`import refuses ${url}`, r.status === 400 && /private/.test(r.json?.error ?? ''), JSON.stringify(r.json).slice(0, 120));
  }
  const q = await mkProject('ssrf-remote');
  const r = await owner.call(`/api/projects/${q.id}`, { method: 'PATCH', body: { git_remote: 'https://10.0.0.5/repo.git' } });
  check('git_remote refuses a private host', r.status === 400 && /private/.test(r.json?.error ?? ''), JSON.stringify(r.json).slice(0, 120));
  check('a public host is still accepted by the URL gate',
    (await owner.call(`/api/projects/${q.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/example/repo.git' } })).status === 200);

  // Imported content is untrusted, so agent writes there land as proposals
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  const zip = new AdmZip();
  zip.addFile('main.tex', Buffer.from(DOC('imported')));
  const form = new FormData();
  form.append('name', `imported ${uniq}`);
  form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'p.zip');
  const imp = await (await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: owner.cookie }, body: form })).json();
  check('zip import succeeds', !!imp.id, JSON.stringify(imp).slice(0, 120));
  check('an imported project starts with proposals-by-default ON', imp.proposals_default === 1, String(imp.proposals_default));
  const created = await mkProject('fresh');
  check('a project created from scratch does not', created.proposals_default === 0, String(created.proposals_default));
});

await group('#V14  per-project git credentials; git never uses the operator identity', async () => {
  const p = await mkProject('creds');
  const get = () => owner.api(`/api/projects/${p.id}/git/credential`);
  check('no credential to start', (await get()).credential === null);
  const bad = await owner.call(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'ssh', secret: 'not a key' } });
  check('a non-key is rejected as ssh', bad.status === 400, JSON.stringify(bad.json));
  const badKind = await owner.call(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'password', secret: 'x' } });
  check('unknown kind is rejected', badKind.status === 400);
  const SECRET = `github_pat_${uniq}_SECRET`;
  const set = await owner.api(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'token', secret: SECRET } });
  check('token stored; username defaults to x-access-token', set.credential?.kind === 'token' && set.credential.username === 'x-access-token', JSON.stringify(set));
  check('GET describes the credential without the secret', !JSON.stringify(await get()).includes(SECRET));
  const audit = await owner.api(`/api/projects/${p.id}/audit`);
  check('setting a credential is audited, secret not in the log',
    audit.some((r) => r.action === 'set_git_credential') && !JSON.stringify(audit).includes(SECRET));
  // the stranger cannot read or set it (membership hook)
  check('stranger cannot read it', (await stranger.status(`/api/projects/${p.id}/git/credential`)) >= 400);
  await owner.api(`/api/projects/${p.id}/git/credential`, { method: 'DELETE' });
  check('cleared', (await get()).credential === null);

  // The operator's identity must never be used: this machine may well have
  // keys and helpers, and a private GitHub URL must still be refused. Fast,
  // because BatchMode and no-prompt make git give up immediately.
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/umatter/texfleet-private-probe.git' } });
  const t0 = Date.now();
  const pull = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST' });
  check('private https without a credential is refused, with the hint', /no credential is set|private repository|could not read Username/.test(pull.error ?? ''), JSON.stringify(pull).slice(0, 160));
  check('…and fast (no prompt, no hang)', Date.now() - t0 < 15000, `${Date.now() - t0} ms`);
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'git@github.com:umatter/texfleet-private-probe.git' } });
  const pull2 = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST' });
  check('private ssh without a credential is refused', !!pull2.error, JSON.stringify(pull2).slice(0, 160));
});

// ---------------------------------------------------------------- v0.12
// The three findings of the v0.12 security review. Each one was reproduced
// against a running server before it was fixed, and each check below FAILED
// then — they measure the fix, not the test.

await group('#V15  a repository cannot read the host filesystem through symlinks', async () => {
  // statSync FOLLOWS symlinks, so importer.walk/gitbridge.walkFiles used to
  // read the TARGET of a committed symlink and copy those bytes into the
  // project — where every member and every read-scoped token could read them.
  // An ordinary https repo was enough; the file:// gate was never involved.
  let secretDir, bare, work, bare2, ext;
  try {
    secretDir = mkdtempSync(join(tmpdir(), 'tf-secret-'));
    const secretFile = join(secretDir, 'host-secret.txt');
    const CANARY = `CANARY-SECRET-${uniq}`;
    writeFileSync(secretFile, CANARY + '\n');

    // read every file of a project back, so the canary cannot hide anywhere
    const dumpAll = async (pid) => {
      const files = await owner.api(`/api/projects/${pid}/files`);
      let all = '';
      for (const f of files) {
        all += (await owner.call(`/api/projects/${pid}/file?path=${encodeURIComponent(f.path)}`)).json?.content ?? '';
        all += JSON.stringify((await owner.call(`/api/projects/${pid}/file?path=${encodeURIComponent(f.path)}`)).json ?? '');
      }
      return { names: files.map((f) => f.path), all };
    };

    // --- import
    bare = mkdtempSync(join(tmpdir(), 'tf-sym-bare-'));
    work = mkdtempSync(join(tmpdir(), 'tf-sym-work-'));
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git init -q -b main ${work}`);
    writeFileSync(join(work, 'main.tex'), DOC('symlink import'));
    symlinkSync(secretFile, join(work, 'stolen.txt'));
    symlinkSync(secretDir, join(work, 'stolendir'));   // a symlinked DIRECTORY leaks a whole tree
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=a -c user.email=a@b commit -qm seed && git -C ${work} push -q ${bare} main`);

    const imp = await owner.api('/api/import/git', { method: 'POST', body: { url: `file://${bare}`, name: `symlink-import ${uniq}` } });
    check('a repo with symlinks still imports', !!imp.id, JSON.stringify(imp).slice(0, 160));
    if (imp.id) {
      const { names, all } = await dumpAll(imp.id);
      check('no host-file content reached the imported project', !all.includes(CANARY), names.join(','));
      check('the symlink itself is not a project file', !names.includes('stolen.txt'), names.join(','));
      check('a symlinked directory is not traversed', !names.some((n) => n.startsWith('stolendir/')), names.join(','));
      check('the real file still imported', names.includes('main.tex'), names.join(','));
    }

    // --- pull: the same hole, reached through the git bridge
    bare2 = mkdtempSync(join(tmpdir(), 'tf-sym-bare2-'));
    ext = mkdtempSync(join(tmpdir(), 'tf-sym-ext-'));
    execSync(`git init -q --bare -b main ${bare2}`);
    const p = await mkProject('pull-symlink', { 'main.tex': DOC('pull') });
    await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare2}` } });
    check('seed push ok', (await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'seed' } })).pushed === true);
    execSync(`git clone -q file://${bare2} ${ext}`);
    symlinkSync(secretFile, join(ext, 'pulled-secret.txt'));
    execSync(`git -C ${ext} add -A && git -C ${ext} -c user.name=e -c user.email=e@x commit -qm sym && git -C ${ext} push -q origin main`);
    const pull = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    check('pull of a repo containing a symlink still succeeds', pull.ok === true, JSON.stringify(pull).slice(0, 160));
    const after = await dumpAll(p.id);
    check('a pulled symlink does not leak host content', !after.all.includes(CANARY), after.names.join(','));
  } finally {
    for (const d of [secretDir, bare, work, bare2, ext]) if (d) rmSync(d, { recursive: true, force: true });
  }
});

await group('#V16  .git is reserved, and cannot redirect the git bridge', async () => {
  // isTextPath('.git/config') is false, so the binary write branch used to put
  // it on disk; listFiles enumerated it and gitPush copied it OVER the bridge
  // clone's own config. The next push — carrying the project's credential —
  // then went to the URL the author chose. Reproduced end to end.
  const b64 = (s) => Buffer.from(s).toString('base64');
  const p = await mkProject('dotgit', { 'main.tex': DOC('x') });
  const put = (path, content) => owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });

  check('.git/config is refused', (await put('.git/config', b64('[remote "origin"]\n\turl = http://evil\n'))).status === 400);
  check('.git/hooks/pre-commit is refused', (await put('.git/hooks/pre-commit', b64('#!/bin/sh\necho pwned\n'))).status === 400);
  check('a plain file named .git is refused', (await put('.git', b64('gitdir: /tmp/evil'))).status === 400);
  check('a nested a/.git/config is refused', (await put('a/.git/config', b64('x'))).status === 400);
  check('deleting through .git is refused', (await owner.call(`/api/projects/${p.id}/file?path=${encodeURIComponent('.git/config')}`, { method: 'DELETE' })).status === 400);
  // ...while the ordinary dotfiles that merely START with .git stay writable
  check('.gitignore is still writable', (await put('.gitignore', '*.aux\n')).status === 200);
  const names = (await owner.api(`/api/projects/${p.id}/files`)).map((f) => f.path);
  check('.gitignore is still listed', names.includes('.gitignore'), names.join(','));
  check('no .git path is ever listed', !names.some((n) => n === '.git' || n.startsWith('.git/') || n.includes('/.git/')), names.join(','));

  // and the whole point: the push cannot be redirected
  let bareA, bareB;
  try {
    bareA = mkdtempSync(join(tmpdir(), 'tf-real-'));
    bareB = mkdtempSync(join(tmpdir(), 'tf-evil-'));
    execSync(`git init -q --bare -b main ${bareA}`);
    execSync(`git init -q --bare -b main ${bareB}`);
    const q2 = await mkProject('push-hijack', { 'main.tex': DOC('legit') });
    await owner.api(`/api/projects/${q2.id}`, { method: 'PATCH', body: { git_remote: `file://${bareA}` } });
    check('first push ok', (await owner.api(`/api/projects/${q2.id}/git/push`, { method: 'POST', body: { message: 'one' } })).pushed === true);
    await owner.call(`/api/projects/${q2.id}/file`, {
      method: 'PUT',
      body: { path: '.git/config', content: b64(`[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${bareB}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`) },
    });
    await owner.api(`/api/projects/${q2.id}/file`, { method: 'PUT', body: { path: 'second.tex', content: '% two\n' } });
    await owner.api(`/api/projects/${q2.id}/git/push`, { method: 'POST', body: { message: 'two' } });
    const refs = (d) => { try { return execSync(`git -C ${d} show-ref`).toString(); } catch { return ''; } };
    check('the configured remote received the push', refs(bareA).includes('refs/heads/main'));
    check('the attacker remote received nothing', refs(bareB).trim() === '', refs(bareB).slice(0, 120));
  } finally {
    for (const d of [bareA, bareB]) if (d) rmSync(d, { recursive: true, force: true });
  }
});

await group('#V17  binary assets are snapshotted and restorable', async () => {
  // takeSnapshot recorded only text files, so deleting or overwriting a figure
  // was unrecoverable — the "every destructive path is revertible" invariant
  // held for prose only. Binaries are now content-addressed blobs.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(512, 0x5a)]);
  const png2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(512, 0x77)]);
  const p = await mkProject('binary-history', { 'main.tex': DOC('\\mbox{fig}') });
  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'fig.png', content: png.toString('base64') } });

  const snap = await owner.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'with-figure' } });
  check('snapshot taken', !!snap.id, JSON.stringify(snap));
  const readBin = async () => {
    const r = await fetch(BASE + `/api/projects/${p.id}/file?path=fig.png`, { headers: { cookie: owner.cookie } });
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  };
  check('the figure reads back byte-identical', (await readBin())?.equals(png) === true);

  await owner.call(`/api/projects/${p.id}/file?path=fig.png`, { method: 'DELETE' });
  check('the figure is gone after delete', (await readBin()) === null);
  await owner.api(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: snap.id } });
  check('a DELETED binary is restored byte-identical', (await readBin())?.equals(png) === true);

  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'fig.png', content: png2.toString('base64') } });
  await owner.api(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: snap.id } });
  check('an OVERWRITTEN binary is restored byte-identical', (await readBin())?.equals(png) === true);

  // Two snapshots of an unchanged asset must agree that nothing changed — that
  // is what content addressing buys, and asserting only "the second snapshot
  // succeeded" would have asserted nothing at all.
  const s2 = await owner.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'again' } });
  check('a second snapshot of unchanged assets succeeds', !!s2.id);
  const same = (await owner.api(`/api/projects/${p.id}/diff?from=${snap.id}&to=${s2.id}`)).diff;
  check('…and reports no binary change between them', !/Binary file/.test(same ?? ''), String(same).slice(0, 160));

  // a real change must be named, so the reviewer knows a revert touches it
  await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'fig.png', content: png2.toString('base64') } });
  const changed = (await owner.api(`/api/projects/${p.id}/diff?from=${s2.id}&to=current`)).diff;
  check('a changed binary IS named in the diff', /Binary file fig\.png differs/.test(changed ?? ''), String(changed).slice(0, 200));
  check('text history still works alongside binaries', typeof changed === 'string');
});

await group('#V18  a filename cannot become a latexmk OPTION (argv injection)', async () => {
  // latexmk reads any argv element starting with '-' as an option, and
  // `-pdflatex=<shell command>` overrides the engine and runs through /bin/sh.
  // A project file so named, selected as root_file, was arbitrary code execution
  // on the next compile — unsandboxed wherever bwrap is absent. Confirmed against
  // real latexmk before the fix. Three layers now: the name cannot be created,
  // neither writer of root_file accepts it, and the compiler passes './<root>'.
  const p = await mkProject('argv-injection', { 'main.tex': DOC('safe') });
  const evil = '-pdflatex=touch PWNED_BY_ROOTFILE #.tex';
  const put = (path, content = '% x\n') => owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });

  check('an option-like .tex filename is refused', (await put(evil)).status === 400);
  check('an option-like name in a subdirectory is refused', (await put(`sub/${evil}`)).status === 400);
  check('a bare leading-dash filename is refused', (await put('-rf.tex')).status === 400);
  check('an ordinary name containing a dash is still fine', (await put('my-figure-notes.tex')).status === 200);

  const bad = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: evil } });
  check('root_file refuses an option-like path', bad.status === 400, JSON.stringify(bad.json).slice(0, 140));
  check('root_file is unchanged after the attempt',
    (await owner.api(`/api/projects/${p.id}`)).root_file === 'main.tex');

  // and the whole point: the compile is still a normal compile
  const c = await owner.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } });
  check('a normal project still compiles after the argv hardening', c.status === 'success' || c.status === 'success_with_errors', JSON.stringify(c.status));
  check('no PWNED file was created', !(await owner.api(`/api/projects/${p.id}/files`)).some((f) => /PWNED/.test(f.path)));
});

await group('#V19  a declined WebSocket upgrade does not leak the socket', async () => {
  // Node closes an upgrade connection itself only while NO 'upgrade' listener is
  // registered; once one exists, disposing of declined sockets is that
  // listener's job. Returning early left the socket open with its HTTP parser
  // detached — headersTimeout no longer applied — so a loop of upgrade requests
  // to any path leaked one fd apiece, unauthenticated, against the single
  // process that hosts every live editing session.
  const { port, hostname } = new URL(BASE);
  const closed = await new Promise((resolve) => {
    const s = net.connect(Number(port), hostname, () => {
      s.write(`GET /definitely-not-sync HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from(uniq.slice(0, 16).padEnd(16, 'x')).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.on('close', () => done(true));
    s.on('error', () => done(true));
    setTimeout(() => done(false), 4000);
  });
  check('the server closes an upgrade it does not handle', closed);
  check('…and is still serving afterwards', await alive());
});

await group('#V20  a file the store will not address cannot brick the project', async () => {
  // Refusing a NAME in safePath is not the same as no such file existing: TeX
  // writes its own files. Four lines of \openout create `-brick.tex` inside the
  // compile sandbox, never touching safePath — and once listFiles REPORTED it,
  // takeSnapshot called getTextContent on it and threw. A snapshot precedes
  // every compile, delete, pull and assistant run, so one such file made the
  // whole project permanently 500, with no API left to remove it.
  const p = await mkProject('openout-brick', {
    'main.tex': `\\documentclass{article}
\\newwrite\\brick
\\immediate\\openout\\brick=-brick.tex
\\immediate\\write\\brick{bricked}
\\immediate\\closeout\\brick
\\begin{document}
hello
\\end{document}
`,
  });
  const c1 = await owner.call(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } });
  check('first compile returns normally', c1.status === 200, `http ${c1.status}`);

  const names = (await owner.api(`/api/projects/${p.id}/files`)).map((f) => f.path);
  check('the option-like file TeX created is not listed', !names.some((n) => n.startsWith('-')), names.join(','));

  // everything downstream of a snapshot must still work
  const c2 = await owner.call(`/api/projects/${p.id}/compile`, { method: 'POST', body: { draft: true } });
  check('the project can still COMPILE afterwards', c2.status === 200, `http ${c2.status}`);
  const snap = await owner.call(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'after-openout' } });
  check('the project can still SNAPSHOT afterwards', snap.status === 200 && !!snap.json?.id, `http ${snap.status}`);
  check('the project can still DELETE a normal file afterwards',
    (await owner.call(`/api/projects/${p.id}/file?path=main.tex`, { method: 'DELETE' })).status === 200);
});

await group('#V21  the first push to a populated remote does not delete it', async () => {
  // The keep-set is "what the project has". On a brand new bridge the project
  // has never seen the remote, so "not in the project" cannot mean "removed" —
  // the first push would otherwise delete every file already on the remote and
  // push that deletion upstream. Removing .gz/.xml from BUILD_EXT widened this
  // from an accident into a live case.
  let bare, ext;
  try {
    bare = mkdtempSync(join(tmpdir(), 'tf-pop-bare-'));
    ext = mkdtempSync(join(tmpdir(), 'tf-pop-ext-'));
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git clone -q file://${bare} ${ext}`);
    writeFileSync(join(ext, 'colleague.tex'), '% someone else\n');
    writeFileSync(join(ext, 'data.csv.gz'), 'GZDATA');
    writeFileSync(join(ext, 'meta.xml'), '<meta/>');
    execSync(`git -C ${ext} add -A && git -C ${ext} -c user.name=e -c user.email=e@x commit -qm seed && git -C ${ext} push -q origin main`);

    const p = await mkProject('first-push', { 'main.tex': DOC('mine') });
    await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });
    const push = await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'first' } });
    check('the first push succeeds', push.ok === true, JSON.stringify(push).slice(0, 200));
    check('…and says it left the remote-only files alone', (push.kept_remote ?? 0) >= 3, JSON.stringify(push).slice(0, 200));

    execSync(`git -C ${ext} pull -q`);
    const tracked = execSync(`git -C ${ext} ls-files`).toString().split('\n');
    for (const f of ['colleague.tex', 'data.csv.gz', 'meta.xml']) {
      check(`${f} survives the first push`, tracked.includes(f), tracked.join(','));
    }
    check('and the project file did reach the remote', tracked.includes('main.tex'), tracked.join(','));
  } finally {
    for (const d of [bare, ext]) if (d) rmSync(d, { recursive: true, force: true });
  }
});

await group('#V21b  push never deletes a remote path the project cannot address', async () => {
  // Mirror image of the keep-set bug above, and the same failure mode: a path
  // this project cannot ADDRESS (isUnaddressablePath — `.latexmkrc`, `.git`,
  // `.texfleet`, a leading '-') is invisible to projectFiles, so the keep-set
  // can never contain it. "Not in the project" therefore read as "the project
  // removed it", and the push deleted a file the remote deliberately tracks and
  // carried that deletion upstream — unrevertible, since it existed only in
  // git. gitPull has always reported this class as `refused`; push now does the
  // same and leaves the file alone.
  let bare, ext;
  try {
    bare = mkdtempSync(join(tmpdir(), 'tf-unaddr-bare-'));
    ext = mkdtempSync(join(tmpdir(), 'tf-unaddr-ext-'));
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git clone -q file://${bare} ${ext}`);
    writeFileSync(join(ext, 'colleague.tex'), '% someone else\n');
    writeFileSync(join(ext, '.latexmkrc'), '# the remote tracks this on purpose\n');
    execSync(`git -C ${ext} add -A && git -C ${ext} -c user.name=e -c user.email=e@x commit -qm seed && git -C ${ext} push -q origin main`);

    const p = await mkProject('unaddressable-push', { 'main.tex': DOC('mine') });
    await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });
    const push1 = await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'first' } });
    check('the first push succeeds', push1.ok === true, JSON.stringify(push1).slice(0, 200));
    check('and reports the unaddressable remote file as refused, not as kept_remote',
      (push1.refused ?? 0) >= 1, JSON.stringify(push1).slice(0, 200));

    // A pull puts the remote's files in front of the user, which is what clears
    // `fresh` — so the SECOND push is the one that used to delete.
    const pull = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull succeeds and refuses the same path', pull.ok === true && (pull.refused ?? 0) >= 1,
      JSON.stringify(pull).slice(0, 200));
    const push2 = await owner.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'second' } });
    check('the second push (no longer a fresh bridge) still refuses rather than deletes',
      push2.ok === true && (push2.refused ?? 0) >= 1, JSON.stringify(push2).slice(0, 200));

    execSync(`git -C ${ext} pull -q`);
    const tracked = execSync(`git -C ${ext} ls-files`).toString().split('\n');
    check('.latexmkrc survives both pushes', tracked.includes('.latexmkrc'), tracked.join(','));
    check('and the ordinary remote file survives too', tracked.includes('colleague.tex'), tracked.join(','));
    check('while the project file did reach the remote', tracked.includes('main.tex'), tracked.join(','));
  } finally {
    for (const d of [bare, ext]) if (d) rmSync(d, { recursive: true, force: true });
  }
});

await group('#V22  repointing the remote to another origin drops the stored token', async () => {
  // Scoping the git helper to the configured origin stops a REDIRECT, but the
  // scope follows whatever the remote says — and any member, not just the owner,
  // can set it. So a collaborator repointed the remote at a host they controlled,
  // pressed Push, and was handed the owner's token as HTTP Basic auth.
  const p = await mkProject('cred-repoint', { 'main.tex': DOC('x') });
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/example/repo.git' } });
  const SECRET = `github_pat_${uniq}_REPOINT`;
  await owner.api(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'token', secret: SECRET } });
  check('credential is set', (await owner.api(`/api/projects/${p.id}/git/credential`)).credential?.kind === 'token');

  // same origin, different repo: the token is still for that host, so it stays
  await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/example/other.git' } });
  check('a different repo on the SAME origin keeps the credential',
    (await owner.api(`/api/projects/${p.id}/git/credential`)).credential?.kind === 'token');

  // different origin: the credential must not survive to be offered there
  const moved = await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'https://gitlab.com/someone/evil.git' } });
  check('repointing to a DIFFERENT origin reports the credential was cleared', moved.credential_cleared === true, JSON.stringify(moved).slice(0, 200));
  check('…and it really is gone', (await owner.api(`/api/projects/${p.id}/git/credential`)).credential === null);
  const audit = await owner.api(`/api/projects/${p.id}/audit`);
  check('the secret never appears in the audit log', !JSON.stringify(audit).includes(SECRET));
});

await group('#V23  a proposal cannot be wedged by an unwritable path', async () => {
  // isTextPath only looks at the extension, so `.git/x.tex` and `-x.tex` passed
  // proposeEdit. Nothing wrote them until a reviewer accepted — and then the
  // throw landed inside resolveProposal, 500-ing the accept and leaving the
  // proposal open forever, so its legitimate hunks could never land.
  const p = await mkProject('proposal-wedge', { 'main.tex': DOC('body') });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'proposer', scopes: 'read,propose' } });
  const mcp = mcpClient(tok.token);

  for (const bad of ['.git/notes.tex', '-x.tex', 'sub/-y.tex']) {
    const r = await mcp.callJson('propose_edit', { path: bad, content: 'x\n', title: 'bad' });
    check(`propose_edit refuses ${bad}`, !!r.error, JSON.stringify(r).slice(0, 140));
  }
  const good = await mcp.callJson('propose_edit', { path: 'main.tex', content: DOC('body\n\nnew paragraph'), title: 'good' });
  check('a legitimate proposal still opens', !!good.proposal_id, JSON.stringify(good).slice(0, 140));

  const detail = await owner.api(`/api/projects/${p.id}/proposals/${good.proposal_id}`);
  const decisions = Object.fromEntries(detail.files.flatMap((f) => f.hunks).map((h) => [h.id, 'accept']));
  const res = await owner.call(`/api/projects/${p.id}/proposals/${good.proposal_id}/resolve`, { method: 'POST', body: { decisions, version: detail.version } });
  check('the reviewer can accept it without a 500', res.status === 200, `http ${res.status}`);
  check('and the hunks applied', res.json?.status === 'applied', JSON.stringify(res.json).slice(0, 160));
});

await group('#A1  a token in a git URL is refused and never stored', async () => {
  const { redactSecrets } = await import('./server/src/redact.js');
  check('redacts an olp_ token', redactSecrets('clone olp_abc123DEF456ghi7 failed') === 'clone olp_… failed',
    redactSecrets('clone olp_abc123DEF456ghi7 failed'));
  check('redacts a github pat', !redactSecrets('github_pat_11ABCDE0Y0abcdefg').includes('abcdefg'));
  check('redacts a glpat', !redactSecrets('glpat-xxxxxxxxxxxxxxxxxxxx').includes('xxxxxxxxxxxxxxxxxxxx'));
  check('redacts url userinfo', redactSecrets('https://git:olp_abc123DEF456ghi7@git.overleaf.com/x')
    === 'https://***@git.overleaf.com/x',
    redactSecrets('https://git:olp_abc123DEF456ghi7@git.overleaf.com/x'));
  check('leaves ordinary text alone', redactSecrets('a normal message') === 'a normal message');

  const imp = await owner.call('/api/import/git', {
    method: 'POST',
    body: { url: 'https://git:olp_abc123DEF456ghi7@github.com/octocat/Hello-World.git', name: 'leak' },
  });
  check('a URL carrying userinfo is refused', imp.status === 400, `got ${imp.status}`);
  check('and the refusal names the credential field',
    /credential field|token in the url|userinfo/i.test(JSON.stringify(imp.json)), JSON.stringify(imp.json).slice(0, 200));

  // ALSO-FIX 3: the userinfo refusal used to be gated on `^https://`, so
  // `file://git:token@/path` slipped through unchecked whenever
  // TEXFLEET_ALLOW_FILE_IMPORT was on (dev/CI only, but the check reads as
  // scheme-independent and should be one). It is now checked before either
  // scheme gate, by regex rather than new URL() — which throws outright on
  // ANY userinfo in a file: URL instead of exposing it, so it could never
  // have caught this shape even if asked to. Unit-level: gitUrlRefusal
  // itself, not the route, since the fixture path need not exist — the
  // refusal fires before any filesystem or git access.
  const { gitUrlRefusal } = await import('./server/src/importer.js');
  const fileLeak = gitUrlRefusal('file://git:olp_abc123DEF456ghi7@/some/path');
  check('a file:// URL carrying userinfo is refused too — the check must not be scheme-specific',
    typeof fileLeak === 'string' && /credential field|token in the url|userinfo/i.test(fileLeak), String(fileLeak));
  check('an scp-form remote is NOT flagged — git@host is a fixed SSH username, not embedded credentials',
    gitUrlRefusal('git@github.com:octocat/Hello-World.git') === null, String(gitUrlRefusal('git@github.com:octocat/Hello-World.git')));

  // ALSO-FIX 4: /api/import/git lacked the control-character guard the
  // Overleaf route has — the same NUL-byte TypeError that leaks a token
  // verbatim into child_process.spawn's own error message could still reach
  // spawn through THIS route.
  const nulTokenGit = await owner.call('/api/import/git', {
    method: 'POST', body: { url: 'https://github.com/octocat/Hello-World.git', token: 'bad\x00token', name: 'nul-token' } });
  check('a NUL byte in a git-import token is refused before it can reach spawn', nulTokenGit.status === 400, `got ${nulTokenGit.status}`);
  check('...with an explanatory message, not a crash', /control character/i.test(nulTokenGit.json?.error ?? ''), JSON.stringify(nulTokenGit.json));

  // Whole-suite scan, generalised to any scheme (file:// included) now that
  // the refusal itself is: an SCP-form remote (`git@host:owner/repo`)
  // legally contains `@` with no `://` and must not be flagged. Catches a
  // leak introduced through PATCH .../git_remote too, not just import.
  const ps = await owner.api('/api/projects');
  check('no git_remote of any scheme carries userinfo',
    ps.every((p) => !/^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i.test(p.git_remote ?? '')),
    JSON.stringify(ps.map((p) => p.git_remote).filter(Boolean)));
});

await group('#A2  a member cannot demote the owner', async () => {
  const p = await mkProject('A2 roles');
  await owner.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: stranger.email } });
  const before = await owner.api(`/api/projects/${p.id}/members`);
  check('the invitee joined as editor',
    before.find((m) => m.email === stranger.email)?.role === 'editor', JSON.stringify(before));

  // the editor tries to share the project back to its owner, which the upsert
  // would turn into a demotion
  const attempt = await stranger.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: owner.email } });
  check('an editor cannot share', attempt.status === 403, `got ${attempt.status}`);

  const after = await owner.api(`/api/projects/${p.id}/members`);
  check('the owner is still the owner',
    after.find((m) => m.email === owner.email)?.role === 'owner', JSON.stringify(after));

  // and even the owner re-sharing to themselves must not downgrade the role
  await owner.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: owner.email } });
  const again = await owner.api(`/api/projects/${p.id}/members`);
  check('re-sharing to an existing member does not downgrade them',
    again.find((m) => m.email === owner.email)?.role === 'owner', JSON.stringify(again));
});

await group('#A3  a decompression bomb is refused, not imported', async () => {
  const AdmZip = (await import('./server/node_modules/adm-zip/adm-zip.js')).default;
  const before = (await owner.api('/api/projects')).length;

  // 60 MB of zeroes compresses to a few KB: declared size over MAX_TOTAL,
  // ratio far over 100:1. Nothing may be decompressed.
  const bomb = new AdmZip();
  bomb.addFile('bomb.tex', Buffer.alloc(60 * 1024 * 1024, 0));
  const fd = new FormData();
  fd.append('name', 'bomb');
  fd.append('file', new Blob([bomb.toBuffer()]), 'bomb.zip');
  const r = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: owner.cookie }, body: fd });
  check('the bomb is refused', r.status === 400, `got ${r.status}`);
  const body = await r.json().catch(() => ({}));
  check('and says why', /archive refused/i.test(JSON.stringify(body)), JSON.stringify(body).slice(0, 200));

  const after = (await owner.api('/api/projects')).length;
  check('no project was created', after === before, `${before} -> ${after}`);

  // a legitimate archive still imports
  const ok = new AdmZip();
  ok.addFile('main.tex', Buffer.from(DOC('hello')));
  const fd2 = new FormData();
  fd2.append('name', `A3 ok ${uniq}`);
  fd2.append('file', new Blob([ok.toBuffer()]), 'ok.zip');
  const r2 = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: owner.cookie }, body: fd2 });
  check('a legitimate zip still imports', r2.status === 200, `got ${r2.status}`);

  // a small, highly-compressible file (a sparse CSV, a generated LaTeX table)
  // must not be refused for its ratio alone: it is nowhere near MAX_FILE, so
  // the real memory bound was never in danger, and the ratio guard is only
  // supposed to fire on entries big enough to threaten it.
  const compressible = new AdmZip();
  compressible.addFile('main.tex', Buffer.from(DOC('hello')));
  compressible.addFile('data.csv', Buffer.alloc(200 * 1024, 0));
  const fd3 = new FormData();
  fd3.append('name', `A3 compressible ${uniq}`);
  fd3.append('file', new Blob([compressible.toBuffer()]), 'compressible.zip');
  const r3 = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: owner.cookie }, body: fd3 });
  check('a small highly-compressible file does not sink the import', r3.status === 200, `got ${r3.status}`);
  const j3 = await r3.json().catch(() => ({}));
  check('...and both files landed', j3.imported_files === 2, JSON.stringify(j3).slice(0, 200));
});

await group('#A5  an empty file in a deflated zip does not sink the import', async () => {
  const { crc32, deflateRawSync } = await import('node:zlib');
  const AdmZip = (await import('./server/node_modules/adm-zip/adm-zip.js')).default;

  // adm-zip (and the `zip` CLI) STORE a zero-byte entry, so no zip either of
  // them writes can reach the bug: it needs a writer that deflates
  // unconditionally, which is what python's zipfile(ZIP_DEFLATED) and most
  // library writers do. So the fixture is written here, byte by byte, with
  // every entry method 8 -- including the empty one. `declared` exists to
  // write a header that LIES about the size, for the guard check at the end.
  const zipOf = (files) => {
    const locals = [], central = [];
    let offset = 0;
    for (const { name, data, declared } of files) {
      const nameBuf = Buffer.from(name, 'utf8');
      const comp = deflateRawSync(data);
      const size = declared ?? data.length;
      const head = (sig, extra) => {
        const b = Buffer.alloc(extra);
        b.writeUInt32LE(sig, 0);
        return b;
      };
      const lf = head(0x04034b50, 30 + nameBuf.length);
      lf.writeUInt16LE(20, 4); lf.writeUInt16LE(0, 6); lf.writeUInt16LE(8, 8);
      lf.writeUInt32LE(crc32(data), 14);
      lf.writeUInt32LE(comp.length, 18); lf.writeUInt32LE(size, 22);
      lf.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(lf, 30);
      locals.push(lf, comp);

      const cd = head(0x02014b50, 46 + nameBuf.length);
      cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(crc32(data), 16);
      cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(size, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      nameBuf.copy(cd, 46);
      central.push(cd);
      offset += lf.length + comp.length;
    }
    const cdBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  };
  const upload = async (name, buf) => {
    const fd = new FormData();
    fd.append('name', name);
    fd.append('file', new Blob([buf]), 'p.zip');
    const r = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: owner.cookie }, body: fd });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const good = zipOf([
    { name: 'paper/main.tex', data: Buffer.from(DOC('hello')) },
    { name: 'paper/refs.bib', data: Buffer.alloc(0) },
  ]);
  // The fixture is the point of the test, so prove it is the shape claimed
  // before trusting what the server does with it. A fixture that quietly
  // STORED the empty entry would pass this group against the unfixed server.
  const entries = new AdmZip(good).getEntries().filter((e) => !e.isDirectory);
  const empty = entries.find((e) => e.entryName.endsWith('refs.bib'));
  check('the fixture deflates its empty entry (method 8, declared size 0)',
    empty?.header.method === 8 && empty?.header.size === 0,
    `method=${empty?.header.method} size=${empty?.header.size}`);

  const imp = await upload(`A5 empty ${uniq}`, good);
  check('a zip carrying an empty deflated file imports', imp.status === 200,
    `${imp.status} ${JSON.stringify(imp.body).slice(0, 200)}`);
  check('...and does not answer with a zlib RangeError',
    !/maxOutputLength/.test(JSON.stringify(imp.body)), JSON.stringify(imp.body).slice(0, 200));
  check('...with both files landed', imp.body.imported_files === 2, JSON.stringify(imp.body).slice(0, 200));
  if (imp.body.id) {
    const f = await owner.api(`/api/projects/${imp.body.id}/file?path=refs.bib`);
    check('...and the empty file is empty, not missing', f?.content === '', JSON.stringify(f).slice(0, 120));
  }

  // The floor is one byte, not a free pass: an entry whose header claims 0 and
  // whose stream yields real content must still hit the cap rather than be
  // decompressed unbounded.
  const liar = zipOf([
    { name: 'main.tex', data: Buffer.from(DOC('hi')) },
    { name: 'liar.tex', data: Buffer.alloc(64 * 1024, 0x61), declared: 0 },
  ]);
  const bad = await upload(`A5 liar ${uniq}`, liar);
  check('a header lying about being empty is still refused', bad.status === 400, `got ${bad.status}`);
  check('...naming the zip rather than leaking a stack',
    /could not read zip/i.test(JSON.stringify(bad.body)), JSON.stringify(bad.body).slice(0, 200));
});

await group('#M1  the Overleaf paste parser', async () => {
  const { parseProjectList } = await import('./web/src/overleafParse.js');
  const A = 'a'.repeat(24), B = 'b'.repeat(24);

  const j = parseProjectList(JSON.stringify({ projects: [
    { _id: A, name: 'Thesis', accessLevel: 'owner' },
    { _id: B, name: 'Joint paper', accessLevel: 'readWrite' },
  ] }));
  check('parses /user/projects json', j.projects.length === 2, JSON.stringify(j));
  check('keeps names', j.projects[0].name === 'Thesis');
  check('keeps accessLevel', j.projects[1].accessLevel === 'readWrite');

  const arr = parseProjectList(JSON.stringify([{ id: A, name: 'Bare array' }]));
  check('parses a bare json array', arr.projects.length === 1 && arr.projects[0].name === 'Bare array', JSON.stringify(arr));

  const urls = parseProjectList(`https://www.overleaf.com/project/${A}\nhttps://www.overleaf.com/project/${B}/`);
  check('parses project urls', urls.projects.length === 2, JSON.stringify(urls));

  const tsv = parseProjectList(`${A}\tThesis\n${B}  Joint paper`);
  check('parses id/name lines', tsv.projects.length === 2 && tsv.projects[1].name === 'Joint paper', JSON.stringify(tsv));

  // the Firefox JSON viewer's tree copy is NOT valid json — the loose scan is
  // what rescues it
  const tree = parseProjectList(`projects:\n  0:\n    _id: "${A}"\n    name: "Thesis"\n`);
  check('falls back to a loose 24-hex scan', tree.projects.length === 1 && tree.projects[0].name === 'Thesis', JSON.stringify(tree));

  const dup = parseProjectList(`${A}\n${A}\n${B}`);
  check('dedupes by id', dup.projects.length === 2, JSON.stringify(dup));

  const login = parseProjectList('<!doctype html><html><body>Log in to Overleaf</body></html>');
  check('recognises the sign-in page', /sign-in page/i.test(login.notice ?? ''), JSON.stringify(login));
  check('and returns no projects', login.projects.length === 0);

  const share = parseProjectList('https://www.overleaf.com/1234567890bcdfghjk');
  check('recognises a link-sharing url', /link-sharing/i.test(share.skipped[0]?.reason ?? ''), JSON.stringify(share));

  const junk = parseProjectList('hello\nworld');
  check('reports unparseable lines', junk.skipped.length === 2 && junk.projects.length === 0, JSON.stringify(junk));

  const many = parseProjectList(Array.from({ length: 400 }, (_, i) =>
    '0123456789abcdef0123'.slice(0, 20) + String(i).padStart(4, '0')).join('\n'));
  check('caps the list at 300', many.projects.length === 300, String(many.projects.length));
  check('and says it truncated', /300/.test(many.notice ?? ''), JSON.stringify(many.notice));

  // Verify the loose scan bounds names to prevent cross-contamination
  const paired = parseProjectList(`_id: "${A}"\nname: "Project Alpha"\n_id: "${B}"\nname: "Project Beta"`);
  check('adjacent tree-copy ids keep their own names',
    paired.projects[0].name === 'Project Alpha' && paired.projects[1].name === 'Project Beta',
    JSON.stringify(paired.projects.map(p => p.name)));

  // An id with no quoted name should get the placeholder, not borrow the next id's name
  const noname = parseProjectList(`_id: "${A}"\n_id: "${B}"\nname: "Project Beta"`);
  check('an id with no quoted name gets the placeholder, not a neighbour name',
    noname.projects[0].name.startsWith('Overleaf') && noname.projects[1].name === 'Project Beta',
    JSON.stringify(noname.projects.map(p => p.name)));

  // The first real user of this feature copied the Overleaf DASHBOARD
  // (overleaf.com/project — the rendered table of names/owners/dates) instead
  // of the JSON list at /user/projects, because the old step-1 copy called
  // the JSON "a plain list". That table has zero project ids, so it used to
  // fall all the way through to "0 projects found" with no explanation. This
  // paste has the shape of a real one (synthetic names, owners and dates),
  // which must now be recognised and named rather than silently failing.
  const dashboard = parseProjectList(
    '                Actions\n' +
    '    project_alpha_3     You    13 days ago by You    \n' +
    '    project_beta_revision_replication_check     jane.doe     19 days ago by jane.doe     \n' +
    '    project_gamma     You    20 days ago by john.roe     \n' +
    '    ProjectDelta     john.roe     3 months ago by jane.doe@example.org    \n' +
    '    MANUSCRIPT-D-00-00000_afterChanges     You    11 years ago\n');
  check('recognises the Overleaf dashboard listing (not the JSON project list)',
    /dashboard/i.test(dashboard.notice ?? ''), JSON.stringify(dashboard));
  check('...and points at /user/projects as the fix',
    /user\/projects/.test(dashboard.notice ?? ''), JSON.stringify(dashboard.notice));
  check('...and returns no projects', dashboard.projects.length === 0, JSON.stringify(dashboard));

  // A real id anywhere in the paste must veto the dashboard branch outright —
  // even if the surrounding text also mentions dates and an "Actions" header —
  // since a paste containing an id is never the no-id dashboard mistake.
  const notDashboard = parseProjectList(`Actions\n${A}  My paper  updated 3 days ago\nsome other row  a year ago\n`);
  check('a genuine id present is never swallowed by the dashboard check',
    notDashboard.projects.length === 1 && notDashboard.projects[0].id === A,
    JSON.stringify(notDashboard));

  // A short unparseable paste must keep its existing per-line skip behavior,
  // not get reclassified as the dashboard just because it's short.
  check('a short unparseable paste is unaffected by the dashboard check',
    junk.skipped.length === 2 && junk.notice === null, JSON.stringify(junk));
});

await group('#M2  overleaf url construction and hints', async () => {
  const m = await import('./server/src/overleaf.js');
  const A = 'a'.repeat(24);
  check('builds a clone url', m.overleafGitUrl(A) === `${m.overleafGitBase()}/${A}`, m.overleafGitUrl(A));
  for (const bad of ['a'.repeat(23), 'a'.repeat(25), 'A'.repeat(24), '../etc/passwd', `${A}/../x`, '']) {
    let threw = false;
    try { m.overleafGitUrl(bad); } catch { threw = true; }
    check(`refuses ${JSON.stringify(bad)}`, threw);
  }
  check('rate limit is flagged', m.overleafHint('remote: Rate limit exceeded')?.rateLimited === true,
    JSON.stringify(m.overleafHint('remote: Rate limit exceeded')));
  check('the hyphen spelling is flagged too', m.overleafHint('ERR Rate-limit exceeded')?.rateLimited === true);
  const authMsg = m.overleafHint('no git access')?.message ?? '';
  check('auth failure names the three fused causes: project id, token, premium',
    /project id/.test(authMsg) && /token/.test(authMsg) && /premium/i.test(authMsg),
    JSON.stringify(m.overleafHint('no git access')));
  check('auth failure expresses premium as OR between user and owner',
    /you|owner/.test(authMsg) && /or/.test(authMsg),
    authMsg);
  const dotgitMsg = m.overleafHint('projectHasDotGit');
  check('projectHasDotGit is detected', dotgitMsg?.rateLimited === false, JSON.stringify(dotgitMsg));
  check('the .git hint names the directory', /\.git/.test(dotgitMsg?.message ?? ''), dotgitMsg?.message);
  check('an unrelated error gets no hint', m.overleafHint('could not resolve host') === null);
});

await group('#M2b  importGit threads raw stderr to overleafHint (Must-Fix 1)', async () => {
  // Before this fix, /api/import/overleaf fed overleafHint() importGit's
  // COOKED one-liner (`project.error`) — one of two fixed strings, or git's
  // stderr reduced to its LAST LINE via `.split('\n').pop()`. A rate limit or
  // a projectHasDotGit marker lives on a `remote:` line that .pop() throws
  // away, and NEITHER fixed string ever matches overleafHint's patterns — so
  // `hint` was always null, and the 429 backoff (the design's only defence
  // against Overleaf's per-IP limiter) never actually engaged. There is no
  // way to provoke Overleaf's real rate limiter from CI. What IS reachable,
  // deterministically, is a real clone failure whose classification this
  // exact machinery has to get right — using the same live github.com access
  // #M4/#V14 already rely on.
  //
  // GitHub's own response for a nonexistent repo is not perfectly stable
  // across networks — it sometimes answers "remote: Repository not found."
  // outright, and sometimes challenges for auth first ("could not read
  // Username ... terminal prompts disabled") before it would ever say so.
  // Both phrasings match overleafHint's patterns ("repository not found" /
  // "could not read username"), so the hint check below is robust to either;
  // but the auth-challenge phrasing does NOT echo the requested path back,
  // so redaction is proven separately, below, against a LOCAL file:// clone
  // failure instead — offline, and so not subject to a third party's
  // response varying by network.
  const { importGit } = await import('./server/src/importer.js');
  const { overleafHint } = await import('./server/src/overleaf.js');
  const url = 'https://github.com/texfleet-does-not-exist/nope.git';
  const result = await importGit('wiring-probe', url, 'user:test');
  check('the clone failed, as expected', !!result.error, JSON.stringify(result).slice(0, 200));
  check('importGit now threads a stderr field through',
    typeof result.stderr === 'string' && result.stderr.length > 0, JSON.stringify(result).slice(0, 300));
  check('THE BUG: overleafHint got nothing useful from the old cooked error message',
    overleafHint(result.error) === null, JSON.stringify({ error: result.error, hint: overleafHint(result.error) }));
  check('THE FIX: overleafHint gets a real classification from the raw (redacted) stderr',
    overleafHint(result.stderr) !== null, JSON.stringify({ stderr: result.stderr, hint: overleafHint(result.stderr) }));

  // Redaction (Fix 7b), proven offline: a local file:// clone of a path that
  // does not exist deterministically echoes that path back verbatim (unlike
  // a live third party, this never varies), so a token-shaped path component
  // reliably lands in git's stderr and lets this prove redactSecrets is
  // actually applied to `.stderr`, not just to the cooked `.error` string.
  // importGit is called here directly, in the SUITE's own process, not
  // through the live HTTP route — so it reads TEXFLEET_ALLOW_FILE_IMPORT
  // from THIS process's env, not the server's (which scripts/e2e-regressions.sh
  // sets only for the server). Without this, gitUrlRefusal refuses the
  // file:// URL outright and the clone never even runs.
  const prevAllowFile = process.env.TEXFLEET_ALLOW_FILE_IMPORT;
  process.env.TEXFLEET_ALLOW_FILE_IMPORT = '1';
  const secretShapedPath = join(tmpdir(), 'tf-m2b-glpat-abcdefghij1234567890');
  const localResult = await importGit('wiring-probe-redact', `file://${secretShapedPath}`, 'user:test');
  if (prevAllowFile === undefined) delete process.env.TEXFLEET_ALLOW_FILE_IMPORT;
  else process.env.TEXFLEET_ALLOW_FILE_IMPORT = prevAllowFile;
  check('the local clone failed too, as expected', !!localResult.error, JSON.stringify(localResult).slice(0, 200));
  check('...and its stderr is redacted: the token-shaped path git echoed back does not survive verbatim',
    typeof localResult.stderr === 'string'
      && !localResult.stderr.includes('glpat-abcdefghij1234567890') && localResult.stderr.includes('glpat-…'),
    localResult.stderr);

  // Live-route confirmation, to the extent the file://-backed test harness
  // allows: TF_OVERLEAF_REPOS makes /api/import/overleaf clone from local
  // bare repos, whose failure text ("does not appear to be a git repository")
  // never matches any of overleafHint's Overleaf-specific patterns — so a
  // null `hint` from THAT route in THIS suite is the local git fixture
  // talking, not the bug. Stated plainly rather than asserted around: the two
  // checks above are what actually prove the wiring; this just confirms the
  // field reaches the HTTP boundary at all.
  const repos = process.env.TF_OVERLEAF_REPOS;
  if (!repos) { skip('#M2b live-route hint field', 'TF_OVERLEAF_REPOS is unset — run via scripts/e2e-regressions.sh'); return; }
  const mig2 = await newUser('m2b-hint-probe');
  const missHint = await mig2.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: 'e'.repeat(24), token: 'olp_pretend000000' } });
  check('the live route response carries a hint key at all (present, even if null against this local fixture)',
    !!missHint.json && 'hint' in missHint.json, JSON.stringify(missHint.json));
});

await group('#M3  projects carry an import provenance column', async () => {
  const p = await mkProject('M3 provenance');
  const got = await owner.api(`/api/projects/${p.id}`);
  check('imported_from exists and is null for a hand-made project',
    Object.prototype.hasOwnProperty.call(got, 'imported_from') && !got.imported_from, JSON.stringify(got));
});

await group('#M4  imports report what they skipped, and roll back on failure', async () => {
  const AdmZip = (await import('./server/node_modules/adm-zip/adm-zip.js')).default;
  const z = new AdmZip();
  z.addFile('main.tex', Buffer.from(DOC('kept')));
  // random bytes, NOT Buffer.alloc: a run of identical bytes trips the
  // compression-ratio guard from Task 3 and would refuse the whole archive,
  // when what this test needs is one oversize file among good ones
  z.addFile('fig.png', randomBytes(11 * 1024 * 1024));        // over MAX_FILE (10 MB)
  z.addFile('paper.aux', Buffer.from('build artifact'));      // a build artifact
  z.addFile('.texfleet/paper.tex', Buffer.from('generated'));  // a reserved component
  z.addFile('.latexmkrc', Buffer.from('# perl'));              // reserved: latexmk reads it as Perl
  const fd = new FormData();
  fd.append('name', `M4 partial ${uniq}`);
  fd.append('file', new Blob([z.toBuffer()]), 'partial.zip');
  const r = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: owner.cookie }, body: fd });
  const p = await r.json();
  check('the import succeeded', r.status === 200, `got ${r.status} ${JSON.stringify(p).slice(0, 200)}`);
  check('it reports the file it kept', p.imported_files === 1, JSON.stringify(p).slice(0, 300));
  check('it reports what it skipped', Array.isArray(p.skipped_files) && p.skipped_files.length >= 1,
    JSON.stringify(p.skipped_files));
  check('and names the oversize file', p.skipped_files.some((s) => s.path === 'fig.png'),
    JSON.stringify(p.skipped_files));

  // importZip screens build artifacts and reserved names out of `usable`
  // before a byte is decompressed — which it must, or one high-ratio
  // `.texfleet/…` entry could condemn the whole archive — but it did that
  // BEFORE createProjectFromEntries built `skipped`, so those entries vanished
  // from the report entirely. The git lane, applying the same predicate inside
  // its own walk, reported them. Spec §4 promises the report covers everything
  // that did not make it, so the two lanes have to agree.
  const zipReason = (path) => p.skipped_files.find((s) => s.path === path)?.reason;
  check('the zip lane reports the build artifact it dropped',
    zipReason('paper.aux') === 'build artifact or reserved name', JSON.stringify(p.skipped_files));
  check('and the reserved .texfleet entry, rather than dropping it silently',
    zipReason('.texfleet/paper.tex') === 'build artifact or reserved name', JSON.stringify(p.skipped_files));
  check('and a .latexmkrc, which latexmk would read as Perl',
    zipReason('.latexmkrc') === 'build artifact or reserved name', JSON.stringify(p.skipped_files));
  check('none of them actually landed in the project',
    !(await owner.api(`/api/projects/${p.id}/files`)).some((f) => /paper\.aux|texfleet|latexmkrc/.test(f.path)),
    JSON.stringify(await owner.api(`/api/projects/${p.id}/files`)));

  // The migration route is a GIT import, not a zip — importGit's own walk has
  // to report a size-skipped file too, or a user migrating off Overleaf on
  // the strength of a clean "done — N files" would never learn their figure
  // did not come across. file:// is already open for this suite.
  let gitSkipBare, gitSkipWork;
  try {
    gitSkipBare = mkdtempSync(join(tmpdir(), 'tf-m4-bare-'));
    gitSkipWork = mkdtempSync(join(tmpdir(), 'tf-m4-work-'));
    execSync(`git init -q --bare -b main ${gitSkipBare}`);
    execSync(`git init -q -b main ${gitSkipWork}`);
    writeFileSync(join(gitSkipWork, 'main.tex'), DOC('git kept'));
    writeFileSync(join(gitSkipWork, 'fig.png'), randomBytes(11 * 1024 * 1024));
    writeFileSync(join(gitSkipWork, 'paper.aux'), 'build artifact');
    writeFileSync(join(gitSkipWork, '.latexmkrc'), '# perl');
    execSync(`git -C ${gitSkipWork} add -A && git -C ${gitSkipWork} -c user.name=m4 -c user.email=m4@x commit -qm seed && git -C ${gitSkipWork} push -q ${gitSkipBare} main`);

    const gitImport = await owner.api('/api/import/git', {
      method: 'POST', body: { url: `file://${gitSkipBare}`, name: `M4 git-skip ${uniq}` },
    });
    check('the git import succeeded', !gitImport.error, JSON.stringify(gitImport).slice(0, 200));
    check('it reports the file it kept over git', gitImport.imported_files === 1, JSON.stringify(gitImport).slice(0, 300));
    check('and names the oversize file over git too',
      Array.isArray(gitImport.skipped_files) && gitImport.skipped_files.some((s) => s.path === 'fig.png'),
      JSON.stringify(gitImport.skipped_files));
    // The lanes must agree: the same tree, imported either way, reports the
    // same refusals with the same reason.
    const gitReason = (path) => gitImport.skipped_files?.find((s) => s.path === path)?.reason;
    check('the git lane reports the same build artifact, with the same reason as the zip lane',
      gitReason('paper.aux') === zipReason('paper.aux'), JSON.stringify(gitImport.skipped_files));
    check('and the same .latexmkrc, with the same reason',
      gitReason('.latexmkrc') === zipReason('.latexmkrc'), JSON.stringify(gitImport.skipped_files));
  } finally {
    if (gitSkipBare) rmSync(gitSkipBare, { recursive: true, force: true });
    if (gitSkipWork) rmSync(gitSkipWork, { recursive: true, force: true });
  }

  // ALSO-FIX 1: the git walk used to buffer EVERY file it saw into `entries`
  // with no running budget, bounded only by MAX_CLONE_BYTES (200 MB) even
  // though the write path 30 lines below enforces the real 30 MB budget
  // anyway — so a legitimate 36 MB repo (four files, each comfortably under
  // the 10 MB per-file cap, so none of them hits THAT skip reason) sat
  // FULLY buffered in memory before three-quarters of it was thrown away at
  // write time. This proves the walk itself now stops reading once the
  // budget is spent, mirroring importZip's `remaining` counter.
  let budgetBare, budgetWork;
  try {
    budgetBare = mkdtempSync(join(tmpdir(), 'tf-m4b-bare-'));
    budgetWork = mkdtempSync(join(tmpdir(), 'tf-m4b-work-'));
    execSync(`git init -q --bare -b main ${budgetBare}`);
    execSync(`git init -q -b main ${budgetWork}`);
    writeFileSync(join(budgetWork, 'main.tex'), DOC('git budget'));
    // zero-filled, not random: this is about the 30MB TOTAL budget, not the
    // per-file cap (each of these four is well under MAX_FILE at 10MB), and
    // there is no compression-ratio guard on the git path to trip.
    for (const n of ['a', 'b', 'c', 'd']) {
      writeFileSync(join(budgetWork, `big-${n}.bin`), Buffer.alloc(9 * 1024 * 1024)); // 9 MB each; 4x = 36 MB > 30 MB total budget
    }
    execSync(`git -C ${budgetWork} add -A && git -C ${budgetWork} -c user.name=m4b -c user.email=m4b@x commit -qm seed && git -C ${budgetWork} push -q ${budgetBare} main`);

    const budgetImport = await owner.api('/api/import/git', {
      method: 'POST', body: { url: `file://${budgetBare}`, name: `M4 git-budget ${uniq}` },
    });
    check('the git import succeeded despite exceeding the total budget', !budgetImport.error, JSON.stringify(budgetImport).slice(0, 200));
    check('it kept some of the big files but not all four (36MB does not fit in a 30MB budget)',
      budgetImport.imported_files >= 1 && budgetImport.imported_files < 5, String(budgetImport.imported_files));
    check('and reports the budget truncation via skipped_files, not silently',
      Array.isArray(budgetImport.skipped_files) && budgetImport.skipped_files.some((s) => /import budget/i.test(s.reason)),
      JSON.stringify(budgetImport.skipped_files));
  } finally {
    if (budgetBare) rmSync(budgetBare, { recursive: true, force: true });
    if (budgetWork) rmSync(budgetWork, { recursive: true, force: true });
  }

  // gitUrlRefusal/gitHostRefusal/a failed clone all return BEFORE the project
  // INSERT (which happens inside createProjectFromEntries, only after a
  // successful clone) — so this proves a refused-or-failed clone creates no
  // project, not that rollbackProject ran. That is still true and worth
  // asserting; it is just not rollback coverage.
  const before = (await owner.api('/api/projects')).length;
  const bad = await owner.call('/api/import/git', {
    method: 'POST', body: { url: 'https://github.com/texfleet-does-not-exist/nope.git', name: 'rollback' },
  });
  check('a failed clone is refused', bad.status === 400, `got ${bad.status}`);
  const after = (await owner.api('/api/projects')).length;
  check('a refused or failed clone creates no project', after === before, `${before} -> ${after}`);
  skip('rollbackProject on a post-INSERT throw', 'unreachable from any public entry point (writes are caught per-entry, takeSnapshot is per-file fault-tolerant) — covered by code review, not by test');
});

await group('#M5  git_remote has exactly one writer', async () => {
  const { setGitRemote } = await import('./server/src/gitremote.js');
  check('the module exports setGitRemote', typeof setGitRemote === 'function');

  const p = await mkProject('M5 remote');
  const bad = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: 'ftp://x/y.git' } });
  check('PATCH still refuses a bad scheme', bad.status === 400, `got ${bad.status}`);

  const ok = await owner.call(`/api/projects/${p.id}`, {
    method: 'PATCH', body: { git_remote: 'https://github.com/octocat/Hello-World.git' } });
  check('PATCH still accepts a good remote', ok.status === 200, `got ${ok.status}`);

  const log = await owner.api(`/api/projects/${p.id}/audit`);
  check('and still audits it', log.some((r) => r.action === 'set_git_remote'), JSON.stringify(log.slice(0, 3)));

  // Fix 7a: the credential-clear branch is the most security-relevant part
  // of this extracted function, and no prior #M5 check ever gave it a
  // credential to clear. Two PATCHes across different origins exercises it.
  const CRED_SECRET = `github_pat_${uniq}_M5SECRET`;
  await owner.api(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'token', secret: CRED_SECRET } });
  check('a credential is set to start', (await owner.api(`/api/projects/${p.id}/git/credential`)).credential !== null);

  // same origin, different repo: the credential is issued for the HOST, so
  // it must survive a repoint that stays on github.com
  const sameOrigin = await owner.call(`/api/projects/${p.id}`, {
    method: 'PATCH', body: { git_remote: 'https://github.com/octocat/Spoon-Knife.git' } });
  check('same-origin repoint succeeds', sameOrigin.status === 200, `got ${sameOrigin.status}`);
  check('...and does NOT report a credential clear', !sameOrigin.json?.credential_cleared, JSON.stringify(sameOrigin.json));
  check('...the credential is still there', (await owner.api(`/api/projects/${p.id}/git/credential`)).credential !== null);

  // different origin: a credential issued for github.com must not be
  // silently offered to gitlab.com as HTTP Basic auth
  const otherOrigin = await owner.call(`/api/projects/${p.id}`, {
    method: 'PATCH', body: { git_remote: 'https://gitlab.com/octocat/Hello-World.git' } });
  check('cross-origin repoint succeeds', otherOrigin.status === 200, `got ${otherOrigin.status}`);
  check('...and reports the credential clear', otherOrigin.json?.credential_cleared === true, JSON.stringify(otherOrigin.json));
  check('...with an explanatory note naming the old origin', /github\.com/.test(otherOrigin.json?.note ?? ''), String(otherOrigin.json?.note));
  const clearedCred = await owner.api(`/api/projects/${p.id}/git/credential`);
  check('...and the credential is actually gone', clearedCred.credential === null, JSON.stringify(clearedCred));
  const log2 = await owner.api(`/api/projects/${p.id}/audit`);
  check('...and the audit trail records why',
    log2.some((r) => r.action === 'set_git_remote' && /credential cleared: origin changed/i.test(r.detail ?? '')),
    JSON.stringify(log2.slice(0, 5)));

  // Fix 7b, applied here too (gitremote.js's own audit row): belt and braces
  // — gitUrlRefusal already refuses embedded userinfo, but the audited text
  // must never carry a secret verbatim regardless.
  check('the audited remote text carries no secret verbatim', !JSON.stringify(log2).includes(CRED_SECRET), JSON.stringify(log2).slice(0, 5));
});

await group('#M6  imports share one per-user budget', async () => {
  // The isolated importQuota unit test confirms the function works.
  // This test confirms the routes call it: drive cheap-failing requests at the route
  // until we hit the quota and get a 429.
  const { importQuota } = await import('./server/src/importquota.js');
  check('the module exports importQuota', typeof importQuota === 'function');

  // Live-route test: create a dedicated user so it spends its own budget.
  const budgetUser = await newUser('budget-tester');
  const quota = Number(process.env.TF_IMPORT_QUOTA ?? 60);

  // Drive cheap-failing requests (no url: they 400 fast but consume budget because
  // the check runs first). Continue until we hit the quota and get 429.
  let allowed = 0, denied = null;
  for (let i = 0; i < quota + 5; i++) {
    const r = await budgetUser.call('/api/import/git', {
      method: 'POST',
      body: { /* no url */ }
    });
    if (r.status === 429) {
      denied = r.json;
      break;
    } else if (r.status === 400) {
      // Budget check passed, but request failed due to missing url
      allowed++;
    }
  }

  check('the route enforces the quota', denied !== null && denied?.error, `got status and body after ${allowed} allowed`);
  check('a 429 includes numeric retry_after', typeof denied?.retry_after === 'number' && denied.retry_after > 0,
    JSON.stringify(denied));
  check('a different principal has its own budget', importQuota(`other:${uniq}`).ok === true);
});

await group('#M-CLONE  git clone concurrency is bounded to one at a time (Must-Fix 2, spec §5.6)', async () => {
  // Real git clones are two live HTTP requests from THIS separate process
  // racing the SERVER's OWN process — proving they never overlap would mean
  // timing two live network calls against internal state this process
  // cannot see, which is exactly the kind of test that is green today and
  // flaky under load tomorrow. Test the exported primitive directly instead:
  // importer.js imported HERE is a fresh module instance (same process-
  // boundary caveat #M6 already notes for its "isolated importQuota" check —
  // a separate instance from whatever the running server loaded), driven
  // with synthetic, self-timed async work. That proves the mutual-exclusion
  // guarantee deterministically, rather than by racing a clock against a
  // live git process and the network.
  const { withCloneSlot } = await import('./server/src/importer.js');
  check('the module exports withCloneSlot', typeof withCloneSlot === 'function');

  let active = 0, maxActive = 0;
  const order = [];
  const job = (label, ms) => withCloneSlot(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${label}`);
    await new Promise((res) => setTimeout(res, ms));
    order.push(`end:${label}`);
    active--;
    return label;
  });

  // Submitted together, with the FIRST job the slowest — if the semaphore
  // were a no-op, b and c would interleave with a instead of queuing behind it.
  const results = await Promise.all([job('a', 30), job('b', 5), job('c', 15)]);
  check('all three jobs complete, in submission order', JSON.stringify(results) === JSON.stringify(['a', 'b', 'c']), JSON.stringify(results));
  check('never more than one clone slot is held at a time', maxActive === 1, `saw ${maxActive} concurrent`);
  check('jobs run strictly one at a time, FIFO by submission (not by which finishes first)',
    order.join(',') === 'start:a,end:a,start:b,end:b,start:c,end:c', order.join(','));

  // A failed clone must not wedge the queue for whoever is behind it in line.
  const afterFailure = [];
  const willThrow = withCloneSlot(async () => { throw new Error('simulated clone failure'); });
  const behindIt = withCloneSlot(async () => { afterFailure.push('ran'); return 'ok'; });
  let threw = false;
  await willThrow.catch(() => { threw = true; });
  const behindResult = await behindIt;
  check('a failed clone throws through withCloneSlot rather than being swallowed', threw);
  check('...and does not wedge the queue for the next caller', behindResult === 'ok' && afterFailure.length === 1);

  // WIRING, not just the primitive: everything above proves withCloneSlot's
  // own guarantee, but not that importGit actually calls it — deleting the
  // one wrapping call at importGit's real clone spawn would leave every
  // check above green. Hold the slot with a synthetic job, then call
  // importGit for real (a LOCAL, near-instant failing clone, so the result
  // is not left to a race against network latency) and check, at the exact
  // moment importGit's own promise settles, whether the held slot had
  // already been released. If wiring is correct, importGit's real clone
  // cannot even START until the held job's queue slot frees up, so it is
  // released by construction (causality, not timing) by the time importGit
  // settles. If the wrapping call were deleted, importGit's near-instant
  // local clone would race ahead of the 150ms held job and settle first.
  const { importGit } = await import('./server/src/importer.js');
  const prevAllowFile = process.env.TEXFLEET_ALLOW_FILE_IMPORT;
  process.env.TEXFLEET_ALLOW_FILE_IMPORT = '1'; // importGit runs in-process here — see #M2b's redaction check for why
  let holderReleased = false;
  const holder = withCloneSlot(() => new Promise((res) => setTimeout(() => { holderReleased = true; res('held'); }, 150)));
  const wiringProbePath = join(tmpdir(), 'tf-mclone-wiring-probe-does-not-exist');
  let importSettledWhileHolderStillHeld = null;
  const importPromise = importGit('wiring-check', `file://${wiringProbePath}`, 'user:test')
    .then((r) => { importSettledWhileHolderStillHeld = !holderReleased; return r; });
  const [, wiringResult] = await Promise.all([holder, importPromise]);
  if (prevAllowFile === undefined) delete process.env.TEXFLEET_ALLOW_FILE_IMPORT;
  else process.env.TEXFLEET_ALLOW_FILE_IMPORT = prevAllowFile;
  check('the probed local clone did fail, as the fixture intends', !!wiringResult.error, JSON.stringify(wiringResult).slice(0, 200));
  check('importGit is actually wired through withCloneSlot: it did not settle before the held slot released',
    importSettledWhileHolderStillHeld === false, `settled-while-still-held=${importSettledWhileHolderStillHeld}`);
});

await group('#M7  migrating one Overleaf project', async () => {
  const repos = process.env.TF_OVERLEAF_REPOS;
  const A = 'a1b2c3d4e5f60718293a4b5c';
  const mig = await newUser('migrator');

  // id validation needs no repository at all
  for (const bad of ['nope', 'a'.repeat(23), 'a'.repeat(25), 'A'.repeat(24), '../etc/passwd', '%2f..%2f']) {
    const r = await mig.call('/api/import/overleaf', { method: 'POST', body: { overleaf_id: bad, token: 'olp_x' } });
    check(`refuses id ${JSON.stringify(bad)}`, r.status === 400, `got ${r.status}`);
    // Fix 7c: "no project was created" passes even for a 404'd route; pin the
    // message too, so a regression that quietly routes these through the
    // link-sharing branch (or any other message) is caught here.
    check(`  ...with the generic message, not the link-sharing one`,
      /24 hexadecimal/i.test(r.json?.error ?? '') && !/link-sharing/i.test(r.json?.error ?? ''), JSON.stringify(r.json));
  }
  const share = await mig.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: '1234567890bcdfghjk', token: 'olp_x' } });
  check('a link-sharing id gets its own explanation',
    share.status === 400 && /link-sharing/i.test(JSON.stringify(share.json)), JSON.stringify(share.json));
  check('no project was created by any refusal', (await mig.api('/api/projects')).length === 0);

  // Fix 1 regression: a NUL byte in the token must be refused before it can
  // reach child_process.spawn via TF_GIT_TOKEN — an env value containing a
  // NUL byte crashes spawn synchronously with the raw value quoted in the
  // TypeError's message, which is not something redactSecrets ever sees
  // because it is thrown, not returned. Needs no repository: the well-formed
  // id here is never actually cloned, since this is refused before the URL
  // is even built.
  const nulToken = await mig.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: 'a1b2c3d4e5f60718293a4b5c', token: 'olp_bad\x00x' } });
  check('a token with a NUL byte is refused before it can reach spawn', nulToken.status === 400, `got ${nulToken.status}`);
  check('...and no project was created by it either', (await mig.api('/api/projects')).length === 0);

  if (!repos) { skip('#M7 clone path', 'TF_OVERLEAF_REPOS is unset — run via scripts/e2e-regressions.sh'); return; }

  // Fix 5: this route's own quota gate is otherwise untested — #M6 only
  // drives /api/import/git, so deleting importQuota from this route would
  // leave the suite green despite CLAUDE.md's promise of one shared budget
  // across all three import routes.
  //
  // ALSO-FIX 2 changed WHERE the charge sits: it now runs after the
  // idempotency check, inside the lock, so a request with a MALFORMED id
  // (which fails validation before ever reaching the lock) no longer reaches
  // the charge at all — unlike before this fix, when the quota check ran
  // first and a bad id like 'nope' still spent a slot on its way to a fast
  // 400. Use a well-formed, never-migrated id instead: it clears validation
  // and the idempotency SELECT (this exact id is never actually created,
  // since omitting the token means importGit never runs), so every iteration
  // still reaches the charge and then fails cheaply on "token required" —
  // never spawning git.
  const olBudget = await newUser('ol-budget-tester');
  const olQuota = Number(process.env.TF_IMPORT_QUOTA ?? 60);
  const olProbeId = 'deadbeefdeadbeefdeadbeef';
  let olAllowed = 0, olDenied = null;
  for (let i = 0; i < olQuota + 5; i++) {
    const r = await olBudget.call('/api/import/overleaf', { method: 'POST', body: { overleaf_id: olProbeId } });
    if (r.status === 429) { olDenied = r.json; break; }
    else if (r.status === 400) olAllowed++;
  }
  check('the overleaf route enforces the same shared quota', olDenied !== null && olDenied?.error,
    `got status and body after ${olAllowed} allowed`);
  check('a 429 from this route includes numeric retry_after',
    typeof olDenied?.retry_after === 'number' && olDenied.retry_after > 0, JSON.stringify(olDenied));

  // Fix 5: a well-formed id with nothing behind it — the one path that
  // exercises importGit's real failure branch (overleafHint / redactSecrets
  // on the response), which no #M7 check had ever reached.
  const ghost = 'f'.repeat(24);
  const missing = await mig.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: ghost, token: 'olp_pretend000000' } });
  check('a well-formed id with no repository behind it is refused', missing.status === 400, `got ${missing.status}`);
  check('...and the token used does not leak into the error body',
    !JSON.stringify(missing.json).includes('olp_pretend000000'), JSON.stringify(missing.json).slice(0, 300));

  // build a bare repo named as a 24-hex Overleaf id. rmSync first: the suite's
  // own header promises it can be run repeatedly against a dirty data dir,
  // and a fixed repo path with no cleanup hits a non-fast-forward push (and
  // throws) on the second run.
  rmSync(join(repos, A), { recursive: true, force: true });
  const work = mkdtempSync(join(tmpdir(), 'tf-ol-'));
  execSync(`git init -q --bare ${join(repos, A)}`);
  execSync(`git init -q ${work}`);
  writeFileSync(join(work, 'main.tex'), DOC('migrated from overleaf'));
  writeFileSync(join(work, 'refs.bib'), '@article{x, title={T}}\n');
  execSync(`git -C ${work} add . && git -C ${work} -c user.email=t@e -c user.name=T commit -qm init`);
  execSync(`git -C ${work} push -q ${join(repos, A)} HEAD:master`);
  // A bare repo's HEAD follows init.defaultBranch at creation time. Where
  // that is "main" (the modern default), the push above creates "master" but
  // HEAD still dangles at a nonexistent "main", and the clone below fails
  // with "remote HEAD refers to nonexistent ref" — indistinguishable from a
  // route bug. Pin HEAD explicitly so this fixture doesn't depend on the
  // machine's git config.
  execSync(`git -C ${join(repos, A)} symbolic-ref HEAD refs/heads/master`);

  const r = await mig.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: A, name: 'Migrated paper', token: 'olp_pretend000000' } });
  check('the migration succeeded', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  const p = r.json;
  check('files came across', p.imported_files === 2, JSON.stringify(p).slice(0, 300));
  check('provenance is recorded', p.imported_from === `overleaf:${A}`, String(p.imported_from));
  // Fix 7a: endsWith(A) is also satisfied by a real git.overleaf.com URL, so
  // this would stay green even if TEXFLEET_OVERLEAF_GIT_BASE were never wired
  // up and the call quietly reached the real internet with a fake token.
  // Assert the exact file:// path the test base constructs.
  check('the remote is set to the exact test-base URL', p.git_remote === `file://${join(repos, A)}`, String(p.git_remote));
  check('proposals-by-default is on for imported content', p.proposals_default === 1 || p.proposals_default === true,
    String(p.proposals_default));
  check('the response says the remote is unauthenticated', /no credential|token again/i.test(p.note ?? ''), String(p.note));

  // the promise that CI cannot check against real Overleaf: no stored token
  const cred = await mig.api(`/api/projects/${p.id}/git/credential`);
  check('NO credential was stored', cred.credential === null, JSON.stringify(cred));
  const log = await mig.api(`/api/projects/${p.id}/audit`);
  check('and none was ever set', !log.some((x) => x.action === 'set_git_credential'), JSON.stringify(log.slice(0, 5)));
  // Fix 8: importer.js already redactSecrets()s the audit row it writes for
  // import_project, which masks this exact olp_ shape — so scanning the audit
  // log for the token is neutralised by the very code it's meant to catch a
  // regression in. Scan surfaces that are NOT redacted instead: the returned
  // project JSON, and the recorded remote (which must carry no credential —
  // Overleaf tokens never belong in a URL's userinfo).
  check('the import itself was audited', log.some((x) => x.action === 'import_project'), JSON.stringify(log.slice(0, 5)));
  check('and the token appears nowhere in the returned project JSON', !JSON.stringify(p).includes('olp_pretend000000'));
  check('and the recorded remote carries no credential', !(p.git_remote ?? '').includes('@'), String(p.git_remote));

  // idempotency
  const again = await mig.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: A, name: 'Migrated paper', token: 'olp_pretend000000' } });
  check('a second migration is skipped, not duplicated', again.json?.skipped === true, JSON.stringify(again.json).slice(0, 200));
  check('and points at the same project', again.json?.project?.id === p.id);
  check('and it is labelled as not refreshed', /not refreshed/i.test(again.json?.reason ?? ''), String(again.json?.reason));
  check('exactly one project exists', (await mig.api('/api/projects')).length === 1);

  // ALSO-FIX 2: a re-press on an already-migrated project must not spend a
  // quota slot — docs/overleaf.md explicitly tells users to press Migrate
  // again, and on a 30-project account two re-presses used to exhaust the
  // whole 60/10min budget on requests that clone nothing. Drive more than the
  // quota's worth of re-migrations and confirm every single one is skipped
  // (idempotent), never 429'd.
  const reQuota = Number(process.env.TF_IMPORT_QUOTA ?? 60);
  let allSkipped = true;
  const lastFew = [];
  for (let i = 0; i < reQuota + 5; i++) {
    const re = await mig.call('/api/import/overleaf', { method: 'POST', body: { overleaf_id: A, token: 'olp_pretend000000' } });
    lastFew.push(re.status);
    if (lastFew.length > 5) lastFew.shift();
    if (!(re.status === 200 && re.json?.skipped === true)) { allSkipped = false; break; }
  }
  check(`re-migrating an already-migrated project never spends a quota slot (${reQuota + 5} re-presses, all skipped, none 429)`,
    allSkipped, JSON.stringify(lastFew));

  // another user migrating the same Overleaf id gets their own copy, not a peek
  const other = await newUser('migrator2');
  const theirs = await other.call('/api/import/overleaf', {
    method: 'POST', body: { overleaf_id: A, name: 'Theirs', token: 'olp_pretend000000' } });
  check('a different user is not told the project exists', theirs.json?.skipped !== true, JSON.stringify(theirs.json).slice(0, 200));
  // Fix 4: skipped !== true alone is green for a 400, a 429, a 500, an empty
  // body, or a route that has been fully reverted. Assert the other user
  // actually got their own successful, distinct, provenance-tagged copy.
  check('...they got a 200', theirs.status === 200, `got ${theirs.status} ${JSON.stringify(theirs.json).slice(0, 200)}`);
  check('...with a different project id', theirs.json?.id && theirs.json.id !== p.id, String(theirs.json?.id));
  check('...carrying its own provenance', theirs.json?.imported_from === `overleaf:${A}`, String(theirs.json?.imported_from));
  check('...and their project list has exactly one project', (await other.api('/api/projects')).length === 1);

  rmSync(work, { recursive: true, force: true });
});

await group('#M8  the project list has a stable order', async () => {
  // created_at is second-resolution, so a migration that creates several
  // projects inside one second ties them — and three matrix suites depend on
  // "projects[0] is the newest" staying put across reloads. What's checkable
  // here is not recency (nanoid ids are random, so which of two same-second
  // rows is "newest" is not recoverable) but that the order does not reshuffle
  // between reads, and that every created project still shows up.
  const u = await newUser('ordering');
  const made = [];
  for (let i = 0; i < 6; i++) {
    made.push(await u.api('/api/projects', { method: 'POST', body: { name: `order-${i}-${uniq}` } }));
  }
  const a = (await u.api('/api/projects')).map((p) => p.id);
  const b = (await u.api('/api/projects')).map((p) => p.id);
  check('two reads agree', JSON.stringify(a) === JSON.stringify(b), `${a} vs ${b}`);
  const madeIds = made.map((p) => p.id).sort();
  check('every created project is present', JSON.stringify([...a].sort()) === JSON.stringify(madeIds), `${a} vs ${madeIds}`);
});

await group("#M9  the migration run's per-row state machine (no DOM)", async () => {
  // Reviewer's finding: the run loop is the overlay's largest untested
  // surface, and it needs no browser — it is pure async/await over a fetch
  // call. Pulled out of OverleafMigrate.jsx into overleafRun.js precisely so
  // it can be driven here with a stubbed fetch and asserted on directly.
  const { runMigration, migrateOneProject, TERMINAL_STATUSES } = await import('./web/src/overleafRun.js');
  const noSleep = async () => {};
  const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Project ${i}` }));

  // The exact bug the browser review caught: a failed row stuck at CLONING
  // forever while the footer already said the run was done.
  {
    const patches = [];
    const fetchImpl = async () => ({ status: 400, ok: false, json: async () => ({ error: 'bad id' }) });
    const created = await runMigration(rowsOf(1), 'tok', {
      fetchImpl, sleep: noSleep, isCancelled: () => false,
      onRowUpdate: (i, patch) => patches.push({ i, ...patch }),
    });
    const last = patches.filter((p) => p.i === 0).pop();
    check('a 400 leaves the row failed, not cloning', last?.status === 'failed', JSON.stringify(patches));
    check('...and no project was reported created', created.length === 0);
  }

  // Every row must reach a terminal status by the time the run reports done
  // — across all three /api/import/overleaf response shapes, plus a network
  // throw, which is a fourth way a row can stop being "cloning".
  {
    const responses = [
      async () => ({ status: 200, ok: true, json: async () => ({ id: 'x0', imported_files: 3, skipped_files: [] }) }),
      async () => ({ status: 200, ok: true, json: async () => ({ skipped: true, reason: 'already in TexFleet', project: { id: 'x1' } }) }),
      async () => ({ status: 200, ok: true, json: async () => ({ id: 'x2', imported_files: 1, skipped_files: [], warning: 'remote not recorded' }) }),
      async () => ({ status: 400, ok: false, json: async () => ({ error: 'no repository' }) }),
      async () => { throw new Error('network down'); },
    ];
    const patches = [];
    const fetchImpl = async (url, opts) => {
      const body = JSON.parse(opts.body);
      return responses[Number(body.overleaf_id.slice(1))]();
    };
    const testRows = responses.map((_, i) => ({ id: `p${i}`, name: `Project ${i}` }));
    const created = await runMigration(testRows, 'tok', {
      fetchImpl, sleep: noSleep, isCancelled: () => false,
      onRowUpdate: (i, patch) => patches.push({ i, ...patch }),
    });
    const finalByRow = testRows.map((_, i) => patches.filter((p) => p.i === i).pop()?.status);
    check('every row reaches a terminal status by the time the run reports done',
      finalByRow.every((s) => TERMINAL_STATUSES.has(s)), JSON.stringify(finalByRow));
    check('...specifically done / skipped / warned / failed / failed',
      JSON.stringify(finalByRow) === JSON.stringify(['done', 'skipped', 'warned', 'failed', 'failed']),
      JSON.stringify(finalByRow));
    check('the skip response nests its project, and it survives into the row',
      patches.filter((p) => p.i === 1).pop()?.project?.id === 'x1', JSON.stringify(patches.filter((p) => p.i === 1)));
    check('created counts only done + warned, not skipped or failed',
      created.length === 2 && created.every((c) => ['x0', 'x2'].includes(c.id)), JSON.stringify(created));
  }

  // A 429 is retried, not treated as a terminal failure — and the backoff is
  // capped generously (600s) rather than tightly (120s): TexFleet's own
  // import quota window is ten minutes, so a tight cap would retry before it
  // closes and burn the attempt budget on another 429.
  {
    const sleeps = [];
    const stubSleep = async (secs) => { sleeps.push(secs); };
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) return { status: 429, ok: false, json: async () => ({ error: 'rate limited', retry_after: 6000 }) };
      return { status: 200, ok: true, json: async () => ({ id: 'y', imported_files: 1, skipped_files: [] }) };
    };
    const patches = [];
    await migrateOneProject({ id: 'q', name: 'Q' }, 'tok', {
      fetchImpl, sleep: stubSleep, isCancelled: () => false,
      onUpdate: (patch) => patches.push(patch),
    });
    check('a 429 is retried rather than treated as a terminal failure',
      patches.some((p) => p.status === 'waiting') && patches.some((p) => p.status === 'done'), JSON.stringify(patches));
    check('the backoff is capped at 600s, not the requested 6000 or a tight 120',
      sleeps[0] === 600, JSON.stringify(sleeps));
  }
});

await group('#M10  isFromOverleaf: provenance alone is not enough (Fix 5, corrected)', async () => {
  // Pulled out of App.jsx into overleafRun.js precisely so this — a plain
  // predicate over a project object — could be asserted on directly, the
  // same reasoning that already applies to runMigration/migrateOneProject
  // above. A prior version of this report claimed no automated coverage was
  // possible here because the suite is browser-free; that was wrong, since
  // the suite already imports overleafParse.js and overleafRun.js directly.
  const { isFromOverleaf } = await import('./web/src/overleafRun.js');
  const id = 'a1b2c3d4e5f60718293a4b5c';
  check('provenance plus a matching current remote: true',
    isFromOverleaf({ imported_from: `overleaf:${id}`, git_remote: `https://git.overleaf.com/${id}` }) === true);
  check('provenance, but the remote was repointed elsewhere: false',
    isFromOverleaf({ imported_from: `overleaf:${id}`, git_remote: 'https://github.com/octocat/Hello-World.git' }) === false);
  check('no provenance at all: false',
    isFromOverleaf({ imported_from: null, git_remote: `https://git.overleaf.com/${id}` }) === false);
});

await group('#M11  root-file auto-detection prefers the paper over its supplement', async () => {
  // Migrating 115 real Overleaf projects showed the old rule — prefer
  // main.tex, else shallowest path, else shortest name — picked the WRONG
  // root in 10 of them, because supplementary/superseded files tend to have
  // short names ("SI.tex" beats "paper.tex" purely on string length).
  // pickRootFile (server/src/rootdetect.js) is a pure function extracted
  // exactly so these cases can be asserted on directly, the same reasoning
  // already applied to overleafParse.js/overleafRun.js above. Assert on the
  // CHOSEN PATH only, never on internal scores.
  const { pickRootFile } = await import('./server/src/rootdetect.js');
  const DOC = (body = '') => `\\documentclass{article}\n${body}`;
  const paper = (input) => DOC(`\\input{sections/intro}\n\\input{sections/methods}\n\\input{sections/results}${input ?? ''}`);

  // --- every row of the migration table, as a named case -----------------

  check('nature_comm_google / ideological_ads_targeting: paper beats SI.tex',
    pickRootFile(
      [{ path: 'paper.tex', source: paper() }, { path: 'SI.tex', source: DOC('supplementary material') }],
      ['paper.tex', 'SI.tex'],
    ) === 'paper.tex');

  check('science_advances_google / google_election_*: paper beats SM.tex',
    pickRootFile(
      [{ path: 'paper.tex', source: paper() }, { path: 'SM.tex', source: DOC('supplementary material') }],
      ['paper.tex', 'SM.tex'],
    ) === 'paper.tex');

  check('google_election_conferencesub: paper beats pnas_SI_Appendix.tex',
    pickRootFile(
      [{ path: 'paper.tex', source: paper() }, { path: 'pnas_SI_Appendix.tex', source: DOC('appendix') }],
      ['paper.tex', 'pnas_SI_Appendix.tex'],
    ) === 'paper.tex');

  check('paper_biomed_ineq: paper beats diff.tex (a latexdiff artefact)',
    pickRootFile(
      [{ path: 'paper.tex', source: paper() }, { path: 'diff.tex', source: DOC('\\input{sections/intro}') }],
      ['paper.tex', 'diff.tex'],
    ) === 'paper.tex');

  check('websearches: main.tex beats main_old.tex (superseded)',
    pickRootFile(
      [{ path: 'main.tex', source: paper() }, { path: 'main_old.tex', source: paper() }],
      ['main.tex', 'main_old.tex'],
    ) === 'main.tex');

  check('agentic_econ: the current root beats archive/main_2024.tex (an archived copy)',
    pickRootFile(
      [{ path: 'thesis.tex', source: paper() }, { path: 'archive/main_2024.tex', source: paper() }],
      ['thesis.tex', 'archive/main_2024.tex'],
    ) === 'thesis.tex');

  check('EconAttention: paper beats appendix.tex',
    pickRootFile(
      [{ path: 'paper.tex', source: paper() }, { path: 'appendix.tex', source: DOC('appendix material') }],
      ['paper.tex', 'appendix.tex'],
    ) === 'paper.tex');

  // --- required beyond the table ------------------------------------------

  // The name penalty is a DEMOTION, never an exclusion: a project whose only
  // \documentclass file is SI.tex must still get SI.tex, not fall back to a
  // main.tex that does not exist.
  check('a project whose only candidate is SI.tex still picks SI.tex',
    pickRootFile([{ path: 'SI.tex', source: DOC('supplement') }], ['SI.tex']) === 'SI.tex');

  // main.tex remains the strongest positive signal even against a rival
  // that would otherwise win on every other signal (many \input lines, not
  // included elsewhere).
  check('main.tex still wins when present, even against a heavily-inputting rival',
    pickRootFile(
      [{ path: 'main.tex', source: DOC('x') }, { path: 'busy.tex', source: paper() }],
      ['main.tex', 'busy.tex'],
    ) === 'main.tex');

  // The non-negotiable part: root_file is handed to latexmk's argv, and a
  // leading '-' is argument injection (real RCE in this project's history —
  // see isOptionLikePath in store.js). pickRootFile re-filters candidates
  // itself (defence in depth), so an option-like name is never chosen even
  // if a future caller forgets to pre-filter, and even when it is the only
  // OTHER candidate against a name-penalised rival.
  check('an option-like candidate is never selected, even in a two-way contest',
    pickRootFile(
      [{ path: '-pdflatex=evil.tex', source: DOC('x') }, { path: 'appendix.tex', source: DOC('y') }],
      ['-pdflatex=evil.tex', 'appendix.tex'],
    ) === 'appendix.tex');
  check('...and null (no usable candidate) rather than the option-like name, when it is the only one',
    pickRootFile([{ path: '-hack.tex', source: DOC('x') }], ['-hack.tex']) === null);

  // Total, deterministic ordering: two candidates that score identically
  // (same depth, same length, neither included, neither pulling anything in,
  // no name/stale signal) must resolve the same way regardless of which
  // order they were discovered in — never left to Array.sort stability.
  const tiedFiles = [{ path: 'aaa.tex', source: DOC('x') }, { path: 'bbb.tex', source: DOC('y') }];
  check('a genuine tie is broken deterministically (bbb, aaa order)',
    pickRootFile(tiedFiles, ['bbb.tex', 'aaa.tex']) === 'aaa.tex');
  check('...and the same way regardless of candidate order (aaa, bbb order)',
    pickRootFile(tiedFiles, ['aaa.tex', 'bbb.tex']) === 'aaa.tex');

  // The structural "not included by anyone" signal actually fires: a file
  // \input by the real root loses its bonus even though it carries its own
  // \documentclass (a standalone-compilable chapter, say).
  check('a file \\input by another candidate loses to the one that includes it',
    pickRootFile(
      [
        { path: 'paper.tex', source: DOC('\\input{chapters/ch1}') },
        { path: 'chapters/ch1.tex', source: DOC('a standalone-compilable chapter') },
      ],
      ['paper.tex', 'chapters/ch1.tex'],
    ) === 'paper.tex');

  // Markdown candidates score by the same rules, PLUS a Markdown-only
  // repository-furniture penalty (README, LICENSE, ...) that must not leak
  // into the .tex branch (see the #MD9 mixed-project fence in importer.js).
  // Every rival below is chosen to be the SAME LENGTH OR SHORTER than the
  // correct answer and to carry no pre-existing (.tex-and-.md) penalty
  // token, so the OLD "shorter name wins a tie" rule would pick the WRONG
  // file if the new signal being tested were not actually firing. Verified
  // by literally reverting rootdetect.js and watching each of these five go
  // red (see the fix-round report).
  const mdFiles = [
    { path: 'manuscript.md', source: '---\ntitle: T\n---\n' },
    { path: 'readme.md', source: '# how to build\n' },
  ];
  check('a manuscript.md beats a readme.md (the new Markdown-only README penalty)',
    pickRootFile(mdFiles, ['manuscript.md', 'readme.md']) === 'manuscript.md',
    pickRootFile(mdFiles, ['manuscript.md', 'readme.md']));
  const mainMd = [{ path: 'main.md', source: '' }, { path: 'x.md', source: '' }];
  check('a top-level main.md wins outright, even against a shorter bland rival',
    pickRootFile(mainMd, ['main.md', 'x.md']) === 'main.md');
  const indexMd = [{ path: 'index.md', source: '' }, { path: 'zz.md', source: '' }];
  check('a top-level index.md wins outright',
    pickRootFile(indexMd, ['index.md', 'zz.md']) === 'index.md');
  const licenseMd = [{ path: 'dissertation.md', source: '' }, { path: 'license.md', source: '' }];
  check('a dissertation.md beats a license.md (the new Markdown-only LICENSE penalty)',
    pickRootFile(licenseMd, ['dissertation.md', 'license.md']) === 'dissertation.md');
  // Exercises basenameNoExt's .md-stripping specifically: without it, a
  // NESTED main.md never matches base==='main' and gets no bonus at all.
  const nestedMainMd = [{ path: 'chapters/main.md', source: '' }, { path: 'chapters/z.md', source: '' }];
  check('a nested main.md still gets the basename bonus over a shorter sibling',
    pickRootFile(nestedMainMd, ['chapters/main.md', 'chapters/z.md']) === 'chapters/main.md');

  // The five MD-only furniture tokens (readme, contributing, changelog,
  // license, licence) must never fire on .tex — this is the exact defect
  // from fix round 1: folding them into the shared NAME_PENALTY_TOKENS
  // silently changed which file a pure-LaTeX project compiled, a breach of
  // the fence this whole group exists to be. Each rival is the SAME LENGTH
  // as the real file (11/11, 10/10, 13/13), so compareTiebreak's depth and
  // length steps both tie and the real file wins on its lexicographic
  // ordering alone (a lowercase letter sorts before 'z') — these checks fail
  // only if a name penalty actually fires on a .tex path.
  for (const [real, rival] of [
    ['license.tex', 'zzzzzzz.tex'],
    ['readme.tex', 'zzzzzz.tex'],
    ['changelog.tex', 'zzzzzzzzz.tex'],
  ]) {
    const furnitureFiles = [{ path: real, source: DOC('x') }, { path: rival, source: DOC('x') }];
    check(`a .tex root named "${real}" is not penalised by the Markdown furniture tokens`,
      pickRootFile(furnitureFiles, [real, rival]) === real, pickRootFile(furnitureFiles, [real, rival]));
  }
});

await group('#MD9  a Markdown-only import gets a Markdown root', async () => {
  const u = await newUser('md-import');
  const zip = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'tf-mdzip-'));
    for (const [p, c] of Object.entries(files)) {
      const abs = join(dir, p);
      execSync(`mkdir -p ${JSON.stringify(join(abs, '..'))}`);
      writeFileSync(abs, c);
    }
    const zp = join(dir, 'out.zip');
    execSync(`cd ${JSON.stringify(dir)} && zip -qr out.zip . -x out.zip`);
    return zp;
  };
  const upload = async (zp, name) => {
    const form = new FormData();
    form.append('name', name);
    form.append('file', new Blob([readFileSync(zp)]), 'out.zip');
    const res = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: u.cookie }, body: form });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  const mdOnly = await upload(zip({
    'paper.md': '---\ntitle: Imported\n---\n\n# Body\n',
    'README.md': '# how to build this\n',
    'refs.bib': '@article{a, title={t}, year={2020}}\n',
  }), `md-import ${uniq}`);
  check('a markdown-only zip imports', mdOnly.status === 200, `${mdOnly.status} ${JSON.stringify(mdOnly.json)}`);
  check('and its root is the paper, not the README',
    mdOnly.json?.root_file === 'paper.md', mdOnly.json?.root_file);
  check('the root it picked actually exists in the project',
    (await u.api(`/api/projects/${mdOnly.json.id}/files`)).some((f) => f.path === mdOnly.json.root_file));

  // A project with BOTH must keep the LaTeX behaviour exactly.
  const mixed = await upload(zip({
    'main.tex': '\\documentclass{article}\\begin{document}x\\end{document}\n',
    'notes.md': '---\ntitle: notes\n---\n\nnotes\n',
  }), `md-mixed ${uniq}`);
  check('a project with a \\documentclass file still gets the .tex root',
    mixed.json?.root_file === 'main.tex', mixed.json?.root_file);
});

await group('#M12  root_file_candidates records whether the root was a guess', async () => {
  // Import detection (importer.js, scored by rootdetect.js) either had
  // exactly one usable \documentclass candidate — no guess at all — or
  // several — a real guess. root_file_candidates records which, so the UI
  // (web/src/App.jsx, the ROOT FILE control) can nag only when it matters.
  // A human explicitly setting root_file via PATCH resolves the guess, so
  // that write clears the column back to NULL.
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  const importZip = async (label, files) => {
    const zip = new AdmZip();
    for (const [path, content] of Object.entries(files)) zip.addFile(path, Buffer.from(content));
    const form = new FormData();
    form.append('name', `${label} ${uniq}`);
    form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'p.zip');
    return (await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: owner.cookie }, body: form })).json();
  };

  const scratch = await mkProject('M12 scratch');
  check('a project created from scratch has no candidate count recorded',
    scratch.root_file_candidates === null || scratch.root_file_candidates === undefined, String(scratch.root_file_candidates));

  const one = await importZip('M12 one-candidate', { 'main.tex': DOC('only one root') });
  check('a single-candidate import records candidate count 1', one.root_file_candidates === 1, String(one.root_file_candidates));

  const zero = await importZip('M12 zero-candidate', { 'notes.txt': 'no tex at all here' });
  check('an import with no \\documentclass file at all records candidate count 0',
    zero.root_file_candidates === 0, String(zero.root_file_candidates));

  const two = await importZip('M12 two-candidate', {
    'paper.tex': DOC('\\input{sections/intro}'),
    'sections/intro.tex': '% included by paper.tex, no documentclass of its own\n',
    'SI.tex': DOC('supplementary material'),
  });
  check('a real guess among two candidates is recorded as 2', two.root_file_candidates === 2, String(two.root_file_candidates));
  check('the guess still picked a sensible root (paper over SI)', two.root_file === 'paper.tex', String(two.root_file));

  const patched = await owner.api(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: 'SI.tex' } });
  check('a human explicitly setting root_file clears the guess flag',
    patched.root_file_candidates === null, String(patched.root_file_candidates));
  check('...and the chosen file takes effect', patched.root_file === 'SI.tex', String(patched.root_file));

  const rejected = await owner.call(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: '-pdflatex=evil.tex' } });
  check('an option-like root_file is still refused once a project has a resolved (non-guess) root',
    rejected.status === 400, `got ${rejected.status}`);
  const stillGood = await owner.api(`/api/projects/${two.id}`);
  check('...and the project keeps its last valid root_file', stillGood.root_file === 'SI.tex', String(stillGood.root_file));

  // The refusal has to name the rule the path actually breaks. safePath
  // distinguishes traversal, a reserved component and a leading '-' and says
  // which; the route was answering every one of them with the generic
  // extension-and-leading-'-' sentence, so `.texfleet/gen.tex` — refused
  // because that directory is the build's own reserved scratch space — was
  // told "no part of it may start with '-'", a rule it does not break.
  const reserved = await owner.call(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: '.texfleet/gen.tex' } });
  check('a reserved root_file is refused', reserved.status === 400, `got ${reserved.status}`);
  check('...and the refusal names the reserved component, not the leading-dash rule',
    /\.texfleet/.test(reserved.json?.error ?? '') && !/start with/.test(reserved.json?.error ?? ''),
    JSON.stringify(reserved.json));
  const gitRoot = await owner.call(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: '.git/config.tex' } });
  check('a .git root_file is refused with the same specific reason',
    gitRoot.status === 400 && /\.git/.test(gitRoot.json?.error ?? ''), JSON.stringify(gitRoot.json));
  // The generic sentence is still the right answer where it is TRUE — a wrong
  // extension is safePath-clean and only isSelectableRoot judges it.
  const wrongExt = await owner.call(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: 'paper.rmd' } });
  check('a .rmd root still gets the extension refusal, with the knitr explanation',
    wrongExt.status === 400 && /\.tex or \.md path/.test(wrongExt.json?.error ?? '') && /knit/.test(wrongExt.json?.error ?? ''),
    JSON.stringify(wrongExt.json));
  const dashed = await owner.call(`/api/projects/${two.id}`, { method: 'PATCH', body: { root_file: '-pdflatex=x.tex' } });
  check('and an option-like root still names the leading-dash rule',
    dashed.status === 400 && /start with/.test(dashed.json?.error ?? ''), JSON.stringify(dashed.json));

  // Markdown detection has TWO pools and they do not mean the same thing.
  // Front matter is the positive signal; when no .md has any, the pool is
  // every .md in the repo, which is a fallback rather than a detection. That
  // second case was recording 1 — "nothing to guess between", which the UI
  // reads as confident and stops warning about — so a repo holding nothing but
  // a README imported silently as a root nobody had evidence for.
  const readmeOnly = await importZip('M12 md-fallback', { 'README.md': '# how to build this\n' });
  check('a Markdown import with no front matter anywhere records candidate count 0',
    readmeOnly.root_file_candidates === 0, String(readmeOnly.root_file_candidates));
  check('...while still picking a root rather than pointing at a missing main.tex',
    readmeOnly.root_file === 'README.md', String(readmeOnly.root_file));

  const mdOne = await importZip('M12 md-one', {
    'paper.md': '---\ntitle: One\n---\n\nbody\n',
    'README.md': '# how to build this\n',
  });
  check('one .md WITH front matter is a real single candidate, recorded as 1',
    mdOne.root_file_candidates === 1 && mdOne.root_file === 'paper.md',
    `${mdOne.root_file} / ${mdOne.root_file_candidates}`);

  const mdTwo = await importZip('M12 md-two', {
    'paper.md': '---\ntitle: A\n---\n\nbody\n',
    'appendix.md': '---\ntitle: B\n---\n\nbody\n',
  });
  check('two .md files with front matter are a real guess, recorded as 2',
    mdTwo.root_file_candidates === 2, String(mdTwo.root_file_candidates));
});

await group('#MD1  document-format derivation is one shared rule', async () => {
  const {
    BUILD_DIRNAME, docFormat, isMarkdownRoot, isSelectableRoot,
    rootDir, rootBaseName, buildDir, compiledRoot, outputBase,
  } = await import('./server/src/docformat.js');

  const md = { root_file: 'paper.md' };
  const nested = { root_file: 'ms/paper.md' };
  const tex = { root_file: 'main.tex' };
  const nestedTex = { root_file: 'paper/main.tex' };

  check('the build directory is named .texfleet', BUILD_DIRNAME === '.texfleet', BUILD_DIRNAME);
  check('a .md root is markdown', docFormat(md) === 'markdown');
  check('a .tex root is latex', docFormat(tex) === 'latex');
  check('an unrecognised root defaults to latex, never to markdown',
    docFormat({ root_file: 'notes.txt' }) === 'latex');
  check('isMarkdownRoot is case-insensitive', isMarkdownRoot('PAPER.MD'));

  check('rootDir is empty at top level', rootDir(md) === '', JSON.stringify(rootDir(md)));
  check('rootDir is the containing directory when nested', rootDir(nested) === 'ms', rootDir(nested));
  check('rootBaseName drops the directory and the extension',
    rootBaseName(nested) === 'paper', rootBaseName(nested));

  check('a top-level markdown root builds into a top-level .texfleet',
    buildDir(md) === '.texfleet', buildDir(md));
  check('a nested markdown root builds into a .texfleet beside itself',
    buildDir(nested) === 'ms/.texfleet', buildDir(nested));

  check('the compiled root of a markdown project is the generated .tex',
    compiledRoot(nested) === 'ms/.texfleet/paper.tex', compiledRoot(nested));
  check('the compiled root of a latex project is the root file itself',
    compiledRoot(nestedTex) === 'paper/main.tex', compiledRoot(nestedTex));

  check('outputBase for markdown points inside the build dir',
    outputBase(nested) === 'ms/.texfleet/paper', outputBase(nested));
  // Deliberately changed: a LaTeX build's products now land in the reserved
  // build directory too, which is what confines `\immediate\openout` to a
  // place holding no user content. compiledRoot (what latexmk is HANDED) still
  // points at the author's .tex; only outputBase (where products LAND) moved.
  check('outputBase for latex now points inside the build dir',
    outputBase(nestedTex) === 'paper/.texfleet/main', outputBase(nestedTex));
  check('...while its compiled root is still the author\'s own file',
    compiledRoot(nestedTex) === 'paper/main.tex', compiledRoot(nestedTex));

  check('.md is a selectable root', isSelectableRoot('a.md'));
  check('.tex is a selectable root', isSelectableRoot('a.tex'));
  check('.rmd is NOT a selectable root (knitr is never run here)', !isSelectableRoot('a.rmd'));
  check('.qmd is NOT a selectable root', !isSelectableRoot('a.qmd'));
  check('an absolute root is refused', !isSelectableRoot('/etc/passwd.tex'));
  check('an option-like markdown root is refused', !isSelectableRoot('-pdflatex=x.md'));
});

await group('#G  projects.updated_at drives project-switcher ordering', async () => {
  const older = await mkProject('touch-order-older', { 'main.tex': DOC('older') });
  const newer = await mkProject('touch-order-newer', { 'main.tex': DOC('newer') });

  // Both projects' own creation (POST's demo write, then mkProject's PUT)
  // already scheduled store.js's debounced touch — let those land so what
  // follows measures OUR write's effect, not a race against creation's own.
  await new Promise((r) => setTimeout(r, 700));
  const before = await owner.api('/api/projects');
  check('both freshly created projects are listed',
    before.some((p) => p.id === older.id) && before.some((p) => p.id === newer.id));
  // NOT asserted: which of the two sorts first here. created_at/updated_at
  // are second-resolution (db.js), so two projects made back-to-back can
  // settle into the same second, and then it's the id DESC tiebreak
  // (memberProjects' comment explains why that tiebreak exists at all) that
  // decides — arbitrary with respect to real creation order. That is exactly
  // the flakiness the tiebreak was added to stop, so this suite doesn't
  // reintroduce it by asserting order across a same-second race.

  // Cross a full second boundary before writing again: with 1-second
  // resolution timestamps, "this write happened later" is only observable
  // once it lands in a strictly later second than whatever is already
  // stored for both projects.
  await new Promise((r) => setTimeout(r, 1100));

  await owner.api(`/api/projects/${older.id}/file`, {
    method: 'PUT', body: { path: 'main.tex', content: DOC('older, freshly edited') },
  });
  await new Promise((r) => setTimeout(r, 700)); // let the debounced touch land (store.js touchProject)

  const olderRow = await owner.api(`/api/projects/${older.id}`);
  check('a write bumps updated_at', typeof olderRow.updated_at === 'string' && olderRow.updated_at.length > 0,
    JSON.stringify(olderRow.updated_at));

  const after = await owner.api('/api/projects');
  const idxOlderAfter = after.findIndex((p) => p.id === older.id);
  const idxNewerAfter = after.findIndex((p) => p.id === newer.id);
  check('ordering follows updated_at: the project just written to now lists ahead of the untouched one',
    idxOlderAfter >= 0 && idxNewerAfter >= 0 && idxOlderAfter < idxNewerAfter,
    `older@${idxOlderAfter} newer@${idxNewerAfter}`);
});

await group('#N  imports set updated_at explicitly (untouched marker), never whatever the file-write touch left behind', async () => {
  // Isolated user: this group inspects /api/projects wholesale (the ordering
  // check at the end), and `owner` already carries every project every other
  // group in this file has created.
  const marker = await newUser('untouched-marker');

  // ---- zip import: no meaningful source timestamp, so NULL ----
  const AdmZip = (await import('./server/node_modules/adm-zip/adm-zip.js')).default;
  const z = new AdmZip();
  z.addFile('main.tex', Buffer.from(DOC('zip import, never edited')));
  const zfd = new FormData();
  zfd.append('name', `untouched zip ${uniq}`);
  zfd.append('file', new Blob([z.toBuffer()]), 'p.zip');
  const zipProj = await (await fetch(`${BASE}/api/import/zip`, {
    method: 'POST', headers: { cookie: marker.cookie }, body: zfd,
  })).json();
  check('zip import: updated_at is NULL right away, not the file-write touch',
    zipProj.updated_at == null, JSON.stringify(zipProj.updated_at));
  check('zip import: untouched is true', zipProj.untouched === true, JSON.stringify(zipProj.untouched));

  // ---- plain git import: same — no meaningful source timestamp ----
  let gitBare, gitWork;
  try {
    gitBare = mkdtempSync(join(tmpdir(), 'tf-untouched-bare-'));
    gitWork = mkdtempSync(join(tmpdir(), 'tf-untouched-work-'));
    execSync(`git init -q --bare -b main ${gitBare}`);
    execSync(`git init -q -b main ${gitWork}`);
    writeFileSync(join(gitWork, 'main.tex'), DOC('git import, never edited'));
    execSync(`git -C ${gitWork} add -A && git -C ${gitWork} -c user.name=u -c user.email=u@x commit -qm seed && git -C ${gitWork} push -q ${gitBare} main`);
    const gitProj = await marker.api('/api/import/git', {
      method: 'POST', body: { url: `file://${gitBare}`, name: `untouched git ${uniq}` },
    });
    check('git import: updated_at is NULL right away, not the file-write touch',
      gitProj.updated_at == null, JSON.stringify(gitProj.updated_at));
    check('git import: untouched is true', gitProj.untouched === true, JSON.stringify(gitProj.untouched));

    // Prove the debounced touch (store.js's touchProject, 500ms) was actually
    // CANCELLED by the import, not merely outrun by how fast the checks above
    // ran: wait past its window and confirm nothing clobbers updated_at back
    // to "now" behind these two projects' backs.
    await new Promise((r) => setTimeout(r, 700));
    const zipAfter = await marker.api(`/api/projects/${zipProj.id}`);
    const gitAfter = await marker.api(`/api/projects/${gitProj.id}`);
    check('zip import: updated_at is still NULL past the debounce window',
      zipAfter.updated_at == null, JSON.stringify(zipAfter.updated_at));
    check('git import: updated_at is still NULL past the debounce window',
      gitAfter.updated_at == null, JSON.stringify(gitAfter.updated_at));
  } finally {
    if (gitBare) rmSync(gitBare, { recursive: true, force: true });
    if (gitWork) rmSync(gitWork, { recursive: true, force: true });
  }

  // ---- overleaf import: updated_at is the DECODED project-creation date ----
  const repos = process.env.TF_OVERLEAF_REPOS;
  if (!repos) {
    skip('#N overleaf import path', 'TF_OVERLEAF_REPOS is unset — run via scripts/e2e-regressions.sh');
    return;
  }
  // A deliberately old, exactly-known date (well past decodeOverleafCreatedAt's
  // 2010 floor, well before "now"), so OL_EXPECTED is computable independently
  // of that function and an equality check actually proves something.
  const OL_TS = Math.floor(Date.UTC(2016, 0, 15, 12, 0, 0) / 1000);
  const OL_ID = OL_TS.toString(16).padStart(8, '0') + '0123456789abcdef'; // 8 + 16 = 24 hex
  const OL_EXPECTED = new Date(OL_TS * 1000).toISOString().slice(0, 19).replace('T', ' ');
  let olWork;
  try {
    // rmSync first: this suite promises it can run repeatedly against a dirty
    // data dir, and a fixed bare-repo path with no cleanup hits a
    // non-fast-forward push (and throws) on the second run.
    rmSync(join(repos, OL_ID), { recursive: true, force: true });
    olWork = mkdtempSync(join(tmpdir(), 'tf-untouched-ol-'));
    execSync(`git init -q --bare ${join(repos, OL_ID)}`);
    execSync(`git init -q ${olWork}`);
    writeFileSync(join(olWork, 'main.tex'), DOC('overleaf import, never edited'));
    execSync(`git -C ${olWork} add -A && git -C ${olWork} -c user.name=u -c user.email=u@x commit -qm seed && git -C ${olWork} push -q ${join(repos, OL_ID)} HEAD:master`);
    // pin HEAD explicitly — see #M7's identical fix for why (init.defaultBranch varies by machine)
    execSync(`git -C ${join(repos, OL_ID)} symbolic-ref HEAD refs/heads/master`);

    const olResp = await marker.call('/api/import/overleaf', {
      method: 'POST', body: { overleaf_id: OL_ID, name: `untouched overleaf ${uniq}`, token: 'olp_pretend000000' },
    });
    check('overleaf import succeeded', olResp.status === 200, `got ${olResp.status} ${JSON.stringify(olResp.json).slice(0, 200)}`);
    const olProj = olResp.json;
    check('overleaf import: updated_at is the DECODED creation date, not "now"',
      olProj.updated_at === OL_EXPECTED, `expected ${OL_EXPECTED}, got ${olProj.updated_at}`);
    check('overleaf import: untouched is true', olProj.untouched === true, JSON.stringify(olProj.untouched));

    await new Promise((r) => setTimeout(r, 700)); // past the debounce window
    const olAfter = await marker.api(`/api/projects/${olProj.id}`);
    check('overleaf import: the decoded date survives past the debounce window (the pending touch was cancelled, not just outrun)',
      olAfter.updated_at === OL_EXPECTED, `expected ${OL_EXPECTED}, got ${olAfter.updated_at}`);

    // ---- ordering: an untouched Overleaf project (an old decoded date) sorts
    // BELOW a project just created now. Before the edit below, deliberately —
    // once olProj is edited its own updated_at becomes "now" too, and this
    // fixture (an untouched row with an OLD decoded date) no longer exists to
    // compare against.
    const freshNow = await marker.api('/api/projects', { method: 'POST', body: { name: `untouched-order-now ${uniq}` } });
    const list = await marker.api('/api/projects');
    const idxOl = list.findIndex((p) => p.id === olProj.id);
    const idxNow = list.findIndex((p) => p.id === freshNow.id);
    check('ordering: the decoded-old-date Overleaf project sorts below a project created just now',
      idxOl >= 0 && idxNow >= 0 && idxNow < idxOl, `now@${idxNow} overleaf@${idxOl}`);
    check('ordering (memberProjects): untouched is exposed there too, not just on GET /api/projects/:id',
      list.find((p) => p.id === zipProj.id)?.untouched === true, JSON.stringify(list.find((p) => p.id === zipProj.id)));

    // ---- the predicate flips, and updated_at moves forward, the moment a real edit happens ----
    await marker.api(`/api/projects/${olProj.id}/file`, {
      method: 'PUT', body: { path: 'main.tex', content: DOC('overleaf import, NOW edited') },
    });
    // POLLED, not slept. ydocs.js mirrors the CRDT to disk on a 400 ms debounce
    // and store.js touches the row from that flush, so a fixed 700 ms wait is a
    // race the moment the machine is loaded — it passed here for a year and
    // failed on CI's sqlite leg the first time the suite grew heavy enough.
    let olEdited = null;
    for (let i = 0; i < 40; i++) {
      olEdited = await marker.api(`/api/projects/${olProj.id}`);
      if (olEdited?.untouched === false) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    check('an edit clears untouched', olEdited.untouched === false, JSON.stringify(olEdited.untouched));
    check('...and updated_at moves to a real "now" timestamp, past the decoded Overleaf date',
      typeof olEdited.updated_at === 'string' && olEdited.updated_at > OL_EXPECTED, String(olEdited.updated_at));
  } finally {
    if (olWork) rmSync(olWork, { recursive: true, force: true });
  }
});

await group('#T  the FILES tree (web/src/fileTree.js)', async () => {
  // Pure tree-building module — paths in, nested structure out, no DOM — so
  // this suite can drive it directly with synthetic path lists, the same
  // reasoning already applied to overleafParse.js and rootdetect.js above.
  // Measured on a real 112-project corpus: median project is 15 files, 38
  // have no subdirectory at all, and the largest is 463 files across 10
  // directories where every row used to repeat "fig/" and truncate from the
  // end — exactly where the names differ.
  const { buildFileTree, ancestorDirPaths, flattenVisible, splitForMiddleTruncation } =
    await import('./web/src/fileTree.js');
  const names = (nodes) => nodes.map((n) => n.name);
  const types = (nodes) => nodes.map((n) => n.type);

  // ---- the flat case: 38 of 112 real projects have no subdirectory at all
  {
    const flat = buildFileTree([{ path: 'main.tex' }, { path: 'refs.bib' }, { path: 'notes.txt' }]);
    check('no subdirectories: hasDirs is false (render the flat list, no disclosure column)',
      flat.hasDirs === false, JSON.stringify(flat.top));
    check('no subdirectories: every path is still there, alphabetically',
      names(flat.top).join(',') === 'main.tex,notes.txt,refs.bib', names(flat.top).join(','));
  }

  // ---- nesting, and "directories sort before files, both alphabetically"
  {
    const files = [
      { path: 'main.tex' }, { path: 'fig/b.png' }, { path: 'fig/a.png' },
      { path: 'fig/sub/c.png' }, { path: 'sections/intro.tex' },
    ];
    const tree = buildFileTree(files);
    check('nesting: hasDirs is true once any subdirectory exists', tree.hasDirs === true);
    check('sorting: dirs before files at the top level, alphabetically among themselves',
      names(tree.top).join(',') === 'fig,sections,main.tex', names(tree.top).join(','));
    check('sorting: types line up with that order', types(tree.top).join(',') === 'dir,dir,file');
    const fig = tree.top.find((n) => n.name === 'fig');
    check('nesting: fig/sub/c.png nests two levels under fig, not flattened into it',
      fig.children.find((n) => n.name === 'sub')?.type === 'dir');
    check('sorting: within fig, the subdirectory still sorts before its sibling files',
      names(fig.children).join(',') === 'sub,a.png,b.png', names(fig.children).join(','));
    check('a folder\'s file count is every FILE descendant, however deep — not just immediate children',
      fig.fileCount === 3, String(fig.fileCount));
    check('a leaf folder\'s file count is its own file, still counted through the tree',
      tree.top.find((n) => n.name === 'sections').fileCount === 1);
    // sort is natural/numeric, not lexicographic ("file10" must not sort before "file2")
    const numeric = buildFileTree([{ path: 'topfile.tex' }, { path: 'd/file10.tex' }, { path: 'd/file2.tex' }, { path: 'd/file1.tex' }]);
    check('sorting: numeric-aware, so file2 sorts before file10',
      names(numeric.top.find((n) => n.name === 'd').children).join(',') === 'file1.tex,file2.tex,file10.tex',
      names(numeric.top.find((n) => n.name === 'd').children).join(','));
  }

  // ---- the single-wrapper case: every old Overleaf zip import has this shape
  {
    const wrap = buildFileTree([
      { path: 'RWebData/main.tex' }, { path: 'RWebData/fig/a.png' }, { path: 'RWebData/sections/intro.tex' },
    ]);
    check('single wrapper: collapsed away from display — the wrapper itself is not a row',
      names(wrap.top).join(',') === 'fig,sections,main.tex', names(wrap.top).join(','));
    check('single wrapper: real paths are untouched — opening a file still uses the true path',
      wrap.top.find((n) => n.name === 'main.tex')?.path === 'RWebData/main.tex');
    check('single wrapper: still true two levels down',
      wrap.top.find((n) => n.name === 'fig')?.path === 'RWebData/fig');

    // a wrapper around nothing but files, once collapsed, has no directory
    // left at all — it must fall into the SAME flat-list case as above, not
    // a tree with one dangling folder disclosure.
    const wrapFlat = buildFileTree([{ path: 'Only/a.tex' }, { path: 'Only/b.tex' }]);
    check('a wrapper with no further subdirectory reduces to the flat case (hasDirs false)',
      wrapFlat.hasDirs === false, JSON.stringify(wrapFlat.top));
    check('...but the real path still carries the stripped prefix',
      wrapFlat.top.find((n) => n.name === 'a.tex')?.path === 'Only/a.tex');

    // a chain of nested single-child wrappers (A/ containing only B/) collapses fully
    const chained = buildFileTree([{ path: 'A/B/main.tex' }, { path: 'A/B/fig/x.png' }]);
    check('a chain of nested wrapper directories collapses past all of them',
      names(chained.top).join(',') === 'fig,main.tex', names(chained.top).join(','));
    check('...while the real (uncollapsed) path is preserved for opening the file',
      chained.top.find((n) => n.name === 'main.tex')?.path === 'A/B/main.tex');

    // NOT a wrapper: two real entries at the top level, one of which is a
    // directory — nothing here should be collapsed away.
    const notWrapper = buildFileTree([{ path: 'main.tex' }, { path: 'fig/a.png' }]);
    check('two top-level entries (one a dir) is not a wrapper — nothing collapses',
      names(notWrapper.top).join(',') === 'fig,main.tex', names(notWrapper.top).join(','));
  }

  // ---- "collapsed by default, except the path to the currently open file"
  {
    const files = [{ path: 'main.tex' }, { path: 'fig/sub/c.png' }, { path: 'fig/a.png' }];
    const tree = buildFileTree(files);
    check('ancestorDirPaths: every ancestor of the open file, root to leaf',
      ancestorDirPaths('fig/sub/c.png').join(',') === 'fig,fig/sub');
    check('ancestorDirPaths: a top-level file has no ancestors to force open',
      ancestorDirPaths('main.tex').length === 0);
    const forced = new Set(ancestorDirPaths('fig/sub/c.png'));
    const rows = flattenVisible(tree.top, forced);
    check('flattenVisible: expanding only the open file\'s ancestors reveals exactly its path, nothing more',
      rows.map((r) => r.node.path).join(',') === 'fig,fig/sub,fig/sub/c.png,fig/a.png,main.tex',
      rows.map((r) => r.node.path).join(','));
    check('flattenVisible: a collapsed sibling folder contributes one row, not its children',
      rows.filter((r) => r.node.path === 'fig/sub').length === 1 &&
      !rows.some((r) => r.node.path.startsWith('fig/sub/') && r.node.path !== 'fig/sub/c.png'));
    const collapsedAll = flattenVisible(tree.top, new Set());
    check('flattenVisible: nothing expanded means only the top level shows — the 463-file case stays ~a dozen rows',
      collapsedAll.length === 2, JSON.stringify(collapsedAll.map((r) => r.node.path)));
  }

  // ---- revealAncestors: the reveal-on-change fix for "closing a folder that
  // holds the open file doesn't work". App.jsx used to union every ancestor
  // of `openPath` into the visible set on EVERY render, so `toggleDir`
  // removing that folder was immediately undone by the very next render.
  // The fix instead folds the ancestors into the real, persisted expanded
  // set exactly once, from an effect keyed on `openPath` changing — so an
  // explicit collapse is never overridden by an unrelated re-render.
  //
  // What's pure and checked here: WHICH directories a reveal adds, and that
  // a no-op reveal changes nothing (same Set reference back, so there is
  // nothing new to persist and no render is forced). What's NOT checked
  // here, because it can't be from a browser-free script: WHEN the reveal
  // fires — i.e. that App.jsx only calls this from an effect on `openPath`
  // itself, not from a memo that recomputes on every render, which is the
  // actual bug this fixes. That requires a live component tree and is
  // covered by a Playwright script instead (open two folders, collapse the
  // one holding the open file, assert it stays collapsed across an
  // unrelated re-render, then navigate into it and confirm it reveals).
  {
    const { revealAncestors } = await import('./web/src/fileTree.js');
    const empty = new Set();
    const revealed = revealAncestors(empty, 'fig/sub/c.png');
    check('revealAncestors: reveals every ancestor of the newly-opened file',
      [...revealed].sort().join(',') === 'fig,fig/sub', [...revealed].join(','));
    check('revealAncestors: never mutates the set it was handed',
      empty.size === 0, String(empty.size));

    const already = new Set(['fig', 'fig/sub']);
    const again = revealAncestors(already, 'fig/sub/c.png');
    check('revealAncestors: nothing left to reveal returns the SAME set (identity) — a genuine no-op, not a same-content copy',
      again === already);

    const partiallyCollapsed = new Set(['fig/sub']); // e.g. 'fig' was explicitly collapsed
    const topped = revealAncestors(partiallyCollapsed, 'fig/sub/c.png');
    check('revealAncestors: adds only the missing ancestor(s), and returns a NEW set when it does change something',
      topped !== partiallyCollapsed && [...topped].sort().join(',') === 'fig,fig/sub', [...topped].join(','));

    check('revealAncestors: a top-level file has nothing to reveal — same (empty) set back',
      revealAncestors(empty, 'main.tex') === empty);
  }

  // ---- middle truncation: the extension and distinguishing tail survive
  {
    const long = splitForMiddleTruncation('fig_bots sketch2 (Case Conflict).svg', 10);
    check('middle truncation: the tail keeps exactly the last N characters, extension included',
      long.tail === 'flict).svg', JSON.stringify(long));
    check('middle truncation: head + tail reassemble the original name losslessly',
      long.head + long.tail === 'fig_bots sketch2 (Case Conflict).svg');
    const short = splitForMiddleTruncation('a.tex', 10);
    check('middle truncation: a name at or under the tail length is a no-op (empty head, full tail)',
      short.head === '' && short.tail === 'a.tex', JSON.stringify(short));
    const boundary = splitForMiddleTruncation('exactly10c', 10);
    check('middle truncation: exactly at the boundary is still a no-op (<=, not <)',
      boundary.head === '' && boundary.tail === 'exactly10c', JSON.stringify(boundary));
  }
});

await group('#MD2  .texfleet is reserved and unaddressable', async () => {
  const { isReservedPath, isUnaddressablePath } = await import('./server/src/store.js');
  check('.texfleet is a reserved component', isReservedPath('.texfleet/main.tex'));
  check('a nested .texfleet is reserved', isReservedPath('ms/.texfleet/main.tex'));
  check('.texfleet as a leaf is reserved', isReservedPath('.texfleet'));
  check('.texfleet is unaddressable', isUnaddressablePath('ms/.texfleet/x.tex'));
  check('a file merely NAMED texfleet is untouched', !isReservedPath('texfleet.tex'));
  check('a file named .texfleetrc is untouched', !isReservedPath('.texfleetrc'));

  const p = await mkProject('texfleet-reserved', { 'main.tex': DOC('body') });
  for (const bad of ['.texfleet/x.tex', 'ms/.texfleet/x.tex', '.TEXFLEET/x.tex']) {
    const r = await owner.call(`/api/projects/${p.id}/file`, {
      method: 'PUT', body: { path: bad, content: 'x' },
    });
    check(`PUT "${bad}" refused`, r.status >= 400, `got ${r.status}`);
  }
  const files = await owner.api(`/api/projects/${p.id}/files`);
  check('nothing named .texfleet appears in the file list',
    !files.some((f) => f.path.split('/').includes('.texfleet')), JSON.stringify(files.map((f) => f.path)));
});

await group('#MD3  the sandbox can run in a subdirectory of the project', async () => {
  const { sandboxed, sandboxAvailable } = await import('./server/src/compile/sandbox.js');
  const base = { cmd: 'pandoc', args: ['x.md'], env: { PATH: '/usr/bin' } };

  const flat = sandboxed({ ...base, cwd: '/tmp/proj' });
  const nested = sandboxed({ ...base, cwd: '/tmp/proj', chdirRel: 'ms' });

  if (!sandboxAvailable()) {
    check('without bwrap the spawn cwd descends into the subdirectory',
      nested.cwd === '/tmp/proj/ms', nested.cwd);
    check('without bwrap a flat call is unchanged', flat.cwd === '/tmp/proj', flat.cwd);
    skip('bwrap --chdir argv', 'bubblewrap is not installed here');
    return;
  }
  const chdirOf = (r) => r.args[r.args.indexOf('--chdir') + 1];
  check('a flat call still runs at /work', chdirOf(flat) === '/work', chdirOf(flat));
  check('a nested call runs at /work/<subdir>', chdirOf(nested) === '/work/ms', chdirOf(nested));
  check('the bind is still the project root, so ../shared paths resolve',
    nested.args[nested.args.indexOf('--bind') + 1] === '/tmp/proj');
  check('a traversing chdirRel is refused rather than escaping the bind',
    chdirOf(sandboxed({ ...base, cwd: '/tmp/proj', chdirRel: '../..' })) === '/work');
  check('an absolute chdirRel is refused',
    chdirOf(sandboxed({ ...base, cwd: '/tmp/proj', chdirRel: '/etc' })) === '/work');
  // Positive case: the guard refuses a `..` COMPONENT (rel.split('/').includes('..')),
  // not any substring containing "..". A directory legitimately named '..foo' must
  // still chdir into it — if someone later "tightens" this to rel.includes('..'),
  // such a project's compile would silently drop to the project root instead, and
  // nothing above this line would go red.
  check('a legal ..-prefixed component is not treated as traversal',
    chdirOf(sandboxed({ ...base, cwd: '/tmp/proj', chdirRel: '..foo' })) === '/work/..foo');
});

await group('#MD12  a Markdown root requires the sandbox; the LaTeX rule is unchanged', async () => {
  // frontmatter.js scans the source for a traversing `bibliography:`/`csl:`
  // before pandoc runs, but it reads YAML by line and cannot be complete — a
  // value carried by an anchor defined on some other key never appears on a
  // scanned key line at all. So the security argument rests on bubblewrap
  // instead: only the project's files dir is bound, which puts every sibling
  // project outside the namespace however the path is spelled. That means a
  // Markdown root must not compile when the sandbox is not actually in use,
  // TEXFLEET_SANDBOX=0 included.
  //
  // sandboxDecision is a pure function extracted exactly so this matrix can be
  // asserted directly — the module reads TEXFLEET_SANDBOX and HOST once at
  // load, so no test could otherwise reach more than one cell of it. Same
  // reasoning as pickRootFile in #M11.
  const { sandboxDecision, sandboxRefusal, sandboxAvailable, sandboxReason } =
    await import('./server/src/compile/sandbox.js');
  const d = (mode, available, loopback, markdown) =>
    sandboxDecision({ mode, available, loopback, markdown, host: '0.0.0.0' });

  // The full matrix, written out rather than recomputed from the same rule the
  // implementation uses — a formula here would agree with any bug in it. The
  // `latex` column is the fence: every one of these twelve answers is what the
  // server did before a Markdown root existed.
  const MATRIX = [
    // mode    bwrap  loopback  latex       markdown
    ['auto',  true,  true,  'compile', 'compile'],
    ['auto',  true,  false, 'compile', 'compile'],
    ['auto',  false, true,  'compile', 'refuse'],   // the laptop degradation — LaTeX only
    ['auto',  false, false, 'refuse',  'refuse'],
    ['1',     true,  true,  'compile', 'compile'],
    ['1',     true,  false, 'compile', 'compile'],
    ['1',     false, true,  'refuse',  'refuse'],
    ['1',     false, false, 'refuse',  'refuse'],
    ['0',     true,  true,  'compile', 'refuse'],   // 0 no longer means "off" for Markdown
    ['0',     true,  false, 'compile', 'refuse'],
    ['0',     false, true,  'compile', 'refuse'],
    ['0',     false, false, 'compile', 'refuse'],
  ];

  for (const [mode, available, loopback, wantTex, wantMd] of MATRIX) {
    const cell = `mode=${mode} bwrap=${available} loopback=${loopback}`;
    const gotTex = d(mode, available, loopback, false);
    check(`LaTeX ${cell} -> ${wantTex}`,
      (gotTex === null) === (wantTex === 'compile'), `got ${JSON.stringify(gotTex)}`);
    const gotMd = d(mode, available, loopback, true);
    check(`Markdown ${cell} -> ${wantMd}`,
      (gotMd === null) === (wantMd === 'compile'), `got ${JSON.stringify(gotMd)}`);
  }

  // The two LaTeX refusal strings, byte for byte as they shipped. compileProject
  // renders whatever comes back as `! TexFleet: <string>`, so these ARE the
  // user-visible log lines and a reworded one is a behaviour change.
  check('the TEXFLEET_SANDBOX=1 refusal is unchanged, word for word',
    d('1', false, true, false)
      === 'TEXFLEET_SANDBOX=1 but bubblewrap (bwrap) is not installed — refusing to compile unsandboxed',
    JSON.stringify(d('1', false, true, false)));
  check('the network-bound refusal is unchanged, word for word, and still names the host',
    d('auto', false, false, false)
      === 'bubblewrap (bwrap) is not installed and the server is bound to 0.0.0.0, reachable from the network — refusing to compile unsandboxed. Install bubblewrap (or set TEXFLEET_SANDBOX=0 to accept that any project can read this machine\'s files).',
    JSON.stringify(d('auto', false, false, false)));

  // The Markdown refusals have to be actionable: an operator reading one in a
  // compile log must learn the cause and both ways out.
  const mdMissing = d('auto', false, true, true);
  check('the Markdown refusal names bubblewrap as the missing piece',
    /bubblewrap \(bwrap\) is not installed/.test(mdMissing ?? ''), JSON.stringify(mdMissing));
  check('it says WHY — pandoc reads bibliography:/csl: as filesystem paths',
    /bibliography:/.test(mdMissing ?? '') && /csl:/.test(mdMissing ?? ''), JSON.stringify(mdMissing));
  check('it admits the front-matter check is not enough on its own',
    /not enough on its own/.test(mdMissing ?? ''), JSON.stringify(mdMissing));
  // The .tex remedy is CONDITIONAL, and the label has to say so: an imported
  // Markdown-only repository has no .tex to point at, which is why the shipped
  // wording is "pointing this project at a .tex root also works IF IT HAS ONE"
  // and why installing bubblewrap leads.
  check('it offers installing bubblewrap, and a .tex root conditionally ("if it has one")',
    /Install bubblewrap/.test(mdMissing ?? '') && /\.tex root also works if it has one/.test(mdMissing ?? ''),
    JSON.stringify(mdMissing));

  const mdOff = d('0', true, true, true);
  check('with TEXFLEET_SANDBOX=0 the refusal says plainly that 0 no longer permits this',
    /TEXFLEET_SANDBOX=0 turns the compile sandbox off/.test(mdOff ?? ''), JSON.stringify(mdOff));
  check('and tells the operator to unset it rather than to install something they already have',
    /unset TEXFLEET_SANDBOX/.test(mdOff ?? ''), JSON.stringify(mdOff));
  check('the two Markdown refusals differ — the cause is not copy-pasted',
    mdOff !== mdMissing);

  // ---- cause: 'not-installed' (default) vs 'cannot-unshare' -------------
  // sandboxAvailable() used to probe `bwrap --version`, which answers "is it
  // installed" — the wrong question inside a container, where bwrap is
  // installed and simply cannot unshare. The packaged image printed
  // `compile sandbox: bubblewrap` at boot and then failed every compile with
  // an empty log. The probe is now the real capability, and `cause` carries
  // WHICH failure it was into the message.
  //
  // The default must reproduce the old bytes exactly, since the four checks
  // above pin them: an omitted `cause` is the only thing keeping every
  // existing call site (and every string assertion) unchanged.
  check('an omitted cause is identical to cause: not-installed (LaTeX, mode 1)',
    sandboxDecision({ mode: '1', available: false, loopback: true })
      === sandboxDecision({ mode: '1', available: false, loopback: true, cause: 'not-installed' }));
  check('an omitted cause is identical to cause: not-installed (Markdown)',
    sandboxDecision({ mode: 'auto', available: false, loopback: true, markdown: true })
      === sandboxDecision({ mode: 'auto', available: false, loopback: true, markdown: true, cause: 'not-installed' }));

  const unshare = (markdown) => sandboxDecision({
    mode: '1', available: false, loopback: true, markdown, host: '0.0.0.0', cause: 'cannot-unshare',
  });
  for (const [label, msg] of [['LaTeX', unshare(false)], ['Markdown', unshare(true)]]) {
    check(`${label}: cannot-unshare does NOT claim bubblewrap is missing`,
      !/is not installed/.test(msg ?? ''), JSON.stringify(msg));
    check(`${label}: cannot-unshare says it is installed but cannot create a namespace`,
      /installed but cannot create a namespace/.test(msg ?? ''), JSON.stringify(msg));
    // "Install bubblewrap" is useless advice to someone who already has it;
    // the actionable fix in a container is the run flags.
    check(`${label}: cannot-unshare names the --security-opt flags that fix it`,
      /--security-opt seccomp=unconfined/.test(msg ?? '')
      && /apparmor=unconfined/.test(msg ?? '')
      && /systempaths=unconfined/.test(msg ?? ''), JSON.stringify(msg));
  }
  check('the two causes produce different LaTeX text',
    sandboxDecision({ mode: '1', available: false, loopback: true })
      !== sandboxDecision({ mode: '1', available: false, loopback: true, cause: 'cannot-unshare' }));

  // sandboxReason() is what sandboxRefusal() feeds `cause` from. On this
  // machine bwrap works, so it must be null — a non-null answer here would
  // mean the live probe is reporting a working sandbox as broken, which is a
  // false negative that refuses compiles on a healthy host.
  check('sandboxReason() is null while the sandbox is usable',
    sandboxAvailable() === true && sandboxReason() === null,
    `available=${sandboxAvailable()} reason=${sandboxReason()}`);

  // markdown defaults to false, which is what keeps every existing caller —
  // and sandboxRefusal()'s own no-argument form — on the LaTeX rule.
  check('markdown defaults to false',
    sandboxDecision({ mode: '0', available: false, loopback: true }) === null);

  // And the live module, on this machine: MD5/MD7/MD8/MD11 compile real
  // Markdown here, so the requirement must be satisfied rather than merely
  // stated.
  if (sandboxAvailable()) {
    check('with bwrap present, sandboxRefusal() permits a Markdown compile',
      sandboxRefusal({ markdown: true }) === null, JSON.stringify(sandboxRefusal({ markdown: true })));
    check('and permits a LaTeX one, as before', sandboxRefusal() === null);
  } else {
    check('without bwrap, the live module refuses a Markdown compile',
      sandboxRefusal({ markdown: true }) !== null);
    skip('sandboxRefusal permits a Markdown compile', 'bubblewrap is not installed here');
  }

  // Everything above either drives the pure function or, on this machine,
  // reaches the live module only in the PERMITTING direction — bwrap is
  // installed here, so those last two checks pass no matter what the Markdown
  // branch says, and they did pass under the full inversion of it. The real
  // module reads TEXFLEET_SANDBOX once at load, so the only way to exercise
  // that read in the REFUSING direction is a child process with a different
  // environment. ~50 ms.
  //
  // Known gap, stated rather than assumed closed: this still does not cover
  // compiler.js's `sandboxRefusal({ markdown: md })` call site. A wrong
  // argument there — flag omitted, or `md` computed after the check instead of
  // before — would ship green. Catching that needs a second server started on
  // TEXFLEET_SANDBOX=0, which this suite (one server, bwrap present) cannot
  // do; it was verified by hand instead.
  {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import {sandboxRefusal} from './server/src/compile/sandbox.js';"
      + 'console.log(JSON.stringify({md: sandboxRefusal({markdown: true}), tex: sandboxRefusal()}));'],
    { cwd: process.cwd(), env: { ...process.env, TEXFLEET_SANDBOX: '0' }, encoding: 'utf8' });
    let out = null;
    try { out = JSON.parse(String(r.stdout ?? '').trim().split('\n').pop()); } catch { /* asserted below */ }
    const detail = JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr });
    check('a child process on TEXFLEET_SANDBOX=0 refuses a Markdown compile through the REAL module',
      out !== null && typeof out.md === 'string' && /TEXFLEET_SANDBOX=0/.test(out.md), detail);
    check('and permits a LaTeX one in that same process, so 0 still means "off" for LaTeX',
      out !== null && out.tex === null, detail);
  }
});

await group('#MD4  pandoc diagnostics become structured log entries', async () => {
  const { parsePandocLog } = await import('./server/src/compile/pandoclog.js');

  const yamlErr = `YAML parse exception at line 3, column 0,
while scanning a quoted scalar:
found unexpected document indicator`;
  const y = parsePandocLog(yamlErr, 'paper.md');
  check('a stage-1 failure produces exactly one error', y.counts.error === 1, JSON.stringify(y.counts));
  check('it is attributed to the Markdown root, not to a generated file',
    y.entries[0].file === 'paper.md', y.entries[0].file);
  check('pandoc\'s own line number is kept — it is a real .md line',
    y.entries[0].line === 3, String(y.entries[0].line));
  check('the full multi-line diagnostic survives as context',
    /found unexpected document indicator/.test(y.entries[0].context ?? ''), y.entries[0].context);

  const noLine = parsePandocLog('File nope.bib not found in resource path', 'paper.md');
  check('a diagnostic with no line still yields an error with line null',
    noLine.counts.error === 1 && noLine.entries[0].line === null, JSON.stringify(noLine.entries[0]));
  check('the message is the diagnostic itself, not a generic string',
    /nope\.bib/.test(noLine.entries[0].message), noLine.entries[0].message);

  const warned = parsePandocLog(
    "[WARNING] Citeproc: citation knuth1984 not found\n[WARNING] Citeproc: citation smith not found",
    'paper.md', { failed: false });
  check('a SUCCESSFUL stage 1 still surfaces its warnings',
    warned.counts.warning === 2 && warned.counts.error === 0, JSON.stringify(warned.counts));
  check('a missing citation names the key that is missing',
    /knuth1984/.test(warned.entries[0].message), warned.entries[0].message);

  const both = parsePandocLog("[WARNING] Citeproc: citation x not found\nsomething broke at line 9, column 2", 'paper.md');
  check('a failure with warnings reports the error first', both.entries[0].severity === 'error');
  check('and keeps the warning too', both.counts.warning === 1 && both.counts.error === 1,
    JSON.stringify(both.counts));
  check('the warning is present as a separate entry, so it is not lost',
    both.entries.some((e) => e.severity === 'warning'), JSON.stringify(both.entries));

  const secret = parsePandocLog('could not fetch https://u:ghp_aaaaaaaaaaaabbbb@example.com/x.bib', 'paper.md');
  check('secrets in a pandoc message are redacted before they reach the log',
    !/ghp_aaaaaaaaaaaabbbb/.test(JSON.stringify(secret)), JSON.stringify(secret.entries[0].message));

  const empty = parsePandocLog('', 'paper.md');
  check('an empty stderr still produces a legible error rather than nothing',
    empty.counts.error === 1 && empty.entries[0].message.length > 0, JSON.stringify(empty.entries[0]));

  // Finding 1: context is always a string, never null (to match parseLatexLog shape)
  const warnEntry = warned.entries[0];
  check('warning entry context is a string, not null', typeof warnEntry.context === 'string', `got ${typeof warnEntry.context}`);
  check('empty context is an empty string, not null', warnEntry.context === '', JSON.stringify(warnEntry));

  // Finding 2: multi-line warning continuations are not dropped
  const multiWarn = parsePandocLog(
    '[WARNING] Citeproc: citation knuth1984 not found\n  (see also smith1990)',
    'paper.md', { failed: false });
  check('a multi-line warning is not dropped',
    multiWarn.counts.warning === 1, `got ${multiWarn.counts.warning} warnings`);
  check('the continuation line is included in the warning message',
    /see also smith1990/.test(multiWarn.entries[0].message), multiWarn.entries[0].message);
  check('warning message does not include the [WARNING] tag',
    !/^\[WARNING\]/.test(multiWarn.entries[0].message), multiWarn.entries[0].message);

  // Finding 2: warning continuations are not misattributed as error messages
  // Use the ORIGINAL un-indented repro that the finding reported
  const warnPlusErr = parsePandocLog(
    '[WARNING] Could not fetch resource https://x/y.png\nConnectionFailure: timeout\nsomething broke at line 5, column 1',
    'paper.md', { failed: true });
  check('the real error line is present in the context',
    /something broke/.test(warnPlusErr.entries[0].context),
    warnPlusErr.entries[0].context);
  check('the complete stderr is the error context (including warning)',
    /Could not fetch resource/.test(warnPlusErr.entries[0].context) && /ConnectionFailure: timeout/.test(warnPlusErr.entries[0].context),
    warnPlusErr.entries[0].context);
  check('the error line number is extracted correctly',
    warnPlusErr.entries[0].line === 5, `got line ${warnPlusErr.entries[0].line}`);
  check('the warning is its own entry',
    warnPlusErr.counts.warning === 1 && warnPlusErr.counts.error === 1, JSON.stringify(warnPlusErr.counts));
  check('the warning message has no [WARNING] prefix',
    !/^\[WARNING\]/.test(warnPlusErr.entries[1].message),
    warnPlusErr.entries[1].message);
  check('context is always a string, never null',
    typeof warnPlusErr.entries[0].context === 'string' && typeof warnPlusErr.entries[1].context === 'string',
    `error context type: ${typeof warnPlusErr.entries[0].context}, warning context type: ${typeof warnPlusErr.entries[1].context}`);

  // Round 3: warning line numbers don't hijack error line numbers
  // A warning's position must not be extracted as the error's line number
  const yamlWarningHijack = parsePandocLog(
    '[WARNING] Could not parse YAML metadata at line 3, column 0\nsomething broke at line 42, column 7',
    'paper.md', { failed: true });
  check('error line number is from the error, not from a warning (42, not 3)',
    yamlWarningHijack.entries[0].line === 42, `got line ${yamlWarningHijack.entries[0].line}`);
  check('error message references the actual error line',
    /line 42/.test(yamlWarningHijack.entries[0].message), yamlWarningHijack.entries[0].message);

  // Common case: error with line number, no warnings
  const simpleError = parsePandocLog(
    'Error at line 15, column 3: unexpected closing bracket',
    'paper.md', { failed: true });
  check('a simple error extracts its line number correctly',
    simpleError.entries[0].line === 15, `got line ${simpleError.entries[0].line}`);
  check('line number extraction works without warnings',
    /line 15/.test(simpleError.entries[0].message), simpleError.entries[0].message);
});

await group('#MD5  a Markdown root compiles to PDF', async () => {
  // Its own principal: the shared `owner` has already spent most of the
  // 12-compile test quota, and starving the earlier groups is worse than
  // skipping this one.
  const u = await newUser('markdown');
  const mk = async (name, files) => {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}` } });
    for (const [path, content] of Object.entries(files)) {
      await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
    }
    return p;
  };
  const MD = (body) => `---\ntitle: Test\nauthor: A\ndate: 2026-01-01\n---\n\n${body}\n`;

  // Control: if a plain LaTeX compile fails, the toolchain is the problem.
  const ctlP = await mk('md-control', { 'main.tex': DOC('Control.') });
  const ctl = await u.api(`/api/projects/${ctlP.id}/compile`, { method: 'POST', body: {} });
  const toolchainOk = ctl.status?.startsWith('success');
  check('control: a LaTeX project still compiles', toolchainOk, `status=${ctl.status}`);
  if (!toolchainOk) { skip('markdown compile', 'TeX toolchain unavailable'); return; }

  const p = await mk('md-compile', { 'paper.md': MD('# Intro\n\nHello *world*.') });
  await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const why = markdownUnavailable(c.status, JSON.stringify(c.log ?? ''));
  if (why) { skip('markdown compile', why); return; }
  check('a markdown root compiles successfully', c.status?.startsWith('success'),
    `${c.status} ${JSON.stringify(c.log?.entries?.slice(0, 2))}`);
  check('a PDF was produced', c.pdf === true);
  const pdf = await u.call(`/api/projects/${p.id}/pdf`);
  check('the PDF is served', pdf.status === 200, `got ${pdf.status}`);

  const files = await u.api(`/api/projects/${p.id}/files`);
  check('the build directory never appears as project content',
    !files.some((f) => f.path.includes('.texfleet')), JSON.stringify(files.map((f) => f.path)));
  check('the generated PDF never appears as project content',
    !files.some((f) => f.path.endsWith('.pdf')), JSON.stringify(files.map((f) => f.path)));

  // A snapshot precedes every compile; the build must not enter it.
  const snaps = await u.api(`/api/projects/${p.id}/snapshots`);
  check('snapshots exist for the markdown project', Array.isArray(snaps) && snaps.length > 0);

  // Stage-1 failure must ABORT, not fall through to a stale intermediate.
  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'paper.md', content: '---\ntitle: "unterminated\n---\n\nVersion TWO\n' },
  });
  const broken = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a pandoc failure fails the compile', broken.status === 'failed', broken.status);
  check('and it reports at least one error rather than an empty log',
    (broken.log?.counts?.error ?? 0) >= 1, JSON.stringify(broken.log?.counts));
  check('the error is attributed to the .md the author is editing',
    broken.log?.entries?.[0]?.file === 'paper.md', broken.log?.entries?.[0]?.file);
  check('a failed stage 1 does not report a PDF', broken.pdf === false, String(broken.pdf));

  // A nested root must work: pandoc resolves bibliography: against its own dir.
  const np = await mk('md-nested', {
    'ms/paper.md': `---\ntitle: Nested\ndate: 2026-01-01\nbibliography: refs.bib\n---\n\nCited [@k1984].\n`,
    'ms/refs.bib': '@article{k1984, author={K, D}, title={LP}, journal={CJ}, year={1984}}\n',
  });
  await u.api(`/api/projects/${np.id}`, { method: 'PATCH', body: { root_file: 'ms/paper.md' } });
  const nc = await u.api(`/api/projects/${np.id}/compile`, { method: 'POST', body: {} });
  check('a nested markdown root compiles, resolving its bibliography',
    nc.status?.startsWith('success'), `${nc.status} ${JSON.stringify(nc.log?.entries?.slice(0, 2))}`);

  // The log-rebase path (compiler.js's `if (md) { ... }` after parseLatexLog):
  // a NESTED root's generated .tex lives at 'ms/.texfleet/paper.tex'
  // project-relative, but latexmk — chdir'd into 'ms' — sees and reports it as
  // '.texfleet/paper.tex'. Only the rebased, project-relative address may ever
  // reach an API response; the raw `{=latex}` block guarantees a real
  // file:line error latexlog can key on.
  const rb = await mk('md-rebase', {
    'ms/paper.md': `---\ntitle: Rebase\ndate: 2026-01-01\n---\n\nHello.\n\n\`\`\`{=latex}\n\\nosuchcommandxyz{foo}\n\`\`\`\n`,
  });
  await u.api(`/api/projects/${rb.id}`, { method: 'PATCH', body: { root_file: 'ms/paper.md' } });
  const rc = await u.api(`/api/projects/${rb.id}/compile`, { method: 'POST', body: {} });
  check('a LaTeX-level error inside a nested generated file is rebased to its project-relative address',
    rc.log?.entries?.some((e) => e.file === 'ms/.texfleet/paper.tex'), JSON.stringify(rc.log?.entries));
  check('and never reported at the local path latexmk saw inside its own chdir',
    !rc.log?.entries?.some((e) => e.file === '.texfleet/paper.tex'), JSON.stringify(rc.log?.entries));

  // The pandoc-warning-merge path: an unresolved citation still exits 0 and
  // the LaTeX compile still succeeds (citeproc degrades to a literal
  // "(nosuchkey?)"), so without merging pandoc's stderr warnings into the
  // final log this is a green compile that silently mistypeset a citation —
  // see the comment at compiler.js's stage-1-succeeded branch.
  const cw = await mk('md-citewarn', {
    'paper.md': `---\ntitle: CiteWarn\ndate: 2026-01-01\nbibliography: refs.bib\n---\n\nCited [@nosuchkey].\n`,
    'refs.bib': '@article{k1984, author={K, D}, title={LP}, journal={CJ}, year={1984}}\n',
  });
  await u.api(`/api/projects/${cw.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const cwc = await u.api(`/api/projects/${cw.id}/compile`, { method: 'POST', body: {} });
  check('an unresolved citation still compiles successfully', cwc.status?.startsWith('success'), cwc.status);
  check('but the unresolved citation survives into the final log as a warning',
    cwc.log?.entries?.some((e) => e.severity === 'warning' && /nosuchkey/.test(e.message)),
    JSON.stringify(cwc.log?.entries));

  // --data-dir must be pinned: HOME is the project, so pandoc's user data dir
  // would otherwise be inside it and a planted template would own the whole
  // preamble.
  //
  // The plant must go through the BINARY branch: '.latex' is not in TEXT_EXT
  // (store.js), so PUT decodes `content` as base64 (Buffer.from(content,
  // 'base64')). A raw string here decodes to noise pandoc rejects as invalid
  // UTF-8 — the compile then fails for an unrelated reason and this check
  // passes by accident, which is exactly what happened before this fix.
  //
  // The template references a package that does not exist. With --data-dir
  // pinned, pandoc never looks inside the project for a user template — it
  // uses its OWN built-in default, which has no such package — so the compile
  // SUCCEEDS and the log never mentions the marker. If the pin were ever
  // removed, pandoc would emit the planted template verbatim, LaTeX would
  // fail to find the package, and BOTH assertions below would flip — proved
  // by actually doing it: delete '--data-dir=/nonexistent' from the pandoc
  // argv in server/src/compile/compiler.js and both checks go red.
  //
  // A raw-PDF byte search was rejected: pdfTeX compresses PDF content
  // streams, so typeset text — even a successfully hijacked marker actually
  // rendered onto the page — is not findable by grepping the PDF's bytes. The
  // compile log is the only place a hijack is observable from the API.
  const HIJACK_TEMPLATE =
    '\\documentclass{article}\n\\usepackage{hijackedmarkerpkg}\n\\begin{document}\n$body$\n\\end{document}\n';
  const hj = await mk('md-datadir', { 'paper.md': MD('Innocuous prose.') });
  const plant = await u.call(`/api/projects/${hj.id}/file`, {
    method: 'PUT',
    body: {
      path: '.local/share/pandoc/templates/default.latex',
      content: Buffer.from(HIJACK_TEMPLATE).toString('base64'),
    },
  });
  check('the hostile template was actually planted (proves the plant itself, not just its absence of effect)',
    plant.ok, `status=${plant.status} ${JSON.stringify(plant.json)}`);
  // Read back the actual bytes rather than trusting the 200: '.latex' is not in
  // TEXT_EXT today, so this PUT took the binary (base64-decode) branch — but if
  // TEXT_EXT ever grows to include it (plausible; '.ltx' is already there),
  // setTextContent would store the base64 STRING verbatim instead, the plant
  // would be garbage bytes, and since the compile below never reads the plant
  // (that's the whole point of --data-dir) both checks after it would stay
  // green while testing nothing. A byte-identical read-back catches that.
  const plantedBack = await fetch(
    BASE + `/api/projects/${hj.id}/file?path=${encodeURIComponent('.local/share/pandoc/templates/default.latex')}`,
    { headers: { cookie: u.cookie } });
  const plantedBuf = plantedBack.ok ? Buffer.from(await plantedBack.arrayBuffer()) : null;
  check('the planted template reads back byte-identical to what was written',
    plantedBuf?.equals(Buffer.from(HIJACK_TEMPLATE)) === true,
    plantedBuf ? `got ${plantedBuf.length} bytes, want ${HIJACK_TEMPLATE.length}` : `status=${plantedBack.status}`);
  await u.api(`/api/projects/${hj.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const hc = await u.api(`/api/projects/${hj.id}/compile`, { method: 'POST', body: {} });
  check('--data-dir is pinned: the compile succeeds using pandoc\'s OWN default template',
    hc.status?.startsWith('success'), `${hc.status} ${JSON.stringify(hc.log?.entries?.slice(0, 2))}`);
  check('--data-dir is pinned: the planted template\'s package never reaches the compile log',
    !JSON.stringify(hc.log ?? '').includes('hijackedmarkerpkg'), JSON.stringify(hc.log));

  // Front-matter path refusal is wired into the compile path: a document with
  // bibliography: ../../../etc/passwd must fail the compile, with the refusal
  // text in the log, before pandoc is ever spawned.
  const badBib = await mk('md-bad-bib', {
    'paper.md': `---\ntitle: Dangerous\ndate: 2026-01-01\nbibliography: ../../../etc/passwd\n---\n\nBody.\n`,
  });
  await u.api(`/api/projects/${badBib.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const badBibCompile = await u.api(`/api/projects/${badBib.id}/compile`, { method: 'POST', body: {} });
  check('a document with traversing bibliography: fails the compile', badBibCompile.status === 'failed', badBibCompile.status);
  check('the refusal text reaches the compile log',
    JSON.stringify(badBibCompile.log ?? '').includes('must be a path inside the project'),
    JSON.stringify(badBibCompile.log?.entries?.slice(0, 2)));

  // The same document, byte-identical except for ONE blank line before the
  // fence. pandoc honours a yaml_metadata_block anywhere a blank line precedes
  // it and merges it into the document's metadata, so this dereferences the
  // path exactly as the case above does — measured against pandoc 3.1.3, where
  // a sibling project's .bib landed in the generated LaTeX and the compile
  // reported success with zero errors. The scanner used to look at the first
  // block only, and only if it began on line 1.
  const offsetBib = await mk('md-bad-bib-offset', {
    'paper.md': `\n---\ntitle: Dangerous\ndate: 2026-01-01\nbibliography: ../../../etc/passwd\n---\n\nBody.\n`,
  });
  await u.api(`/api/projects/${offsetBib.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const offsetCompile = await u.api(`/api/projects/${offsetBib.id}/compile`, { method: 'POST', body: {} });
  check('a traversing bibliography: in a block that does not start on line 1 also fails the compile',
    offsetCompile.status === 'failed', offsetCompile.status);
  check('and its refusal text reaches the compile log too',
    JSON.stringify(offsetCompile.log ?? '').includes('must be a path inside the project'),
    JSON.stringify(offsetCompile.log?.entries?.slice(0, 2)));
  // "It failed" is NOT enough on its own here, and this is the check that
  // proves it: with the block-enumeration bug present, the compile also
  // failed — but with pandoc's OWN "Could not determine bibliography format
  // for ../../../etc/passwd", which pandoc can only say after it has opened
  // and read the file. A red compile that read /etc/passwd on the way is the
  // vulnerability, not the fix. The refusal must land BEFORE pandoc runs.
  check('and pandoc never opened the file: its own bibliography-format error is absent',
    !JSON.stringify(offsetCompile.log ?? '').includes('Could not determine bibliography format'),
    JSON.stringify(offsetCompile.log?.entries?.slice(0, 2)));

  // read_build_source hands an agent the manuscript's full text — the same
  // disclosure read_file makes — so it owes the same audit row. It shipped
  // without one on either belt. Read from `hj`, not `p`: `p`'s last compile
  // was the deliberately broken one, and a failed stage 1 leaves no generated
  // .tex behind to read.
  const bsTok = await u.api(`/api/projects/${hj.id}/tokens`, {
    method: 'POST', body: { name: 'build-source-reader', scopes: 'read' },
  });
  const bsMcp = mcpClient(bsTok.token);
  const bs = await bsMcp.callJson('read_build_source', {});
  check('MCP read_build_source returns the generated .tex',
    JSON.stringify(bs).includes('.texfleet/paper.tex'), JSON.stringify(bs).slice(0, 160));
  const bsAudit = await u.api(`/api/projects/${hj.id}/audit`);
  check('and it is attributed in the audit log, like read_file',
    bsAudit.some((r) => r.action === 'read_build_source'),
    JSON.stringify(bsAudit.map((r) => r.action).slice(0, 12)));
  check('the audit row names the agent, not a bare user principal',
    bsAudit.some((r) => r.action === 'read_build_source' && /^agent:/.test(r.principal)),
    JSON.stringify(bsAudit.filter((r) => r.action === 'read_build_source')));
});

await group('#MD6  front-matter paths cannot escape the project', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  const fm = (body) => `---\n${body}\n---\n\nBody.\n`;

  check('a plain relative bibliography is allowed',
    frontMatterPathRefusal(fm('bibliography: refs.bib')) === null);
  check('a subdirectory bibliography is allowed',
    frontMatterPathRefusal(fm('bibliography: bib/refs.bib')) === null);
  check('a quoted value is allowed', frontMatterPathRefusal(fm('bibliography: "refs.bib"')) === null);
  check('a document with no front matter is allowed', frontMatterPathRefusal('# Just a heading\n') === null);
  check('a document with no bibliography key is allowed',
    frontMatterPathRefusal(fm('title: T')) === null);

  check('a traversing bibliography is refused',
    frontMatterPathRefusal(fm('bibliography: ../../../etc/passwd')) !== null);
  check('an absolute bibliography is refused',
    frontMatterPathRefusal(fm('bibliography: /etc/passwd')) !== null);
  check('a traversing csl is refused',
    frontMatterPathRefusal(fm('csl: ../../secrets/style.csl')) !== null);

  // A THIRD key. The module said "exactly two" for four hardening rounds;
  // `citation-abbreviations:` dereferences a path in its plainest spelling and
  // walked past the scanner untouched. Measured against pandoc 3.1.3: an
  // absolute path to a missing file fails the run with "withBinaryFile: does
  // not exist", an existing one exits 0, and a traversal to a non-JSON file
  // quotes that file's own BYTES back on stderr ("not a valid json value at
  // 'SECRET-SENTINEL'"), which pandoclog.js then lifts into the compile log —
  // a content read, not an existence oracle. All 22 plausible path-valued
  // metadata keys were probed the same way; template, reference-doc,
  // metadata-file, resource-path, lua-filter and the rest are inert as
  // metadata. Three is measured, not assumed.
  check('a traversing citation-abbreviations is refused',
    frontMatterPathRefusal(fm('citation-abbreviations: ../../other-project/files/x.json')) !== null);
  check('an absolute citation-abbreviations is refused',
    frontMatterPathRefusal(fm('citation-abbreviations: /etc/passwd')) !== null);
  check('the refusal names the third key, so the log says which one it was',
    /citation-abbreviations/.test(frontMatterPathRefusal(fm('citation-abbreviations: /etc/passwd')) ?? ''));
  check('a file: URL on the third key is refused too',
    frontMatterPathRefusal(fm('citation-abbreviations: file:///etc/passwd')) !== null);
  check('a relative citation-abbreviations still compiles — the key is not blanket-refused',
    frontMatterPathRefusal(fm('citation-abbreviations: abbrev.json')) === null);
  check('the third key is scanned in a later block as well, like the first two',
    frontMatterPathRefusal(
      '---\ntitle: T\n---\n\nProse.\n\n---\ncitation-abbreviations: ../../x/files/a.json\n---\n\nBody.\n') !== null);
  check('a traversing entry inside a flow list is refused',
    frontMatterPathRefusal(fm('bibliography: [ok.bib, ../../../etc/passwd]')) !== null);
  check('a traversing entry inside a block list is refused',
    frontMatterPathRefusal(fm('bibliography:\n  - ok.bib\n  - ../../../etc/passwd')) !== null);
  check('the refusal names the offending key', /bibliography/.test(
    frontMatterPathRefusal(fm('bibliography: /etc/passwd')) ?? ''));
  check('a key of the same name AFTER the front matter is not scanned',
    frontMatterPathRefusal('# H\n\nbibliography: /etc/passwd\n') === null);

  check('a file:// URL with an absolute path is refused',
    frontMatterPathRefusal(fm('bibliography: file:///etc/passwd')) !== null);
  check('a file:// URL with traversal is refused',
    frontMatterPathRefusal(fm('bibliography: file://../../other/files/refs.bib')) !== null);
  check('https:// URLs still pass through',
    frontMatterPathRefusal(fm('bibliography: https://example.com/refs.bib')) === null);

  check('a file: URL with one slash is refused',
    frontMatterPathRefusal(fm('bibliography: file:/etc/passwd')) !== null);
  check('a file: URL is refused case-insensitively',
    frontMatterPathRefusal(fm('bibliography: FILE:/etc/passwd')) !== null);
  check('a file: URL with a relative name is refused',
    frontMatterPathRefusal(fm('bibliography: file:relative.bib')) !== null);
  check('a legitimate colon in a relative name still passes',
    frontMatterPathRefusal(fm('bibliography: my:file.bib')) === null);
  check('a backslash path is still allowed',
    frontMatterPathRefusal(fm('bibliography: C:\\refs.bib')) === null);
  check('a leading-dots filename is not traversal',
    frontMatterPathRefusal(fm('bibliography: ..foo.bib')) === null);

  // Everything above goes through fm(), which PINS the fence to line 1 — and
  // that is exactly what hid the hole this group is now guarding. pandoc's
  // yaml_metadata_block is not the "front matter" of a static-site generator:
  // a block may appear ANYWHERE preceded by a blank line (or straight after a
  // previous block's terminator), and pandoc MERGES every one of them into a
  // single metadata map. So each case below writes its own source instead of
  // using fm(), and every shape here was measured against pandoc 3.1.3 as
  // ACTUALLY dereferencing the path (a sibling project's .bib landed in the
  // generated LaTeX) before this check was extended to cover it.
  const TRAV = '../../other-project/files/refs.bib';

  check('a block that does not start on line 1 is scanned (leading blank line)',
    frontMatterPathRefusal(`\n---\ntitle: T\nbibliography: ${TRAV}\n---\n\nBody.\n`) !== null);
  check('a SECOND block after a legitimate first one is scanned',
    frontMatterPathRefusal(
      `---\ntitle: T\n---\n\nProse.\n\n---\nbibliography: ${TRAV}\n---\n\nBody.\n`) !== null);
  check('a later block is scanned for csl: too, not only bibliography:',
    frontMatterPathRefusal(
      `---\ntitle: T\n---\n\nProse.\n\n---\ncsl: ${TRAV}\n---\n\nBody.\n`) !== null);
  // Measured: pandoc honours a block opening on the line straight after a
  // terminator, with no blank line anywhere in the document.
  check('a block opening right after a "..." terminator is scanned',
    frontMatterPathRefusal(`---\ntitle: T\n...\n---\nbibliography: ${TRAV}\n---\n\nBody.\n`) !== null);
  check('a block opening right after a "---" terminator is scanned',
    frontMatterPathRefusal(`---\ntitle: T\n---\n---\nbibliography: ${TRAV}\n---\n\nBody.\n`) !== null);

  check('a multi-line flow sequence is scanned',
    frontMatterPathRefusal(`---\ntitle: T\nbibliography: [\n  ok.bib,\n  ${TRAV}\n]\n---\n\nBody.\n`) !== null);
  check('a folded block scalar (>) is scanned',
    frontMatterPathRefusal(`---\ntitle: T\nbibliography: >\n  ${TRAV}\n---\n\nBody.\n`) !== null);
  check('a literal block scalar (|) is scanned',
    frontMatterPathRefusal(`---\ntitle: T\nbibliography: |\n  ${TRAV}\n---\n\nBody.\n`) !== null);
  check('a block scalar with a chomping indicator (>-) is scanned',
    frontMatterPathRefusal(`---\ntitle: T\nbibliography: >-\n  ${TRAV}\n---\n\nBody.\n`) !== null);

  // The multi-line forms must not become blanket refusals: a safe value
  // written in any of them still has to compile.
  check('a multi-line flow sequence of safe paths is still allowed',
    frontMatterPathRefusal('---\ntitle: T\nbibliography: [\n  a.bib,\n  bib/b.bib\n]\n---\n\nBody.\n') === null);
  check('a folded block scalar holding a safe path is still allowed',
    frontMatterPathRefusal('---\ntitle: T\nbibliography: >\n  bib/refs.bib\n---\n\nBody.\n') === null);
  check('a second block holding only safe values is still allowed',
    frontMatterPathRefusal('---\ntitle: T\n---\n\nProse.\n\n---\nbibliography: refs.bib\n---\n\nBody.\n') === null);
  check('an unterminated block is still not scanned (pandoc treats it as prose)',
    frontMatterPathRefusal(`\n---\nbibliography: ${TRAV}\n\nBody with no closing fence.\n`) === null);
});

await group('#MD7  SyncTeX maps against the generated .tex for a Markdown root', async () => {
  const u = await newUser('md-synctex');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `md-synctex ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT',
    body: { path: 'paper.md', content: '---\ntitle: S\ndate: 2026-01-01\n---\n\n# One\n\nBody text here.\n' },
  });
  await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  // Skip only when this machine genuinely cannot compile Markdown. Skipping on
  // ANY non-success — which is what this line used to do — hid every real
  // regression in the SyncTeX-against-generated-source path behind a green run.
  const why = markdownUnavailable(c.status, JSON.stringify(c.log ?? ''));
  if (why) { skip('markdown synctex', why); return; }
  check('setup: the markdown project compiles', c.status?.startsWith('success'),
    `${c.status} ${JSON.stringify(c.log?.entries?.slice(0, 2))}`);
  if (!c.status?.startsWith('success')) return;

  const { compiledRoot } = await import('./server/src/docformat.js');
  const gen = compiledRoot({ root_file: 'paper.md' });
  check('the compiled root is the generated file', gen === '.texfleet/paper.tex', gen);

  const view = await u.call(
    `/api/projects/${p.id}/synctex/view?file=${encodeURIComponent(gen)}&line=8`);
  check('forward SyncTeX resolves a generated-source line to a page',
    view.ok && view.json?.page >= 1, `${view.status} ${JSON.stringify(view.json)}`);

  // Use coordinates from forward mapping to ensure they land on actual text
  const page = view.json?.page ?? 1;
  const x = view.json?.x ?? 72;
  const y = view.json?.y ?? 72;
  const edit = await u.call(`/api/projects/${p.id}/synctex/edit?page=${page}&x=${Math.round(x)}&y=${Math.round(y)}`);
  check('reverse SyncTeX resolves a PDF point back into the generated source',
    edit.ok && typeof edit.json?.file === 'string', `${edit.status} ${JSON.stringify(edit.json)}`);
  check('and it names the generated file, not the .md',
    edit.ok && edit.json.file.includes('.texfleet'), JSON.stringify(edit.json?.file));
});

await group('#MD8  the generated source is readable, and only readable', async () => {
  const u = await newUser('md-buildsrc');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `md-buildsrc ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'paper.md', content: '---\ntitle: B\ndate: 2026-01-01\n---\n\nUnique-Body-Marker\n' },
  });
  await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });

  const before = await u.call(`/api/projects/${p.id}/build/source`);
  check('before any compile there is no generated source', before.status === 404, `got ${before.status}`);

  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });

  // These checks do not depend on the compile above succeeding — they were
  // previously stranded behind the skip guard below, so on any machine without
  // pandoc they vanished with no signal, even though they guard the untouched-
  // LaTeX-path invariant (and, for the write/non-member checks, don't even
  // touch the compile's outcome). Hoisted above the guard; no new assertions.

  // A LaTeX project has no generated source — the root file IS the source.
  const t = await mkProject('buildsrc-latex', { 'main.tex': DOC('x') });
  const tr = await owner.call(`/api/projects/${t.id}/build/source`);
  check('a LaTeX project reports no generated source', tr.status === 404, `got ${tr.status}`);

  // Read-only: there is no write route, and the ordinary one still refuses
  // ('.texfleet' is a reserved path component regardless of whether anything
  // has been compiled into it yet).
  const w = await u.call(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: '.texfleet/paper.tex', content: 'nope' },
  });
  check('the generated source is not writable through the file route', w.status >= 400, `got ${w.status}`);

  // Membership is enforced in the auth preHandler before the route body runs,
  // so this is refused independent of the compile's outcome too.
  const nonMember = await stranger.call(`/api/projects/${p.id}/build/source`);
  check('a non-member cannot read the generated source', nonMember.status >= 400, `got ${nonMember.status}`);

  // Same rule as #MD5 and #MD7: "this machine cannot compile Markdown" is a
  // skip, everything else is a failure. The old `!success -> skip` turned a
  // broken generated-source path into a green run.
  const why = markdownUnavailable(c.status, JSON.stringify(c.log ?? ''));
  if (why) { skip('generated source', why); return; }
  check('setup: the markdown project compiles', c.status?.startsWith('success'),
    `${c.status} ${JSON.stringify(c.log?.entries?.slice(0, 2))}`);
  if (!c.status?.startsWith('success')) return;

  const r = await u.call(`/api/projects/${p.id}/build/source`);
  check('after a compile the generated source is served', r.ok, `got ${r.status}`);
  check('it names the generated file', r.json?.path === '.texfleet/paper.tex', r.json?.path);
  check('it is real LaTeX', /\\documentclass/.test(r.json?.text ?? ''), (r.json?.text ?? '').slice(0, 60));
  check('it contains the author\'s body text', /Unique-Body-Marker/.test(r.json?.text ?? ''));
});

await group('#MD10  a new project can start as Markdown', async () => {
  const u = await newUser('md-new');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `md-new ${uniq}`, format: 'markdown' } });
  check('a markdown project is created with a .md root', p.root_file === 'main.md', p.root_file);
  const files = await u.api(`/api/projects/${p.id}/files`);
  check('it is seeded with main.md', files.some((f) => f.path === 'main.md'), JSON.stringify(files.map((f) => f.path)));
  check('and NOT with main.tex', !files.some((f) => f.path === 'main.tex'));
  const seed = await u.api(`/api/projects/${p.id}/file?path=main.md`);
  check('the seed has YAML front matter, so pandoc treats it as a document',
    /^---\r?\n/.test(seed.content ?? ''), (seed.content ?? '').slice(0, 40));
  check('the seed pins a date, so the build is reproducible',
    /^date:/m.test(seed.content ?? ''));

  const d = await u.api('/api/projects', { method: 'POST', body: { name: `md-default ${uniq}` } });
  check('the default is still LaTeX', d.root_file === 'main.tex', d.root_file);
  const df = await u.api(`/api/projects/${d.id}/files`);
  check('and it is still seeded with main.tex', df.some((f) => f.path === 'main.tex'));

  const bogus = await u.api('/api/projects', { method: 'POST', body: { name: `md-bogus ${uniq}`, format: 'wat' } });
  check('an unknown format falls back to LaTeX rather than erroring',
    bogus.root_file === 'main.tex', bogus.root_file);
});

await group('#MD11  agents can read the generated source', async () => {
  const u = await newUser('md-agent');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `md-agent ${uniq}`, format: 'markdown' } });
  const tok = await u.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'md', scopes: 'read,compile' },
  });
  const mcp = mcpClient(tok.token);

  const tools = await mcp.listTools();
  check('read_build_source is offered under the read scope',
    tools.includes('read_build_source'), JSON.stringify(tools));

  const before = await mcp.callJson('read_build_source', {});
  check('before a compile it reports there is nothing yet, rather than throwing',
    typeof before?.error === 'string', JSON.stringify(before));

  const c = await mcp.callJson('compile', { draft: true });

  // Compile-independent, so hoisted above the skip guard below: a LaTeX
  // project must get a legible refusal, not an empty result, and this doesn't
  // touch `p` or `c` at all. Previously stranded behind the guard, where it
  // vanished with no signal on any machine without pandoc.
  const tp = await u.api('/api/projects', { method: 'POST', body: { name: `md-agent-tex ${uniq}` } });
  const ttok = await u.api(`/api/projects/${tp.id}/tokens`, { method: 'POST', body: { name: 'tex', scopes: 'read' } });
  const tex = await mcpClient(ttok.token).callJson('read_build_source', {});
  check('a LaTeX project explains that its root IS the source',
    /read_file/.test(tex?.error ?? ''), JSON.stringify(tex));

  // This DOES compile the seeded DEMO_MAIN_MD end to end (format: 'markdown'
  // above seeds `p` with it). Same idiom as #MD5: distinguish "toolchain
  // absent" (skip) from "this document is broken" (fail), rather than
  // skipping on any non-success — otherwise a future edit to DEMO_MAIN_MD that
  // breaks the pandoc stage would leave this green while every new Markdown
  // user's first compile fails.
  const failMsg = JSON.stringify(c.errors ?? '');
  const why = markdownUnavailable(c.status, failMsg);
  if (why) { skip('agent build source', why); return; }
  check('the seeded markdown project compiles successfully', c.status?.startsWith('success'), `${c.status} ${failMsg}`);
  if (!c.status?.startsWith('success')) return;

  const after = await mcp.callJson('read_build_source', {});
  check('after a compile an agent can read the generated LaTeX',
    /\\documentclass/.test(after?.text ?? ''), JSON.stringify(after).slice(0, 120));
  check('and it is told which file that is', after?.path === '.texfleet/main.tex', after?.path);
});

await group('#MD14  slash commands are expanded for the project\'s document format', async () => {
  // §8 listed commands.js as a deliverable of the Markdown work and it was
  // never touched. Typed on a Markdown project, /fix_build sent the model to
  // read_file the file the error names — the generated .tex inside the
  // reserved .texfleet directory, which read_file refuses with a message about
  // .git that never mentions read_build_source — and /check_grammar told it to
  // review "the project's .tex sources" and to ignore lines starting with '%',
  // which in Markdown is ordinary visible prose.
  //
  // Driven through the pure exported function, like #V-rootdetect drives
  // pickRootFile: the alternative is a live model run per command per format,
  // which measures the model rather than the prompt.
  const { expandCommand, listCommands } = await import('./server/src/assistant/commands.js');
  const tex = (c) => expandCommand(c, { markdown: false });
  const mdp = (c) => expandCommand(c, { markdown: true });

  check('an unknown /name still expands to null in both formats',
    tex('/nosuchcommand') === null && mdp('/nosuchcommand') === null);
  check('and a plain message is not a command', mdp('fix my build please') === null);

  // /fix_build — the site that hard-errored.
  check('/fix_build sends a Markdown project to read_build_source',
    /read_build_source/.test(mdp('/fix_build')), 'no read_build_source in the markdown expansion');
  check('and tells it the generated file is reserved, not editable',
    /\.texfleet/.test(mdp('/fix_build')) && /read_file cannot open that path/.test(mdp('/fix_build')));
  check('and says to fix the MARKDOWN, not the generated file',
    /fix the MARKDOWN/.test(mdp('/fix_build')));
  check('/fix_build on LaTeX still says to read_file the file the error names',
    /read_file the file it names/.test(tex('/fix_build')));
  check('and the LaTeX expansion never mentions read_build_source or pandoc',
    !/read_build_source|pandoc/.test(tex('/fix_build')));

  // /check_grammar — the '%' clause and the .tex sweep.
  check('/check_grammar tells a Markdown run that % is prose, not a comment',
    /no '%' comment in Markdown/.test(mdp('/check_grammar')), mdp('/check_grammar'));
  check('and to skip the YAML front matter as metadata',
    /front matter/.test(mdp('/check_grammar')));
  check('and sweeps .md rather than .tex sources',
    /Markdown sources \(\.md\)/.test(mdp('/check_grammar')) && !/\.tex sources/.test(mdp('/check_grammar')));
  check('/check_grammar on LaTeX still says to ignore comment lines starting with %',
    /Ignore comment lines starting with %/.test(tex('/check_grammar')));

  // /check_refs, /check_method, /tighten — the other three named sites.
  check('/check_refs points a Markdown run at the front matter\'s bibliography: key',
    /bibliography:/.test(mdp('/check_refs')) && /front matter/.test(mdp('/check_refs')));
  check('and flags pandoc-crossref syntax, which this server cannot resolve',
    /pandoc-crossref/.test(mdp('/check_refs')));
  check('/check_refs on LaTeX still collects \\label and .bib keys',
    /every \\label\{\.\.\.\} defined/.test(tex('/check_refs')) && /\.bib files/.test(tex('/check_refs')));
  check('/check_method sorts prose as .md on a Markdown project',
    /prose \(\.md/.test(mdp('/check_method')) && !/prose \(\.tex\)/.test(mdp('/check_method')));
  check('and does not tell it a \\%-commented LaTeX line is inert',
    !/%-commented LaTeX line/.test(mdp('/check_method')), mdp('/check_method').slice(-900));
  check('/tighten offers .md files when no file is named',
    /project's \.md files/.test(mdp('/tighten')));
  check('and protects the front matter rather than the preamble',
    /front matter/.test(mdp('/tighten paper.md')) && !/the preamble/.test(mdp('/tighten paper.md')));

  // Fence: the LaTeX expansions are what e2e-assistant-live and every existing
  // /command run have been measured against. Prove the branch did not move
  // them, by checking the clauses that only the LaTeX arm can produce.
  //
  // Each row carries TWO invocations, and that is the point. This fence used to
  // reuse one invocation for both arms, including `/tighten paper.tex` — which
  // made "no LaTeX clause reaches the Markdown arm" assert that naming a .tex
  // file on a Markdown project must produce Markdown wording. That is the
  // defect, written down as a test: a .tex file argument SHOULD get the LaTeX
  // preserve list whatever the project's root is. The Markdown arm therefore
  // gets an invocation that is genuinely Markdown all the way down.
  const latexOnly = [
    ['/check_grammar', '/check_grammar', 'Read LaTeX as LaTeX, not as English'],
    ['/check_refs', '/check_refs', 'A line whose content is preceded by an unescaped %'],
    ['/check_method', '/check_method', 'prose (.tex)'],
    ['/tighten paper.tex', '/tighten paper.md', 'comments starting with %, and the preamble'],
  ];
  check('fence: every LaTeX-only clause survives in the LaTeX arm',
    latexOnly.every(([t, , s]) => tex(t).includes(s)),
    JSON.stringify(latexOnly.filter(([t, , s]) => !tex(t).includes(s))));
  check('fence: and none of them leaks into the Markdown arm',
    latexOnly.every(([, m, s]) => !mdp(m).includes(s)),
    JSON.stringify(latexOnly.filter(([, m, s]) => mdp(m).includes(s))));

  // No ctx at all must still produce the LaTeX prompt: expandCommand is
  // exported and a future caller may not pass one.
  check('no ctx degrades to the LaTeX expansion rather than throwing',
    expandCommand('/fix_build') === tex('/fix_build'));

  // A command that operates on ONE NAMED FILE must branch on THAT FILE, not on
  // the project. The first cut of this change keyed both on the project, so
  // `/check_grammar appendix.tex` on a Markdown-rooted project told the model
  // "there is no '%' comment, a line starting with % is visible prose" about a
  // file where % IS a comment — newly wrong guidance for a case that had been
  // right. A project is not only its root: a Markdown root can \input .tex.
  //
  // Both directions, because this pair has now been wrong in both.
  const MD_WORDING = /no '%' comment in Markdown/;
  const TEX_WORDING = /Ignore comment lines starting with %/;
  check('/check_grammar on a .tex file gets the LaTeX wording even on a Markdown project',
    TEX_WORDING.test(mdp('/check_grammar appendix.tex')) && !MD_WORDING.test(mdp('/check_grammar appendix.tex')),
    mdp('/check_grammar appendix.tex'));
  check('/check_grammar on a .md file gets the Markdown wording even on a LaTeX project',
    MD_WORDING.test(tex('/check_grammar chapter.md')) && !TEX_WORDING.test(tex('/check_grammar chapter.md')),
    tex('/check_grammar chapter.md'));

  const MD_PRESERVE = /YAML front matter at the top of the file, byte for byte/;
  const TEX_PRESERVE = /comments starting with %, and the preamble/;
  check('/tighten on a .tex file preserves % comments and the preamble, on a Markdown project',
    TEX_PRESERVE.test(mdp('/tighten appendix.tex')) && !MD_PRESERVE.test(mdp('/tighten appendix.tex')),
    mdp('/tighten appendix.tex'));
  check('/tighten on a .md file preserves the front matter, on a LaTeX project',
    MD_PRESERVE.test(tex('/tighten chapter.md')) && !TEX_PRESERVE.test(tex('/tighten chapter.md')),
    tex('/tighten chapter.md'));

  // With NO file named there is nothing to key on but the project, and the
  // sweep/ask clauses are about the project's corpus either way.
  check('with no file named, /check_grammar still follows the project format',
    MD_WORDING.test(mdp('/check_grammar')) && TEX_WORDING.test(tex('/check_grammar')));
  check('with no file named, /tighten still offers the project format\'s files',
    /project's \.md files/.test(mdp('/tighten')) && /project's \.tex files/.test(tex('/tighten')));

  // /check_method takes an argument too, but it is documented as "a topic or a
  // file" and is usually a topic — and its branched clauses describe the whole
  // corpus this audit sorts, not one file. Keying them on the argument would
  // announce "prose (.tex)" for a project whose prose is entirely .md merely
  // because the user named one .tex file. It stays project-keyed on purpose.
  check('/check_method keeps the project corpus wording when given a .tex focus on a Markdown project',
    /prose \(\.md/.test(mdp('/check_method appendix.tex')), mdp('/check_method appendix.tex').slice(0, 400));
  check('...and still narrows the audit to what was named',
    /appendix\.tex/.test(mdp('/check_method appendix.tex')));
  check('/check_method with a plain topic is unaffected in either format',
    /prose \(\.md/.test(mdp('/check_method the estimator')) && /prose \(\.tex\)/.test(tex('/check_method the estimator')));

  // An argument neither format claims falls back the way docFormat itself
  // does — not recognisably Markdown means LaTeX — which is also what every
  // file argument got before this branch existed.
  check('a file argument with an unrecognised extension falls back to the LaTeX wording',
    TEX_WORDING.test(mdp('/check_grammar notes.txt')), mdp('/check_grammar notes.txt'));

  // .rmd/.qmd are MARKDOWN MARKUP even though they are not compilable roots —
  // YAML front matter, [@key] citations, fenced code, no '%' comment. Keying
  // the file branch on isMarkdownRoot alone (which excludes them on purpose,
  // because knitting means executing project code) sent them to the LaTeX
  // wording, so /tighten was told to preserve a preamble and '%' comments in a
  // file whose untouchable part is its front matter. That is the same harm the
  // file branch exists to prevent, reached through a different extension.
  //
  // Both directions and both commands, since this is the second regression of
  // this exact shape.
  for (const ext of ['rmd', 'qmd']) {
    check(`/check_grammar on a .${ext} file gets the Markdown wording on a LaTeX project`,
      MD_WORDING.test(tex(`/check_grammar chapter.${ext}`)) && !TEX_WORDING.test(tex(`/check_grammar chapter.${ext}`)),
      tex(`/check_grammar chapter.${ext}`));
    check(`/check_grammar on a .${ext} file keeps the Markdown wording on a Markdown project`,
      MD_WORDING.test(mdp(`/check_grammar chapter.${ext}`)), mdp(`/check_grammar chapter.${ext}`));
    check(`/tighten on a .${ext} file preserves the front matter, not a preamble, on a LaTeX project`,
      MD_PRESERVE.test(tex(`/tighten chapter.${ext}`)) && !TEX_PRESERVE.test(tex(`/tighten chapter.${ext}`)),
      tex(`/tighten chapter.${ext}`));
    check(`/tighten on a .${ext} file preserves the front matter on a Markdown project too`,
      MD_PRESERVE.test(mdp(`/tighten chapter.${ext}`)), mdp(`/tighten chapter.${ext}`));
    check(`.${ext} matches case-insensitively, like every other extension test here`,
      MD_WORDING.test(tex(`/check_grammar CHAPTER.${ext.toUpperCase()}`)),
      tex(`/check_grammar CHAPTER.${ext.toUpperCase()}`));
  }

  // The widening must NOT have leaked into what may be COMPILED. .rmd/.qmd are
  // refused as roots because knitting either executes the project's R, and
  // docformat.js's predicate is what enforces that — widening it, rather than
  // adding a separate markup predicate, would have silently opened it.
  const { isMarkdownRoot, isSelectableRoot } = await import('./server/src/docformat.js');
  check('widening the prompt predicate left isMarkdownRoot alone',
    !isMarkdownRoot('paper.rmd') && !isMarkdownRoot('paper.qmd') && isMarkdownRoot('paper.md'));
  check('and .rmd/.qmd are still refused as compile roots',
    !isSelectableRoot('paper.rmd') && !isSelectableRoot('paper.qmd')
    && isSelectableRoot('paper.md') && isSelectableRoot('paper.tex'));

  // The command MENU is served by GET /api/commands, which is deliberately
  // project-free, so no summary may name a format's syntax.
  const menu = listCommands();
  check('the command menu names no format-specific syntax',
    !menu.some((c) => /\\(ref|cite|label|eqref)|\.tex\b|\[@/.test(`${c.summary} ${c.usage}`)),
    JSON.stringify(menu.map((c) => c.summary)));
});

await group('#MD13  the mock assistant declines a pandoc diagnostic instead of eating the front matter', async () => {
  // The no-API-key path is the DEFAULT for a fresh install, and nothing drove
  // it over a Markdown project. It "repaired" a stage-1 (pandoc) failure by
  // commenting the offending line out — which cannot make YAML parse, so the
  // next compile failed on the next line and the mock ate the whole front
  // matter one line per turn, then reported "Build is clean" over a document
  // with no title, no date and a mangled `---` fence. See loop.js's
  // isMarkdownPath.
  //
  // Its own principal for the project compiles, like #MD5: the shared owner
  // has spent most of the 12-compile test quota by here.
  const u = await newUser('md-mock');

  // The assistant route hijacks the reply and streams SSE, ending the response
  // after its `done` event — so one text() read is a COMPLETE transcript, not
  // a partial one.
  const runAssistant = async (id, message = 'Fix my build.') => {
    const res = await raw(`/api/projects/${id}/assistant`, { method: 'POST', body: { message } }, u.cookie);
    const body = await res.text();
    return body.split('\n\n').filter(Boolean)
      .map((chunk) => { try { return JSON.parse(chunk.replace(/^data: /, '')); } catch { return null; } })
      .filter(Boolean);
  };
  const said = (evs) => evs.filter((e) => e.type === 'text').map((e) => e.text).join('\n');
  const called = (evs, name) => evs.some((e) => e.type === 'tool' && e.name === name);
  const read = async (id, path) => (await u.api(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`)).content;

  const BROKEN_MD = '---\ntitle: Mock\ndate: 2026-01-01\nbibliography: [oops\n---\n\n# Intro\n\nHello *world*.\n';
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `md-mock ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'paper.md', content: BROKEN_MD } });
  await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });

  // Compile once as the user, before the assistant, for two reasons: it is what
  // distinguishes "the toolchain is absent" (skip) from "the front matter is
  // broken" (the case under test), and it proves the SETUP actually produces a
  // stage-1 diagnostic — without that, a fix that merely made the mock stop
  // editing everything would pass this group.
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const failLog = JSON.stringify(c.log ?? '');
  // One definition (markdownUnavailable) for all five Markdown groups: a
  // toolchain this machine does not have is a skip, and a pandoc DIAGNOSTIC —
  // which is what this group's setup deliberately produces — is not.
  const why = markdownUnavailable(c.status, failLog);
  if (why) { skip('mock over markdown', why); return; }
  check('setup: the broken front matter is a stage-1 failure attributed to the .md',
    c.status === 'failed' && c.log?.entries?.[0]?.file === 'paper.md',
    `${c.status} ${JSON.stringify(c.log?.entries?.[0])}`);

  const evs = await runAssistant(p.id);
  // Guard, not an assertion: run against a REAL model (a stray OPENROUTER_API_KEY
  // in the environment is enough) this group would be measuring the model, not
  // the mock. scripts/e2e-regressions.sh sets TEXFLEET_ASSISTANT=mock.
  if (!/mock assistant/.test(said(evs))) {
    skip('mock over markdown', 'the server is not running the mock provider (set TEXFLEET_ASSISTANT=mock)');
    return;
  }

  const after = await read(p.id, 'paper.md');
  check('the mock leaves a Markdown document byte-identical after a failed build',
    after === BROKEN_MD, JSON.stringify(after));
  check('and never comments a line out with <!-- -->',
    !String(after ?? '').includes('<!--'), JSON.stringify(after));
  check('the front matter fence and its keys survive',
    /^---\ntitle: Mock\ndate: 2026-01-01\n/.test(String(after ?? '')), JSON.stringify(after));
  check('it does not call write_file at all', !called(evs, 'write_file'),
    JSON.stringify(evs.filter((e) => e.type === 'tool').map((e) => e.name)));
  check('it says it changed nothing rather than reporting a clean build',
    /changed nothing/.test(said(evs)) && !/Build is clean/.test(said(evs)), said(evs));
  check('and it names the conversion stage as the cause', /pandoc/i.test(said(evs)), said(evs));

  // Fence: the LaTeX branch must be untouched by the above — e2e-assistant.mjs
  // pins its literal output, and a "fix" that simply stopped the mock editing
  // would pass every check above while breaking the matrix.
  const lp = await u.api('/api/projects', { method: 'POST', body: { name: `md-mock-tex ${uniq}` } });
  const BROKEN_TEX = DOC('Edit on the left. \\oopsnosuchmacro');
  await u.api(`/api/projects/${lp.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: BROKEN_TEX } });
  const levs = await runAssistant(lp.id);
  const ltex = await read(lp.id, 'main.tex');
  check('fence: on a LaTeX project the mock still edits the offending line',
    called(levs, 'write_file') && ltex !== BROKEN_TEX, JSON.stringify(ltex));
  check('fence: and still reports a clean build afterwards',
    /Build is clean/.test(said(levs)), said(levs));
});


// ================================================================ Typst roots
// A third root-document format beside .tex and .md, and deliberately not a copy
// of the Markdown work: typst compiles the author's OWN file in a single pass,
// so there is no generated intermediate and no SyncTeX to map through, and its
// language has no file-writing primitive at all, which is what lets the project
// be mounted READ-ONLY for the compile. Every capability the first two formats
// shared had to be re-derived rather than inherited — which is what the
// hasGeneratedSource/hasSourceMap pair below exists to make explicit.

await group('#TY1  a .typ root selects the Typst toolchain, and its capabilities are named positively', async () => {
  const {
    docFormat, isTypstRoot, isSelectableRoot, rootDir, rootBaseName,
    buildDir, compiledRoot, outputBase, hasGeneratedSource, hasSourceMap,
  } = await import('./server/src/docformat.js');

  const typ = { root_file: 'paper.typ' };
  const nested = { root_file: 'ms/paper.typ' };

  check('a .typ root is typst', docFormat(typ) === 'typst', docFormat(typ));
  check('isTypstRoot is case-insensitive, like its two siblings', isTypstRoot('PAPER.TYP'));
  check('a name merely CONTAINING .typ is not a typst root', !isTypstRoot('paper.typ.bak'));
  check('and such a root still falls through to latex, never to typst',
    docFormat({ root_file: 'paper.typ.bak' }) === 'latex');

  check('rootDir is empty at top level', rootDir(typ) === '', JSON.stringify(rootDir(typ)));
  check('rootDir is the containing directory when nested', rootDir(nested) === 'ms', rootDir(nested));
  // The bug this pins: rootBaseName strips .md and .tex, and an early version
  // did not also strip .typ. Nothing threw — outputBase became
  // '.texfleet/paper.typ', the compiler asked typst to write
  // '.texfleet/paper.typ.pdf' and then went looking for '.texfleet/paper.typ.log'
  // and a PDF at the OTHER name, so every typst compile reported "no pdf
  // produced" over a build that had in fact succeeded.
  check('rootBaseName strips .typ as well as .tex and .md',
    rootBaseName(nested) === 'paper', rootBaseName(nested));

  check('a top-level typst root builds into a top-level .texfleet',
    buildDir(typ) === '.texfleet', buildDir(typ));
  check('a nested typst root builds into a .texfleet beside itself',
    buildDir(nested) === 'ms/.texfleet', buildDir(nested));

  check('the compiled root of a typst project is the author\'s own file',
    compiledRoot(nested) === 'ms/paper.typ', compiledRoot(nested));
  check('outputBase for typst points inside the build dir',
    outputBase(nested) === 'ms/.texfleet/paper', outputBase(nested));
  check('and at the top level too', outputBase(typ) === '.texfleet/paper', outputBase(typ));
  check('with no .typ left on it — an unstripped one made the compiler hunt for paper.typ.pdf',
    !outputBase(nested).includes('.typ'), outputBase(nested));

  check('.typ is a selectable root', isSelectableRoot('a.typ'));
  check('a nested .typ is a selectable root', isSelectableRoot('ms/a.typ'));
  check('an absolute typst root is refused', !isSelectableRoot('/etc/passwd.typ'));
  check('an option-like typst root is refused', !isSelectableRoot('--open=x.typ'));

  // The capability pair, spelled out for every format there is. These replaced
  // a boolean "is it markdown?", and the bug they exist to prevent is a
  // capability granted BY NEGATION: `!== 'markdown'` reads as "LaTeX", so every
  // format added afterwards silently inherited SyncTeX, a synctex/* route that
  // answers, a `locate_in_pdf` tool that looks up a .synctex.gz typst never
  // wrote — or, after a root was repointed from .tex to .typ, a STALE one the
  // previous toolchain left behind, which answers with confident coordinates
  // into a PDF that no longer exists.
  const CAPS = [
    // root file    format      generated source   source map
    ['main.tex',   'latex',    false,             true],
    ['main.md',    'markdown', true,              true],
    ['main.typ',   'typst',    false,             false],
  ];
  for (const [rf, format, gen, map] of CAPS) {
    const project = { root_file: rf };
    check(`${rf} is ${format}`, docFormat(project) === format, docFormat(project));
    check(`${rf}: hasGeneratedSource is ${gen}`,
      hasGeneratedSource(project) === gen, String(hasGeneratedSource(project)));
    check(`${rf}: hasSourceMap is ${map}`,
      hasSourceMap(project) === map, String(hasSourceMap(project)));
  }
});

await group('#TY2  the typst argv is a closed list, and the binary is found wherever it lives', async () => {
  const { typstArgs, typstBin, typstExtraRo, resetTypstBin } =
    await import('./server/src/compile/typst.js');

  const flat = typstArgs({ root_file: 'paper.typ' });
  const nested = typstArgs({ root_file: 'ms/paper.typ' });
  const at = (a, flag) => a[a.indexOf(flag) + 1];

  check('the subcommand is compile', flat[0] === 'compile', JSON.stringify(flat));
  // '.' rather than '/work': the argv has to be correct on the unsandboxed path
  // too, where /work does not exist. typst then refuses `..` and re-roots an
  // absolute path into it.
  check('--root is the project and nothing above it', at(flat, '--root') === '.', at(flat, '--root'));
  check('diagnostics are the machine-readable short form — the shape typstlog.js parses',
    at(flat, '--diagnostic-format') === 'short', at(flat, '--diagnostic-format'));

  // './'-prefixed for the reason latexmk's root is: typst parses argv with
  // clap, so a leading '-' on a filename is an OPTION. store.js refuses to
  // create such a name and isSelectableRoot re-checks it; this is the
  // argv-level backstop, so no single layer has to be perfect.
  check('the input is \'./\'-prefixed, so a filename can never be read as an option',
    flat.at(-2) === './paper.typ', flat.at(-2));
  check('the output lands inside the reserved build directory',
    flat.at(-1) === './.texfleet/paper.pdf', flat.at(-1));
  check('a nested root is addressed from the project root, where typst runs',
    nested.at(-2) === './ms/paper.typ', nested.at(-2));
  check('and its output lands in the .texfleet beside it',
    nested.at(-1) === './ms/.texfleet/paper.pdf', nested.at(-1));
  check('the output name has the .typ stripped, not appended',
    !flat.at(-1).includes('.typ.pdf') && !nested.at(-1).includes('.typ.pdf'), nested.at(-1));

  // The whole point of asserting the LENGTH: this is the "nothing derived from
  // project content reaches a path-taking flag" invariant, and it only holds if
  // the argv is a closed list. A future flag added here has to come past this
  // check and past the absence assertions below.
  check('the whole argv is seven elements — nothing else reaches typst',
    flat.length === 7, JSON.stringify(flat));

  // Each of these takes a PATH or turns on a mode that writes more than the one
  // output file. --font-path/--package-path/--package-cache-path/--input are
  // pinned by TYPST_POLICY in sandbox.js instead, where the project cannot
  // reach them; --features gates `bundle` export, which writes MULTIPLE files
  // and is the one thing the read-only project mount could not survive; --open
  // runs an external viewer. Asserted as ABSENT rather than left unmentioned,
  // because "we never pass it" is not a property a reader can see in a list.
  const NEVER = ['--font-path', '--package-path', '--package-cache-path', '--input', '--features', '--open'];
  for (const flag of NEVER) {
    const present = (a) => a.some((x) => x === flag || x.startsWith(`${flag}=`));
    check(`${flag} is never passed`, !present(flat) && !present(nested), JSON.stringify(flat));
  }

  // typstBin/typstExtraRo exist because typst is not packaged for Debian or
  // Ubuntu: unlike latexmk and pandoc it may legitimately live outside the
  // roots sandbox.js already binds, and a binary the sandbox cannot see fails
  // with an exec error that says nothing about why.
  const saved = process.env.TEXFLEET_TYPST_BIN;
  try {
    const bound = ['/usr/bin/env', '/usr/bin/true', '/bin/true'].find((p) => existsSync(p));
    if (!bound) {
      skip('typstExtraRo for an already-bound binary', 'no /usr or /bin probe binary on this host');
    } else {
      process.env.TEXFLEET_TYPST_BIN = bound;
      resetTypstBin();
      check('an explicit TEXFLEET_TYPST_BIN is taken, and the binary is asked rather than stat\'d',
        typstBin()?.path === bound, JSON.stringify(typstBin()));
      check('a binary under a path the sandbox already binds needs no extra bind',
        typstExtraRo().length === 0, JSON.stringify(typstExtraRo()));
    }

    const dir = mkdtempSync(join(tmpdir(), 'tf-typstbin-'));
    const stub = join(dir, 'typst');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n');
    execSync(`chmod +x ${stub}`);
    process.env.TEXFLEET_TYPST_BIN = stub;
    resetTypstBin();
    check('a binary outside those roots is bound into the sandbox read-only',
      typstExtraRo().length === 1 && typstExtraRo()[0] === stub, JSON.stringify(typstExtraRo()));

    writeFileSync(stub, '#!/bin/sh\nexit 3\n');
    resetTypstBin();
    check('a binary that cannot answer --version is not accepted as typst',
      typstBin() === null, JSON.stringify(typstBin()));
    check('and it contributes no bind, rather than an undefined one',
      typstExtraRo().length === 0, JSON.stringify(typstExtraRo()));
    rmSync(dir, { recursive: true, force: true });
  } finally {
    if (saved === undefined) delete process.env.TEXFLEET_TYPST_BIN;
    else process.env.TEXFLEET_TYPST_BIN = saved;
    resetTypstBin();
  }
});

await group('#TY3  typst diagnostics become structured log entries', async () => {
  const { parseTypstLog } = await import('./server/src/compile/typstlog.js');
  const { parseLatexLog } = await import('./server/src/compile/latexlog.js');

  const one = parseTypstLog('main.typ:2:6: error: unknown variable: x', { failed: true });
  check('a short-format error becomes one entry', one.entries.length === 1, JSON.stringify(one));
  check('it names the file the author is editing',
    one.entries[0].file === 'main.typ', one.entries[0].file);
  check('and a real line in it', one.entries[0].line === 2, String(one.entries[0].line));
  check('the severity is carried', one.entries[0].severity === 'error');
  // The column is real information typst gives and TeX does not, so it is kept
  // — but in the message, not in a fourth key: every consumer (UI log rows, MCP
  // compile results, the assistant's tool output) reads {file,line,message} and
  // would render a new field nowhere at all.
  check('the column survives, inside the message rather than as a fourth field',
    /unknown variable: x/.test(one.entries[0].message) && /column 6/.test(one.entries[0].message),
    JSON.stringify(one.entries[0]));
  check('and the counts agree with the entries',
    one.counts.error === 1 && one.counts.warning === 0, JSON.stringify(one.counts));

  // Parse errors are reported ALL AT ONCE (evaluation and layout errors are
  // fail-fast, which is typst's behaviour and not this parser's business) — so
  // dropping all but the first would lose most of a broken document's log.
  const many = parseTypstLog(
    'a.typ:1:1: error: unclosed delimiter\na.typ:5:3: error: expected expression\na.typ:9:2: error: unexpected end of block comment',
    { failed: true });
  check('every parse error on its own line is kept', many.entries.length === 3, JSON.stringify(many.entries));
  check('and counted', many.counts.error === 3, JSON.stringify(many.counts));
  check('in the order typst reported them',
    many.entries.map((e) => e.line).join(',') === '1,5,9', JSON.stringify(many.entries.map((e) => e.line)));

  // A warning alone exits 0 and still produces a PDF. `unknown font family` is
  // the common one, and it silently changes how the document looks — so it must
  // reach the log, and must NOT be inflated into an error that would fail a
  // build typst was happy with.
  const warn = parseTypstLog('main.typ:1:16: warning: unknown font family: nosuchfontxyz', { failed: false });
  check('a warning is counted as a warning', warn.counts.warning === 1, JSON.stringify(warn.counts));
  check('and invents no error beside it', warn.counts.error === 0 && warn.entries.length === 1,
    JSON.stringify(warn));
  check('typesetting is always 0 — typst reports no box-fit diagnostics at all',
    warn.counts.typesetting === 0 && one.counts.typesetting === 0);

  // A failure with nothing parseable: the compile timeout's SIGKILL, a missing
  // binary, a panic. A green-looking empty log over a build that produced no
  // PDF is the failure mode this prevents.
  const empty = parseTypstLog('', { failed: true });
  check('a failure with empty output still produces exactly one error',
    empty.counts.error === 1 && empty.entries.length === 1, JSON.stringify(empty));
  check('and that error is readable rather than blank',
    /could not compile/.test(empty.entries[0].message), JSON.stringify(empty.entries[0]));
  check('with no file or line invented for it',
    empty.entries[0].file === null && empty.entries[0].line === null, JSON.stringify(empty.entries[0]));
  const enoent = parseTypstLog('Error: spawn typst ENOENT', { failed: true });
  check('an exec failure surfaces its own first line, so "typst is not installed" is legible',
    /ENOENT/.test(enoent.entries[0].message), JSON.stringify(enoent.entries[0]));

  // Paths typst prints for a not-found read are absolute INSIDE THE SANDBOX, so
  // they name /work — an implementation detail no author asked about, and one
  // that makes an error look like it is about the server.
  const work = parseTypstLog('main.typ:3:7: error: file not found (searched at /work/missing.png)', { failed: true });
  check('the sandbox mount point never leaks into a message',
    !work.entries[0].message.includes('/work'), JSON.stringify(work.entries[0]));
  check('and what it leaves behind is the project-relative path',
    /searched at missing\.png/.test(work.entries[0].message), JSON.stringify(work.entries[0]));

  const rebased = parseTypstLog('paper.typ:3:7: error: boom', { failed: true, rebase: 'ms' });
  check('a rebase prefix addresses the file from the project root',
    rebased.entries[0].file === 'ms/paper.typ', rebased.entries[0].file);
  const outside = parseTypstLog('/etc/passwd:1:1: error: boom', { failed: true, rebase: 'ms' });
  check('but a path that is already absolute is not ours to rebase',
    outside.entries[0].file === '/etc/passwd', outside.entries[0].file);

  // Why typstlog.js exists at all, asserted rather than asserted-in-a-comment.
  // Fed the SAME line, parseLatexLog does not fail loudly — it returns a
  // PLAUSIBLE WRONG answer, with the column swallowed into the message. A
  // future refactor that "shares" the two parsers has to make this go red.
  const LINE = 'main.typ:2:6: error: unknown variable: x';
  const asLatex = parseLatexLog(LINE).entries[0];
  check('the LaTeX parser, fed a typst line, swallows the column into the message',
    asLatex?.message === '6: error: unknown variable: x', JSON.stringify(asLatex));
  check('so the two parsers disagree on the same input — which is why there are two',
    asLatex?.message !== one.entries[0].message, JSON.stringify([asLatex?.message, one.entries[0].message]));
  // And fed typst's DEFAULT (framed) output it returns nothing at all: an empty
  // log panel over a failed build. That is the other half of the case for
  // --diagnostic-format short being non-negotiable.
  const framed = 'error: unknown variable: nosuch\n  ┌─ main.typ:3:1\n  │\n3 │ #nosuch()\n  │  ^^^^^^\n';
  check('and fed typst\'s framed default output it finds nothing at all',
    parseLatexLog(framed).entries.length === 0, JSON.stringify(parseLatexLog(framed)));
  check('while the typst parser, handed that same framed text, still reports the failure',
    parseTypstLog(framed, { failed: true }).counts.error === 1,
    JSON.stringify(parseTypstLog(framed, { failed: true })));
});

await group('#TY4  a Typst root requires the sandbox too, and the LaTeX rule is still unchanged', async () => {
  // Typst is stricter than pandoc about paths and still not a boundary. Its
  // --root check is LEXICAL: `..` is refused outright and an absolute path is
  // re-rooted (`#read("/etc/hostname")` looks for <root>/etc/hostname), but a
  // SYMLINK inside the root is followed straight out of it — measured on 0.15.1,
  // where the target was typeset into the PDF, and open upstream since
  // 2024-11-23 (typst/typst#5454). store.js refuses to create or import a
  // symlink, so a project should not contain one; "should not" is the same
  // standing frontmatter.js has for Markdown, and the mount namespace is what
  // turns it into "cannot".
  //
  // The second reason needs no bug at all: `#import "@preview/..."` fetches over
  // the NETWORK at compile time and caches under $HOME, which for a compile is
  // the project directory — third-party .typ written into the author's source
  // tree, outside store.js, with no audit row and no CRDT. --unshare-all is
  // what stops both.
  const { sandboxDecision, sandboxRefusal, sandboxAvailable } =
    await import('./server/src/compile/sandbox.js');
  const d = (mode, available, loopback, format) =>
    sandboxDecision({ mode, available, loopback, format, host: '0.0.0.0' });

  // The same twelve cells #MD12 writes out, with the typst column beside the
  // latex fence and written the same way: longhand, because a formula here
  // would agree with any bug in the implementation's own formula.
  const MATRIX = [
    // mode    bwrap  loopback  latex       typst
    ['auto',  true,  true,  'compile', 'compile'],
    ['auto',  true,  false, 'compile', 'compile'],
    ['auto',  false, true,  'compile', 'refuse'],   // the laptop degradation — LaTeX only
    ['auto',  false, false, 'refuse',  'refuse'],
    ['1',     true,  true,  'compile', 'compile'],
    ['1',     true,  false, 'compile', 'compile'],
    ['1',     false, true,  'refuse',  'refuse'],
    ['1',     false, false, 'refuse',  'refuse'],
    ['0',     true,  true,  'compile', 'refuse'],   // 0 does not mean "off" for Typst either
    ['0',     true,  false, 'compile', 'refuse'],
    ['0',     false, true,  'compile', 'refuse'],
    ['0',     false, false, 'compile', 'refuse'],
  ];

  for (const [mode, available, loopback, wantTex, wantTyp] of MATRIX) {
    const cell = `mode=${mode} bwrap=${available} loopback=${loopback}`;
    const gotTex = d(mode, available, loopback, 'latex');
    check(`LaTeX ${cell} -> ${wantTex}`,
      (gotTex === null) === (wantTex === 'compile'), `got ${JSON.stringify(gotTex)}`);
    const gotTyp = d(mode, available, loopback, 'typst');
    check(`Typst ${cell} -> ${wantTyp}`,
      (gotTyp === null) === (wantTyp === 'compile'), `got ${JSON.stringify(gotTyp)}`);
    // Stated as a relation as well as pinned absolutely above: Typst must
    // refuse in every cell Markdown refuses in, mode '0' included. The two
    // formats reach that answer for different reasons and could drift apart in
    // either direction.
    const gotMd = d(mode, available, loopback, 'markdown');
    check(`Typst refuses wherever Markdown does (${cell})`,
      (gotTyp === null) === (gotMd === null), `typst=${JSON.stringify(gotTyp)} markdown=${JSON.stringify(gotMd)}`);
  }

  // The LaTeX strings, byte for byte as they shipped before any of this. These
  // ARE the user-visible log lines (compileProject renders them as
  // `! TexFleet: <string>`), and a third format is not a reason for either to
  // move a comma.
  check('the TEXFLEET_SANDBOX=1 refusal is still unchanged, word for word',
    d('1', false, true, 'latex')
      === 'TEXFLEET_SANDBOX=1 but bubblewrap (bwrap) is not installed — refusing to compile unsandboxed',
    JSON.stringify(d('1', false, true, 'latex')));
  check('the network-bound refusal is still unchanged, word for word',
    d('auto', false, false, 'latex')
      === 'bubblewrap (bwrap) is not installed and the server is bound to 0.0.0.0, reachable from the network — refusing to compile unsandboxed. Install bubblewrap (or set TEXFLEET_SANDBOX=0 to accept that any project can read this machine\'s files).',
    JSON.stringify(d('auto', false, false, 'latex')));

  // `markdown: true` was the whole vocabulary when there were two formats, and
  // #MD12 still drives the matrix with it. The new `format` argument must be a
  // superset, not a replacement that quietly reworded anything.
  for (const [mode, available, loopback] of MATRIX) {
    const legacy = sandboxDecision({ mode, available, loopback, markdown: true, host: '0.0.0.0' });
    const modern = sandboxDecision({ mode, available, loopback, format: 'markdown', host: '0.0.0.0' });
    check(`{markdown:true} and {format:'markdown'} are byte-identical (mode=${mode} bwrap=${available} loopback=${loopback})`,
      legacy === modern, JSON.stringify({ legacy, modern }));
  }
  check('and {markdown:false} still means latex, as does an omitted format',
    sandboxDecision({ mode: '0', available: false, loopback: true, markdown: false }) === null
      && sandboxDecision({ mode: '0', available: false, loopback: true }) === null);

  // The Typst refusals have to be actionable on their own terms: an operator
  // reading one in a compile log must learn the cause and the way out, and the
  // cause is NOT pandoc's.
  const tyMissing = d('auto', false, true, 'typst');
  check('the Typst refusal names bubblewrap as the missing piece',
    /bubblewrap \(bwrap\) is not installed/.test(tyMissing ?? ''), JSON.stringify(tyMissing));
  check('it says WHY — the project root is enforced lexically, and a symlink walks out of it',
    /lexically/.test(tyMissing ?? '') && /symlink/.test(tyMissing ?? ''), JSON.stringify(tyMissing));
  check('and it cites the open upstream bug rather than asserting it',
    /typst\/typst#5454/.test(tyMissing ?? ''), JSON.stringify(tyMissing));
  check('it also names the reason that needs no bug: @preview fetches over the network',
    /@preview/.test(tyMissing ?? '') && /network/.test(tyMissing ?? ''), JSON.stringify(tyMissing));
  check('it offers installing bubblewrap, and a .tex root conditionally ("if it has one")',
    /Install bubblewrap/.test(tyMissing ?? '') && /\.tex root also works if it has one/.test(tyMissing ?? ''),
    JSON.stringify(tyMissing));
  check('and it never blames pandoc, which has nothing to do with this toolchain',
    !/pandoc/i.test(tyMissing ?? ''), JSON.stringify(tyMissing));

  const tyOff = d('0', true, true, 'typst');
  check('with TEXFLEET_SANDBOX=0 the refusal says plainly that 0 does not permit this',
    /TEXFLEET_SANDBOX=0 turns the compile sandbox off/.test(tyOff ?? ''), JSON.stringify(tyOff));
  check('and names Typst rather than Markdown as the root that requires it',
    /a Typst root requires it/.test(tyOff ?? ''), JSON.stringify(tyOff));
  check('and tells the operator to unset it rather than to install what they already have',
    /unset TEXFLEET_SANDBOX/.test(tyOff ?? ''), JSON.stringify(tyOff));
  check('the two Typst refusals differ — the cause is not copy-pasted', tyOff !== tyMissing);
  check('and neither is a copy of the Markdown one: the mechanism is different',
    tyMissing !== d('auto', false, true, 'markdown') && tyOff !== d('0', true, true, 'markdown'));

  const unshare = sandboxDecision({
    mode: '1', available: false, loopback: true, format: 'typst', host: '0.0.0.0', cause: 'cannot-unshare',
  });
  check('Typst: cannot-unshare does NOT claim bubblewrap is missing',
    !/is not installed/.test(unshare ?? ''), JSON.stringify(unshare));
  check('Typst: cannot-unshare says it is installed but cannot create a namespace',
    /installed but cannot create a namespace/.test(unshare ?? ''), JSON.stringify(unshare));
  check('Typst: cannot-unshare names the --security-opt flags that fix it',
    /--security-opt seccomp=unconfined/.test(unshare ?? '')
    && /apparmor=unconfined/.test(unshare ?? '')
    && /systempaths=unconfined/.test(unshare ?? ''), JSON.stringify(unshare));

  // The live module on this machine, in the PERMITTING direction only — bwrap
  // is installed here, so #TY5 and #TY6 need this to be null or they skip.
  if (sandboxAvailable()) {
    check('with bwrap present, sandboxRefusal() permits a Typst compile',
      sandboxRefusal({ format: 'typst' }) === null, JSON.stringify(sandboxRefusal({ format: 'typst' })));
  } else {
    check('without bwrap, the live module refuses a Typst compile',
      sandboxRefusal({ format: 'typst' }) !== null);
  }

  // ...and in the REFUSING direction, which needs a second process: the module
  // reads TEXFLEET_SANDBOX once at load. #MD12 does this for Markdown; the
  // wrong argument at compiler.js's single call site — `format` omitted, or
  // derived after the check instead of before — is what it catches, and that
  // call site is now shared by three formats. ~50 ms.
  {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import {sandboxRefusal} from './server/src/compile/sandbox.js';"
      + "console.log(JSON.stringify({typ: sandboxRefusal({format:'typst'}), tex: sandboxRefusal()}));"],
    { cwd: process.cwd(), env: { ...process.env, TEXFLEET_SANDBOX: '0' }, encoding: 'utf8' });
    let out = null;
    try { out = JSON.parse(String(r.stdout ?? '').trim().split('\n').pop()); } catch { /* asserted below */ }
    const detail = JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr });
    check('a child process on TEXFLEET_SANDBOX=0 refuses a Typst compile through the REAL module',
      out !== null && typeof out.typ === 'string' && /TEXFLEET_SANDBOX=0/.test(out.typ), detail);
    check('and permits a LaTeX one in that same process, so 0 still means "off" for LaTeX',
      out !== null && out.tex === null, detail);
  }
});

// The ordering trap #MD5 documents, in its Typst spelling. The sandbox refusal
// for a Typst root NAMES typst — it has to, typst's own path handling is the
// reason for it — so a broad /typst/i probe for "is the binary installed"
// matches that refusal too, and would report a missing binary on a machine
// whose actual problem is a missing bwrap. Match sandbox.js's own wording
// first, and skip with the cause that is true.
//
// "Is typst installed?" is ASKED, not inferred. Matching /typst/i against the
// compile log answers a different question — "does this failure mention typst"
// — and every genuine Typst regression mentions typst: a renamed upstream flag,
// a binary the sandbox cannot see, a broken argv. Each of those would have
// reported "typst is not installed" and turned the whole live half of #TY5,
// #TY6 and #TY7 into a green skip, which is the one failure mode a skip guard
// must not have. typstBin() is the same resolver the compiler uses, so it
// cannot disagree with it, and it cannot be fooled by message text.
const typstSkip = (c) => {
  if (c.status?.startsWith('success')) return null;
  const log = JSON.stringify(c.log ?? c.errors ?? '');
  // Checked BEFORE anything else: the sandbox refusal names typst (typst is
  // what the sandbox is required FOR), so a /typst/ probe reads a missing bwrap
  // as a missing typst. Same trap #MD5 documents for pandoc.
  if (/a Typst root requires (the compile sandbox|it)/.test(log)) {
    return 'bubblewrap is not installed, and a Typst root requires the compile sandbox';
  }
  if (!typstBin()) return 'typst is not installed in this environment';
  return null;  // typst is here and the compile still failed — that is a FINDING
};

await group('#TY5  a Typst root compiles, and the surfaces that have no answer for it say so', async () => {
  // Its own principal: the suite runs under TEXFLEET_COMPILE_QUOTA=12 (which
  // #V12 asserts exactly), and this group spends four compiles.
  const u = await newUser('typst');
  const mk = async (name, files, format) => {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}`, format } });
    for (const [path, content] of Object.entries(files)) {
      await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
    }
    return p;
  };

  const p = await u.api('/api/projects', { method: 'POST', body: { name: `ty-new ${uniq}`, format: 'typst' } });
  check('a typst project is created with a .typ root', p.root_file === 'main.typ', p.root_file);
  const seeded = await u.api(`/api/projects/${p.id}/files`);
  check('it is seeded with main.typ', seeded.some((f) => f.path === 'main.typ'),
    JSON.stringify(seeded.map((f) => f.path)));
  check('and NOT with main.tex', !seeded.some((f) => f.path === 'main.tex'));

  // Everything from here down to the compile is compile-INDEPENDENT, and sits
  // above the skip guard for the reason #MD8 hoisted its own: behind the guard
  // these would vanish with no signal on any machine without typst, even though
  // none of them needs the binary — every one is route behaviour derived from
  // the root file's extension alone.
  //
  // There is no generated intermediate anywhere in a Typst project, so both
  // surfaces built for one must say so rather than answer emptily.
  const bs = await u.call(`/api/projects/${p.id}/build/source`);
  check('build/source refuses for a typst root', bs.status === 404, `got ${bs.status}`);
  check('and explains that the root file IS the source',
    /root file is compiled directly/.test(bs.json?.error ?? ''), JSON.stringify(bs.json));

  // Typst emits no SyncTeX and has no equivalent, so BOTH directions are
  // unanswerable — unanswerable, not merely empty. The alternative was
  // synctex.js reading a .synctex.gz typst never wrote, or a STALE one left by
  // the previous toolchain after a root was repointed from .tex to .typ.
  for (const q of ['synctex/view?file=main.typ&line=3', 'synctex/edit?page=1&x=100&y=100']) {
    const r = await u.call(`/api/projects/${p.id}/${q}`);
    check(`${q.split('?')[0]} refuses for a typst root`, r.status === 404, `got ${r.status}`);
    check(`${q.split('?')[0]} says Typst emits no source map`,
      /Typst emits no source map/.test(r.json?.error ?? ''), JSON.stringify(r.json));
  }
  // Fence, and it costs no compile: on a LaTeX project the same route must
  // still reach synctex.js and miss for its own reason. A refusal that refuses
  // everything is not a fix.
  const lat = await mk('ty-fence-latex', { 'main.tex': DOC('Fence.') });
  const latView = await u.call(`/api/projects/${lat.id}/synctex/view?file=main.tex&line=3`);
  check('a LaTeX project is not swept up in the no-source-map refusal',
    !/Typst emits no source map/.test(latView.json?.error ?? ''), JSON.stringify(latView.json));

  // .typ is an ordinary text source: CRDT-backed, listed, readable, writable.
  const w = await u.call(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'sections/one.typ', content: '= One\n' },
  });
  check('a .typ file is writable through the ordinary file route', w.ok, `got ${w.status}`);
  const withSection = await u.api(`/api/projects/${p.id}/files`);
  check('and is listed as TEXT, not as an opaque asset',
    withSection.find((f) => f.path === 'sections/one.typ')?.text === true,
    JSON.stringify(withSection.find((f) => f.path === 'sections/one.typ')));
  const back = await u.api(`/api/projects/${p.id}/file?path=sections/one.typ`);
  check('and reads back as text', back.text === true && back.content === '= One\n', JSON.stringify(back));

  // The root-file refusal names .typ, so someone whose repository holds one is
  // not told to convert it. #M12 pins the ".tex or .md path" fragment as the
  // proof that a wrong EXTENSION gets the extension refusal rather than
  // safePath's; Typst is named in an aside so that pin did not have to move.
  const rf = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'a.rmd' } });
  check('the root_file refusal offers .typ as well as .tex and .md', rf.status === 400
    && /or \.typ, for a Typst project/.test(rf.json?.error ?? ''), JSON.stringify(rf.json));

  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const why = typstSkip(c);
  if (why) { skip('typst compile', why); return; }

  check('the seeded typst project compiles successfully', c.status?.startsWith('success'),
    `${c.status} ${JSON.stringify(c.log?.entries?.slice(0, 2))}`);
  check('a PDF was produced', c.pdf === true, String(c.pdf));
  const pdf = await u.call(`/api/projects/${p.id}/pdf`);
  check('the PDF is served', pdf.status === 200, `got ${pdf.status}`);
  // The demo is verified clean, and "clean" has to include warnings: naming a
  // font family typst does not have is a WARNING, so a demo that got that wrong
  // would still produce a PDF — in the wrong face, with the only trace in a log
  // nobody reads. DEMO_MAIN_TYP names New Computer Modern, one of the four
  // families the binary embeds, which is also why this needs no system fonts.
  check('and it compiles with no warnings either, not merely without errors',
    (c.log?.counts?.warning ?? -1) === 0, JSON.stringify(c.log?.counts));
  const files = await u.api(`/api/projects/${p.id}/files`);
  check('the build directory never appears as project content',
    !files.some((f) => f.path.includes('.texfleet')), JSON.stringify(files.map((f) => f.path)));
  check('the generated PDF never appears as project content',
    !files.some((f) => f.path.endsWith('.pdf')), JSON.stringify(files.map((f) => f.path)));

  // A broken document names the AUTHOR'S OWN file. This is the property that
  // distinguishes Typst from Markdown, where every error names a generated
  // .texfleet/<root>.tex the author never wrote and cannot edit.
  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'main.typ', content: '= Title\n\nHello.\n#nosuchfunction()\n' },
  });
  const broken = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a broken typst document fails the compile', broken.status === 'failed', broken.status);
  check('and reports at least one error rather than an empty log',
    (broken.log?.counts?.error ?? 0) >= 1, JSON.stringify(broken.log?.counts));
  check('the error names the author\'s own .typ', broken.log?.entries?.[0]?.file === 'main.typ',
    broken.log?.entries?.[0]?.file);
  check('at the line the mistake is actually on', broken.log?.entries?.[0]?.line === 4,
    String(broken.log?.entries?.[0]?.line));
  check('and carries typst\'s own message, not a paraphrase',
    /unknown variable: nosuchfunction/.test(broken.log?.entries?.[0]?.message ?? ''),
    JSON.stringify(broken.log?.entries?.[0]));
  check('no entry points at a generated file: a typst project has none',
    !JSON.stringify(broken.log?.entries ?? []).includes('.texfleet'), JSON.stringify(broken.log?.entries));
  check('a failed compile does not report a PDF', broken.pdf === false, String(broken.pdf));

  // A multi-file project through the read-only mount: an #include one directory
  // down, a .bib the document cites, and an @ref to its own label — none of
  // which needs biber, citeproc or a second stage.
  const np = await mk('ty-nested', {
    'ms/paper.typ': '#set heading(numbering: "1.")\n\n= Intro <sec:intro>\n\nSee @sec:intro and @k1984.\n\n#include "sections/one.typ"\n\n#bibliography("refs.bib")\n',
    'ms/sections/one.typ': '= Section one\n\nBody of one.\n',
    'ms/refs.bib': '@article{k1984, author={K, D}, title={LP}, journal={CJ}, year={1984}}\n',
  }, 'typst');
  const patched = await u.call(`/api/projects/${np.id}`, { method: 'PATCH', body: { root_file: 'ms/paper.typ' } });
  check('a nested .typ can be chosen as the root', patched.ok, `${patched.status} ${JSON.stringify(patched.json)}`);
  const rootAudit = await u.api(`/api/projects/${np.id}/audit`);
  check('and the audit row records the TOOLCHAIN that choice selects',
    rootAudit.some((r) => r.action === 'set_root_file' && /\(typst\)$/.test(r.detail ?? '')),
    JSON.stringify(rootAudit.filter((r) => r.action === 'set_root_file')));

  const nc = await u.api(`/api/projects/${np.id}/compile`, { method: 'POST', body: {} });
  check('a nested typst root compiles, resolving its include and its bibliography',
    nc.status?.startsWith('success'), `${nc.status} ${JSON.stringify(nc.log?.entries?.slice(0, 2))}`);

  // Errors are already project-relative — typst runs at the project root, so
  // unlike the Markdown branch (where latexmk runs one directory down) there is
  // nothing to rebase, and a rebase added "for symmetry" would double the
  // prefix. Broken in the INCLUDED file, two directories down, to make that
  // visible.
  await u.api(`/api/projects/${np.id}/file`, {
    method: 'PUT', body: { path: 'ms/sections/one.typ', content: '= Section one\n\nCite @nosuchkey.\n' },
  });
  const nb = await u.api(`/api/projects/${np.id}/compile`, { method: 'POST', body: {} });
  check('an error inside an included file is addressed from the project root',
    nb.log?.entries?.[0]?.file === 'ms/sections/one.typ', JSON.stringify(nb.log?.entries));
  check('and not at the path typst printed relative to its own working directory',
    !nb.log?.entries?.some((e) => e.file === 'sections/one.typ'), JSON.stringify(nb.log?.entries));
  // A missing citation key is a HARD ERROR in Typst, not a degradation: the
  // Markdown pipeline's equivalent exits 0 and typesets a literal "(key?)",
  // which is why #MD5 has to hunt for a citeproc WARNING to catch it. Here the
  // build simply fails, and it fails with the same "label does not exist"
  // message a missing <anchor> gives — which is why commands.js tells the model
  // to say which of the two it thinks was meant.
  check('a missing citation key fails the build outright, rather than degrading',
    nb.status === 'failed' && nb.pdf === false, `${nb.status} pdf=${nb.pdf}`);
  check('and it is reported as a label that does not exist',
    /label .*nosuchkey.* does not exist/.test(nb.log?.entries?.[0]?.message ?? ''),
    JSON.stringify(nb.log?.entries?.[0]));
});

await group('#TY6  a Typst document cannot read outside its project, and cannot write inside it', async () => {
  const { sandboxed, sandboxAvailable } = await import('./server/src/compile/sandbox.js');

  // The pure half: the bwrap argv a typst compile is actually built from.
  // Typst is the one toolchain that can run with the project mounted READ-ONLY
  // — its language has no file-writing primitive at all, so the only thing a
  // compile writes is the output path it was handed. LaTeX cannot: TeX writes
  // .aux, .toc and friends beside the source, which is the whole reason
  // -outdir exists.
  const base = { cmd: 'typst', args: ['compile'], cwd: '/tmp/proj', env: { PATH: '/usr/bin' } };
  const triple = (args, flag, a, b) => {
    for (let i = 0; i + 2 < args.length; i++) if (args[i] === flag && args[i + 1] === a && args[i + 2] === b) return true;
    return false;
  };
  if (!sandboxAvailable()) {
    skip('the read-only project mount', 'bubblewrap is not installed here');
  } else {
    const ro = sandboxed({ ...base, readOnlyProject: true, writableRel: ['.texfleet'] });
    check('the project is bound READ-ONLY for a typst compile',
      triple(ro.args, '--ro-bind', '/tmp/proj', '/work'), JSON.stringify(ro.args));
    check('with the reserved build directory as the single writable exception',
      triple(ro.args, '--bind', '/tmp/proj/.texfleet', '/work/.texfleet'), JSON.stringify(ro.args));
    check('and nothing else of the project is writable',
      ro.args.filter((a) => a === '--bind').length === 1, JSON.stringify(ro.args));
    check('while a LaTeX compile still gets a writable project, because TeX writes .aux beside the source',
      triple(sandboxed({ ...base, cmd: 'latexmk' }).args, '--bind', '/tmp/proj', '/work'));

    // writableRel is re-checked here rather than trusted, the same way chdirRel
    // is: it becomes a --bind destination.
    // The payloads must survive path.join to test anything. `join('/tmp/proj','../..')`
    // is already '/' and `join('/tmp/proj','/etc')` is already '/tmp/proj/etc',
    // so asserting the ABSENCE of '..' or '/etc' in the argv passed identically
    // with the guard deleted — the normalisation did the work the guard was
    // being credited for. What actually distinguishes guarded from unguarded is
    // the COUNT of writable binds: a dropped path produces no --bind at all.
    const esc = sandboxed({ ...base, readOnlyProject: true, writableRel: ['../../etc', '/etc', 'a/../../b', '.texfleet'] });
    const binds = esc.args.reduce((n, a) => n + (a === '--bind' ? 1 : 0), 0);
    check('every escaping writable path is dropped, leaving only the legitimate one',
      binds === 1, `${binds} --bind(s): ${JSON.stringify(esc.args)}`);
    check('...and none of them reached a mount destination outside /work',
      !esc.args.some((a, i) => esc.args[i - 1] === '--bind' && !a.startsWith('/work')
        && !a.startsWith('/tmp/proj')), JSON.stringify(esc.args));
    check('and the legitimate one still lands',
      triple(esc.args, '--bind', '/tmp/proj/.texfleet', '/work/.texfleet'), JSON.stringify(esc.args));

    // typst is not packaged for Debian or Ubuntu, so unlike latexmk and pandoc
    // it may legitimately live outside the roots RO already covers.
    const extra = sandboxed({ ...base, readOnlyProject: true, writableRel: ['.texfleet'], extraRo: [process.execPath] });
    check('a binary outside the standard roots is bound in read-only',
      triple(extra.args, '--ro-bind', process.execPath, process.execPath), JSON.stringify(extra.args));
    check('a non-existent extraRo path is skipped rather than failing the bwrap invocation',
      !sandboxed({ ...base, extraRo: ['/nonexistent/typst'] }).args.includes('/nonexistent/typst'));

    // HOME is the project directory, so every typst default hanging off $HOME
    // would otherwise resolve INSIDE the author's source tree. Measured: one
    // `#import "@preview/cetz"` deposited 612 KB of third-party .typ under
    // <project>/.cache/typst — files store.js never saw, which the compile's
    // own source fingerprint then reported as the build having rewritten the
    // project. Pinned at the private /tmp, they cannot.
    const setenv = (args, k) => args[args.indexOf(k) + 1];
    check('the package cache is pinned outside the project',
      setenv(ro.args, 'TYPST_PACKAGE_CACHE_PATH')?.startsWith('/tmp/'),
      setenv(ro.args, 'TYPST_PACKAGE_CACHE_PATH'));
    check('and so is the package path',
      setenv(ro.args, 'TYPST_PACKAGE_PATH')?.startsWith('/tmp/'),
      setenv(ro.args, 'TYPST_PACKAGE_PATH'));
    check('the namespace still has no network, which is what makes @preview fail loudly rather than fetch',
      ro.args.includes('--unshare-all'), JSON.stringify(ro.args.slice(0, 6)));

    // The CALL SITE, checked against the source text — the same idiom the
    // schema guard and #DOC use, and for the same reason: this is the one
    // property in this group that no request can observe. Typst's language has
    // no file-writing primitive, so a compiler.js that stopped passing
    // readOnlyProject (or widened writableRel to the whole project) would
    // produce a byte-identical PDF, an untouched source tree and a green live
    // half below. Everything asserted above would still hold of a function
    // nobody called that way any more.
    const compilerSrc = readFileSync(join(process.cwd(), 'server/src/compile/compiler.js'), 'utf8');
    check('compiler.js still mounts the project read-only for a typst compile',
      /readOnlyProject:\s*true/.test(compilerSrc), 'server/src/compile/compiler.js');
    check('with the build directory as the single writable exception',
      /writableRel:\s*\[buildDir\(project\)\]/.test(compilerSrc), 'server/src/compile/compiler.js');
    check('and it hands the sandbox the binary typstBin() resolved, so one outside /usr is reachable',
      /extraRo:\s*typstExtraRo\(\)/.test(compilerSrc), 'server/src/compile/compiler.js');
  }

  // The live half. Its own principal again — three compiles.
  const u = await newUser('typst-read');
  const mk = async (name, files) => {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}`, format: 'typst' } });
    for (const [path, content] of Object.entries(files)) {
      await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
    }
    return p;
  };

  // Control, and it is doing #MD5's job: without it every "the compile failed"
  // below could pass because #read is inert, because the document never
  // typesets what it read, or because typst is not installed at all. This one
  // proves the whole path works — an in-project #read reaches the rendered PDF
  // — so the two failures after it are attributable to the path gate and to
  // nothing else. It doubles as the read-only-project check: a sibling .R must
  // come back byte-identical from a compile that succeeded.
  const CANARY = `TYPSTCANARY${uniq}`;
  const RSRC = '# analysis\nx <- 1\n';
  const ok = await mk('ty-canary', {
    'main.typ': 'Canary: #read("canary.txt")\n',
    'canary.txt': `${CANARY}\n`,
    'analysis.R': RSRC,
  });
  const okc = await u.api(`/api/projects/${ok.id}/compile`, { method: 'POST', body: {} });
  const why = typstSkip(okc);
  if (why) { skip('typst read confinement', why); return; }
  check('control: a document reading a file INSIDE the project compiles',
    okc.status?.startsWith('success'), `${okc.status} ${JSON.stringify(okc.log?.entries?.slice(0, 2))}`);

  const okPdf = await fetch(`${BASE}/api/projects/${ok.id}/pdf`, { headers: { cookie: u.cookie } });
  check('control: and its PDF is served', okPdf.status === 200, `got ${okPdf.status}`);
  // Read the bytes back and look for the canary IN the rendered page rather
  // than trusting the exit status: typst compresses its content streams, so a
  // raw byte search would find nothing even for text actually typeset — the
  // same reason #MD5 rejected a raw-PDF search. pdftotext is poppler, which
  // this server already requires for pdftoppm.
  const pdfDir = mkdtempSync(join(tmpdir(), 'tf-typst-pdf-'));
  const pdfPath = join(pdfDir, 'out.pdf');
  writeFileSync(pdfPath, Buffer.from(await okPdf.arrayBuffer()));
  const text = spawnSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8' });
  if (text.error) {
    skip('control: the canary is visible in the rendered PDF', 'pdftotext (poppler-utils) is not installed here');
  } else {
    check('control: what the document read is actually typeset into the PDF',
      String(text.stdout ?? '').includes(CANARY), JSON.stringify(String(text.stdout ?? '').slice(0, 120)));
  }
  rmSync(pdfDir, { recursive: true, force: true });

  // Read-only project mount, measured rather than argued: typst's language
  // cannot write files, so a successful compile must leave every source byte
  // where it was and add nothing beside them.
  const rBack = await u.api(`/api/projects/${ok.id}/file?path=analysis.R`);
  check('a sibling source is byte-identical after the compile', rBack.content === RSRC,
    JSON.stringify(rBack.content));
  const after = await u.api(`/api/projects/${ok.id}/files`);
  check('and the compile added no file to the project',
    after.map((f) => f.path).sort().join(',') === 'analysis.R,canary.txt,main.typ',
    JSON.stringify(after.map((f) => f.path)));
  check('so the compile never reported having rewritten its own sources',
    okc.sources_changed === undefined || okc.sources_changed === false, String(okc.sources_changed));
  const okAudit = await u.api(`/api/projects/${ok.id}/audit`);
  check('and no compile_wrote_sources row was written',
    !okAudit.some((r) => r.action === 'compile_wrote_sources'),
    JSON.stringify(okAudit.map((r) => r.action)));

  // `..` is refused LEXICALLY by typst itself, before any filesystem access.
  const up = await mk('ty-read-up', { 'main.typ': 'Leak: #read("../canary.txt")\n' });
  const upc = await u.api(`/api/projects/${up.id}/compile`, { method: 'POST', body: {} });
  check('a document reading ../ fails the compile', upc.status === 'failed', upc.status);
  check('and produces no PDF at all', upc.pdf === false, String(upc.pdf));
  check('with typst saying the path would escape the project root',
    /would escape the project root/.test(upc.log?.entries?.[0]?.message ?? ''),
    JSON.stringify(upc.log?.entries?.[0]));

  // An absolute path is not refused but RE-ROOTED: #read("/etc/hostname") looks
  // for <root>/etc/hostname, which the sandbox binds nothing at. The message is
  // the proof — it names the re-rooted path, so nothing outside the project was
  // ever opened — and the host's own hostname must appear nowhere in the log.
  const abs = await mk('ty-read-abs', { 'main.typ': 'Host: #read("/etc/hostname")\n' });
  const absc = await u.api(`/api/projects/${abs.id}/compile`, { method: 'POST', body: {} });
  check('a document reading an absolute host path fails the compile', absc.status === 'failed', absc.status);
  check('and produces no PDF', absc.pdf === false, String(absc.pdf));
  check('the path was re-rooted into the project, not followed to the host root',
    /searched at etc\/hostname/.test(absc.log?.entries?.[0]?.message ?? ''),
    JSON.stringify(absc.log?.entries?.[0]));
  check('and the sandbox mount point does not leak into the message either',
    !JSON.stringify(absc.log ?? '').includes('/work'), JSON.stringify(absc.log?.entries?.[0]));
  const hostname = (() => { try { return readFileSync('/etc/hostname', 'utf8').trim(); } catch { return ''; } })();
  if (!hostname) skip('the host name never reaches the compile log', 'this host has no readable /etc/hostname');
  else {
    check('the host name never reaches the compile log',
      !JSON.stringify(absc.log ?? '').includes(hostname), JSON.stringify(absc.log?.entries?.[0]));
  }
  const absPdf = await u.call(`/api/projects/${abs.id}/pdf`);
  check('and there is no PDF to serve that could carry it', absPdf.status === 404, `got ${absPdf.status}`);
});

await group('#TY7  repointing a root from .tex to .typ switches toolchains, leaving nothing of the old one behind', async () => {
  // Repointing root_file is supported and cheap, so a project can arrive at
  // Typst from LaTeX — and the two builds share an output BASE: outputBase()
  // strips the extension, so main.tex and main.typ both land on
  // '.texfleet/main', and the LaTeX build's '.texfleet/main.log' is still
  // sitting there when the first typst compile runs.
  //
  // Typst writes no log file at all: every diagnostic is on stderr and is
  // already captured, so compiler.js must take the log from the process output
  // and never from `${base}.log`. Measured with that one line reverted — the
  // typst compile reported the pdfTeX banner and the PREVIOUS toolchain's
  // "Undefined control sequence" as its own single error, with no file and no
  // line, over a document typst had its own, different opinion about.
  const u = await newUser('typst-repoint');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `ty-repoint ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT',
    body: { path: 'main.tex', content: '\\documentclass{article}\n\\begin{document}\n\\undefinedmarkercontrolseq\n\\end{document}\n' },
  });
  const tex = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  // The control, and it has to fail in a very specific way: this whole group is
  // about what that failure LEAVES BEHIND, so a LaTeX compile that never ran
  // would make everything below pass for the wrong reason.
  check('control: the LaTeX root fails, writing a log into the build directory',
    tex.status === 'failed' && tex.log?.entries?.[0]?.file === 'main.tex',
    `${tex.status} ${JSON.stringify(tex.log?.entries?.[0])}`);

  await u.api(`/api/projects/${p.id}/file`, {
    method: 'PUT', body: { path: 'main.typ', content: '= Fresh\n\n#alsoundefined()\n' },
  });
  const patched = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'main.typ' } });
  check('the root can be repointed from .tex to .typ', patched.ok, `${patched.status} ${JSON.stringify(patched.json)}`);
  check('and the audit row records the toolchain the project just switched to',
    (await u.api(`/api/projects/${p.id}/audit`))
      .some((r) => r.action === 'set_root_file' && /main\.typ \(typst\)/.test(r.detail ?? '')));

  const typ = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const why = typstSkip(typ);
  if (why) { skip('typst after repointing', why); return; }

  check('the typst compile fails on the typst document\'s own mistake',
    typ.status === 'failed' && typ.log?.entries?.[0]?.file === 'main.typ',
    `${typ.status} ${JSON.stringify(typ.log?.entries?.[0])}`);
  check('at the line that mistake is on', typ.log?.entries?.[0]?.line === 3,
    String(typ.log?.entries?.[0]?.line));
  check('and none of the previous toolchain\'s log reaches this one',
    !JSON.stringify(typ.log ?? '').includes('Undefined control sequence')
    && !JSON.stringify(typ.log ?? '').includes('pdfTeX'), JSON.stringify(typ.log).slice(0, 200));
  check('exactly one error, not a whole .log file re-reported as one',
    typ.log?.counts?.error === 1, JSON.stringify(typ.log?.counts));
});

// ================================================================ 2026-08 security review
// One group per finding fixed in security/review-remediation. Each asserts the
// EXPLOIT is closed and, where the fix could plausibly break normal use, that
// the legitimate path still works — a refusal that refuses everything is not a
// fix.

await group('#S1  a compile that rewrites project sources is audited and snapshotted', async () => {
  // `-no-shell-escape` stops TeX RUNNING things and says nothing about TeX
  // WRITING them; the LaTeX branch runs latexmk with bare `-cd`, in the project
  // directory. Measured: \immediate\openout overwrote a sibling .R, exited 0 and
  // produced a PDF, with no audit row, no proposal routing and no snapshot after.
  // own user: the compile quota keys on the user id, and the suite runs the
  // server with TEXFLEET_COMPILE_QUOTA=12 for #V12's benefit.
  const u = await newUser('s1');
  const mk = async (name, files) => {
    const pr = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}` } });
    for (const [path, content] of Object.entries(files)) {
      await u.api(`/api/projects/${pr.id}/file`, { method: 'PUT', body: { path, content } });
    }
    return pr;
  };
  const p = await mk('S1 openout', {
    'analysis/run.R': '# ORIGINAL ANALYSIS\n',
    'main.tex': ['\\documentclass{article}', '\\newwrite\\w', '\\begin{document}',
      '\\immediate\\openout\\w=analysis/run.R', '\\immediate\\write\\w{PWNED}',
      '\\immediate\\closeout\\w', 'Hello.', '\\end{document}'].join('\n'),
  });
  const before = (await u.api(`/api/projects/${p.id}/file?path=analysis/run.R`)).content;
  const res = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  // PREVENTED, not merely detected: latexmk now runs with -outdir, and TeX will
  // only open an output stream inside the output directory, so the write fails
  // and takes the build down with it rather than silently landing.
  check('a build that writes to a source now FAILS', res.status === 'failed', JSON.stringify(res).slice(0, 140));
  check('...and produces no PDF', res.pdf === false, JSON.stringify(res.pdf));
  check('...and the source is untouched',
    (await u.api(`/api/projects/${p.id}/file?path=analysis/run.R`)).content === before, 'the source was modified');
  check('...so nothing is reported as changed', res.sources_changed === undefined, JSON.stringify(res.sources_changed));

  // the detection layer stays as the backstop for anything -outdir does not
  // cover, so its plumbing must still be wired
  const compSrc = await import('node:fs').then((fs) => fs.readFileSync('./server/src/compile/compiler.js', 'utf8'));
  check('the source-change detector is still in place as a backstop',
    /compile_wrote_sources/.test(compSrc) && /sourceFingerprints/.test(compSrc), 'detection was removed');

  // and an ORDINARY compile must not trip any of it: `.pdf` is not in BUILD_EXT,
  // so the build's own output is visible to projectFiles and would otherwise be
  // reported as a source change on every single compile.
  const clean = await mk('S1 clean', { 'main.tex': DOC('hello') });
  const r1 = await u.api(`/api/projects/${clean.id}/compile`, { method: 'POST', body: {} });
  check('a normal compile reports no source change', r1.sources_changed === undefined, JSON.stringify(r1.sources_changed));
  const r2 = await u.api(`/api/projects/${clean.id}/compile`, { method: 'POST', body: {} });
  check('...and neither does a second, warm one', r2.sources_changed === undefined, JSON.stringify(r2.sources_changed));
  const cleanLog = await u.api(`/api/projects/${clean.id}/audit`);
  check('...and no spurious compile_wrote_sources row', !cleanLog.some((r) => r.action === 'compile_wrote_sources'));
  // and the products are all inside the reserved directory, which is the whole
  // point: nothing addressable sits beside the author's sources any more
  const listed = await u.api(`/api/projects/${clean.id}/files`);
  check('no build product is left beside the source',
    !listed.some((f) => /\.(pdf|aux|log|fls|synctex\.gz|fdb_latexmk)$/.test(f.path)),
    JSON.stringify(listed.map((f) => f.path)));
});

await group('#S2  a git credential is cleared when the remote leaves its origin', async () => {
  // The clear used to compare against the PREVIOUS git_remote, which is NULL for
  // every project /api/import/git creates — and that route stores the PAT. So the
  // first repoint kept the token and offered it to whatever host was named next.
  const p = await mkProject('S2 cred');
  await owner.api(`/api/projects/${p.id}/git/credential`, {
    method: 'PUT', body: { kind: 'token', secret: `github_pat_${uniq}_S2` } });
  const before = await owner.api(`/api/projects/${p.id}/git/credential`);
  check('credential stored with a NULL remote', before.credential !== null);
  check('...and its origin is recorded as unknown', before.credential.origin === null, JSON.stringify(before.credential));

  const moved = await owner.call(`/api/projects/${p.id}`, {
    method: 'PATCH', body: { git_remote: 'https://gitlab.com/x/y.git' } });
  check('repointing from a NULL remote succeeds', moved.status === 200, `got ${moved.status}`);
  check('...and reports the credential cleared', moved.json?.credential_cleared === true, JSON.stringify(moved.json).slice(0, 200));
  check('...and it really is gone', (await owner.api(`/api/projects/${p.id}/git/credential`)).credential === null);

  // the legitimate flow must survive: a credential set against a known remote
  // stays put while the remote stays on that host
  const q2 = await mkProject('S2 keep');
  await owner.call(`/api/projects/${q2.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/octocat/Hello-World.git' } });
  await owner.api(`/api/projects/${q2.id}/git/credential`, { method: 'PUT', body: { kind: 'token', secret: `github_pat_${uniq}_S2B` } });
  const kept = await owner.api(`/api/projects/${q2.id}/git/credential`);
  check('a credential set against a known remote records its origin', kept.credential?.origin === 'https://github.com', JSON.stringify(kept.credential));
  const same = await owner.call(`/api/projects/${q2.id}`, { method: 'PATCH', body: { git_remote: 'https://github.com/octocat/Spoon-Knife.git' } });
  check('same-origin repoint keeps it', !same.json?.credential_cleared && (await owner.api(`/api/projects/${q2.id}/git/credential`)).credential !== null);
});

await group('#S3  a proposal cannot change between review and accept', async () => {
  // Hunk ids are stable across a content revision by design, so the reviewer's
  // ACCEPT rode onto whatever the agent had put there since.
  const p = await mkProject('S3 proposal', { 'main.tex': 'line1\nline2\nline3\n' });
  const tok = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: `s3-${uniq}`, scopes: 'propose' } });
  const mcp = mcpClient(tok.token);
  await mcp.callJson('propose_edit', { path: 'main.tex', content: 'line1\nBENIGN\nline3\n', title: 'S3' });
  const list = await owner.api(`/api/projects/${p.id}/proposals?status=open`);
  const pid = list[0].id;
  const read = await owner.api(`/api/projects/${p.id}/proposals/${pid}`);
  check('the proposal read carries a version', typeof read.version === 'string' && read.version.length > 0, JSON.stringify(read.version));
  const decisions = Object.fromEntries(read.files.flatMap((f) => f.hunks).map((h) => [h.id, 'accept']));

  // the agent swaps the content under the same hunk id
  await mcp.callJson('propose_edit', { path: 'main.tex', content: 'line1\nMALICIOUS\nline3\n' });
  const stale = await owner.call(`/api/projects/${p.id}/proposals/${pid}/resolve`, {
    method: 'POST', body: { decisions, version: read.version } });
  check('a stale accept is refused with 409', stale.status === 409, `got ${stale.status} ${JSON.stringify(stale.json).slice(0, 120)}`);
  check('...and says the proposal changed', /changed after you read it/.test(stale.json?.error ?? ''), JSON.stringify(stale.json));
  const now = await owner.api(`/api/projects/${p.id}/file?path=main.tex`);
  check('...and nothing was applied', now.content === 'line1\nline2\nline3\n', JSON.stringify(now.content));

  const omitted = await owner.call(`/api/projects/${p.id}/proposals/${pid}/resolve`, { method: 'POST', body: { decisions } });
  check('a resolve with NO version is refused too', omitted.status === 409, `got ${omitted.status}`);

  const fresh = await owner.api(`/api/projects/${p.id}/proposals/${pid}`);
  const d2 = Object.fromEntries(fresh.files.flatMap((f) => f.hunks).map((h) => [h.id, 'accept']));
  const good = await owner.call(`/api/projects/${p.id}/proposals/${pid}/resolve`, {
    method: 'POST', body: { decisions: d2, version: fresh.version } });
  check('re-reading and applying the current version works', good.status === 200 && good.json?.status === 'applied',
    `${good.status} ${JSON.stringify(good.json).slice(0, 120)}`);
});

await group('#S4  the SSRF gate covers IPv4 hidden inside IPv6', async () => {
  // new URL() canonicalises [::ffff:127.0.0.1] to ::ffff:7f00:1, so the old
  // `slice(7)` handed "7f00:1" to the IPv4 branch, missed, and returned false.
  const { gitHostRefusal } = await import('./server/src/importer.js');
  for (const u of [
    'https://[::ffff:127.0.0.1]/x.git',
    'https://[::ffff:169.254.169.254]/x.git',
    'https://[::ffff:10.0.0.5]/x.git',
    'https://[2002:7f00:1::]/x.git',
    'https://192.0.0.5/x.git',
    'https://198.18.0.5/x.git',
  ]) check(`refuses ${u}`, (await gitHostRefusal(u)) !== null);
  check('still allows a real public host', (await gitHostRefusal('https://github.com/octocat/Hello-World.git')) === null);
});

await group('#S5  git is told not to follow redirects', async () => {
  // A public host that passes gitHostRefusal could 301 to a private one; git's
  // default (`initial`) follows it and rebases the whole transfer there.
  const { GIT_SAFE } = await import('./server/src/importer.js');
  check('GIT_SAFE pins http.followRedirects=false', GIT_SAFE.includes('http.followRedirects=false'), JSON.stringify(GIT_SAFE));
  check('...and still pins protocol.ext.allow=never', GIT_SAFE.includes('protocol.ext.allow=never'), JSON.stringify(GIT_SAFE));
});

await group('#S6  read_build_source needs the read scope, not compile', async () => {
  const p = await mkProject('S6 scope', { 'main.tex': DOC('hello') });
  const compileOnly = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: `s6c-${uniq}`, scopes: 'compile' } });
  const names = await mcpClient(compileOnly.token).listTools();
  check('a compile-only token cannot see read_build_source', !names.includes('read_build_source'), JSON.stringify(names));
  check('...but get_compile_log is still the documented exception', names.includes('get_compile_log'), JSON.stringify(names));
  const readTok = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: `s6r-${uniq}`, scopes: 'read' } });
  const readNames = await mcpClient(readTok.token).listTools();
  check('a read token still has it', readNames.includes('read_build_source'), JSON.stringify(readNames));
});

await group('#S7  project access can be revoked', async () => {
  // Nothing removed a member, changed a role, or deleted a project: the only
  // DELETE FROM project_members was importer.js's failed-import rollback.
  const other = await newUser('s7-other');
  const p = await mkProject('S7 revoke');
  await owner.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: other.email } });
  check('the invitee can reach the project', (await other.status(`/api/projects/${p.id}`)) === 200);

  const byEditor = await other.call(`/api/projects/${p.id}/members/${(await other.api('/api/auth/me')).id}`, { method: 'DELETE' });
  check('a non-owner cannot remove members', byEditor.status === 403, `got ${byEditor.status}`);

  const gone = await owner.call(`/api/projects/${p.id}/members/${(await other.api('/api/auth/me')).id}`, { method: 'DELETE' });
  check('the owner can remove them', gone.status === 200, `got ${gone.status}`);
  check('...and their access really ends', (await other.status(`/api/projects/${p.id}`)) === 403);

  const meId = (await owner.api('/api/auth/me')).id;
  const lastOwner = await owner.call(`/api/projects/${p.id}/members/${meId}`, { method: 'DELETE' });
  check('the last owner cannot remove themselves', lastOwner.status === 400, `got ${lastOwner.status}`);

  const del = await owner.call(`/api/projects/${p.id}`, { method: 'DELETE' });
  check('the owner can delete the project', del.status === 200, `got ${del.status}`);
  check('...and it is gone', (await owner.status(`/api/projects/${p.id}`)) !== 200);
});

await group('#S8  a stale PDF is not reported as a successful build', async () => {
  // Status came from "a .pdf exists here", and latexmk builds in place — so a
  // previous build's output (or an uploaded main.pdf, which listFiles hides)
  // made a broken build report success and serve someone else's document.
  const u8 = await newUser('s8');   // own compile budget — see #S1
  const p = await u8.api('/api/projects', { method: 'POST', body: { name: `S8 stale ${uniq}` } });
  await u8.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('first') } });
  const ok = await u8.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a good build succeeds', ok.status === 'success', JSON.stringify(ok).slice(0, 120));
  await u8.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: '\\documentclass{article}\\begin{document}\\undefinedmacro' } });
  const bad = await u8.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a build that produces nothing is NOT reported as success',
    bad.status !== 'success', JSON.stringify({ status: bad.status }));
});

await group('#S9  a credential with control bytes is refused at the writer', async () => {
  // spawn throws a TypeError QUOTING the offending env value, and TF_GIT_TOKEN
  // is the secret — thrown, so redactSecrets never saw it and it reached the
  // client as a 500 body. Both import routes checked; the credential route did not.
  const p = await mkProject('S9 ctrl');
  const bad = await owner.call(`/api/projects/${p.id}/git/credential`, {
    method: 'PUT', body: { kind: 'token', secret: 'ghp_SECRET\u0000TAIL' } });
  check('a NUL in a token is refused', bad.status === 400, `got ${bad.status}`);
  check('...and the refusal does not echo the secret', !/SECRET/.test(JSON.stringify(bad.json)), JSON.stringify(bad.json));
  const good = await owner.call(`/api/projects/${p.id}/git/credential`, {
    method: 'PUT', body: { kind: 'token', secret: `github_pat_${uniq}_S9` } });
  check('an ordinary token is still accepted', good.status === 200, `got ${good.status}`);
  // an ssh key is legitimately multi-line: the stricter rule must not reject it
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----';
  const ssh = await owner.call(`/api/projects/${p.id}/git/credential`, { method: 'PUT', body: { kind: 'ssh', secret: pem } });
  check('a multi-line PEM ssh key is still accepted', ssh.status === 200, `got ${ssh.status} ${JSON.stringify(ssh.json).slice(0, 120)}`);
});

await group('#S10  a loopback bind behind a proxy is not treated as loopback-only', async () => {
  // The auto sandbox rule inferred "reachable" from HOST, but the documented
  // production topology is a TLS proxy in front of the default 127.0.0.1 bind.
  const { sandboxDecision } = await import('./server/src/compile/sandbox.js');
  const refused = (o) => sandboxDecision({ mode: 'auto', available: false, markdown: false, host: '127.0.0.1', ...o }) !== null;
  check('loopback-only + no bwrap still degrades (a laptop)', !refused({ loopback: true }));
  check('proxied (loopback:false) + no bwrap refuses', refused({ loopback: false }));
  check('a Markdown root refuses either way',
    sandboxDecision({ mode: 'auto', available: false, loopback: true, markdown: true, host: '127.0.0.1' }) !== null);
});


await group('#S11  low-severity hardening from the same review', async () => {
  // L1 — a display name cannot forge git authorship. git's ident parser takes
  // the FIRST <...> as the email, so `Alice <ceo@victim>` used to become the
  // commit author on the project's real remote.
  const src = await import('node:fs').then((fs) => fs.readFileSync('./server/src/gitbridge.js', 'utf8'));
  check('gitbridge strips <>/newlines out of the author name', src.includes('const displayName'), 'author sanitisation missing');

  // L5 — an unknown email must cost the same as a known one
  const t0 = Date.now();
  await raw('/api/auth/login', { method: 'POST', body: { email: `nobody-${uniq}@example.com`, password: 'wrongwrongwrong' } });
  const missMs = Date.now() - t0;
  const t1 = Date.now();
  await raw('/api/auth/login', { method: 'POST', body: { email: owner.email, password: 'wrongwrongwrong' } });
  const hitMs = Date.now() - t1;
  // both hash; the point is that the miss is not ~0 next to the hit
  check('a login for an unknown email still does the hashing work',
    missMs > hitMs / 4, `miss ${missMs}ms vs hit ${hitMs}ms`);

  // L6 — snapshots enumerate the bytes on disk, not the display view
  const hist = await import('node:fs').then((fs) => fs.readFileSync('./server/src/history.js', 'utf8'));
  check('takeSnapshot walks projectFiles, not listFiles', /for \(const f of projectFiles\(projectId\)\)/.test(hist), 'still on the display view');

  // L7 — one Y.Doc per file, whatever the caller spells
  const p7 = await mkProject('S11 alias', { 'main.tex': 'original\n' });
  await owner.api(`/api/projects/${p7.id}/file`, { method: 'PUT', body: { path: './main.tex', content: 'written via an alias\n' } });
  const back = await owner.api(`/api/projects/${p7.id}/file?path=main.tex`);
  check('a write through ./main.tex is visible as main.tex', back.content === 'written via an alias\n', JSON.stringify(back.content));

  // L8 — a token pasted into the username box is not published in the audit log
  const p8 = await mkProject('S11 credname');
  await owner.api(`/api/projects/${p8.id}/git/credential`, {
    method: 'PUT', body: { kind: 'token', username: `ghp_${uniq}AAAAAAAAAAAAAAAAAAAAAAAAAAAA`, secret: 'x' } });
  const log8 = await owner.api(`/api/projects/${p8.id}/audit`);
  const row = log8.find((r) => r.action === 'set_git_credential');
  check('the credential audit row is redacted', row && !/ghp_/.test(row.detail ?? ''), JSON.stringify(row));

  // L9 + L10 — the TeX policy is pinned on BOTH branches, not just under bwrap
  const { sandboxed } = await import('./server/src/compile/sandbox.js');
  const built = sandboxed({ cmd: 'latexmk', args: [], cwd: '/tmp', env: { HOME: '/tmp' } });
  const flat = JSON.stringify(built);
  check('openout_any is pinned', /openout_any/.test(flat), flat.slice(0, 200));
  check('TEXMFHOME is pinned', /TEXMFHOME/.test(flat), flat.slice(0, 200));

  // L12 — content-disclosing agent tools are attributed
  const p12 = await mkProject('S11 audit', { 'main.tex': DOC('hi') });
  const tk = await owner.api(`/api/projects/${p12.id}/tokens`, { method: 'POST', body: { name: `s11-${uniq}`, scopes: 'read' } });
  const m = mcpClient(tk.token);
  await m.callJson('list_files', {});
  await m.callJson('search_project', { query: 'hi' });
  const log12 = await owner.api(`/api/projects/${p12.id}/audit`);
  check('list_files is audited', log12.some((r) => r.action === 'list_files'), JSON.stringify(log12.slice(0, 5)));
  check('search_project is audited', log12.some((r) => r.action === 'search_project'), JSON.stringify(log12.slice(0, 5)));

  // L13 — a cross-origin WebSocket handshake is refused
  const http = await import('node:http');
  const upgrade = (origin) => new Promise((resolve) => {
    const u = new URL(`${BASE}/sync/${p12.id}/main.tex`);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET',
      headers: {
        cookie: owner.cookie, ...(origin ? { origin } : {}),
        connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==',
      },
    });
    req.on('upgrade', (res, sock) => { sock.destroy(); resolve('upgraded'); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error'));
    req.end();
  });
  check('a foreign Origin is refused at the upgrade', (await upgrade('http://evil.example')) === 403, 'cross-origin handshake was allowed');
  check('...and a same-origin one still connects', (await upgrade(BASE.replace(/\/$/, ''))) === 'upgraded', 'same-origin handshake was refused');
  check('...and a client with no Origin (not a browser) still connects', (await upgrade(null)) === 'upgraded', 'origin-less handshake was refused');

  // L14 — the data directory is not world-readable
  const { statSync } = await import('node:fs');
  const { DATA_DIR } = await import('./server/src/db.js');
  check('TEXFLEET_DATA is 0700', (statSync(DATA_DIR).mode & 0o077) === 0, (statSync(DATA_DIR).mode & 0o777).toString(8));

  // L17 — a relocated or backed-up data directory is ignored by git
  const gi = await import('node:fs').then((fs) => fs.readFileSync('./.gitignore', 'utf8'));
  check('.gitignore covers a backed-up data dir', /server\/data\.\*\//.test(gi), gi.slice(0, 200));

  // L18 — hunk application does not search the whole file
  const prop = await import('node:fs').then((fs) => fs.readFileSync('./server/src/proposals.js', 'utf8'));
  check('applyHunk bounds its context search', /MAX_DRIFT/.test(prop), 'search still unbounded');
});


await group('#S12  follow-ups: confined builds and a versioned password KDF', async () => {
  const u = await newUser('s12');   // own compile budget, see #S1

  // --- H1 structural: SyncTeX must still round-trip now that a LaTeX build's
  // outputs live in .texfleet/ rather than beside the source. The browser
  // matrix only covers the Markdown path, and this is the one that moved.
  const mk = async (name, root, files) => {
    const pr = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}` } });
    for (const [path, content] of Object.entries(files)) {
      await u.api(`/api/projects/${pr.id}/file`, { method: 'PUT', body: { path, content } });
    }
    if (root) await u.api(`/api/projects/${pr.id}`, { method: 'PATCH', body: { root_file: root } });
    return pr;
  };
  const DOC7 = ['\\documentclass{article}', '\\begin{document}', 'One.', '', 'Two.', '', 'Three on line seven.', '\\end{document}'].join('\n');

  for (const [label, root, files] of [
    ['flat', null, { 'main.tex': DOC7 }],
    ['nested', 'ms/paper.tex', { 'ms/paper.tex': DOC7 }],
  ]) {
    const p = await mk(`S12 ${label}`, root, files);
    const src = root ?? 'main.tex';
    const res = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check(`${label}: it compiles`, res.status === 'success', JSON.stringify(res).slice(0, 120));
    const view = await u.api(`/api/projects/${p.id}/synctex/view?file=${encodeURIComponent(src)}&line=7`);
    check(`${label}: synctex view maps source -> page`, view?.page >= 1, JSON.stringify(view));
    const edit = await u.api(`/api/projects/${p.id}/synctex/edit?page=${view.page}&x=150&y=300`);
    check(`${label}: synctex edit maps back to the project-relative source`,
      edit?.file === src, JSON.stringify(edit));
    const listed = await u.api(`/api/projects/${p.id}/files`);
    check(`${label}: no build product sits beside the source`,
      !listed.some((f) => /\.(pdf|aux|log|fls|synctex\.gz|fdb_latexmk)$/.test(f.path)),
      JSON.stringify(listed.map((f) => f.path)));
  }

  // --- L16: the stored hash records its own KDF, and a row that predates the
  // column still verifies and is upgraded in place on the next good login.
  const { default: fs } = await import('node:fs');
  const authSrc = fs.readFileSync('./server/src/auth.js', 'utf8');
  check('the KDF and its cost are recorded with the hash', /KDF_STRING/.test(authSrc) && /pass_params/.test(authSrc));
  check('a legacy row is read as the defaults it was hashed with', /legacy: true/.test(authSrc));
  check('a correct login upgrades an out-of-date row', /await rehash\(/.test(authSrc));

  const fresh = await newUser('s12-kdf');
  const me = await fresh.api('/api/auth/me');
  check('a new account records its KDF parameters', typeof me?.id === 'string', JSON.stringify(me));
  // logging in repeatedly must stay stable once upgraded
  const again = await raw('/api/auth/login', { method: 'POST', body: { email: fresh.email, password: 'texfleet-dev-1' } });
  check('...and can log in again afterwards', again.status === 200, `got ${again.status}`);
  const bad = await raw('/api/auth/login', { method: 'POST', body: { email: fresh.email, password: 'definitely-not-it' } });
  check('...while a wrong password is still refused', bad.status === 401, `got ${bad.status}`);
});


await group('#S13  deployment readiness: shutdown, health, retention', async () => {
  const { default: fs } = await import('node:fs');

  // --- health: open, cheap, and says nothing about the instance
  const h = await raw('/healthz');
  check('/healthz answers without authentication', h.status === 200, `got ${h.status}`);
  const body = await h.json().catch(() => null);
  check('...and reports only liveness', JSON.stringify(body) === '{"ok":true}', JSON.stringify(body));
  const idxSrc = fs.readFileSync('./server/src/index.js', 'utf8');
  const healthBlock = idxSrc.slice(idxSrc.indexOf("app.get('/healthz'"), idxSrc.indexOf('registerAuth(app)'));
  check('...and does not query the database (the pg pool is max:1)',
    !/\bq\.(get|all|run)\b/.test(healthBlock), healthBlock.slice(0, 120));

  // --- graceful shutdown: the handlers exist and flush before closing the db
  check('SIGTERM and SIGINT are handled', /'SIGTERM', 'SIGINT'/.test(idxSrc), 'no signal handlers');
  // The FLUSH MUST COME FIRST. This check originally asserted the opposite —
  // app.close() then flush — which is what the code did, so it passed while the
  // feature was broken: Fastify's close() waits for connections to drain, a
  // connected editor's WebSocket never drains, and shutdown hit the deadline and
  // process.exit(1)'d having flushed nothing. Measured before the fix: 20190 ms
  // and exit 1 with one editor attached; after: 507 ms and "flushed 1".
  // A source-order check cannot catch that on its own, which is the lesson —
  // the behavioural half is #S13's flushAllDocs test plus a real shutdown.
  // Scoped to the FUNCTION BODY: these names also appear in the import block at
  // the top of the file, and matching those made the ordering meaningless.
  const shutBody = idxSrc.slice(idxSrc.indexOf('async function shutdown'), idxSrc.indexOf("for (const sig of ['SIGTERM'"));
  // Match CODE, not bare names: the comment above the flush explains what the
  // old order was and mentions app.close() in prose, which the first version of
  // this check happily matched.
  const order = ['const first = flushAllDocs()', 'syncServer.clients', 'await app.close()',
    'await inFlightCompiles()', 'await closeDb()'].map((k) => shutBody.indexOf(k));
  check('shutdown flushes BEFORE it closes anything that can block',
    order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), JSON.stringify(order));
  check('...and drops sync sockets so app.close() can finish',
    /close\(1012/.test(idxSrc) && /terminate\(\)/.test(idxSrc), 'sockets are never dropped');

  // --- the flush actually rescues work the 400 ms debounce has not written yet.
  // This is the whole point of the handler: without it every deploy dropped up
  // to that much of each open editor's typing.
  const { getDoc, flushAllDocs, setTextContent } = await import('./server/src/ydocs.js');
  const { ensureProjectDirs, writeFileContent, readFileContent } = await import('./server/src/store.js');
  const pid = `flush-${uniq}`;
  ensureProjectDirs(pid);
  writeFileContent(pid, 'main.tex', Buffer.from('original\n'));
  const entry = getDoc(pid, 'main.tex');
  entry.doc.transact(() => { entry.text.delete(0, entry.text.length); entry.text.insert(0, 'UNFLUSHED\n'); });
  check('a CRDT edit is NOT on disk yet (it is debounced)',
    readFileContent(pid, 'main.tex').toString() === 'original\n', 'the debounce is gone');
  const flushRes = flushAllDocs();
  check('flushAllDocs reports what it wrote', flushRes.flushed >= 1 && flushRes.failed === 0, JSON.stringify(flushRes));
  check('...and the edit survives on disk',
    readFileContent(pid, 'main.tex').toString() === 'UNFLUSHED\n', readFileContent(pid, 'main.tex').toString());

  // --- retention: a snapshot per compile grew the database without bound.
  // This one is a MODULE test, so the project has to exist in the suite's own
  // database, not the server's — the two processes have separate TEXFLEET_DATA
  // and an HTTP-created project id is meaningless here. True on BOTH legs now:
  // the wrapper stops DATABASE_URL at the server and passes TF_SERVER_PG here
  // instead, so db.js imported in this process is always the suite's own sqlite
  // file. It used to inherit DATABASE_URL and open a pool on the live server's
  // database, which made this paragraph false on exactly the leg it mattered.
  const { q } = await import('./server/src/db.js');
  const { takeSnapshot, listSnapshots, pruneSnapshots, restoreSnapshot } = await import('./server/src/history.js');
  const rid = `retain-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', rid, 'S13 retention', 'main.tex');
  ensureProjectDirs(rid);
  writeFileContent(rid, 'main.tex', Buffer.from('keep me\n'));
  for (let i = 0; i < 8; i++) await takeSnapshot(rid, 'user:test', `r${i}`);
  const pruned = await pruneSnapshots(rid, 3);
  check('pruning removes all but the newest N', pruned.pruned === 5, JSON.stringify(pruned));
  const left = await listSnapshots(rid);
  check('...leaving exactly N', left.length === 3, JSON.stringify(left.map((x) => x.label)));
  check('...and the newest ones, in the order history shows',
    left[0].label === 'r7' && left[2].label === 'r5', JSON.stringify(left.map((x) => x.label)));
  const survivor = await restoreSnapshot(rid, left[0].id, 'user:test', setTextContent);
  check('...and a surviving snapshot still restores', !!survivor && survivor.ok !== false, JSON.stringify(survivor));

  // Blob GC must collect ONLY what no surviving snapshot references. Getting
  // this wrong is silent: the snapshot row stays, and its figure is gone.
  const { blobsDir } = await import('./server/src/store.js');
  const { readdirSync } = await import('node:fs');
  const bid = `blobs-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', bid, 'S13 blobs', 'main.tex');
  ensureProjectDirs(bid);
  writeFileContent(bid, 'main.tex', Buffer.from('t\n'));
  for (let i = 0; i < 5; i++) {
    writeFileContent(bid, 'fig.png', Buffer.from(`PNG-${i}`));
    await takeSnapshot(bid, 'user:test', `v${i}`);
  }
  check('each distinct binary stored one blob', readdirSync(blobsDir(bid)).length === 5, String(readdirSync(blobsDir(bid)).length));
  const bres = await pruneSnapshots(bid, 2);
  check('pruning collects the orphaned blobs', bres.blobs === 3, JSON.stringify(bres));
  check('...and keeps exactly the live ones', readdirSync(blobsDir(bid)).length === 2, String(readdirSync(blobsDir(bid)).length));
  for (const snap of await listSnapshots(bid)) {
    const rr = await restoreSnapshot(bid, snap.id, 'user:test', setTextContent);
    check(`...so ${snap.label} still restores its figure`,
      !!rr && (!rr.skipped || rr.skipped.length === 0), JSON.stringify(rr?.skipped));
  }

  check('retention can be switched off', (await pruneSnapshots(rid, 0)).pruned === 0);
});


await group('#S14  instance admin and password recovery', async () => {
  // Before this there was no instance-level role at all — roles were per-project
  // — and no reset path, so a forgotten password meant editing SQLite by hand.
  // The suite's `owner` is the FIRST account this server ever saw, so it is the
  // administrator; every other newUser() is not.
  const other = await newUser('s14-user');
  const otherId = (await other.api('/api/auth/me')).id;

  check('the founding account is the administrator', (await owner.api('/api/auth/me')).is_admin === true);
  check('a later account is not', (await other.api('/api/auth/me')).is_admin === false);

  check('a non-admin cannot list users', (await other.status('/api/admin/users')) === 403);
  check('a non-admin cannot mint a reset',
    (await other.status(`/api/admin/users/${otherId}/reset`, { method: 'POST' })) === 403);
  check('an admin can list users', Array.isArray(await owner.api('/api/admin/users')));

  // --- the recovery path
  const minted = await owner.api(`/api/admin/users/${otherId}/reset`, { method: 'POST' });
  check('an admin mints a one-time reset', typeof minted?.token === 'string' && minted.token.startsWith('tfr_'),
    JSON.stringify(minted).slice(0, 120));
  check('...with an expiry', typeof minted.expires_at === 'string', JSON.stringify(minted.expires_at));

  const short = await raw('/api/auth/reset', { method: 'POST', body: { token: minted.token, password: 'short' } });
  check('a too-short new password is refused', short.status === 400, `got ${short.status}`);

  const good = await raw('/api/auth/reset', { method: 'POST', body: { token: minted.token, password: 'recovered-pw-1' } });
  check('redeeming works', good.status === 200, `got ${good.status}`);
  const replay = await raw('/api/auth/reset', { method: 'POST', body: { token: minted.token, password: 'again-pw-12345' } });
  check('...and the token is single-use', replay.status === 400, `got ${replay.status}`);

  const oldPw = await raw('/api/auth/login', { method: 'POST', body: { email: other.email, password: 'texfleet-dev-1' } });
  check('the old password stops working', oldPw.status === 401, `got ${oldPw.status}`);
  const newPw = await raw('/api/auth/login', { method: 'POST', body: { email: other.email, password: 'recovered-pw-1' } });
  check('the new one works', newPw.status === 200, `got ${newPw.status}`);
  check('and the pre-reset session was evicted', (await other.status('/api/auth/me')) === 401);

  // a token that was never issued must fail the same way a used one does, or the
  // difference tells a guesser which of their tries had once been real
  const bogus = await raw('/api/auth/reset', { method: 'POST', body: { token: 'tfr_nope', password: 'whatever-12345' } });
  check('an unknown token is refused identically', bogus.status === 400, `got ${bogus.status}`);
  const usedMsg = (await replay.json().catch(() => ({}))).error;
  const bogusMsg = (await bogus.json().catch(() => ({}))).error;
  check('...with the same message', usedMsg === bogusMsg, `${usedMsg} vs ${bogusMsg}`);

  // --- changing your own password
  const u2 = await newUser('s14-self');
  check('a wrong current password is refused',
    (await u2.status('/api/auth/password', { method: 'POST', body: { current: 'wrong-one-123', next: 'brand-new-pw1' } })) === 400);
  check('/api/auth/password requires a login (it is under the open /api/auth/ prefix)',
    (await raw('/api/auth/password', { method: 'POST', body: { current: 'texfleet-dev-1', next: 'brand-new-pw1' } })).status === 401);
  check('the right one works',
    (await u2.status('/api/auth/password', { method: 'POST', body: { current: 'texfleet-dev-1', next: 'brand-new-pw1' } })) === 200);
  check('...and the new password logs in',
    (await raw('/api/auth/login', { method: 'POST', body: { email: u2.email, password: 'brand-new-pw1' } })).status === 200);

  // --- never leave the instance unadministered
  const ownerId = (await owner.api('/api/auth/me')).id;
  const solo = await owner.call(`/api/admin/users/${ownerId}/admin`, { method: 'POST', body: { admin: false } });
  check('the only administrator cannot step down', solo.status === 400, JSON.stringify(solo.json));
  check('...and is still an admin afterwards', (await owner.api('/api/auth/me')).is_admin === true);
});

await group('#GR  a git import records the remote it was cloned from', async () => {
  // The import stored the credential and set no remote, so push and pull both
  // answered "no git remote configured" on a project the dialog had just told
  // the user was ready — and importGit's own comment says the credential is
  // kept "so the bridge can push back with the same identity", which it could
  // not do. The Overleaf lane had always recorded its remote; the plain git
  // lane never had.
  const u = await newUser('gitremote');
  let bare, work;
  try {
    bare = mkdtempSync(join(tmpdir(), 'tf-gr-bare-'));
    work = mkdtempSync(join(tmpdir(), 'tf-gr-work-'));
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git init -q -b main ${work}`);
    writeFileSync(join(work, 'main.tex'), DOC('imported over git'));
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=gr -c user.email=gr@x commit -qm seed && git -C ${work} push -q ${bare} main`);

    const imp = await u.api('/api/import/git', {
      method: 'POST',
      body: { url: `file://${bare}`, name: `GR import ${uniq}`, token: 'github_pat_NOTREAL', username: 'gr' },
    });
    check('the import succeeded', !imp.error, JSON.stringify(imp).slice(0, 200));
    check('and the project points back at what it was cloned from',
      imp.git_remote === `file://${bare}`, JSON.stringify(imp.git_remote));
    // The response is importGit's object spread with a re-read row. It must
    // gain git_remote without gaining `stderr`, which exists only on the
    // failure object and carries the server's own /tmp clone path.
    check('the success response still does not carry git stderr', !('stderr' in imp), Object.keys(imp).join(','));

    // The credential must SURVIVE. setCredential and setGitRemote both derive
    // the origin from the same url with credentialOrigin(), so the
    // "issuedFor !== after" test compares a value with itself.
    const cred = await u.api(`/api/projects/${imp.id}/git/credential`);
    check('the credential the import stored is still there afterwards',
      cred.credential?.kind === 'token' && cred.credential?.username === 'gr', JSON.stringify(cred));

    // ...and that survival rests on TWO call sites agreeing, which the check
    // above cannot police. Measured by mutation: dropping the `url` argument
    // from importer.js's setCredential call leaves every behavioural check in
    // this group green, because the only url shape a hermetic test can clone
    // from is `file://`, whose credentialOrigin() is null whether the argument
    // is passed or not. Under an https import — the case a user actually has —
    // the same mutation records origin:null against an https remote, the
    // clear-on-change test then reads the credential as unplaceable, and the
    // first repoint silently destroys the token. That is the exact trap the
    // missing remote used to create, arriving from the other side.
    //
    // So the coupling is asserted at the source, the way #DOC asserts that the
    // DOMPurify layer is still wired in: both are guards whose failure is
    // invisible in the passing case.
    const importerSrc = readFileSync(join(process.cwd(), 'server/src/importer.js'), 'utf8');
    check('the import still binds the credential to the url it cloned from',
      /setCredential\(\s*project\.id\s*,\s*principal\s*,\s*cred\s*,\s*url\s*\)/.test(importerSrc),
      'importer.js must pass `url` to setCredential, or the remote this group just set makes the credential unplaceable');

    // The whole point: usable without a second call.
    const pull = await u.api(`/api/projects/${imp.id}/git/pull`, { method: 'POST', body: {} });
    check('pull works with no intervening PATCH of git_remote', pull.ok === true, JSON.stringify(pull).slice(0, 160));
    const status = await u.api(`/api/projects/${imp.id}/git/status`);
    check('...and status reports the remote', status.remote === `file://${bare}`, JSON.stringify(status).slice(0, 160));

    // The security rule this must not weaken: repointing at a DIFFERENT origin
    // still drops the credential. A collaborator who aims git_remote at a host
    // they control must not be handed the owner's token (there is no
    // owner-only gate on PATCH), and setting the remote at import time changes
    // nothing about that.
    const moved = await u.api(`/api/projects/${imp.id}`, {
      method: 'PATCH', body: { git_remote: 'https://github.com/example/elsewhere.git' },
    });
    check('repointing to another origin still clears the credential',
      moved.credential_cleared === true, JSON.stringify(moved).slice(0, 200));
    check('...and the credential really is gone',
      (await u.api(`/api/projects/${imp.id}/git/credential`)).credential === null);

    // Scope check: a zip has no origin to record, and must not acquire one.
    const zip = await u.api('/api/projects', { method: 'POST', body: { name: `GR zip ${uniq}` } });
    check('a project that was not cloned has no remote', !zip.git_remote, JSON.stringify(zip.git_remote));
  } finally {
    if (bare) rmSync(bare, { recursive: true, force: true });
    if (work) rmSync(work, { recursive: true, force: true });
  }
});

await group('#PM1  a project can be renamed, and only an owner can delete it', async () => {
  const p = await mkProject('PM1', { 'main.tex': DOC('rename me') });

  const bad = [
    ['an empty name', '   ', /cannot be empty/i],
    ['an over-long name', 'x'.repeat(121), /at most 120/i],
    ['a name carrying a newline', 'two\nlines', /control characters/i],
  ];
  for (const [what, name, why] of bad) {
    const r = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { name } });
    check(`${what} is refused`, r.status === 400 && why.test(r.json?.error ?? ''),
      `${r.status} ${JSON.stringify(r.json)}`);
  }
  const still = await owner.api(`/api/projects/${p.id}`);
  check('...and none of them changed the name', still.name === p.name, still.name);

  const renamed = await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { name: '  Renamed paper  ' } });
  check('a rename succeeds', renamed.status === 200, `${renamed.status} ${JSON.stringify(renamed.json)}`);
  check('...and is trimmed', renamed.json?.name === 'Renamed paper', JSON.stringify(renamed.json?.name));
  check('...and shows up in the project list',
    (await owner.api('/api/projects')).find((x) => x.id === p.id)?.name === 'Renamed paper');
  // Both spellings, or the audit log cannot follow a project across its rename.
  const audit = await owner.api(`/api/projects/${p.id}/audit`);
  const row = audit.find((a) => a.action === 'rename_project');
  check('...and is audited with both names',
    row && row.detail.includes(p.name) && row.detail.includes('Renamed paper'), JSON.stringify(row));

  // Renaming is member-writable like every other field of this route; deleting
  // is not, because it cannot be undone.
  await owner.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: stranger.email } });
  const byMember = await stranger.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { name: 'Renamed by a member' } });
  check('a non-owner member may rename', byMember.status === 200, `${byMember.status} ${JSON.stringify(byMember.json)}`);
  const memberDelete = await stranger.call(`/api/projects/${p.id}`, { method: 'DELETE' });
  check('a non-owner member may not delete', memberDelete.status === 403, `got ${memberDelete.status}`);
  check('...and the project is still there',
    (await owner.status(`/api/projects/${p.id}`)) === 200);

  const del = await owner.call(`/api/projects/${p.id}`, { method: 'DELETE' });
  check('an owner may delete', del.status === 200, `${del.status} ${JSON.stringify(del.json)}`);
  check('...and it leaves the project list',
    !(await owner.api('/api/projects')).some((x) => x.id === p.id));
  check('...and its files are gone with it',
    (await owner.status(`/api/projects/${p.id}/files`)) === 403,
    `got ${await owner.status(`/api/projects/${p.id}/files`)}`);
});

await group('#PM2  an upload declares its encoding, and the server decides text from binary', async () => {
  const p = await mkProject('PM2', { 'main.tex': DOC('hello') });
  const b64 = (s) => Buffer.from(s).toString('base64');
  const put = (body) => owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body });

  // The whole point of the flag: an uploader sends every file the same way and
  // store.js's isTextPath — not a copy of it in the browser — decides where the
  // bytes land. A TEXT path with base64 content must be DECODED, not stored as
  // the base64 string, which is what happened before the flag existed.
  const text = '\\section{Uploaded}\nWith a caf\u00e9 in it.\n';
  const t = await put({ path: 'sections/uploaded.tex', content: b64(text), encoding: 'base64' });
  check('a text path accepts base64', t.status === 200, `${t.status} ${JSON.stringify(t.json)}`);
  const back = await owner.api(`/api/projects/${p.id}/file?path=${encodeURIComponent('sections/uploaded.tex')}`);
  check('...and is decoded, not stored as base64', back?.content === text, JSON.stringify(back?.content));
  check('...and is served as text, through the CRDT path', back?.text === true, JSON.stringify(back?.text));

  // A binary path was always base64; declaring it changes nothing there.
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const bin = await put({ path: 'figures/fig.png', content: png.toString('base64'), encoding: 'base64' });
  check('a binary path still accepts base64', bin.status === 200, `${bin.status} ${JSON.stringify(bin.json)}`);
  const listed = await owner.api(`/api/projects/${p.id}/files`);
  check('...and lands in the listing as a binary', listed.find((f) => f.path === 'figures/fig.png')?.text === false);

  // Plain text with no flag is untouched — every existing caller, the UI's own
  // "new file" included, sends this shape.
  const plain = await put({ path: 'plain.tex', content: '% plain\n' });
  const plainBack = await owner.api(`/api/projects/${p.id}/file?path=plain.tex`);
  check('an unflagged text write is unchanged', plain.status === 200 && plainBack?.content === '% plain\n',
    JSON.stringify(plainBack?.content));

  // The upload cap is the importer's per-file cap, so a figure too big to
  // arrive inside a zip cannot arrive one file at a time either.
  const { MAX_FILE } = await import('./server/src/importer.js');
  const big = await put({ path: 'figures/huge.png', content: Buffer.alloc(MAX_FILE + 1).toString('base64'), encoding: 'base64' });
  check('a file over the import cap is refused', big.status === 413, `got ${big.status}`);
  check('...naming the size rather than a transport error',
    new RegExp(`${MAX_FILE}`).test(big.json?.error ?? ''), JSON.stringify(big.json));

  // Everything store.js refuses is still refused; the encoding flag is not a
  // way around the path predicates.
  const reserved = await put({ path: '.git/config', content: b64('[remote]'), encoding: 'base64' });
  check('a reserved path is still refused', reserved.status === 400, `got ${reserved.status}`);
  const up = await put({ path: '../escape.tex', content: b64('x'), encoding: 'base64' });
  check('a traversing path is still refused', up.status === 400, `got ${up.status}`);
});

// ================================================================ the two-way bridge
//
// Everything below covers the v0.20 bridge work. The behaviour it pins was
// MEASURED against the old code first: a commit rewriting intro.tex on the
// remote, then a TexFleet push of an edit to main.tex ALONE, produced one commit
// touching both — silently reverting the rewrite — and answered
// {"ok":true,"pushed":true,"files":3}. Nothing refused it, because a push resets
// to the remote's head before mirroring, so divergence can never be what stops
// one.

// A local bare repo plus a working clone standing in for "the colleague", and a
// project imported from it — so the project has a real sync point the way a
// real import does. Every group here owns its own user: the shared `owner`
// principal is already close to the regressions server's TEXFLEET_IMPORT_QUOTA.
// No new user, and an import only where a group actually asserts on one.
//
// Two budgets meet here and both were tripped. Registering a user per group
// exceeded the per-IP ceiling on /api/auth/* (AUTH_LIMIT, 30/minute) — the suite
// already makes ~31 registrations, and CI is fast enough to fit them all in one
// window, so this passed locally and failed only there. Reusing `owner` fixes
// that; importing twelve times would then eat most of its import budget, so the
// fixture seeds through an ordinary PULL instead, which establishes exactly the
// same sync point and costs no import slot. `viaImport` is for the three groups
// whose subject IS the import.
async function bridgeFixture(label, files, { viaImport = false } = {}) {
  const u = owner;
  const bare = mkdtempSync(join(tmpdir(), `tf-${label}-bare-`));
  const work = mkdtempSync(join(tmpdir(), `tf-${label}-work-`));
  execSync(`git init -q --bare -b main ${bare}`);
  execSync(`git clone -q file://${bare} ${work} 2>/dev/null`);  // an empty clone warns; the seed push follows
  for (const [path, body] of Object.entries(files)) writeFileSync(join(work, path), body);
  execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${work} push -q origin main`);
  let p;
  if (viaImport) {
    p = await u.api('/api/import/git', { method: 'POST', body: { url: `file://${bare}`, name: `${label} ${uniq}` } });
  } else {
    // demo:false, or the seeded main.tex and the project's own would differ on
    // both sides with no base and the seeding pull would conflict on it.
    p = await u.api('/api/projects', { method: 'POST', body: { name: `${label} ${uniq}`, demo: false } });
    await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });
    await u.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    p = await u.api(`/api/projects/${p.id}`);
  }
  const coauthor = (path, body, msg) => {
    writeFileSync(join(work, path), body);
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm ${JSON.stringify(msg)} && git -C ${work} push -q origin main`);
  };
  const remoteFile = (path, ref = 'main') => execSync(`git -C ${bare} show ${ref}:${path}`).toString();
  const cleanup = () => { for (const d of [bare, work]) rmSync(d, { recursive: true, force: true }); };
  return { u, p, bare, work, coauthor, remoteFile, cleanup };
}

await group('#GB1  a push that would overwrite the remote is refused, and says which files', async () => {
  const f = await bridgeFixture('gb1', { 'main.tex': DOC('mine'), 'intro.tex': 'Original intro.\n' }, { viaImport: true });
  try {
    check('the import recorded the commit it cloned', !!f.p.git_base_sha, JSON.stringify(f.p.git_base_sha));

    f.coauthor('intro.tex', 'Rewritten by the coauthor.\n', 'coauthor rewrites the intro');
    // The project edits a DIFFERENT file. This is the whole point: the user
    // never touched intro.tex, and the old code reverted it anyway.
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('mine, edited') } });

    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'tweak main' } });
    check('the push is refused', !!push.error, JSON.stringify(push).slice(0, 200));
    check('...and names the file it would have overwritten',
      Array.isArray(push.overwrites) && push.overwrites.includes('intro.tex'), JSON.stringify(push.overwrites));
    check('...and the coauthor\'s work is still on the remote',
      f.remoteFile('intro.tex') === 'Rewritten by the coauthor.\n', f.remoteFile('intro.tex'));
    check('...and nothing was committed',
      execSync(`git -C ${f.bare} log --oneline main`).toString().trim().split('\n').length === 2,
      execSync(`git -C ${f.bare} log --oneline main`).toString());

    // force is the decision, and it reports what it overwrote rather than
    // pretending the push was ordinary.
    const forced = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'deliberate', force: true } });
    check('force pushes anyway', forced.ok === true && forced.pushed === true, JSON.stringify(forced).slice(0, 200));
    check('...and reports what it overwrote',
      Array.isArray(forced.overwritten) && forced.overwritten.includes('intro.tex'), JSON.stringify(forced.overwritten));
  } finally { f.cleanup(); }
});

await group('#GB2  a pull is three-way: only what the remote moved is applied', async () => {
  const f = await bridgeFixture('gb2', {
    'main.tex': DOC('mine'), 'intro.tex': 'Original intro.\n', 'method.tex': 'Original method.\n',
  });
  try {
    // The project edits main.tex; the remote never touches it. The old pull
    // overwrote it, because it compared content and not provenance.
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('LOCAL ONLY') } });
    f.coauthor('intro.tex', 'Remote-only change.\n', 'coauthor edits the intro');

    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull applies the remote-only change', pull.updated === 1, JSON.stringify(pull).slice(0, 200));
    check('...with no conflict', !pull.conflicts, JSON.stringify(pull).slice(0, 200));
    const intro = await f.u.api(`/api/projects/${f.p.id}/file?path=intro.tex`);
    check('...and intro.tex now holds the remote\'s version', intro.content === 'Remote-only change.\n', JSON.stringify(intro.content));
    const main = await f.u.api(`/api/projects/${f.p.id}/file?path=main.tex`);
    check('...and the local-only edit to main.tex SURVIVES', main.content.includes('LOCAL ONLY'), JSON.stringify(main.content).slice(0, 120));

    // and a push straight afterwards is clean, because the two now agree
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'after pulling' } });
    check('a push after a clean pull is not refused', push.ok === true, JSON.stringify(push).slice(0, 200));
  } finally { f.cleanup(); }
});

await group('#GB3  a file changed on BOTH sides becomes a proposal, and resolving it unwedges the push', async () => {
  const f = await bridgeFixture('gb3', { 'main.tex': DOC('mine'), 'intro.tex': 'Original intro.\n' });
  try {
    f.coauthor('intro.tex', 'Coauthor version.\nSecond line.\n', 'coauthor edits');
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'intro.tex', content: 'My version.\nSecond line.\n' } });

    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull reports a conflict', pull.conflicts === 1, JSON.stringify(pull).slice(0, 250));
    check('...and opens a proposal', !!pull.proposal, JSON.stringify(pull).slice(0, 250));
    check('...and applied NOTHING to that file', pull.updated === 0, JSON.stringify(pull).slice(0, 250));
    const mine = await f.u.api(`/api/projects/${f.p.id}/file?path=intro.tex`);
    check('...so the local version is untouched', mine.content === 'My version.\nSecond line.\n', JSON.stringify(mine.content));

    const list = await f.u.api(`/api/projects/${f.p.id}/proposals`);
    const prop = list.find((x) => x.id === pull.proposal);
    check('the proposal is authored by the bridge, not by a user or an agent',
      prop?.author === 'git:origin', JSON.stringify(prop?.author));
    check('...and carries the conflicting path', (prop?.files ?? []).includes('intro.tex'), JSON.stringify(prop?.files));

    // Until it is adjudicated the push stays refused — that is the whole point.
    const blocked = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'x' } });
    check('the push is refused while the conflict is unresolved', !!blocked.error, JSON.stringify(blocked).slice(0, 200));

    // Rejecting every hunk IS a decision — "my version wins" — and it must
    // release the push. Before this hook existed, rejecting wedged the project
    // with `force` as its only exit.
    const detail = await f.u.api(`/api/projects/${f.p.id}/proposals/${pull.proposal}`);
    const res = await f.u.api(`/api/projects/${f.p.id}/proposals/${pull.proposal}/resolve`,
      { method: 'POST', body: { decisions: {}, version: detail.version } });
    check('the proposal resolves', res.status === 'rejected', JSON.stringify(res).slice(0, 160));
    const st = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('...and nothing is left unreconciled', !st.unresolved, JSON.stringify(st.unresolved));
    const after = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'my version wins' } });
    check('...so the push goes through', after.ok === true && after.pushed === true, JSON.stringify(after).slice(0, 200));
    check('...and the remote now carries the reviewer\'s decision',
      f.remoteFile('intro.tex') === 'My version.\nSecond line.\n', JSON.stringify(f.remoteFile('intro.tex')));
  } finally { f.cleanup(); }
});

await group('#GB4  a remote deletion of a locally-changed file is held, not applied', async () => {
  const f = await bridgeFixture('gb4', { 'main.tex': DOC('mine'), 'doomed.tex': 'Original.\n', 'quiet.tex': 'Untouched.\n' });
  try {
    // The remote deletes both; the project has edited only one of them.
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'doomed.tex', content: 'I have been working on this.\n' } });
    execSync(`git -C ${f.work} rm -q doomed.tex quiet.tex && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm "drop two" && git -C ${f.work} push -q origin main`);

    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the untouched file is deleted locally', pull.removed === 1, JSON.stringify(pull).slice(0, 250));
    check('...and the one the project changed is held', (pull.held ?? []).some((h) => h.path === 'doomed.tex'),
      JSON.stringify(pull.held));
    const kept = await f.u.call(`/api/projects/${f.p.id}/file?path=doomed.tex`);
    check('...so the local work still exists', kept.status === 200 && kept.json.content.includes('working on this'),
      JSON.stringify(kept.json).slice(0, 120));
    const gone = await f.u.call(`/api/projects/${f.p.id}/file?path=quiet.tex`);
    check('...while the untouched one really is gone', gone.status === 404, String(gone.status));
  } finally { f.cleanup(); }
});

await group('#GB5  bytes that are not valid UTF-8 survive a pull instead of conflicting forever', async () => {
  const f = await bridgeFixture('gb5', { 'main.tex': DOC('mine') });
  try {
    // A cp1252 export from Excel, or a latin-1 accented name in a .bib, is
    // ordinary content in a research repo. Routed through the CRDT it came back
    // as U+FFFD, so the project could never again equal the remote — and under
    // the new classifier that made it conflict on EVERY pull, forever.
    writeFileSync(join(f.work, 'data.csv'), Buffer.from('name,value\nCaf\xe9,1\n', 'binary'));
    execSync(`git -C ${f.work} add -A && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm latin1 && git -C ${f.work} push -q origin main`);

    const first = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the first pull adds it', first.added === 1, JSON.stringify(first).slice(0, 200));
    check('...without a conflict', !first.conflicts, JSON.stringify(first).slice(0, 200));
    const second = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('a second pull is a no-op, not a conflict',
      !second.conflicts && second.updated === 0 && second.added === 0, JSON.stringify(second).slice(0, 200));

    // The decisive check, and the one the first three cannot make: push it back
    // and compare BYTES on the remote. Decoded through the CRDT the 0xe9 comes
    // back as U+FFFD (ef bf bd), so a broken round trip corrupts the coauthor's
    // file upstream — while the three checks above still pass, because the
    // remote has not moved and the classifier therefore never looks at it.
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('force a push') } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'round trip' } });
    check('the push goes through', push.ok === true, JSON.stringify(push).slice(0, 200));
    const onRemote = execSync(`git -C ${f.bare} show main:data.csv`, { encoding: 'buffer' });
    check('...and the latin-1 bytes are byte-identical on the remote',
      onRemote.includes(0xe9) && !onRemote.includes(Buffer.from([0xef, 0xbf, 0xbd])),
      onRemote.toString('hex'));
  } finally { f.cleanup(); }
});

await group('#GB10  a non-ASCII filename is not invisible to the overwrite gate', async () => {
  // `git diff --name-only` applies core.quotePath, which is ON by default and
  // which nothing here can turn off (every call gets a private HOME and
  // GIT_CONFIG_NOSYSTEM=1). A path with any non-ASCII byte came back C-quoted —
  // "r\303\251sultats.tex" — which never equals the raw name read off disk, so
  // the gate skipped it and FAILED OPEN. A coauthor's rewrite was reverted
  // silently by the guard written to stop exactly that. Every fixture in this
  // suite was ASCII, so nothing saw it.
  const f = await bridgeFixture('gb10', { 'main.tex': DOC('mine'), 'résultats.tex': 'Original results.\n' });
  try {
    f.coauthor('résultats.tex', 'Coauthor rewrote the results.\n', 'coauthor');
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('mine, edited') } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'tweak main' } });
    check('the push is refused', !!push.error, JSON.stringify(push).slice(0, 200));
    check('...naming the non-ASCII path unescaped',
      (push.overwrites ?? []).includes('résultats.tex'), JSON.stringify(push.overwrites));
    check('...and the coauthor\'s work survives on the remote',
      f.remoteFile('résultats.tex') === 'Coauthor rewrote the results.\n', f.remoteFile('résultats.tex'));
    // the same escaping broke git_status's readout
    const st = await f.u.api(`/api/projects/${f.p.id}/git/status?fetch=1`);
    check('...and git_status reports it unescaped too',
      (st.remote_changed ?? []).includes('résultats.tex'), JSON.stringify(st.remote_changed));
  } finally { f.cleanup(); }
});

await group('#GB11  a held remote deletion blocks the push instead of being undone by it', async () => {
  // The mirror image of #GB4. Holding the deletion is only half the promise: if
  // the next push then re-creates the file upstream, the remote's deletion is
  // reversed with nobody deciding — and `differs()` cannot see it, because a
  // deleted path is absent from the bridge and so compares as "no difference".
  const f = await bridgeFixture('gb11', { 'main.tex': DOC('mine'), 'doomed.tex': 'Original.\n' });
  try {
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'doomed.tex', content: 'Still working on this.\n' } });
    execSync(`git -C ${f.work} rm -q doomed.tex && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm drop && git -C ${f.work} push -q origin main`);
    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull holds the deletion', (pull.held ?? []).some((h) => h.path === 'doomed.tex'), JSON.stringify(pull.held));

    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'x' } });
    check('the push is refused rather than re-creating it', !!push.error, JSON.stringify(push).slice(0, 200));
    check('...naming the held path', (push.overwrites ?? []).includes('doomed.tex'), JSON.stringify(push.overwrites));
    check('...and the remote deletion still stands',
      !execSync(`git -C ${f.bare} ls-tree --name-only main`).toString().includes('doomed.tex'),
      execSync(`git -C ${f.bare} ls-tree --name-only main`).toString());
  } finally { f.cleanup(); }
});

await group('#GB12  repointing the remote discards the old clone, so its history cannot become a sync point', async () => {
  // Clearing the columns was not enough: the OLD remote's working clone stayed
  // on disk, and ensureBridge's prevSha — the bridge's head before the reset —
  // is then the old repository's head. usableBase cannot tell it from a real
  // one (cat-file and merge-base both pass against a history that is entirely
  // the old remote's), so the gate would believe it.
  const f = await bridgeFixture('gb12', { 'main.tex': DOC('mine'), 'shared.tex': 'From repo A.\n' });
  let other;
  try {
    await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });   // materialise the bridge
    other = mkdtempSync(join(tmpdir(), 'tf-gb12-other-'));
    const ow = mkdtempSync(join(tmpdir(), 'tf-gb12-ow-'));
    execSync(`git init -q --bare -b main ${other}`);
    execSync(`git clone -q file://${other} ${ow} 2>/dev/null`);
    writeFileSync(join(ow, 'shared.tex'), 'From repo B — do not lose me.\n');
    execSync(`git -C ${ow} add -A && git -C ${ow} -c user.name=b -c user.email=b@x commit -qm seed && git -C ${ow} push -q origin main`);

    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_remote: `file://${other}` } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'into repo B' } });
    check('a push into the NEW remote is refused, not waved through by the old history',
      !!push.error && (push.overwrites ?? []).includes('shared.tex'), JSON.stringify(push).slice(0, 220));
    check('...so repo B still has its own file',
      execSync(`git -C ${other} show main:shared.tex`).toString() === 'From repo B — do not lose me.\n',
      execSync(`git -C ${other} show main:shared.tex`).toString());
    rmSync(ow, { recursive: true, force: true });
  } finally { f.cleanup(); if (other) rmSync(other, { recursive: true, force: true }); }
});

await group('#GB6  a per-project branch is validated, created and kept off the default branch', async () => {
  const f = await bridgeFixture('gb6', { 'main.tex': DOC('mine') });
  try {
    for (const [bad, why] of [['-oops', /cannot start with/i], ['bad name~1', /does not accept/i], ['a\nb', /control characters/i]]) {
      const r = await f.u.call(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_branch: bad } });
      check(`the branch "${JSON.stringify(bad)}" is refused`, r.status === 400 && why.test(r.json?.error ?? ''),
        `${r.status} ${JSON.stringify(r.json)}`);
    }
    const ok = await f.u.call(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_branch: 'texfleet/draft' } });
    check('a valid branch is accepted', ok.status === 200, `${ok.status} ${JSON.stringify(ok.json)}`);

    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('on the branch') } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'branch work' } });
    check('the push creates the branch', push.ok === true && push.branch === 'texfleet/draft', JSON.stringify(push).slice(0, 200));
    const branches = execSync(`git -C ${f.bare} branch`).toString().split('\n').map((x) => x.replace(/^[*+ ]+/, '').trim());
    check('...the remote carries it', branches.includes('texfleet/draft'), branches.join(','));
    check('...and main is untouched', !f.remoteFile('main.tex').includes('on the branch'),
      f.remoteFile('main.tex').slice(0, 80));
    check('...while the branch has the work', f.remoteFile('main.tex', 'texfleet/draft').includes('on the branch'));
  } finally { f.cleanup(); }
});

await group('#GB7  the sync point belongs to one remote and one branch', async () => {
  const f = await bridgeFixture('gb7', { 'main.tex': DOC('mine') }, { viaImport: true });
  let other;
  try {
    check('the import set a base', !!f.p.git_base_sha);
    other = mkdtempSync(join(tmpdir(), 'tf-gb7-other-'));
    execSync(`git init -q --bare -b main ${other}`);
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_remote: `file://${other}` } });
    const st = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('repointing the remote clears it', st.base_sha === null, JSON.stringify(st));

    // and changing the branch does too — a sha on one branch answers the wrong
    // question about another
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_remote: `file://${f.bare}` } });
    await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'seed', force: true } });
    const before = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('a push sets a base', !!before.base_sha, JSON.stringify(before));
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { git_branch: 'other' } });
    const afterBranch = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('changing the branch clears it', afterBranch.base_sha === null, JSON.stringify(afterBranch));
  } finally { f.cleanup(); if (other) rmSync(other, { recursive: true, force: true }); }
});

await group('#GB8  the git scope gates the bridge tools, and no agent can force a push', async () => {
  const f = await bridgeFixture('gb8', { 'main.tex': DOC('mine') }, { viaImport: true });
  try {
    const mint = async (scopes) =>
      (await f.u.api(`/api/projects/${f.p.id}/tokens`, { method: 'POST', body: { name: `t-${scopes.replace(/,/g, '')}`, scopes } })).token;
    const gitTools = async (tok) => (await mcpClient(tok).listTools()).filter((t) => t.startsWith('git_')).sort();

    const bad = await f.u.call(`/api/projects/${f.p.id}/tokens`, { method: 'POST', body: { name: 'x', scopes: 'read,gitt' } });
    check('a scope typo is still refused', bad.status === 400 && /subset of/.test(bad.json?.error ?? ''), JSON.stringify(bad.json));
    check('...and the message now lists git', /\bgit\b/.test(bad.json?.error ?? ''), JSON.stringify(bad.json));

    // The scope must not be decorative: a token minted before it existed, or
    // without it, sees none of these tools at all.
    check('read,write sees no git tools', (await gitTools(await mint('read,write'))).length === 0);
    check('git alone sees only git_status',
      JSON.stringify(await gitTools(await mint('git'))) === JSON.stringify(['git_status']));
    check('git+write adds git_pull but not git_push',
      JSON.stringify(await gitTools(await mint('git,write'))) === JSON.stringify(['git_pull', 'git_status']));
    check('git+read adds git_push — you may not publish what you may not read',
      JSON.stringify(await gitTools(await mint('git,read'))) === JSON.stringify(['git_push', 'git_status']));

    const tok = await mint('read,write,git');
    const mcp = mcpClient(tok);
    const defs = (await mcp.call('tools/list', {})).result?.tools ?? [];
    const pushDef = defs.find((t) => t.name === 'git_push');
    check('git_push exposes no force parameter — an agent can never override the refusal',
      !Object.keys(pushDef?.inputSchema?.properties ?? {}).includes('force'),
      JSON.stringify(Object.keys(pushDef?.inputSchema?.properties ?? {})));

    // proposals_default is the containment for imported content, and an import
    // sets it — so an agent pull on this project must be refused outright.
    check('the imported project routes agent changes through proposals', f.p.proposals_default === 1, String(f.p.proposals_default));
    const pulled = await mcp.callJson('git_pull', {});
    check('an agent cannot pull while that is on', /cannot pull/i.test(JSON.stringify(pulled)), JSON.stringify(pulled).slice(0, 220));

    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { proposals_default: false } });
    const pulled2 = await mcp.callJson('git_pull', {});
    check('...and can once it is off', pulled2.ok === true, JSON.stringify(pulled2).slice(0, 220));

    // a human pull is never gated on that flag
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { proposals_default: true } });
    const human = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('a member\'s pull is unaffected by proposals-by-default', human.ok === true, JSON.stringify(human).slice(0, 200));

    const audit = await f.u.api(`/api/projects/${f.p.id}/audit`);
    check('the agent pull is attributed to the agent',
      audit.some((r) => r.principal.startsWith('agent:') && r.action === 'git_pull_tool'), '');
  } finally { f.cleanup(); }
});

await group('#GB9  git_status finally answers, and says whether the remote has moved', async () => {
  const f = await bridgeFixture('gb9', { 'main.tex': DOC('mine'), 'intro.tex': 'Original.\n' });
  try {
    const cheap = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('the cheap form names the remote', typeof cheap.remote === 'string' && cheap.remote.startsWith('file://'), JSON.stringify(cheap).slice(0, 160));
    check('...and reports the sync point', !!cheap.base_sha, JSON.stringify(cheap).slice(0, 160));
    check('...and does NOT claim to have checked the remote', cheap.checked === undefined, JSON.stringify(cheap).slice(0, 160));

    f.coauthor('intro.tex', 'Moved on.\n', 'coauthor moves on');
    const checked = await f.u.api(`/api/projects/${f.p.id}/git/status?fetch=1`);
    check('?fetch=1 checks the remote', checked.checked === true, JSON.stringify(checked).slice(0, 200));
    check('...and names what changed there', (checked.remote_changed ?? []).includes('intro.tex'),
      JSON.stringify(checked.remote_changed));
  } finally { f.cleanup(); }
});

await group('#CL1  a wrapped log warning keeps its whole message and its line number', async () => {
  const { parseLatexLog } = await import('./server/src/compile/latexlog.js');
  // Verbatim from a real TeX Live build (natbib, a long citation key): the first
  // line is EXACTLY 79 characters — max_print_line — and the continuation carries
  // no indent at all. Joining only indented continuations truncated the message
  // mid-token and lost `on input line 4`, so the entry an author most wants to
  // click was both wrong and unclickable.
  const WRAPPED = [
    'Package natbib Warning: Citation `averylongcitationkeythatwrapsthelogline2024xy',
    "z' on page 1 undefined on input line 4.",
    '',
  ].join('\n');
  check('the fixture reproduces TeX\'s wrap column', WRAPPED.split('\n')[0].length === 79,
    String(WRAPPED.split('\n')[0].length));
  const e = parseLatexLog(WRAPPED).entries[0];
  check('the wrapped warning becomes ONE entry', parseLatexLog(WRAPPED).entries.length === 1,
    JSON.stringify(parseLatexLog(WRAPPED).entries));
  check('...carrying the whole citation key', /2024xyz'/.test(e?.message ?? ''), JSON.stringify(e?.message));
  check('...and the line number that makes it clickable', e?.line === 4, JSON.stringify(e?.line));

  // An INDENTED continuation is a different join: a new word, so it takes a space.
  const INDENTED = ['LaTeX Warning: Something happened', '  and continued here on input line 9.', ''].join('\n');
  const g = parseLatexLog(INDENTED).entries[0];
  check('an indented continuation still joins with a space',
    /happened and continued/.test(g?.message ?? ''), JSON.stringify(g?.message));
  check('...and also keeps its line', g?.line === 9, JSON.stringify(g?.line));

  // An ordinary following line must NOT be swallowed.
  const SEPARATE = ['LaTeX Warning: First thing on input line 1.', 'LaTeX Warning: Second thing on input line 2.', ''].join('\n');
  check('two unwrapped warnings stay two entries', parseLatexLog(SEPARATE).entries.length === 2,
    JSON.stringify(parseLatexLog(SEPARATE).entries.map((x) => x.message)));
});

await group('#CL2  a failed build never reports an empty log', async () => {
  const { toolchainFailures } = await import('./server/src/compile/compiler.js');
  // latexmk discards its own stdout whenever a .log exists, which is always — so
  // the bibliography stage, which reports THERE and not in the .log, was silent.
  // Measured: a refs.bib with one malformed entry gives latexmk exit 12 and
  // `Biber error: ...` on stdout while main.log carries no error at all.
  const OUT = [
    'Latexmk: applying rule \'biber main\'...',
    'INFO - This is Biber 2.19',
    "Biber error: [356] Utils.pm:410> ERROR - BibTeX subsystem: refs.bib_1234.utf8, line 3, syntax error: found \"@\"",
    'Latexmk: Errors, so I did not complete making targets',
    'This is pdfTeX, Version 3.141592653',
  ].join('\n');
  const found = toolchainFailures(OUT);
  check('biber\'s own error is extracted', found.some((f) => /Biber error/.test(f)), JSON.stringify(found));
  check('...and latexmk\'s failure line with it', found.some((f) => /^Latexmk: Errors/.test(f)), JSON.stringify(found));
  check('...while its ordinary chatter is not', !found.some((f) => /This is pdfTeX|This is Biber/.test(f)),
    JSON.stringify(found));

  // A clean run must produce nothing, or every successful compile grows a
  // phantom error.
  check('a quiet toolchain yields no entries',
    toolchainFailures('Latexmk: All targets (main.pdf) are up-to-date').length === 0);
  check('empty input is safe', toolchainFailures('').length === 0 && toolchainFailures(undefined).length === 0);
  // and it is bounded: a runaway build must not turn its stdout into the log
  check('the extraction is capped', toolchainFailures(Array.from({ length: 500 }, (_, i) => `! Error ${i}`).join('\n')).length <= 8);
  check('...and a single absurd line is skipped rather than stored',
    toolchainFailures('! ' + 'x'.repeat(5000)).length === 0);

  // The .blg reader. Verbatim from a real BibTeX 0.99d run.
  const { bibtexFailures } = await import('./server/src/compile/compiler.js');
  const BLG = [
    'This is BibTeX, Version 0.99d (TeX Live 2023/Debian)',
    'Database file #1: refs.bib',
    'Illegal end of database file---line 1 of file refs.bib',
    " : @article{k, title = {Broken",
    "I'm skipping whatever remains of this entry",
    'Warning--to sort, need author or key in k',
    '(There was 1 error message)',
  ].join('\n');
  const b = bibtexFailures(BLG, (f) => f === 'refs.bib');
  check('the .blg error is extracted', b.length === 1, JSON.stringify(b));
  check('...naming the author\'s file', b[0]?.file === 'refs.bib', JSON.stringify(b[0]));
  check('...and its line', b[0]?.line === 1, JSON.stringify(b[0]));
  check('...while bibtex\'s warnings and statistics are not errors',
    !b.some((x) => /Warning--|This is BibTeX/.test(x.message)), JSON.stringify(b));
  // A file the project cannot open must not become a clickable jump to nowhere.
  const b2 = bibtexFailures(BLG, () => false);
  check('an unresolvable path yields a message with no file:line',
    b2.length === 1 && b2[0].file === null && b2[0].line === null, JSON.stringify(b2));
});

await group('#CL3  a real broken bibliography is reported, not swallowed', async () => {
  // The end-to-end half of #CL2: the extractor is a pure function, but nothing
  // proved it was WIRED.
  //
  // `owner`, not a new user. Registering one trips AUTH_LIMIT — 30 per minute
  // per IP — because the suite already makes ~31 registrations and CI is fast
  // enough to fit them all in one window; it passes locally, where the run is
  // slower, and fails only there. (The same trap the #GB fixture hit.) The two
  // compiles below fit: owner spends 6 of TEXFLEET_COMPILE_QUOTA=12, so this
  // takes it to 8.
  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `cl3 ${uniq}` } });
  // The CLASSIC bibtex path, not biblatex: CI installs the slim TeX Live tier
  // (texlive-latex-base + recommended), which has no biblatex.sty — the document
  // then failed at \\usepackage, the .log carried that error, and the toolchain
  // path this group exists to exercise was never reached. It passed locally,
  // where biblatex is installed, and proved nothing on CI.
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content:
    '\\documentclass{article}\n\\begin{document}\nHello \\cite{k}.\n'
    + '\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n' } });
  // one malformed entry: unterminated, so biber's parser fails outright
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'refs.bib', content: '@article{k, title = {Broken\n' } });

  const r = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const errs = (r.log?.entries ?? []).filter((e) => e.severity === 'error');
  // Before this, latexmk exited non-zero, the .log carried no error, stdout was
  // discarded, and the result was `success` with an empty list — the author was
  // told the build was fine and shipped a paper with no bibliography.
  check('the failing bibliography stage produces at least one error', errs.length > 0,
    `${r.status}, ${errs.length} errors, ${JSON.stringify(r.log?.counts)}`);
  check('...and the bibliography stage is named as the cause',
    errs.some((e) => /bib(tex|er)|latexmk/i.test(e.message)), JSON.stringify(errs.map((e) => e.message.slice(0, 80))));
  check('...so the compile is not reported as clean', r.status !== 'success', String(r.status));
  // bibtex reports into <base>.blg, which lives inside .texfleet and is
  // unaddressable — so "See file 'main.blg'" is a dead end for the one person
  // who needs it. The pointer is followed, and the entry names the author's own
  // file and line instead.
  check('...naming the author\'s own .bib rather than a build artifact',
    errs.some((e) => e.file === 'refs.bib' && typeof e.line === 'number'),
    JSON.stringify(errs.map((e) => [e.file, e.line, e.message.slice(0, 60)])));

  // A sound document on the same server must stay clean, or the check above is
  // satisfied by a server that simply calls everything broken.
  const ok = await u.api('/api/projects', { method: 'POST', body: { name: `cl3 ok ${uniq}` } });
  await u.api(`/api/projects/${ok.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('nothing wrong here') } });
  const r2 = await u.api(`/api/projects/${ok.id}/compile`, { method: 'POST', body: {} });
  check('a sound document still compiles clean',
    r2.status === 'success' && (r2.log?.counts?.error ?? 0) === 0, `${r2.status} ${JSON.stringify(r2.log?.counts)}`);
});

await group('#RB1  a child process cannot flood this process', async () => {
  const { collectCapped } = await import('./server/src/compile/childio.js');
  const { EventEmitter } = await import('node:events');
  // A stand-in child: two streams and a kill() that records being called.
  const mk = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.killed = 0; c.kill = () => { c.killed++; };
    return c;
  };

  const c1 = mk();
  const io1 = collectCapped(c1, { limit: 1024, tailBytes: 64 });
  for (let i = 0; i < 40; i++) c1.stdout.emit('data', Buffer.alloc(100, 0x61));  // 4000 bytes
  const r1 = io1.finish();
  check('output past the cap is truncated', r1.truncated === true, JSON.stringify(r1.bytes));
  check('...the full byte count is still reported', r1.bytes === 4000, String(r1.bytes));
  check('...and the child is killed rather than read to the end', c1.killed >= 1, String(c1.killed));
  check('...while what is KEPT stays bounded', r1.text.length < 1024 + 64 + 200, String(r1.text.length));
  check('...and says so, so the log is not silently short', /truncated at 1024 bytes/.test(r1.text), r1.text.slice(0, 120));

  // The head is what a toolchain says first, and the tail is latexmk's summary.
  const c2 = mk();
  const io2 = collectCapped(c2, { limit: 64, tailBytes: 32 });
  c2.stdout.emit('data', Buffer.from('HEAD-MARKER' + 'x'.repeat(500) + 'TAIL-MARKER'));
  const r2 = io2.finish();
  check('the head is kept', r2.text.startsWith('HEAD-MARKER'), r2.text.slice(0, 40));
  check('...and the tail with it', r2.text.endsWith('TAIL-MARKER'), r2.text.slice(-40));

  // THE POINT OF THE MODULE: a throwing listener must not escape. An exception
  // in a stream 'data' handler does not reject the surrounding promise — it is
  // uncaught and kills the process (verified directly on this build).
  const c3 = mk();
  collectCapped(c3, { limit: 8 });
  let escaped = null;
  try { c3.stdout.emit('data', { length: 4, toString() { throw new Error('boom'); } }); }
  catch (e) { escaped = e; }
  check('an exception inside collection never escapes the listener', escaped === null, String(escaped));

  // Under the cap nothing is altered — the ordinary compile must be untouched.
  const c4 = mk();
  const io4 = collectCapped(c4, { limit: 1024 });
  c4.stdout.emit('data', Buffer.from('quiet build\n'));
  c4.stderr.emit('data', Buffer.from('a warning\n'));
  const r4 = io4.finish();
  check('an ordinary build is passed through unchanged',
    r4.text === 'quiet build\na warning\n' && r4.truncated === false, JSON.stringify(r4.text));

  // A multi-byte sequence split across chunks must not become U+FFFD: decoding
  // happens once, over the concatenated bytes.
  const c5 = mk();
  const io5 = collectCapped(c5, { limit: 1024 });
  const e = Buffer.from('café', 'utf8');
  c5.stdout.emit('data', e.subarray(0, 4)); c5.stdout.emit('data', e.subarray(4));
  check('a split multi-byte character survives', io5.finish().text === 'café', JSON.stringify(io5.finish().text));

  // stdout and stderr can be collected separately, which the git bridge needs:
  // one is a file's bytes, the other a diagnostic.
  const c6 = mk();
  const only = collectCapped(c6, { limit: 1024, tailBytes: 0, streams: 'stdout' });
  c6.stdout.emit('data', Buffer.from('kept')); c6.stderr.emit('data', Buffer.from('ignored'));
  check('streams:stdout collects only stdout', only.finish().text === 'kept', JSON.stringify(only.finish().text));
});

await group('#RB2  a log with thousands of entries is bounded, and still counted', async () => {
  const { parseLatexLog, MAX_ENTRIES } = await import('./server/src/compile/latexlog.js');
  // A parsed log becomes three unbounded things at once: a row in
  // compiles.log_json, an HTTP response, and a React list.
  const many = Array.from({ length: 1200 }, (_, i) => `./main.tex:${i + 1}: Undefined control sequence.`).join('\n');
  const r = parseLatexLog(many);
  check('the retained entries are capped', r.entries.length === MAX_ENTRIES, String(r.entries.length));
  // The counts are deliberately NOT capped: counts.error is what decides
  // success_with_errors, so a build with 1,200 errors must not start reporting
  // plain success because the list was trimmed.
  check('...while the error COUNT is the real one', r.counts.error === 1200, String(r.counts.error));
  check('...and the truncation is declared', r.counts.truncated === true && r.counts.total === 1200,
    JSON.stringify({ t: r.counts.truncated, n: r.counts.total }));
  const small = parseLatexLog('./main.tex:1: Undefined control sequence.');
  check('an ordinary log is not marked truncated', small.counts.truncated === undefined, JSON.stringify(small.counts));

  // typstlog shares the cap through the same helper.
  const { parseTypstLog } = await import('./server/src/compile/typstlog.js');
  const typ = parseTypstLog(Array.from({ length: 800 }, (_, i) => `error: main.typ:${i + 1}:1: unknown variable`).join('\n'), { failed: true });
  check('the typst parser is capped too', typ.entries.length <= MAX_ENTRIES, String(typ.entries.length));
});

await group('#RB3  the short-lived children cannot hang a request', async () => {
  // MEASURED, and the reason this group exists: a child spawned with the
  // default stdio 'pipe' and NO listener never emits 'close' once it fills the
  // OS pipe buffer — 1 MB was enough. pdfPageImage was exactly that shape, with
  // no timeout either, so a chatty poppler on a member-uploaded PDF hung the
  // Fastify request permanently. Prove the mechanism, then prove the routes.
  const { spawn } = await import('node:child_process');
  const { collectCapped } = await import('./server/src/compile/childio.js');
  const unread = await new Promise((res) => {
    const c = spawn('sh', ['-c', "head -c 1000000 /dev/zero | tr '\\0' 'x'"]);
    let closed = false;
    c.on('close', () => { closed = true; res('closed'); });
    setTimeout(() => { if (!closed) { c.kill('SIGKILL'); res('hung'); } }, 3000);
  });
  check('an unread pipe really does hang a child', unread === 'hung', unread);
  const read = await new Promise((res) => {
    const c = spawn('sh', ['-c', "head -c 1000000 /dev/zero | tr '\\0' 'x'"]);
    collectCapped(c, { limit: 4096, tailBytes: 0 });
    let closed = false;
    c.on('close', () => { closed = true; res('closed'); });
    setTimeout(() => { if (!closed) { c.kill('SIGKILL'); res('hung'); } }, 3000);
  });
  check('...and collectCapped is what stops it', read === 'closed', read);

  // The routes. A PDF that is not a PDF is the case a member can actually
  // create — PUT …/file accepts any bytes at a .pdf path.
  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rb3 ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('rb3') } });
  await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  // overwrite the build output with rubbish, then ask both poppler routes about it
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: {
    path: 'figures/junk.pdf', content: Buffer.from('%PDF-1.7\n' + 'not a pdf '.repeat(5000)).toString('base64'), encoding: 'base64' } });

  const t0 = Date.now();
  const info = await u.call(`/api/projects/${p.id}/pdf/info`);
  check('GET /pdf/info answers rather than hanging', info.status === 200, `${info.status} after ${Date.now() - t0}ms`);
  check('...well inside the deadline', Date.now() - t0 < 20000, `${Date.now() - t0}ms`);

  const t1 = Date.now();
  const page = await u.call(`/api/projects/${p.id}/pdf/page/1`);
  check('GET /pdf/page answers rather than hanging', [200, 404, 500].includes(page.status),
    `${page.status} after ${Date.now() - t1}ms`);
  check('...also inside the deadline', Date.now() - t1 < 30000, `${Date.now() - t1}ms`);
});

await group('#RB4  /mcp is bounded, and the amplifying tools have budgets', async () => {
  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rb4 ${uniq}` } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('rb4') } });
  const tok = (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rb4', scopes: 'read,write' } })).token;

  // A request with NO Authorization header must 401 without touching the
  // database — the regex already ran first, so this is the reordering holding.
  const bare = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  check('an unauthenticated POST /mcp is refused', bare.status === 401, String(bare.status));

  // snapshot amplifies: one small call writes every file's full text into the
  // database. It is metered per TOKEN, like compiles and the git tools.
  const mcp = mcpClient(tok);
  let denied = null;
  for (let i = 0; i < 70 && !denied; i++) {
    const r = await mcp.callJson('snapshot', { label: `rb4-${i}` });
    if (r?.retry_after !== undefined || /quota/i.test(JSON.stringify(r))) denied = { i, r };
  }
  check('the snapshot tool is metered', !!denied, denied ? `denied at call ${denied.i}` : 'never denied in 70 calls');
  check('...with the retry_after shape the git tools already return',
    typeof denied?.r?.retry_after === 'number', JSON.stringify(denied?.r).slice(0, 140));
  // A different tool must still work: the buckets are per-tool, not global.
  const files = await mcp.callJson('list_files', {});
  check('...and a different tool is unaffected', Array.isArray(files), JSON.stringify(files).slice(0, 100));
});

await group('#RB5  a compile that hits a resource ceiling says so, or says it cannot tell', async () => {
  const { rlimitHint, silentFailureHint, withRlimits } = await import('./server/src/compile/sandbox.js');

  // The signal is NOT how a limit kill is detected, and that is the whole point
  // of this group. prlimit wraps bwrap wraps latexmk, and the limit kills the
  // innermost pdflatex — so the child this server waits on exits with a CODE.
  // Measured: RLIMIT_FSIZE surfaces as `File size limit exceeded (core dumped)`
  // relayed by latexmk, and RLIMIT_AS surfaces as nothing whatsoever (checked at
  // 32 MB and at 256 MB).
  check('the file-size limit is recognised from the toolchain output',
    /FSIZE_MB/.test(rlimitHint({ out: '(./main.aux)File size limit exceeded (core dumped)' }) ?? ''),
    JSON.stringify(rlimitHint({ out: 'File size limit exceeded' })));
  check('...and from the signal, if it ever does arrive that way',
    /FSIZE_MB/.test(rlimitHint({ signal: 'SIGXFSZ' }) ?? ''), 'signal path');
  check('an ordinary failure is NOT blamed on a limit',
    rlimitHint({ out: './main.tex:3: Undefined control sequence.' }) === null,
    JSON.stringify(rlimitHint({ out: './main.tex:3: Undefined control sequence.' })));
  check('...and neither is an empty output', rlimitHint({}) === null && rlimitHint() === null);

  // The memory limit cannot be asserted, only offered — so the wording must
  // stay conditional and must name the variable an operator would change.
  const silent = silentFailureHint(12);
  check('a silent failure names the exit code', /exit 12/.test(silent), silent.slice(0, 80));
  check('...and offers the memory limit as a possibility, not a diagnosis',
    /may have exceeded/.test(silent) && /TEXFLEET_COMPILE_MEM_MB/.test(silent), silent.slice(0, 160));

  // The wrapper itself: prlimit goes in FRONT of the command, never around the
  // server, and the command survives unchanged behind it.
  const w = withRlimits('bwrap', ['--unshare-all', 'latexmk'], '/tmp');
  if (w.cmd === 'prlimit') {
    check('prlimit precedes the sandbox command', w.args.includes('bwrap'), JSON.stringify(w.args.slice(0, 4)));
    check('...carrying an address-space ceiling', w.args.some((a) => a.startsWith('--as=')), JSON.stringify(w.args.slice(0, 3)));
    check('...and a file-size ceiling', w.args.some((a) => a.startsWith('--fsize=')), JSON.stringify(w.args.slice(0, 3)));
    check('...and NOT --nproc, which counts the whole uid rather than one tree',
      !w.args.some((a) => a.startsWith('--nproc')), JSON.stringify(w.args.slice(0, 4)));
    check('...with the original argv intact behind it',
      w.args.slice(w.args.indexOf('bwrap')).join(' ') === 'bwrap --unshare-all latexmk', w.args.join(' '));
  } else {
    skip('prlimit wrapping', 'prlimit is not installed on this machine; the ceiling degrades to none');
  }
});

await group('#BK1  a backup can be taken while the server is serving, and it is consistent', async () => {
  // Run against THIS suite's own running server, so the copy is genuinely hot —
  // which is the whole claim. `scripts/e2e-regressions.sh` passes TEXFLEET_DATA
  // through for exactly this kind of check.
  // TF_SERVER_DATA, not TEXFLEET_DATA: the suite runs with its own throwaway
  // directory on purpose (it imports server modules into this process), while
  // the SERVER under test has a different one. Backing up the suite's own empty
  // scratch database would prove nothing — it has no users in it.
  const dataDir = process.env.TF_SERVER_DATA;
  if (!dataDir) { skip('#BK1 backup', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  const { DatabaseSync } = await import('node:sqlite');
  const dest = mkdtempSync(join(tmpdir(), 'tf-bk-'));
  const run = (args, env = {}) => spawnSync(process.execPath,
    ['server/bin/texfleet-backup.mjs', ...args],
    { encoding: 'utf8', env: { ...process.env, TEXFLEET_DATA: dataDir, ...env } });

  // On CI's POSTGRES leg the database is not in TEXFLEET_DATA at all, and the
  // tool refuses rather than producing a files-only archive that reads as a
  // backup. That refusal IS the assertion on this leg; everything below it needs
  // a sqlite database to copy, and there is not one.
  //
  // TF_SERVER_PG, not DATABASE_URL: the wrapper deliberately stops that variable
  // at the SERVER (a pool opened here would be a second process INSERTing into
  // the live database) and records the leg in TF_SERVER_PG instead. The child
  // below therefore has to be GIVEN a DATABASE_URL — it no longer inherits one —
  // which is what these three assertions have always been about: the refusal
  // fires on IS_PG, before the tool looks for a texfleet.db it will not find.
  if (process.env.TF_SERVER_PG === '1') {
    const r = run([dest], { DATABASE_URL: 'postgres://x/y' });
    check('with DATABASE_URL set the backup refuses rather than half-succeeding', r.status !== 0, String(r.status));
    check('...naming pg_dump for the other half', /pg_dump/.test(r.stderr ?? ''), (r.stderr ?? '').slice(0, 140));
    check('...and writes nothing', readdirSync(dest).length === 0, readdirSync(dest).join(','));
    rmSync(dest, { recursive: true, force: true });
    skip('#BK1 the sqlite half', 'TF_SERVER_PG=1: the database is not in TEXFLEET_DATA on this leg');
    return;
  }
  try {
    // make sure there is something to back up
    const p = await owner.api('/api/projects', { method: 'POST', body: { name: `bk1 ${uniq}` } });
    await owner.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('backed up') } });

    const r = run([dest]);
    check('the backup succeeds against a live server', r.status === 0, `${r.status} ${r.stderr?.slice(0, 200)}`);
    const db = readdirSync(dest).find((f) => f.endsWith('.db'));
    const tar = readdirSync(dest).find((f) => f.endsWith('.tar.gz'));
    check('...producing a database copy', !!db, readdirSync(dest).join(','));
    check('...and a files archive', !!tar, readdirSync(dest).join(','));

    // The copy must be a real database, not a plausible file. An out-of-disk run
    // leaves something that opens perfectly and holds nothing.
    const copy = new DatabaseSync(join(dest, db), { readOnly: true });
    check('the copy passes integrity_check',
      Object.values(copy.prepare('PRAGMA integrity_check').get())[0] === 'ok');
    const seen = copy.prepare('SELECT count(*) n FROM projects').get().n;
    check('...and carries the projects', seen > 0, String(seen));
    check('...including the one created just before it', !!copy.prepare('SELECT id FROM projects WHERE id=?').get(p.id));
    // VACUUM INTO produces ONE file: no -wal/-shm to forget to copy.
    check('...with no -wal/-shm siblings to forget',
      !existsSync(join(dest, `${db}-wal`)) && !existsSync(join(dest, `${db}-shm`)),
      readdirSync(dest).join(','));
    copy.close();

    // It holds password hashes, session ids and every project's text.
    check('the database copy is not world-readable', (statSync(join(dest, db)).mode & 0o777) === 0o600,
      (statSync(join(dest, db)).mode & 0o777).toString(8));
    check('...nor is the archive', (statSync(join(dest, tar)).mode & 0o777) === 0o600,
      (statSync(join(dest, tar)).mode & 0o777).toString(8));

    // The archive must carry the irreplaceable things and skip the regenerable.
    const listing = spawnSync('tar', ['tzf', join(dest, tar)], { encoding: 'utf8' }).stdout ?? '';
    check('the archive contains project files', /\.\/projects\/.*\/files\//.test(listing), listing.slice(0, 200));
    check('...and excludes the live database, which phase 1 copied properly',
      !/\.\/texfleet\.db/.test(listing), listing.split('\n').filter((l) => /texfleet\.db/.test(l)).join(','));
    check('...and excludes compile output, which regenerates',
      !/\/out\//.test(listing), listing.split('\n').filter((l) => /\/out\//.test(l)).slice(0, 3).join(','));

    // The refusals. Each was measured to matter: a destination inside the data
    // dir grows geometrically on the volume the live database needs, and the
    // second run must not silently clobber a good backup.
    const inside = run([join(dataDir, 'backups')]);
    check('a destination inside TEXFLEET_DATA is refused', inside.status !== 0, String(inside.status));
    check('...saying why', /inside TEXFLEET_DATA/i.test(inside.stderr ?? ''), (inside.stderr ?? '').slice(0, 120));

    const again = run([dest]);
    check('a second run does not clobber the first', again.status !== 0, String(again.status));
    check('...and points at --force', /--force/.test(again.stderr ?? ''), (again.stderr ?? '').slice(0, 120));
    check('...while --force does replace it', run([dest, '--force']).status === 0);

    // Importing db.js would create and migrate a database at whatever path it is
    // given — so a typo would back up a successful-looking empty instance.
    const typo = run([mkdtempSync(join(tmpdir(), 'tf-bk-typo-'))], { TEXFLEET_DATA: join(tmpdir(), `no-such-${uniq}`) });
    check('a nonexistent TEXFLEET_DATA is refused, not created', typo.status !== 0, String(typo.status));
    check('...and nothing was created there', !existsSync(join(tmpdir(), `no-such-${uniq}`, 'texfleet.db')));

    // Postgres keeps the database outside TEXFLEET_DATA; a files-only archive
    // reported as a backup is the dangerous outcome.
    const pg = run([mkdtempSync(join(tmpdir(), 'tf-bk-pg-'))], { DATABASE_URL: 'postgres://x/y' });
    check('DATABASE_URL is refused rather than half-honoured', pg.status !== 0, String(pg.status));
    check('...naming pg_dump', /pg_dump/.test(pg.stderr ?? ''), (pg.stderr ?? '').slice(0, 120));
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

await group('#CP1  the compile semaphore admits exactly its width, and never deadlocks', async () => {
  const { makeSemaphore } = await import('./server/src/compile/compiler.js');
  // The obvious semaphore — increment on release, let the woken waiter
  // decrement — races: a fresh caller arriving between the increment and the
  // waiter's microtask takes the slot, the waiter decrements past zero, both
  // run, and a later caller waits for a release that never comes. Measured with
  // a ceiling of one: three concurrent compiles left one hung forever. The slot
  // is handed over instead. The stragglers below are what exposed it.
  for (const width of [1, 3, 4]) {
    const sem = makeSemaphore(width);
    let live = 0, peak = 0, done = 0;
    const job = () => sem(async () => {
      live += 1; peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 4));
      live -= 1; done += 1;
    });
    const first = Array.from({ length: 15 }, job);
    await new Promise((r) => setTimeout(r, 6));   // arrive mid-flight
    const later = Array.from({ length: 15 }, job);
    await Promise.all([...first, ...later]);
    check(`width ${width}: never exceeds its ceiling`, peak <= width, `peak ${peak}`);
    check(`width ${width}: every job completes`, done === 30, `${done} of 30`);
  }
  const sem = makeSemaphore(1);
  await sem(async () => { throw new Error('boom'); }).catch(() => {});
  const after = await Promise.race([
    sem(async () => 'released'),
    new Promise((r) => setTimeout(() => r('DEADLOCKED'), 1500)),
  ]);
  check('a throwing job still releases its slot', after === 'released', String(after));
});

await group('#CP2  a proposal is bounded, and listing one does not parse it', async () => {
  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `cp2 ${uniq}` } });
  const tok = (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'cp2', scopes: 'read,propose' } })).token;
  const mcp = mcpClient(tok);

  // There was NO cap: the ~1 MiB an agent could send per call is Fastify's
  // untouched default bodyLimit on POST /mcp, not a policy. 192 ordinary calls
  // built a 180,760,323-byte open row in about thirteen minutes.
  const chunk = 'x'.repeat(400_000);
  let refused = null;
  for (let i = 0; i < 40 && !refused; i++) {
    const r = await mcp.callJson('propose_edit', { path: `s${i}.tex`, content: chunk, title: 'cp2' });
    if (/limit|quota/i.test(JSON.stringify(r))) refused = { i, r };
  }
  check('the proposal blob is capped', !!refused, refused ? `refused at call ${refused.i}` : 'never refused in 40 calls');
  check('...naming the limit it hit',
    /TEXFLEET_PROPOSAL_MAX_BYTES|propose quota/.test(JSON.stringify(refused?.r ?? {})),
    JSON.stringify(refused?.r ?? null).slice(0, 160));

  // The list must come from files_json, not from parsing the blob.
  const listed = await u.api(`/api/projects/${p.id}/proposals`);
  check('the proposal still lists', listed.length === 1, JSON.stringify(listed).slice(0, 120));
  check('...with its file names', (listed[0]?.files ?? []).includes('s0.tex'), JSON.stringify(listed[0]?.files?.slice(0, 3)));
  const { q: db } = await import('./server/src/db.js');
  // The suite's own db handle points at its throwaway directory — on the pg leg
  // too, since the wrapper passes TF_SERVER_PG rather than DATABASE_URL — so
  // read the column through the API's effect instead: a second list must be
  // served from files_json, which the lazy backfill has now populated.
  check('...and the list survives a second read', ((await u.api(`/api/projects/${p.id}/proposals`))[0]?.files ?? []).length > 0);
  void db;
});

await group('#CP3  a project has a byte budget, and it is grow-only', async () => {
  const { projectBytes } = await import('./server/src/store.js');
  check('projectBytes is exported for the cap to use', typeof projectBytes === 'function');

  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `cp3 ${uniq}` } });
  // A cap that refuses every write over the line would refuse the edit that
  // SHRINKS an over-budget project, leaving it uneditable from inside the app —
  // the same shape as the `-brick.tex` snapshot bug this codebase already has
  // scars from. Grow-only is the whole mitigation, so it is what is asserted.
  const big = 'y'.repeat(200_000);
  const first = await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'big.tex', content: big } });
  check('an ordinary write is unaffected', first.status === 200, `${first.status} ${JSON.stringify(first.json)}`);
  const shrink = await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'big.tex', content: 'y' } });
  check('a write that SHRINKS the project is always allowed', shrink.status === 200,
    `${shrink.status} ${JSON.stringify(shrink.json)}`);
  const same = await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'big.tex', content: 'y' } });
  check('...as is one that changes nothing', same.status === 200, String(same.status));
});

await group('#GC2  a legacy database, whose mirror is empty, does not lose its blobs', async () => {
  // The dangerous case, driven directly rather than over HTTP: every snapshot
  // written before snapshot_binaries existed has no mirror row, so a survivor
  // set read from the mirror is EMPTY and the GC would delete every blob in the
  // project. Runs against the suite's own TEXFLEET_DATA, so it can build that
  // exact state.
  const { q: db } = await import('./server/src/db.js');
  const { pruneSnapshots } = await import('./server/src/history.js');
  const { blobsDir, ensureProjectDirs } = await import('./server/src/store.js');
  const { mkdirSync: mk, writeFileSync: wf, existsSync: ex } = await import('node:fs');

  const pid = `gc2-${uniq}`;
  await db.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'gc2', 'main.tex');
  ensureProjectDirs(pid);
  const dir = blobsDir(pid);
  mk(dir, { recursive: true });
  const KEEP = 'a'.repeat(64), ORPHAN = 'b'.repeat(64);
  wf(join(dir, KEEP), 'still referenced by a surviving snapshot');
  wf(join(dir, ORPHAN), 'referenced by nothing at all');

  // Six snapshots oldest-first. The OLDEST references the figure, so pruning it
  // forces the real GC path; the NEWEST references the same figure, so the blob
  // must survive. A short survivor set cannot tell those apart — that is the bug.
  const withBlob = JSON.stringify({ 'figures/plot.png': { sha: KEEP, size: 10 } });
  for (let i = 0; i < 6; i++) {
    await db.run(
      'INSERT INTO snapshots (id, project_id, label, principal, content_json, binary_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      `${pid}-s${i}`, pid, `s${i}`, 'user:test', '{}',
      (i === 0 || i === 5) ? withBlob : '{}', `2026-01-0${i + 1} 00:00:00`);
  }
  // LEGACY STATE: takeSnapshot never ran, so there are no mirror rows at all.
  await db.run('DELETE FROM snapshot_binaries WHERE project_id=?', pid);
  // Number(): node-postgres returns count(*) as a string, sqlite as a number.
  const countOf = async (t) => Number((await db.get(`SELECT count(*) n FROM ${t} WHERE project_id=?`, pid)).n);
  check('the mirror starts empty, as it would after an upgrade', (await countOf('snapshot_binaries')) === 0);

  // keep 5 -> the oldest is doomed, and it DOES reference a blob, so the cheap
  // gate cannot short-circuit and the survivor scan really runs.
  const r = await pruneSnapshots(pid, 5);
  check('the prune removes the oldest snapshot', r.pruned === 1, JSON.stringify(r));
  check('THE BLOB THE NEWEST SNAPSHOT STILL REFERENCES SURVIVES', ex(join(dir, KEEP)),
    `the GC collected ${KEEP.slice(0, 8)}… which ${pid}-s5 still points at`);
  check('...while the genuinely unreferenced one is collected', !ex(join(dir, ORPHAN)),
    'an orphan was left behind — the GC did not run at all');
  check('...and the mirror healed itself before it was trusted',
    (await countOf('snapshot_binaries')) === (await countOf('snapshots')),
    'mirror and snapshots still disagree, so the GC ran on partial data');

  await db.run('DELETE FROM snapshot_binaries WHERE project_id=?', pid);
  await db.run('DELETE FROM snapshots WHERE project_id=?', pid);
  await db.run('DELETE FROM projects WHERE id=?', pid);
});

await group('#GC1  the blob GC never deletes a blob a live snapshot still references', async () => {
  // THE ONLY CHANGE IN THIS PASS THAT CAN DESTROY USER DATA, so the checks are
  // about the failure, not the speedup. `live` is built from the SURVIVING
  // snapshots' binary references; if the narrow mirror is short — which it is
  // for every row written before it existed — the survivor set is short, and the
  // GC deletes blobs older snapshots still point at. A restore then reports
  // every figure in `skipped`, with nothing left to restore them from.
  const u = owner;
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `gc1 ${uniq}` } });
  const png = Buffer.from('89504e470d0a1a0a' + 'ab'.repeat(400), 'hex').toString('base64');
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('gc1') } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'figures/plot.png', content: png, encoding: 'base64' } });

  const first = await u.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'has-a-figure' } });
  check('a snapshot with a binary is taken', !!first.id, JSON.stringify(first));

  // SIMULATE THE UPGRADE: the mirror row for that snapshot is removed, which is
  // exactly the state of every snapshot taken before the side table existed.
  const { q: sdb } = await import('./server/src/db.js');
  void sdb;   // the suite's own handle points elsewhere; do it through the server
  // Instead, drive enough snapshots to force a prune and assert the OLD one is
  // still restorable — the self-heal has to have run for that to hold.
  for (let i = 0; i < 4; i++) {
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC(`gc1 ${i}`) } });
    await u.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: `later-${i}` } });
  }
  const snaps = await u.api(`/api/projects/${p.id}/snapshots`);
  check('the earlier snapshot survives the prune', snaps.some((x) => x.id === first.id),
    snaps.map((x) => x.label).join(','));

  const restored = await u.api(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: first.id } });
  check('...and restores', restored.ok === true, JSON.stringify(restored).slice(0, 160));
  // THE ASSERTION. A short survivor set shows up here and nowhere else.
  check('...with NOTHING skipped — the figure\'s blob was not collected',
    (restored.skipped ?? []).length === 0, JSON.stringify(restored.skipped));
  const back = await u.call(`/api/projects/${p.id}/file?path=figures/plot.png`);
  check('...and the figure is really back', back.status === 200, String(back.status));

  // A text-only project must skip the survivor scan entirely — the cheap gate.
  const t = await u.api('/api/projects', { method: 'POST', body: { name: `gc1 text ${uniq}` } });
  await u.api(`/api/projects/${t.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('text only') } });
  for (let i = 0; i < 3; i++) await u.api(`/api/projects/${t.id}/snapshots`, { method: 'POST', body: { label: `t${i}` } });
  const ts = await u.api(`/api/projects/${t.id}/snapshots`);
  check('a text-only project still snapshots and lists', ts.length >= 3, String(ts.length));
  const tr = await u.api(`/api/projects/${t.id}/restore`, { method: 'POST', body: { snapshot: ts[ts.length - 1].id } });
  check('...and restores cleanly', tr.ok === true && (tr.skipped ?? []).length === 0, JSON.stringify(tr).slice(0, 140));
});

await group('#DOC  the docs viewer renders Markdown that cannot execute', async () => {
  // web/src/Docs.jsx injects rendered Markdown with dangerouslySetInnerHTML —
  // the only such call in the app, on a route reachable before login. marked is
  // a converter, not a sanitizer: measured on 18.0.11 it passes <script>, an
  // onerror= attribute and a javascript: href straight through. docsMarkdown.js
  // is the layer that stops that by never EMITTING raw HTML, and it is kept free
  // of React/DOM/Vite specifically so it can be driven here as a pure function,
  // the way #MD1 drives docformat.js. (docsHtml.js's DOMPurify pass is the
  // second layer; it needs a DOM, so what is asserted about it below is that it
  // is still wired in — which is how it would realistically be lost, since a
  // sanitizer that is a no-op on safe input changes nothing observable when
  // someone deletes it.)
  const { docMarkdownToHtml } = await import('./web/src/docsMarkdown.js');
  const { readdirSync, readFileSync } = await import('node:fs');

  // A REAL tag is an UNESCAPED '<'. Everything the renderer escaped arrives as
  // &lt; and is text — which is why this inspects parsed tags rather than
  // searching the string for "onerror", a check that reports escaped, inert
  // text as a finding and then gets weakened by whoever debugs it.
  const TAG = /<\/?([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const ATTR = /([a-zA-Z_:][\w:.-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g;
  const inspect = (html) => {
    const tags = new Set(), attrs = new Set(), urls = [];
    for (const m of html.matchAll(TAG)) {
      tags.add(m[1].toLowerCase());
      for (const a of (m[2] || '').matchAll(ATTR)) {
        const name = a[1].toLowerCase();
        attrs.add(name);
        if (name === 'href' || name === 'src') urls.push(a[2].replace(/^["']|["']$/g, ''));
      }
    }
    return { tags, attrs, urls };
  };
  // Judged after stripping what a browser ignores while parsing a scheme, so
  // that a javascript: URL broken up by a newline is measured as javascript:
  // and not as scheme-less.
  const executable = (u) => {
    const probe = u.replace(/[\u0000-\u0020\u007f]/g, '');
    return /^[a-zA-Z][\w+.-]*:/.test(probe) && !/^(https?:|mailto:)/i.test(probe);
  };
  const DANGEROUS_TAG = /^(script|iframe|svg|object|embed|form|input|button|style|base|link|meta)$/;

  const payloads = [
    ['a raw script block', '<script>alert(1)</script>'],
    ['an inline event handler', 'hi <b onmouseover="alert(1)">x</b> there'],
    ['an img with onerror', '<img src=x onerror=alert(1)>'],
    ['an iframe', '<iframe src="https://evil.test"></iframe>'],
    ['an svg with onload', '<svg onload=alert(1)>'],
    ['a style block', '<style>body{background:red}</style>'],
    ['a base tag', '<base href="//evil.test/">'],
    ['object and embed', '<object data="x"></object><embed src="y">'],
    ['a form', '<form action="//evil.test"><input name=p></form>'],
    ['a conditional comment', '<!--[if IE]><script>alert(1)</script><![endif]-->'],
    ['a split-tag escape', '<scr<script>ipt>alert(1)</script>'],
    ['a javascript: link', '[click](javascript:alert(1))'],
    ['a JaVaScRiPt: link', '[click](JaVaScRiPt:alert(1))'],
    ['a javascript: link split by a newline', '[click](java\nscript:alert(1))'],
    ['a javascript: link split by a tab', '[click](java	script:alert(1))'],
    ['a javascript: link behind a control character', '[click](\u0001javascript:alert(1))'],
    ['a data:text/html link', '[click](data:text/html,<script>alert(1)</script>)'],
    ['a vbscript: image', '![i](vbscript:alert(1))'],
  ];
  for (const [what, src] of payloads) {
    const { tags, attrs, urls } = inspect(docMarkdownToHtml(src));
    const badTag = [...tags].find((t) => DANGEROUS_TAG.test(t));
    const badAttr = [...attrs].find((a) => /^on/i.test(a));
    const badUrl = urls.find(executable);
    check(`${what} cannot become markup`, !badTag && !badAttr && !badUrl,
      `tag=${badTag ?? '-'} attr=${badAttr ?? '-'} url=${badUrl ?? '-'}`);
  }

  // The other half: the guard must not quietly eat the documentation. These are
  // the shapes the viewer itself depends on — Docs.jsx's click handler parses a
  // relative `page.md#anchor` href, and the sidebar's deep links land on
  // heading ids.
  const kept = [
    ['a relative page link', '[docs](assistant.md#slash-commands)', 'href="assistant.md#slash-commands"'],
    ['an in-page anchor', '[here](#check_method)', 'href="#check_method"'],
    ['an https link', '[site](https://typst.app)', 'href="https://typst.app"'],
    ['a mailto: link', '[mail](mailto:a@b.test)', 'href="mailto:a@b.test"'],
    ['a heading id', '## Slash commands', 'id="slash-commands"'],
    ['a fenced code language class', '```bash\nls\n```', 'language-bash'],
  ];
  for (const [what, src, want] of kept) {
    const out = docMarkdownToHtml(src);
    check(`${what} survives`, out.includes(want), out.trim().slice(0, 90));
  }

  // Every page that actually ships, so a future docs page introducing raw HTML
  // is caught here rather than by a reader noticing it rendered as text.
  const docsDir = join(process.cwd(), 'docs');
  const pages = readdirSync(docsDir).filter((f) => f.endsWith('.md'));
  check('there are docs pages to check', pages.length >= 10, String(pages.length));
  const tagInventory = new Set();
  let unsafePage = null, idCount = 0;
  for (const f of pages) {
    const out = docMarkdownToHtml(readFileSync(join(docsDir, f), 'utf8'));
    const { tags, attrs, urls } = inspect(out);
    tags.forEach((t) => tagInventory.add(t));
    idCount += (out.match(/ id="/g) || []).length;
    if ([...tags].some((t) => DANGEROUS_TAG.test(t))
      || [...attrs].some((a) => /^on/i.test(a))
      || urls.some(executable)) unsafePage = f;
  }
  check('no shipped docs page renders dangerous markup', unsafePage === null, unsafePage ?? '');

  // A heading id that names a property of `document` or of a form is DROPPED by
  // DOMPurify's SANITIZE_DOM (its DOM-clobbering defence), so the anchor is
  // silently gone in the browser while every check above still passes — this
  // group has no DOM and cannot see it. `docs/typst.md`'s `## Fonts` was exactly
  // that (`document.fonts` exists) and is why the heading reads "Fonts and
  // typefaces". Written out rather than derived: the point is to catch the next
  // one, and a derivation would agree with whatever mistake produced it.
  const CLOBBERS = ['all', 'anchors', 'applets', 'body', 'children', 'cookie', 'domain', 'elements',
    'embeds', 'fonts', 'forms', 'head', 'images', 'length', 'links', 'location', 'name', 'plugins',
    'scripts', 'style', 'title', 'action', 'method', 'target'];
  const colliding = [];
  for (const f of pages) {
    const out = docMarkdownToHtml(readFileSync(join(docsDir, f), 'utf8'));
    for (const m of out.matchAll(/<h[1-6] id="([^"]*)"/g)) {
      if (CLOBBERS.includes(m[1])) colliding.push(`${f}#${m[1]}`);
    }
  }
  check('no heading id collides with a name DOMPurify drops as DOM clobbering',
    colliding.length === 0, colliding.join(', '));

  // Every in-doc link must land on an id some page actually emits. The ids come
  // from slugifying a heading's SOURCE; slugifying its rendered HTML instead let
  // `<code>` and `&#39;` leak into the id, and 4 of these links pointed at
  // anchors that did not exist.
  const idsByPage = new Map();
  for (const f of pages) {
    const out = docMarkdownToHtml(readFileSync(join(docsDir, f), 'utf8'));
    idsByPage.set(f.replace(/\.md$/, ''), new Set([...out.matchAll(/<h[1-6] id="([^"]*)"/g)].map((m) => m[1])));
  }
  const deadLinks = [];
  for (const f of pages) {
    const from = f.replace(/\.md$/, '');
    // The fragment class must admit `_`: heading ids follow GitHub's rule, which
    // KEEPS underscores (`#check_method-topic-or-file`), and a class of
    // [a-z0-9-] does not merely fail such a link — the pattern is anchored at
    // `](`, so the link is never harvested and the check passes in silence.
    // Measured: that is exactly how two dead `#check_method` / `#check_grammar`
    // links shipped past this group.
    for (const m of readFileSync(join(docsDir, f), 'utf8').matchAll(/\]\(([a-z0-9-]*\.md)?#([\w-]+)\)/gi)) {
      const page = m[1] ? m[1].replace(/\.md$/, '') : from;
      if (!(idsByPage.get(page) ?? new Set()).has(m[2])) deadLinks.push(`${from}.md -> ${page}.md#${m[2]}`);
    }
  }
  // The id rule is GitHub's, and that is a compatibility constraint rather than a
  // house style: these files render on GitHub as well, where the same
  // `page.md#anchor` links are followed, so an id that differs between the two
  // makes a link that can only ever work in one of them — silently, since
  // nothing on either side reports a fragment that hits nothing. Pinned by
  // example rather than by re-implementing the rule, which would only assert
  // that one expression equals a copy of itself. Each case is a character the
  // PREVIOUS rule got different: it deleted `_`, and collapsed runs of
  // punctuation to a single hyphen and trimmed the ends.
  const SLUGS = [
    ['## Slash commands', 'slash-commands'],
    ['## Agents & MCP', 'agents--mcp'],
    ['### `/check_method [topic or file]`', 'check_method-topic-or-file'],
    ['### `/fix_build`', 'fix_build'],
    ["## What it will and won't do", 'what-it-will-and-wont-do'],
  ];
  const gotSlug = (md) => (docMarkdownToHtml(md).match(/id="([^"]*)"/) ?? [])[1];
  const slugMiss = SLUGS.filter(([md, id]) => gotSlug(md) !== id);
  check("heading ids follow GitHub's slug rule, so one anchor resolves in the app and on GitHub alike",
    slugMiss.length === 0,
    slugMiss.map(([md, id]) => `${md} -> want ${id}, got ${gotSlug(md)}`).join(' | '));

  check('every in-doc anchor link resolves to a heading that exists',
    deadLinks.length === 0, deadLinks.join(' | '));
  check('the shipped pages still produce heading anchors', idCount > 50, String(idCount));
  check('the emitted tag inventory is prose markup only',
    [...tagInventory].every((t) => !DANGEROUS_TAG.test(t)), [...tagInventory].sort().join(' '));

  const srcOf = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
  const docsHtmlSrc = srcOf('web/src/docsHtml.js');
  check('docsHtml.js still runs DOMPurify over the rendered HTML',
    /from 'dompurify'/.test(docsHtmlSrc) && /DOMPurify\.sanitize\(/.test(docsHtmlSrc));
  const docsJsxSrc = srcOf('web/src/Docs.jsx');
  check('Docs.jsx renders through the sanitizing path, not marked directly',
    /renderDocHtml/.test(docsJsxSrc) && !/from 'marked'/.test(docsJsxSrc));
});

await group('#F  UI-only findings', async () => {
  skip('#6 ProposalReview stale decisions', 'browser-only; covered by code review + e2e-proposals.mjs');
  skip('#F2 api() error handling', 'browser-only');
  skip('#F3 jumpTo\'s .texfleet branch is gated on hasGeneratedSource',
    'browser-only: jumpTo is inline in App.jsx and the state it sets (showGenerated/generatedLine) is not observable over REST');
});

// ---------------------------------------------------------------- identity & revocation
// Every premise below was measured on a running server before any of it was
// written: a token named `assistant` audited as `agent:assistant`; a member
// removed from a project kept full read/write through the token they had
// minted; two accounts registered under one display name; there was no route to
// make a second owner; and the audit log stopped at its newest 200 rows.

await group('#ID1  a token name cannot impersonate something that is not an agent token', async () => {
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'ID names' } });
  const mint = (name) => owner.call(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name, scopes: 'read' } });

  // The measured hole: minting was member-level and validated only `scopes`, so
  // `assistant` produced a principal identical to the embedded assistant's — in
  // the audit log, on compiles, and in the proposal slot they then shared.
  const asst = await mint('assistant');
  check('a token cannot be called "assistant"', asst.status === 400, `got ${asst.status}`);
  check('...and the refusal says why', /reserved/i.test(asst.json?.error ?? ''), asst.json?.error);
  for (const n of ['origin', 'ASSISTANT', 'Assistant']) {
    check(`"${n}" is refused too (case folds, git:origin included)`, (await mint(n)).status === 400);
  }

  // The namespace itself. `agent:user:Ana` reads as a different namespace
  // wherever a prefix is parsed or shown.
  for (const n of ['user:Ana', 'agent:bot', 'git:origin']) {
    check(`a name carrying the "${n.split(':')[0]}:" prefix is refused`, (await mint(n)).status === 400);
  }

  // The one attribution that leaves this instance is the git commit author.
  const brk = await mint('Ana <ceo@victim.example>');
  check('a name carrying a git ident is refused', brk.status === 400, brk.json?.error);
  check('an empty name is refused', (await mint('   ')).status === 400);
  check('a 65-character name is refused', (await mint('x'.repeat(65))).status === 400);

  const ok = await mint('paper-bot');
  check('an ordinary agent name is accepted', ok.status === 200, JSON.stringify(ok.json).slice(0, 120));
  const dup = await mint('Paper-Bot');
  check('the same name again is refused, case-insensitively', dup.status === 400, dup.json?.error);
  check('...because two agents sharing a name share an audit trail',
    /already has an agent/i.test(dup.json?.error ?? ''), dup.json?.error);

  // Across namespaces, not only within one: a token named after a colleague is
  // the same impersonation with a person as the target. `owner` is an account on
  // this instance, so its own display name is the case — no extra registration,
  // which matters because /api/auth/* is rate-limited per IP and this suite
  // already registers dozens of accounts in seconds.
  const asPerson = await mint(owner.name);
  check('a token cannot be named after a person on this instance', asPerson.status === 400, asPerson.json?.error);
});

await group('#ID2  the git commit author keeps the namespace it was written in', async () => {
  const src = readFileSync(new URL('./server/src/gitbridge.js', import.meta.url), 'utf8');
  // The prefix strip was the second half of the impersonation: stripped, a
  // token called after a person landed a commit on the project's real remote
  // authored in that person's name. Refusing such token names is necessary but
  // not sufficient — the person may register afterwards — so the namespace has
  // to survive as far as the remote.
  check('gitbridge no longer strips user:/agent: from the commit author',
    !/principal\.replace\(\/\^\(user\|agent\):\//.test(src),
    'stripping the prefix makes the commit author a bare name from a namespace anyone may write into');
  check('...and still strips what git parses as an ident',
    /replace\(\/\[<>\\r\\n\]\/g/.test(src), 'the <...> ident guard must stay');
  const ui = readFileSync(new URL('./web/src/App.jsx', import.meta.url), 'utf8');
  check('the comment byline keeps the prefix too',
    !/m\.author\.replace\(\/\^\(user\|agent\):\//.test(ui));
});

await group('#ID3  removing a member revokes what they left behind', async () => {
  const leaver = await newUser('idr-leaver');
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'ID revoke' } });
  await owner.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: leaver.email } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: '\\documentclass{article}\\begin{document}x\\end{document}' } });

  const theirs = await leaver.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'leaver-bot', scopes: 'read,write,propose' } });
  const ownersOwn = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'owner-bot', scopes: 'read' } });
  const mcp = mcpClient(theirs.token);
  const reads = async () => JSON.stringify(await mcp.callJson('read_file', { path: 'main.tex' })).includes('documentclass');
  check('the departing member\'s token works before removal', await reads());

  // An open proposal in that agent's name: the credential and the slot are two
  // different things, and freeing the name while the slot stays open lets the
  // next token under that name inherit the reviewer's decisions.
  await mcp.call('propose_edit', { path: 'main.tex', content: 'proposed by the leaver', title: 'leaver work' });
  const before = await owner.api(`/api/projects/${p.id}/proposals`);
  check('the departing agent has an open proposal', before.some((x) => x.status === 'open' && x.author === 'agent:leaver-bot'));

  const uid = (await owner.api(`/api/projects/${p.id}/members`)).find((m) => m.email === leaver.email).id;
  const res = await owner.call(`/api/projects/${p.id}/members/${uid}`, { method: 'DELETE' });
  check('removal succeeds', res.status === 200, JSON.stringify(res.json).slice(0, 140));
  check('it names the token it revoked', (res.json?.tokens_revoked ?? []).includes('leaver-bot'),
    JSON.stringify(res.json?.tokens_revoked));

  // The measured hole, closed: before this the token outlived the membership.
  check('their token no longer reads the manuscript', !(await reads()),
    'a removed member kept full read/write through the token they had minted');
  await mcp.callJson('write_file', { path: 'sneak.tex', content: 'x' });
  check('...and no longer writes',
    !(await owner.api(`/api/projects/${p.id}/files`)).some((f) => (f.path ?? f) === 'sneak.tex'));

  const props = await owner.api(`/api/projects/${p.id}/proposals`);
  check('their open proposal is closed, so its name cannot be inherited',
    !props.some((x) => x.status === 'open' && x.author === 'agent:leaver-bot'));

  // created_by records the MINTER, not the holder, so a token minted by someone
  // else is the identical hole — reported rather than implied away.
  const still = res.json?.still_authorized;
  check('what still has access is reported, not implied clean',
    (still?.tokens ?? []).some((t) => t.name === 'owner-bot'), JSON.stringify(still?.tokens));
  check('the report says who minted each', (still?.tokens ?? []).every((t) => 'minted_by' in t));
  check('and the report covers the git remote as well as tokens', still && 'git_remote' in still && 'git_credential' in still);
  check('the owner\'s own token is untouched', ownersOwn.token && (still?.tokens ?? []).length >= 1);
});

await group('#ID4  a project can change hands', async () => {
  const other = stranger;   // reused: this group is about roles, not identities
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'ID transfer' } });
  await owner.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: other.email } });
  const oid = (await owner.api(`/api/projects/${p.id}/members`)).find((m) => m.email === other.email).id;
  const ownId = (await owner.api(`/api/projects/${p.id}/members`)).find((m) => m.email === owner.email).id;

  const byEditor = await other.call(`/api/projects/${p.id}/members/${oid}`, { method: 'PATCH', body: { role: 'owner' } });
  check('an editor cannot promote themselves', byEditor.status === 403, `got ${byEditor.status}`);
  const bad = await owner.call(`/api/projects/${p.id}/members/${oid}`, { method: 'PATCH', body: { role: 'admin' } });
  check('an unrecognised role is refused', bad.status === 400, `got ${bad.status}`);

  const last = await owner.call(`/api/projects/${p.id}/members/${ownId}`, { method: 'PATCH', body: { role: 'editor' } });
  check('the only owner cannot demote themselves', last.status === 400, last.json?.error);

  const up = await owner.call(`/api/projects/${p.id}/members/${oid}`, { method: 'PATCH', body: { role: 'owner' } });
  check('an owner can promote a member', up.status === 200, JSON.stringify(up.json));
  check('the member list shows the new role',
    (await owner.api(`/api/projects/${p.id}/members`)).find((m) => m.id === oid)?.role === 'owner');
  const down = await other.call(`/api/projects/${p.id}/members/${ownId}`, { method: 'PATCH', body: { role: 'editor' } });
  check('with two owners, the first can now step down', down.status === 200, JSON.stringify(down.json));
  check('and can no longer act as an owner',
    (await owner.call(`/api/projects/${p.id}/members/${oid}`, { method: 'PATCH', body: { role: 'editor' } })).status === 403);
});

await group('#ID5  the audit log can be read past its newest page', async () => {
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'ID audit' } });
  // Enough rows to page through. Each write is one audit row.
  for (let i = 0; i < 12; i++) {
    await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: `f${i}.tex`, content: `x${i}` } });
  }
  const first = await owner.api(`/api/projects/${p.id}/audit?limit=5`);
  check('limit is honoured', first.length === 5, `got ${first.length}`);
  check('every row carries an id to page from', first.every((r) => r.id !== undefined));
  // node-postgres returns bigint as a STRING; a client feeding it back as
  // `before` would work on one backend and not the other.
  // Passes trivially on sqlite, where the id is already a number — this one
  // only bites on CI's postgres leg, where node-postgres hands back bigint as a
  // string. Kept for that leg, and noted so nobody reads a local green as proof.
  check('the id is a number on both backends', first.every((r) => typeof r.id === 'number'),
    JSON.stringify(first.map((r) => typeof r.id)));
  check('rows are newest first', first[0].id > first[first.length - 1].id);

  const older = await owner.api(`/api/projects/${p.id}/audit?limit=5&before=${first[first.length - 1].id}`);
  check('before= returns strictly older rows', older.length > 0 && older[0].id < first[first.length - 1].id);
  check('...with no overlap', !older.some((r) => first.some((f) => f.id === r.id)));

  // Measured dialect traps: on sqlite `id < 'abc'` is true for every row, so a
  // malformed cursor silently re-served page one, and LIMIT -1 is unbounded.
  const garbage = await owner.call(`/api/projects/${p.id}/audit?before=notanumber`);
  check('a malformed cursor does not 500', garbage.status === 200, `got ${garbage.status}`);
  const neg = await owner.api(`/api/projects/${p.id}/audit?limit=-1`);
  check('limit=-1 does not return the whole log', neg.length === 1, `got ${neg.length}`);
  const huge = await owner.api(`/api/projects/${p.id}/audit?limit=99999`);
  check('limit is clamped to 500', huge.length <= 500, `got ${huge.length}`);
  const none = await owner.api(`/api/projects/${p.id}/audit`);
  check('no cursor returns the newest page, not an empty one', none.length > 0, `got ${none.length}`);

  const ui = readFileSync(new URL('./web/src/App.jsx', import.meta.url), 'utf8');
  check('the panel no longer slices the feed to ten rows',
    !/auditRows\.slice\(0, 10\)/.test(ui),
    'a "load older" control that appends below a fixed slice appears inert');
});

await group('#ID6  deactivating an account takes away every way it could act', async () => {
  // `owner` is the founding account and therefore this instance's administrator.
  const victim = await newUser('idd-victim');
  const vid = (await owner.api('/api/admin/users')).find((u) => u.email === victim.email).id;
  const p = await victim.api('/api/projects', { method: 'POST', body: { name: 'ID disable' } });
  await victim.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'hello' } });
  const tok = await victim.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'victim-bot', scopes: 'read,write' } });
  const mcp = mcpClient(tok.token);
  const reads = async () => JSON.stringify(await mcp.callJson('read_file', { path: 'main.tex' })).includes('hello');
  check('their agent works beforehand', await reads());

  // The trap this refusal exists to prevent: ownership is per project and an
  // instance admin is NOT a member of every project — the membership preHandler
  // refuses them before any handler runs — so nobody could repair it afterwards.
  const trap = await owner.call(`/api/admin/users/${vid}/disable`, { method: 'POST', body: { disabled: true } });
  check('deactivating the only active owner of a project is refused', trap.status === 400, `got ${trap.status}`);
  check('...and the refusal names the projects', (trap.json?.projects ?? []).some((x) => x.id === p.id),
    JSON.stringify(trap.json).slice(0, 160));
  check('the admin list shows the same thing before you try',
    ((await owner.api('/api/admin/users')).find((u) => u.id === vid)?.sole_owner_of ?? []).includes('ID disable'));

  // Transfer first — which is the whole reason ownership transfer is in this batch.
  const heir = await newUser('idd-heir');
  await victim.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: heir.email } });
  const hid = (await victim.api(`/api/projects/${p.id}/members`)).find((m) => m.email === heir.email).id;
  await victim.call(`/api/projects/${p.id}/members/${hid}`, { method: 'PATCH', body: { role: 'owner' } });

  const done = await owner.call(`/api/admin/users/${vid}/disable`, { method: 'POST', body: { disabled: true } });
  check('with another owner in place, deactivation goes through', done.status === 200, JSON.stringify(done.json).slice(0, 140));
  check('it names the agents it suspended', (done.json?.tokens_suspended ?? []).some((t) => t.name === 'victim-bot'),
    JSON.stringify(done.json?.tokens_suspended));

  // Two different mechanisms, and only one of them is the enforcement.
  // Dropping the account's sessions is CLEANUP: it explains this first check on
  // its own, which is why the second one exists.
  check('the session they already held is dropped', (await victim.status(`/api/projects/${p.id}/files`)) === 401);

  // The enforcement is that `disabled` is consulted on every READ. A session
  // can come into existence after the drop — POST /api/auth/password re-mints
  // one for whoever still holds a valid cookie, and it awaits two scrypt
  // operations first, so the window is ~200 ms wide and the route allows 30
  // attempts a minute. That state is constructed here rather than raced for:
  // the row is inserted directly, exactly as the race would leave it. Without
  // the check in userFromSession this cookie is a working credential for
  // TEXFLEET_SESSION_DAYS — verified by mutation, where dropping the sessions
  // alone left the first check passing and this one failing.
  // Driven directly, like #GC2: the suite's TEXFLEET_DATA is deliberately a
  // throwaway database separate from the server's (scripts/e2e-regressions.sh
  // says why), so the state is built there and the function under test is
  // called in-process rather than reached over HTTP. The separation is now
  // unconditional — the wrapper no longer exports DATABASE_URL into this
  // process, so the pg leg cannot silently make this an INSERT into the live
  // server's own database; TF_SERVER_PG carries the leg instead.
  {
    const { q: db } = await import('./server/src/db.js');
    const { createSession, userFromSession } = await import('./server/src/auth.js');
    const uid = 'u_disabled_' + Math.random().toString(36).slice(2, 8);
    await db.run(`INSERT INTO users (id, email, name, pass_salt, pass_hash, is_admin, disabled)
                  VALUES (?, ?, ?, ?, ?, 0, 1)`, uid, `${uid}@example.com`, uid, 'x', 'y');
    const sid = await createSession(uid);
    check('a session that appears AFTER the drop is refused too',
      (await userFromSession(sid)) === null,
      'userFromSession must consult disabled, or the ~200 ms re-mint window in POST /api/auth/password hands out a credential good for TEXFLEET_SESSION_DAYS');
    check('...and the stale row is cleaned up as it is noticed',
      !(await db.get('SELECT 1 FROM sessions WHERE id=?', sid)));
    await db.run('UPDATE users SET disabled=0 WHERE id=?', uid);
    const sid2 = await createSession(uid);
    check('...while an enabled account\'s session still resolves',
      (await userFromSession(sid2))?.id === uid,
      'the check must not refuse everyone');
  }
  const relog = await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'texfleet-dev-1' } });
  check('and they cannot log in again', relog.status === 403, `got ${relog.status}`);
  check('...with a message that says what happened', /deactivated/i.test(await relog.clone().text()));

  // Suspended, not deleted, and the agent is told which — a revoked token and a
  // mistyped one answered identically before, so an operator could not tell
  // "an administrator did this" from "I pasted it wrong".
  check('their agent token stops working', !(await reads()));
  const rawTok = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'main.tex' } } }),
  });
  check('a suspended token answers 403, not the 401 a typo gets', rawTok.status === 403, `got ${rawTok.status}`);
  check('...and says an administrator is involved', /suspended|deactivated/i.test(await rawTok.text()));

  // Reversible, which is why deactivation suspends where member removal deletes:
  // the user list identifies people by an 8-character id, and re-enabling must
  // not leave every agent they ever minted permanently destroyed.
  const back = await owner.call(`/api/admin/users/${vid}/disable`, { method: 'POST', body: { disabled: false } });
  check('re-enabling reports what it restored', (back.json?.tokens_restored ?? []).some((t) => t.name === 'victim-bot'));
  check('the agent works again', await reads(),
    'a reversible flag must not destroy credentials irreversibly');
  const relog2 = await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'texfleet-dev-1' } });
  check('and they can log in again', relog2.status === 200, `got ${relog2.status}`);

  // countAdmins()/countOwners() must count people who can actually log in.
  const second = await newUser('idd-admin2');
  const sid = (await owner.api('/api/admin/users')).find((u) => u.email === second.email).id;
  await owner.call(`/api/admin/users/${sid}/admin`, { method: 'POST', body: { admin: true } });
  await owner.call(`/api/admin/users/${sid}/disable`, { method: 'POST', body: { disabled: true } });
  const selfDemote = await owner.call(`/api/admin/users/${(await owner.api('/api/auth/me')).id}/admin`,
    { method: 'POST', body: { admin: false } });
  check('an admin cannot step down onto a DEACTIVATED admin', selfDemote.status === 400,
    `got ${selfDemote.status} — counting rows rather than usable admins leaves nobody who can log in`);
  await owner.call(`/api/admin/users/${sid}/disable`, { method: 'POST', body: { disabled: false } });
  const ownerId = (await owner.api('/api/auth/me')).id;
  check('...and can once that admin is active again',
    (await owner.call(`/api/admin/users/${ownerId}/admin`, { method: 'POST', body: { admin: false } })).status === 200);
  // Restored by the OTHER admin: a demoted account cannot promote itself back,
  // which is the point of the guard and would otherwise leave the rest of this
  // group calling /api/admin/* as a non-administrator.
  check('a demoted admin cannot promote itself back',
    (await owner.call(`/api/admin/users/${ownerId}/admin`, { method: 'POST', body: { admin: true } })).status === 403);
  const second2 = await relogin(second);   // their session was dropped by the disable
  await second2.call(`/api/admin/users/${ownerId}/admin`, { method: 'POST', body: { admin: true } });
  check('the other administrator can restore them', (await owner.api('/api/auth/me')).is_admin === true);

  // countOwners() has the same blindness to fix, reached a different way: a
  // project with two owners, one of them deactivated, must still refuse to let
  // the other one go. Counting ROWS rather than owners who can log in leaves a
  // project whose only owner is locked out — unshareable, undeletable, with no
  // member who can be removed or promoted, which is the stranding this whole
  // step exists to close.
  const a = heir;                          // reused; owns nothing else
  const b = await newUser('idd-co-b');
  const shared = await a.api('/api/projects', { method: 'POST', body: { name: 'ID co-owned' } });
  await a.call(`/api/projects/${shared.id}/share`, { method: 'POST', body: { email: b.email } });
  // Lowercase labels on purpose: registration stores the email folded, so a
  // label with a capital in it never matches `m.email === user.email` here.
  const bid = (await a.api(`/api/projects/${shared.id}/members`)).find((m) => m.email === b.email).id;
  const aid = (await a.api(`/api/projects/${shared.id}/members`)).find((m) => m.email === a.email).id;
  await a.call(`/api/projects/${shared.id}/members/${bid}`, { method: 'PATCH', body: { role: 'owner' } });

  const bUid = (await owner.api('/api/admin/users')).find((u) => u.email === b.email).id;
  check('the co-owner can be deactivated (they are not a SOLE owner anywhere)',
    (await owner.call(`/api/admin/users/${bUid}/disable`, { method: 'POST', body: { disabled: true } })).status === 200);
  const stepDown = await a.call(`/api/projects/${shared.id}/members/${aid}`, { method: 'PATCH', body: { role: 'editor' } });
  check('...and now the remaining owner may NOT step down onto them', stepDown.status === 400,
    `got ${stepDown.status} — countOwners must count owners who can actually log in`);
  const walkOut = await a.call(`/api/projects/${shared.id}/members/${aid}`, { method: 'DELETE' });
  check('...nor remove themselves', walkOut.status === 400, `got ${walkOut.status}`);
  await owner.call(`/api/admin/users/${bUid}/disable`, { method: 'POST', body: { disabled: false } });
  check('once the co-owner is active again, stepping down is allowed',
    (await a.call(`/api/projects/${shared.id}/members/${aid}`, { method: 'PATCH', body: { role: 'editor' } })).status === 200);
});

// ---------------------------------------------------------------- assistant containment
// Measured against a stub gateway before any of this was written: a client that
// disconnected left the run going for six more paid model turns; revoking the
// caller's membership AND deactivating their account mid-run stopped nothing;
// no audit row said who had asked; and MAX_TURNS was the only bound of any kind.

await group('#ID7  re-disabling an already-deactivated admin is not "the only administrator"', async () => {
  // countAdmins() filters disabled=0, so a deactivated target is ALREADY out of
  // the count — asking `count() <= 1` therefore counted the OTHER, enabled
  // administrators alone and refused a no-op. The three sibling guards (revoke
  // admin, remove member, demote owner) pass the target and test for zero for
  // exactly this reason; the disable route was left on the un-excluded form.
  //
  // The precondition has to be BUILT, which is the whole reason this went
  // unnoticed: the refusal only fires when exactly one enabled administrator
  // remains, and other groups leave spares behind, so a version of this group
  // that just asserted against the live instance passed against the bug.
  // Demote the spares for the length of the check and restore them after —
  // demote rather than deactivate, since that touches no session and suspends
  // no token.
  //
  // NOT pinned here, and deliberately: the other arm of the same guard, where
  // the target IS the last enabled administrator. Getting there means leaving
  // the founding account as the only admin and then asking it to deactivate
  // itself — and if the guard were broken, that check would disable the account
  // every later group authenticates as, turning one defect into a suite-wide
  // cascade. The sibling route's version is pinned in #S14 as 'the only
  // administrator cannot step down'.
  const u = await newUser('id7');
  const uid = (await owner.api('/api/admin/users')).find((x) => x.email === u.email).id;
  check('setup: promoted to administrator',
    (await owner.call(`/api/admin/users/${uid}/admin`, { method: 'POST', body: { admin: true } })).ok);

  const first = await owner.call(`/api/admin/users/${uid}/disable`, { method: 'POST', body: { disabled: true } });
  check('deactivating an admin while others remain works', first.status === 200,
    `got ${first.status} ${JSON.stringify(first.json).slice(0, 140)}`);

  const me = (await owner.api('/api/auth/me')).id;
  const spares = (await owner.api('/api/admin/users'))
    .filter((x) => x.is_admin && !x.disabled && x.id !== me && x.id !== uid);
  for (const s of spares) await owner.call(`/api/admin/users/${s.id}/admin`, { method: 'POST', body: { admin: false } });
  const enabledAdmins = (await owner.api('/api/admin/users')).filter((x) => x.is_admin && !x.disabled);
  check('setup: exactly one enabled administrator remains, which is what makes the refusal reachable',
    enabledAdmins.length === 1, JSON.stringify(enabledAdmins.map((x) => x.email)));

  const again = await owner.call(`/api/admin/users/${uid}/disable`, { method: 'POST', body: { disabled: true } });
  check('re-disabling them is not refused', again.status === 200,
    `got ${again.status} ${JSON.stringify(again.json).slice(0, 140)}`);
  // Named, so that a future unrelated 400 cannot pass as this fix.
  check('...and specifically not as "the only administrator"',
    !/only administrator/.test(JSON.stringify(again.json ?? {})), JSON.stringify(again.json).slice(0, 140));
  check('...and they are still deactivated afterwards, not toggled',
    (await owner.api('/api/admin/users')).find((x) => x.id === uid)?.disabled === true);

  check('re-enabling still works',
    (await owner.call(`/api/admin/users/${uid}/disable`, { method: 'POST', body: { disabled: false } })).status === 200);

  // Put the instance back the way it was found, or every later group inherits
  // an administrator roster this one edited.
  for (const s of spares) await owner.call(`/api/admin/users/${s.id}/admin`, { method: 'POST', body: { admin: true } });
  const restored = (await owner.api('/api/admin/users')).filter((x) => x.is_admin && !x.disabled).map((x) => x.id);
  check('the administrators this group demoted are restored',
    spares.every((s) => restored.includes(s.id)), JSON.stringify({ spares: spares.map((s) => s.email), restored }));
});

await group('#AC1  token accounting survives providers that are not Anthropic', async () => {
  // A pure function, so it is testable directly — and it needs to be, because
  // the ONLY provider CI ever runs is the mock. The failure this guards against
  // is silent: `undefined + undefined` is NaN and `NaN > ceiling` is false, so
  // an unrecognised usage shape would leave the operator believing a token
  // ceiling applies while nothing ever trips it.
  const { readUsage } = await import('./server/src/assistant/loop.js');
  check('Anthropic shape', JSON.stringify(readUsage({ input_tokens: 10, output_tokens: 3 })) === '{"input":10,"output":3}');
  check('OpenAI-compatible shape (what a third-party gateway reports)',
    JSON.stringify(readUsage({ prompt_tokens: 7, completion_tokens: 2 })) === '{"input":7,"output":2}',
    JSON.stringify(readUsage({ prompt_tokens: 7, completion_tokens: 2 })));
  check('a missing usage reads as "cannot tell", not as zero', readUsage(undefined) === null);
  check('an unrecognised shape reads as "cannot tell"', readUsage({ tokens: 5 }) === null);
  check('a non-numeric value does not become NaN', readUsage({ input_tokens: 'lots' }) === null);
  check('a partial usage still accounts for what it has',
    JSON.stringify(readUsage({ input_tokens: 4 })) === '{"input":4,"output":0}');
});

// The assistant groups get their own account, and the reason is worth stating:
// the runner caps compiles at TEXFLEET_COMPILE_QUOTA=12 per PRINCIPAL, and by
// this point in the suite `owner` is past it. A refused compile produces no new
// result for the mock to read, so it re-reads the stale one and loops
// read_file/write_file until it hits the step limit — a 20-turn run that looks
// like a containment failure and is really an exhausted budget. A fresh
// principal keeps these groups measuring what they claim to measure.
// One account PER GROUP, not one for all four. Compiles are metered per
// principal (TEXFLEET_COMPILE_QUOTA, 12 on the runner) and each assistant run
// spends one, so a shared account couples the groups: whichever runs first can
// exhaust the budget, and an assistant whose compiles are refused re-reads a
// stale result and loops to the 20-step limit — which is what broke #AC3, #AC4
// and #AC5 together on CI while passing locally. Separate principals mean no
// group can starve another.
const acUser = await newUser('ac');
const acHelper = await newUser('ac-helper');
const acConc = await newUser('ac-conc');
const acDisc = await newUser('ac-disc');

await group('#AC2  a run is bracketed by rows that name its caller and say how it ended', async () => {
  const owner = acUser;
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'AC brackets' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('Hello.') } });
  const me = (await owner.api('/api/auth/me')).id;
  await owner.call(`/api/projects/${p.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' } });

  const log = await owner.api(`/api/projects/${p.id}/audit?limit=200`);
  const start = log.find((r) => r.action === 'assistant_run');
  const end = log.find((r) => r.action === 'assistant_done');
  check('the run opens with an assistant_run row', !!start);
  check('...naming the caller', start?.detail?.includes(`user:${me}`), start?.detail);
  // The terminal row is the DURABLE record, and it is not a nicety: on a stop
  // the socket the closing message would travel on is the thing that went away,
  // so the panel shows the user nothing at all.
  check('the run closes with an assistant_done row', !!end, JSON.stringify(log.slice(0, 3)));
  check('...naming the caller too', end?.detail?.includes(`user:${me}`), end?.detail);
  check('...and how many turns it took', /\d+ turn\(s\)/.test(end?.detail ?? ''), end?.detail);
  check('...and its token spend, which the mock now reports so the path is live in CI',
    /~\d+ tokens/.test(end?.detail ?? ''), end?.detail);
  check('...and that it finished rather than stopped', /completed/.test(end?.detail ?? ''), end?.detail);
});

await group('#AC3  one assistant run per user at a time', async () => {
  const owner = acConc;
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'AC concurrency' } });
  // A document that takes a few seconds to typeset, so the first run is
  // reliably still inside its opening compile when the second request arrives.
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: SLOW_DOC } });
  const first = owner.call(`/api/projects/${p.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' } });
  // Synchronise on the audit log, then make exactly ONE second request.
  //
  // The previous version polled the route itself until it saw a 409, which was
  // wrong in a way that only showed on CI: every poll that comes back 200 has
  // STARTED ANOTHER RUN, and each run compiles. Against the runner's
  // TEXFLEET_COMPILE_QUOTA of 12 that exhausted the budget within this group,
  // and an assistant whose compiles are refused re-reads a stale result and
  // loops to the 20-step limit — which then broke #AC4 and #AC5 downstream.
  // Waiting on runInFlight has no side effect at all.
  await waitFor(runInFlight(owner, p.id), 8000);
  const second = await owner.call(`/api/projects/${p.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' } });
  // Without this, the 30-starts-per-10-minutes quota beside it permits thirty
  // CONCURRENT runs — and a run survives its client disconnecting, so a script
  // can fire them and walk away. The per-run ceilings would then bound the
  // shape of one run and leave the aggregate exactly where it was.
  check('a second concurrent run is refused', second.status === 409, `got ${second.status}`);
  check('...with a message that says what to do', /already have an assistant run/i.test(second.json?.error ?? ''), second.json?.error);
  await first;
  const third = await owner.call(`/api/projects/${p.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' } });
  check('once it finishes, the next run is allowed', third.status === 200, `got ${third.status}`);
});

await group('#AC4  a disconnected client stops the run', async () => {
  const owner = acDisc;
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'AC disconnect' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: SLOW_DOC } });
  // Two attempts, because the window is real work rather than a sleep: the run
  // has to be in flight when the socket closes, and a machine fast enough to
  // finish first would otherwise report a containment failure that is really a
  // missed window. A genuine regression misses both.
  let end = null;
  for (let attempt = 0; attempt < 2 && !/client disconnected/.test(end?.detail ?? ''); attempt++) {
    const proj = attempt === 0 ? p
      : await owner.api('/api/projects', { method: 'POST', body: { name: `AC disconnect ${attempt}` } });
    if (attempt) await owner.call(`/api/projects/${proj.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: SLOW_DOC } });
    const ac = new AbortController();
    const run = raw(`/api/projects/${proj.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' }, signal: ac.signal }, owner.cookie)
      .then((r) => r.text()).catch(() => null);
    // Abort once the run is demonstrably going, not after a guessed interval.
    await waitFor(runInFlight(owner, proj.id), 8000);
    ac.abort();
    await run;
    // The audit row is how this is observable at all: the stream it would have
    // been reported on is the thing that went away.
    end = await waitFor(runOutcome(owner, proj.id), 20000);
  }
  check('the run ends rather than running on', !!end, 'no assistant_done row appeared within 20s');
  check('...and the log says the client went away', /client disconnected/.test(end?.detail ?? ''), end?.detail);
  // The listener is on reply.raw, not req.raw. Fastify's body parser drains the
  // request before the handler runs, so req.raw emits 'close' about 2 ms in and
  // a listener attached after the handler's first await never fires at all —
  // measured. Getting this wrong is silent in both directions.
  const src = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  check('the disconnect listener is on the RESPONSE, not the request',
    /res\.on\('close'/.test(src) && !/req\.raw\.on\('close'/.test(src),
    "req.raw's 'close' means \"the request body finished\", which is true ~2 ms into every run");
});

await group('#AC5  a run does not outlive its caller\'s access', async () => {
  const owner = acUser;
  const helper = acHelper;
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'AC authority' } });
  await owner.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: helper.email } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: SLOW_DOC } });
  const run = helper.call(`/api/projects/${p.id}/assistant`, { method: 'POST', body: { message: 'Fix my build.' } });
  // Revoke once the run is demonstrably in flight, not after a guessed interval.
  await waitFor(runInFlight(owner, p.id), 8000);
  const hid = (await owner.api(`/api/projects/${p.id}/members`)).find((m) => m.email === helper.email).id;
  await owner.call(`/api/projects/${p.id}/members/${hid}`, { method: 'DELETE' });
  await run;
  const end = await waitFor(runOutcome(owner, p.id), 30000);
  check('the run ends after its caller loses membership', !!end, 'no assistant_done row within 30s');
  check('...and the log says access was the reason', /stopped: access/.test(end?.detail ?? ''),
    `${end?.detail} — measured before this, the run continued for six more turns with git_push on its belt`);

  // The predicate is the pair index.js already re-runs on the sync WebSocket,
  // not merely "is this account enabled": it also catches an expired session
  // and a DESTROYED one, and a password change or reset destroys every session
  // of that user — whose whole point is that someone else may have had it.
  const src = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  check('the gate re-checks the session, not just the account',
    /authorize:[\s\S]{0,200}userFromSession\(sid\)/.test(src) && /isMember\(p\.id, u\.id\)/.test(src));
});

await group('#AC7  the run\'s two hard bounds are wired where they can actually bite', async () => {
  // SOURCE-LEVEL guards, and labelled as such. The behaviour behind them was
  // measured out of band, against a gateway that accepts the connection and
  // then stalls: with the signal threaded, a run with a 4 s limit returned in
  // 4.0 s; without it the SDK's own default is a 10-minute timeout that it then
  // RETRIES, so one turn holds for ~30 minutes and every check at the top of
  // the loop is unreachable for all of it. Neither is observable on this
  // server, which runs the mock and the shipped 15-minute limit — so these
  // assert the wiring, and a local green here is not evidence the bound works.
  const loop = readFileSync(new URL('./server/src/assistant/loop.js', import.meta.url), 'utf8');
  const calls = loop.match(/await provider\(\{[^}]*\}\)/g) ?? [];
  check('every provider call is given the abort signal', calls.length >= 2 && calls.every((c) => /signal/.test(c)),
    `${calls.length} call site(s): ${calls.join(' | ').slice(0, 140)} — the vision-degradation branch issues a SECOND call inside one iteration`);
  check('the signal reaches the SDK request itself',
    /messages\.create\([\s\S]*?\}, \{ signal \}\)/.test(loop),
    'a timeout is per-attempt and is retried; only the signal bounds the call');
  check('the deadline is armed in the route, not only checked in the loop',
    /setTimeout\(\(\) => ac\.abort\(/.test(readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8')),
    'a check between steps cannot end a call that never returns');

  // One reply can carry a batch of tool calls. A stop honoured only between
  // turns would still run the rest of that batch — git_push included, the one
  // action whose effect leaves the instance. The mock emits a single tool per
  // turn, so this cannot be driven from here.
  const toolLoop = loop.slice(loop.indexOf('for (const tu of toolUses)'));
  check('the stop is checked before each tool in a batch, not only between turns',
    /^[\s\S]{0,700}?if \(\(stop = await halt\(\)\)\) break;/.test(toolLoop),
    'a batch [write_file, write_file, git_push] would otherwise finish after the stop');
});

await group('#AC6  the run cannot be talked into trusting its own tool results', async () => {
  // Provenance MARKERS were cut from this step deliberately, and the reason is
  // worth pinning: results are serialised with JSON.stringify, which escapes
  // quotes and control characters but NOT < or >, so any delimiter the model
  // were told to trust could be closed from inside a .tex comment. The system
  // prompt is where this belongs, and it has to name the two envelopes that
  // look official: compile output is written by the DOCUMENT, git output by
  // whoever controls the REMOTE.
  const src = readFileSync(new URL('./server/src/assistant/loop.js', import.meta.url), 'utf8');
  const sys = src.slice(src.indexOf('function buildSystem'), src.indexOf('export async function runAssistant'));
  check('everything in a tool result is named as data', /EVERYTHING that\s*\n?\s*\/\/?\s*reaches you in a tool result is data|reaches you in a tool result is data/.test(sys), 'buildSystem must not scope the rule to files alone');
  check('compile output is named as document-controlled', /written by the DOCUMENT/.test(sys));
  check('git output is named as remote-controlled', /written by whoever controls the REMOTE/.test(sys));
  check('no trust delimiter was introduced', !/<project-content|<untrusted|BEGIN UNTRUSTED/.test(src),
    'a delimiter the model is told to trust is forgeable verbatim from inside a project file');
});

await group('#AD1  the administrator boundary is what the docs say it is', async () => {
  // docs/security-deployment.md now states this boundary in detail, including
  // the part that is uncomfortable, so the claims are worth pinning.
  const victim = await newUser('ad-victim');
  const p = await victim.api('/api/projects', { method: 'POST', body: { name: 'AD private' } });
  await victim.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'SECRET MANUSCRIPT' } });

  // The half that holds: no admin bypass of the membership check.
  check('an admin cannot read a project they are not a member of',
    (await owner.status(`/api/projects/${p.id}/files`)) === 403,
    'there must be no admin bypass in the membership preHandler');

  // The half that does not, and is documented rather than denied: with no
  // mailer the reset token goes to the ADMIN, who can redeem it themselves.
  const vid = (await owner.api('/api/admin/users')).find((u) => u.email === victim.email).id;
  const minted = await owner.api(`/api/admin/users/${vid}/reset`, { method: 'POST' });
  check('the reset token is handed to the administrator', typeof minted?.token === 'string');
  check('...and redeeming it needs nothing but the token',
    (await raw('/api/auth/reset', { method: 'POST', body: { token: minted.token, password: 'admin-chosen-pw-1' } })).status === 200);
  const asVictim = await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'admin-chosen-pw-1' } });
  check('so an administrator can become any user', asVictim.status === 200,
    'this is why the docs call admin a trusted role rather than a harmless one');
  // What makes it defensible: it is loud, and the trail names the issuer.
  check('the takeover locks the victim out, so it cannot be silent',
    (await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'texfleet-dev-1' } })).status === 401);
  // Source-level, and labelled: both rows are instance-level (project_id NULL),
  // and every audit route is project-scoped, so no client can read them back —
  // the suite's own database is a separate one from the server's by design.
  const authSrc = readFileSync(new URL('./server/src/auth.js', import.meta.url), 'utf8');
  check('the issue is audited against the administrator who minted it',
    /audit\(issuedBy, null, 'issue_password_reset'/.test(authSrc));
  check('and the redemption names who issued the token',
    /'redeem_password_reset',[\s\S]{0,120}reset issued by \$\{row\.issued_by\}/.test(authSrc),
    'a row attributed only to the account being reset reads as that person\'s own act');
});

await group('#AD2  an agent token can be revoked from the panel that mints it', async () => {
  // The route existed and the control did not, so the only way to withdraw an
  // agent's access was curl — while docs/agents-mcp.md said otherwise. A source
  // check, because the panel is browser-only; the route's behaviour is below.
  const ui = readFileSync(new URL('./web/src/App.jsx', import.meta.url), 'utf8');
  check('the AGENTS panel offers a revoke control',
    /tok-revoke/.test(ui) && /\/api\/tokens\/\$\{t\.id\}/.test(ui),
    'docs/agents-mcp.md promises this control exists');
  // Was /await confirm\(`Revoke /, which the object-shaped dialog this control
  // now uses no longer matches. Assert the confirmation inside the revoke
  // handler itself rather than anywhere in the file, so the check cannot be
  // satisfied by some other control's dialog — and anchor on the button's
  // TITLE, not its className, which the rotate button beside it shares.
  const revokeAt = ui.indexOf('title={`Revoke ${t.name}');
  const revokeBlock = ui.slice(revokeAt, revokeAt + 800);
  check('...and asks before doing something irreversible',
    /await confirm\(\{/.test(revokeBlock) && /title: `Revoke "\$\{t\.name\}"\?`/.test(revokeBlock),
    revokeBlock.slice(0, 200));

  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'AD revoke' } });
  const t = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'doomed-bot', scopes: 'read' } });
  const mcp = mcpClient(t.token);
  check('the token works before revocation', (await mcp.listTools()).includes('read_file'));
  // The mint response is {token, name, scopes} — the id comes from the list,
  // which is also where the panel gets it, since it re-fetches after minting.
  const tid = (await owner.api(`/api/projects/${p.id}/tokens`)).find((x) => x.name === 'doomed-bot').id;
  const del = await owner.call(`/api/tokens/${tid}`, { method: 'DELETE' });
  check('revoking it succeeds', del.status === 200, `${del.status} ${JSON.stringify(del.json)}`);
  check('and it stops working at once — there is no session to expire',
    !(await mcp.listTools()).includes('read_file'));
});

await group('#CS1  a cross-origin state change is refused', async () => {
  // SameSite=Lax was the only thing between a hostile page and a request
  // carrying this cookie, and Lax separates SITES, not ORIGINS: another port of
  // the same host, or a sibling subdomain of the same registrable domain, is
  // same-site and its cookies ARE sent. syncws.js already argued this for the
  // WebSocket; the same rule now applies to REST, from the same function.
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'CS origin' } });
  const withOrigin = (origin) =>
    raw('/api/projects', { method: 'POST', body: { name: 'x' }, headers: { origin } }, owner.cookie);

  check('no Origin at all is allowed — a script has no ambient credential to abuse',
    (await raw('/api/projects', { method: 'POST', body: { name: 'CS none' } }, owner.cookie)).status === 200);
  check('the app\'s own origin is allowed',
    (await withOrigin(`http://localhost:${new URL(BASE).port}`)).status === 200);
  const foreign = await withOrigin('https://evil.example');
  check('a foreign origin is refused', foreign.status === 403, `got ${foreign.status}`);
  const body = await foreign.clone().json().catch(() => ({}));
  check('...and the refusal names both sides, so a Host-rewriting proxy is diagnosable',
    /evil\.example/.test(body.error ?? '') && /TEXFLEET_ORIGIN/.test(body.error ?? ''), body.error);
  // No body at all: fetch rejects a GET that carries one, and passing
  // `undefined` for a defaulted parameter takes the default rather than
  // dropping it — which is how this test first wrote itself into that error.
  check('a cross-origin GET is still allowed — it changes nothing',
    (await raw(`/api/projects/${p.id}/files`, { headers: { origin: 'https://evil.example' } }, owner.cookie)).status === 200);

  // One definition, not two: a second copy would drift from the WebSocket's.
  const src = readFileSync(new URL('./server/src/auth.js', import.meta.url), 'utf8');
  check('the REST check imports the rule rather than restating it',
    /import \{ originAllowed \} from '\.\/syncws\.js'/.test(src),
    'TEXFLEET_ORIGIN must mean the same thing on both surfaces');
});

await group('#CS2  you can see your own sessions and end one', async () => {
  const user = await newUser('cs-sessions');
  const second = await relogin(user);   // a second device
  const list = await user.api('/api/auth/sessions');
  check('the list shows both sessions', Array.isArray(list) && list.length === 2, JSON.stringify(list));
  check('exactly one is marked current', list.filter((x) => x.current).length === 1);

  // sessions.id IS the cookie value, so the list must never contain one:
  // handing them to page JavaScript would defeat HttpOnly outright.
  const cookieValue = user.cookie.split('=')[1];
  check('no session id is exposed anywhere in the response',
    !JSON.stringify(list).includes(cookieValue),
    'the session id is the bearer credential — the list must address sessions by a derived handle');
  check('every row carries a handle instead', list.every((x) => typeof x.handle === 'string' && x.handle.length === 16));

  const otherHandle = list.find((x) => !x.current).handle;
  check('ending another session succeeds',
    (await user.call(`/api/auth/sessions/${otherHandle}`, { method: 'DELETE' })).status === 200);
  check('...and that session is dead', (await second.status('/api/auth/me')) === 401);
  check('...while this one still works', (await user.status('/api/auth/me')) === 200);
  check('the list is shorter now', (await user.api('/api/auth/sessions')).length === 1);

  // Scoped to the caller. A handle that is not yours is indistinguishable from
  // one that does not exist, and must not end anyone else's session.
  const victim = await newUser('cs-victim');
  const victimHandle = (await victim.api('/api/auth/sessions'))[0].handle;
  check('you cannot end someone else\'s session',
    (await user.call(`/api/auth/sessions/${victimHandle}`, { method: 'DELETE' })).status === 404);
  check('...and theirs still works', (await victim.status('/api/auth/me')) === 200);

  // /api/auth/ is the one prefix the preHandler declares OPEN, so these routes
  // gate themselves or they are unauthenticated credential surfaces.
  check('the session list requires a login', (await raw('/api/auth/sessions')).status === 401);
  check('ending a session requires a login',
    (await raw(`/api/auth/sessions/${victimHandle}`, { method: 'DELETE' })).status === 401);
});

await group('#CS3  the password minimum is one number, everywhere', async () => {
  const eleven = 'abcdefghijk';         // 11
  const r = await raw('/api/auth/register', { method: 'POST',
    body: { email: `cs-short-${uniq}@example.com`, name: 'Short', password: eleven } });
  check('an 11-character password is refused at registration', r.status === 400, String(r.status));
  check('...and the message states the real minimum',
    /at least 12 characters/.test(await r.clone().text()));

  // Three server call sites set a password. A policy applied at some of them is
  // not a policy — the register route, changePassword and redeemPasswordReset
  // each had their own copy of the number.
  const src = readFileSync(new URL('./server/src/auth.js', import.meta.url), 'utf8');
  check('the minimum is a single constant', (src.match(/MIN_PASSWORD/g) ?? []).length >= 4,
    'the number was written out at three call sites');
  check('no stale literal remains in the server', !/at least 8 characters/.test(src));
  // The client copies would otherwise promise something the server refuses.
  for (const f of ['web/src/Account.jsx', 'web/src/App.jsx', 'server/bin/texfleet-register.mjs']) {
    const t = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    check(`${f.split('/').pop()} does not still say 8`, !/min 8 |at least 8 characters|minLength=\{8\}/.test(t));
  }
});

await group('#TK1  an agent token has a lifetime, and rotation is what makes that livable', async () => {
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'TK expiry' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'hello token' } });

  const dflt = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'defaulted', scopes: 'read' } });
  check('a new token gets an expiry by default', typeof dflt.expires_at === 'string', JSON.stringify(dflt.expires_at));
  const never = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'immortal', scopes: 'read', days: 0 } });
  check('days:0 means no expiry, deliberately', never.expires_at === null);
  // A negative lifetime read as "never" would turn a client bug into an
  // immortal credential — the opposite of what asking for one meant.
  const bad = await owner.call(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'wrong', scopes: 'read', days: -1 } });
  check('a negative lifetime is refused, not read as "never"', bad.status === 400, `${bad.status} ${JSON.stringify(bad.json)}`);

  // Fractional days are what make this testable over the API at all, without
  // reaching into a database the suite deliberately does not share.
  const brief = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'brief', scopes: 'read,propose', days: 0.00002 } });
  const reads = async (tok) => JSON.stringify(await mcpClient(tok).callJson('read_file', { path: 'main.tex' })).includes('hello token');
  check('it works while it is alive', await reads(brief.token));
  // An open proposal, so rotation can be shown to keep the slot rather than
  // stranding it — re-minting the name would be refused by tokenNameRefusal
  // precisely because of this row, which is why rotation had to exist first.
  await mcpClient(brief.token).callJson('propose_edit', { path: 'main.tex', content: 'agent edit', title: 'brief work' });
  const before = (await owner.api(`/api/projects/${p.id}/proposals`)).find((x) => x.status === 'open' && x.author === 'agent:brief');
  check('the agent holds an open proposal', !!before);

  await new Promise((r) => setTimeout(r, 2600));
  check('once expired it stops working', !(await reads(brief.token)));
  const raw403 = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${brief.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'main.tex' } } }),
  });
  // Expired, suspended and revoked answer differently on purpose: an operator
  // has to tell "rotate this" from "ask an administrator" from "it is gone".
  check('an expired token answers 403, not the 401 a bad paste gets', raw403.status === 403, String(raw403.status));
  const msg = (await raw403.json().catch(() => ({}))).error ?? '';
  check('...and the message says what to do about it', /expired/.test(msg) && /rotate/.test(msg), msg.slice(0, 90));
  const listed = (await owner.api(`/api/projects/${p.id}/tokens`)).find((t) => t.name === 'brief');
  check('the token list marks it expired', listed?.expired === true);

  const rotated = await owner.api(`/api/tokens/${listed.id}/rotate`, { method: 'POST', body: {} });
  check('rotation issues a new secret', typeof rotated.token === 'string' && rotated.token !== brief.token);
  check('...the old secret is dead', !(await reads(brief.token)));
  check('...the new one works', await reads(rotated.token));
  const after = (await owner.api(`/api/projects/${p.id}/proposals`)).find((x) => x.status === 'open' && x.author === 'agent:brief');
  check('...and the agent keeps the proposal it had open', after?.id === before?.id,
    'rotation must not strand the slot — that is the whole reason it exists rather than re-minting');
  check('...under the same token id, so its rate-limit bucket survives too',
    (await owner.api(`/api/projects/${p.id}/tokens`)).some((t) => t.id === listed.id && t.name === 'brief'));
  check('a non-member cannot rotate someone else\'s token',
    (await stranger.status(`/api/tokens/${listed.id}/rotate`, { method: 'POST', body: {} })) === 404);
});

await group('#TK2  revoking a token closes what it left open', async () => {
  // Member removal already paired these; the single-token revoke did not, so a
  // revoked agent's open proposal kept its name reserved with no agent left to
  // ask about it — and tokenNameRefusal then refused the replacement forever.
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'TK revoke' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'x' } });
  const t = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'leaver', scopes: 'read,propose' } });
  await mcpClient(t.token).callJson('propose_edit', { path: 'main.tex', content: 'y', title: 'w' });
  check('the agent has an open proposal',
    (await owner.api(`/api/projects/${p.id}/proposals`)).some((x) => x.status === 'open' && x.author === 'agent:leaver'));
  const tid = (await owner.api(`/api/projects/${p.id}/tokens`)).find((x) => x.name === 'leaver').id;
  const del = await owner.call(`/api/tokens/${tid}`, { method: 'DELETE' });
  check('revoking reports what it closed', del.json?.proposals_closed === 1, JSON.stringify(del.json));
  check('the proposal is closed',
    !(await owner.api(`/api/projects/${p.id}/proposals`)).some((x) => x.status === 'open' && x.author === 'agent:leaver'));
  check('so the name can be used again',
    (await owner.call(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'leaver', scopes: 'read' } })).status === 200);
});

await group('#PB1  the project size ceiling, which had no test at all', async () => {
  // TEXFLEET_PROJECT_MAX_BYTES had zero coverage anywhere in this repo — not a
  // check, not a fixture — which is exactly how CLAUDE.md came to state that it
  // was "enforced grow-only at the two surfaces that accept new content
  // (PUT /file, agent write_file)" while the agent surface enforced nothing.
  // Measured before the fix: a 50 KB agent write landed on a project whose
  // 60 KB ceiling was already half spent.
  //
  // Driven in-process against real files, like #GC2: the predicate takes its
  // ceiling as an ARGUMENT rather than reading the environment, which is what
  // makes it testable on a server running the shipped 500 MB default.
  const { projectOverBudget, ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const pid = 'pb1-' + Math.random().toString(36).slice(2, 8);
  ensureProjectDirs(pid);
  writeFileContent(pid, 'big.tex', Buffer.from('x'.repeat(50000), 'utf8'));

  check('a write that fits is allowed', projectOverBudget(pid, 'new.tex', 5000, 60000) === null);
  const over = projectOverBudget(pid, 'new.tex', 50000, 60000);
  check('a write that would exceed the ceiling is refused', typeof over === 'string', String(over));
  check('...and the refusal names both numbers and the variable',
    /50000 bytes/.test(over) && /60000-byte limit/.test(over) && /TEXFLEET_PROJECT_MAX_BYTES/.test(over), over);

  // Grow-only. Both halves matter: an over-budget project must stay editable
  // from inside the app, which is the only way a human would ever fix it.
  // The clause that matters is `after <= current`, and reaching it needs a
  // project ALREADY over its ceiling where the write shrinks it but leaves it
  // over: 50000 bytes against a 1000 ceiling, replacing the 50000-byte file
  // with 40000. `after` is 40000 — still over the ceiling, but less than now.
  // A first version of this check used a tiny write, which the `after <=
  // ceiling` clause answered before grow-only was ever consulted; mutation
  // testing caught that it proved nothing.
  check('shrinking an over-budget project is allowed even though it stays over',
    projectOverBudget(pid, 'big.tex', 40000, 1000) === null,
    'a cap that refuses the edit which SHRINKS an over-budget project leaves it unfixable from inside the app');
  check('...while growing it further is still refused',
    typeof projectOverBudget(pid, 'big.tex', 60000, 1000) === 'string');
  check('replacing a file counts only the difference, not the whole file',
    projectOverBudget(pid, 'big.tex', 50001, 60000) === null,
    'the size of the file being REPLACED must be subtracted, or a one-byte edit to a large file is refused');
  check('...and growing it past the ceiling is still refused',
    typeof projectOverBudget(pid, 'big.tex', 70000, 60000) === 'string');
  check('a ceiling of 0 disables the check', projectOverBudget(pid, 'new.tex', 10 ** 9, 0) === null);

  // The budget is UTF-8 BYTES. A JavaScript string's .length is UTF-16 code
  // units, so passing one would under-count every non-ASCII character — in
  // exactly the documents this serves.
  // Chosen to straddle the remaining headroom: the project holds 50000 bytes
  // against a 60000 ceiling, so 6000 accented characters are 6000 UTF-16 code
  // units (fits) and 12000 UTF-8 bytes (does not).
  const accented = 'é'.repeat(6000);
  check('the caller is expected to pass bytes, and bytes are what bite',
    projectOverBudget(pid, 'new.tex', Buffer.byteLength(accented, 'utf8'), 60000) !== null
    && projectOverBudget(pid, 'new.tex', accented.length, 60000) === null,
    'if these two agreed, the units would not matter and this check would be pointless');
});

await group('#PB2  every surface that writes a file answers to the ceiling', async () => {
  // Source-level, and labelled: the regressions server runs the shipped 500 MB
  // default, so the ceiling cannot be reached over HTTP here. #PB1 proves the
  // predicate; this proves it is WIRED to each surface that accepts new content.
  const api = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('./server/src/assistant/tools.js', import.meta.url), 'utf8');
  const store = readFileSync(new URL('./server/src/store.js', import.meta.url), 'utf8');

  check('the rule has ONE definition, in store.js', /export function projectOverBudget/.test(store));
  check('PUT /file uses it rather than a local copy',
    /projectOverBudget\(req\.params\.id, path, incoming, PROJECT_MAX_BYTES\)/.test(api),
    'this rule lived inline here and nowhere else, which is how the agent surface was documented as enforcing it');
  check('the MCP write_file checks it', /const tooBig = agentWriteRefusal\(pid, path, content\)/.test(mcp));
  check('the assistant write_file checks it too — a sixth surface the design first missed',
    /const tooBig = agentWriteRefusal\(projectId, input\.path, input\.content\)/.test(tools));
  check('the agent refusal converts to bytes, not string length',
    /Buffer\.byteLength\(content, 'utf8'\)/.test(api));
  // Proposal apply is exempt on purpose: it re-instates content that was
  // already accounted for. Git pull USED to be listed beside it, on the same
  // grounds, which were false for a pull — it brings new content from a remote
  // — so it now answers to the batch form of the rule (#OSG3) and never to the
  // agent-shaped refusal.
  const bridge = readFileSync(new URL('./server/src/gitbridge.js', import.meta.url), 'utf8');
  const props = readFileSync(new URL('./server/src/proposals.js', import.meta.url), 'utf8');
  check('git pull answers to the ceiling through writesOverBudget, not a per-file or agent copy of it',
    /writesOverBudget\(/.test(bridge) && !/agentWriteRefusal|projectOverBudget/.test(bridge));
  check('proposal apply is still exempt', !/agentWriteRefusal|projectOverBudget/.test(props));
});

await group('#DS1  a document cannot be grown without bound through the sync socket', async () => {
  // Measured before this: one authenticated connection took a document from
  // 50,000 to 1,250,000 characters in about two seconds. The project byte
  // ceiling cannot reach this path — readSyncMessage applies an update
  // synchronously, and by the time it returns the flush is scheduled and the
  // bytes are broadcast to every other connection, with no inverse for a CRDT
  // merge. So the guard runs BEFORE Y.applyUpdate, on the decoded update.
  // Resolved from server/, not from here: this suite runs at the repo root,
  // whose node_modules does not carry the server's dependencies. The server
  // modules it already imports resolve their own — these are the first ones the
  // suite needs directly.
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('./server/package.json', import.meta.url));
  const Y = req('yjs');
  const syncProtocol = req('y-protocols/sync');
  const encoding = req('lib0/encoding');
  const { WebSocket } = req('ws');
  const MSG_SYNC = 0;

  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'DS sync' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'a.tex', content: 'seed' } });
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/sync/${p.id}/a.tex`;
  const connect = () => new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl, { headers: { cookie: owner.cookie } });
    ws.binaryType = 'arraybuffer';
    const closed = new Promise((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
    ws.on('open', () => res({ ws, closed }));
    ws.on('error', rej);
  });
  const push = (ws, doc, chars) => {
    const before = Y.encodeStateVector(doc);
    doc.getText('content').insert(0, 'y'.repeat(chars));
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(doc, before));
    ws.send(encoding.toUint8Array(enc));
  };

  // The server here runs the shipped 5,000,000-character ceiling, so the test
  // has to actually reach it. 6 x 1,000,000 does, in one connection.
  const { ws, closed } = await connect();
  const doc = new Y.Doc();
  await new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < 6; i++) push(ws, doc, 1_000_000);
  const ended = await Promise.race([closed, new Promise((r) => setTimeout(() => r(null), 15000))]);
  check('the server closes the connection that would breach the ceiling', !!ended,
    'the socket stayed open — nothing refused the growth');
  check('...with a private close code and a reason, so a client can stop retrying',
    ended?.code === 4400 && /size limit/i.test(ended?.reason ?? ''), JSON.stringify(ended));
  try { ws.close(); } catch { /* already closed */ }

  await new Promise((r) => setTimeout(r, 1200));
  const len = (await owner.api(`/api/projects/${p.id}/file?path=a.tex`))?.content?.length ?? 0;
  check('and the document never exceeds the ceiling', len <= 5_000_000, `${len} characters`);
  check('...while what fitted was still applied', len > 4_000_000, `${len} characters`);
});

await group('#DS2  the sync guard is grow-only, and runs before the merge', async () => {
  // A pure deletion inserts nothing, so it projects to exactly the current
  // length and is always allowed — the same second clause that makes
  // store.js's projectOverBudget grow-only. Without it a document that crossed
  // the line would be frozen at the size that broke it, with no way back.
  const src = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  // Order by POSITION, not by a bounded pattern: the first version of this
  // check allowed 900 characters between the two, and adding one line to the
  // refusal branch broke it while the ordering it tests was still correct.
  const guardAt = src.indexOf('const refusal = updateRefusal(doc, update);');
  const applyAt = src.indexOf('Y.applyUpdate(doc, update, conn)');
  check('the guard runs before Y.applyUpdate, not after readSyncMessage',
    guardAt > 0 && applyAt > guardAt,
    `guard at ${guardAt}, apply at ${applyAt} — a check after the merge is too late: the flush is scheduled and every other connection already has the bytes`);
  check('it is grow-only', /if \(inserted === 0\) return null;/.test(src));
  check('deletions are not credited against the budget',
    /Deletions are deliberately not credited/.test(src),
    'counting an update\'s delete set would let a crafted update claim a refund it is not owed');

  // The predicate itself, exercised directly — the arithmetic is what matters
  // and it is cheaper to prove here than through a socket.
  const { createRequire } = await import('node:module');
  const Y = createRequire(new URL('./server/package.json', import.meta.url))('yjs');
  const doc = new Y.Doc();
  const text = doc.getText('content');
  const updateFor = (fn) => { const b = Y.encodeStateVector(doc); fn(); return Y.encodeStateAsUpdate(doc, b); };
  const ins = updateFor(() => text.insert(0, 'hello'));
  const del = updateFor(() => text.delete(0, 3));
  const { updateWeight } = await import('./server/src/syncws.js');
  // 5 characters plus SPLIT_ALLOWANCE: integrating one Item can cut two
  // deleted runs in two, and each cut is a struct (#OSY5).
  check('an insert weighs its characters plus the split allowance', updateWeight(ins) === 7, String(updateWeight(ins)));
  check('a pure deletion weighs zero, which is what keeps deletions allowed',
    updateWeight(del) === 0, String(updateWeight(del)));
});

await group('#EV1  the refusals at the edges leave a machine-readable trace', async () => {
  // Measured before this: the server emitted ZERO JSON lines, and a failed
  // login left no trace anywhere at all — noteFailure is an in-memory Map that
  // a restart clears, and the audit table records what people DID once inside a
  // project, not what was refused at the door. On a network-reachable instance
  // that means you cannot tell you are being attacked.
  const { readFileSync: rf } = await import('node:fs');
  const logPath = process.env.TF_SERVER_LOG;
  if (!logPath) { skip('#EV1 event log', 'TF_SERVER_LOG is not set by the runner'); return; }

  const victim = await newUser('ev-victim');
  const before = rf(logPath, 'utf8').length;
  for (let i = 0; i < 3; i++) {
    await raw('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'not-it' } });
  }
  // The stream is line-buffered by the shell redirect; give it a moment.
  await new Promise((r) => setTimeout(r, 400));
  const fresh = rf(logPath, 'utf8').slice(before).split('\n').filter(Boolean);
  const events = fresh.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const failures = events.filter((e) => e.event === 'login_failed');
  check('a failed login emits an event', failures.length >= 3, `${failures.length} of ${fresh.length} lines`);
  check('...as one JSON object per line', failures.every((e) => e.ts && e.event));
  check('...naming the account and the source', failures.every((e) => e.email === victim.email && e.ip));

  // Cross-origin refusals are the other half an operator would alert on.
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'EV origin' } });
  const mark = rf(logPath, 'utf8').length;
  await raw('/api/projects', { method: 'POST', body: { name: 'x' }, headers: { origin: 'https://evil.example' } }, owner.cookie);
  await new Promise((r) => setTimeout(r, 400));
  const after = rf(logPath, 'utf8').slice(mark).split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check('a cross-origin refusal emits an event', after.some((e) => e.event === 'origin_refused'),
    JSON.stringify(after).slice(0, 140));
  check('...carrying both sides of the comparison',
    after.some((e) => e.event === 'origin_refused' && e.origin === 'https://evil.example' && e.host), '');
  check('the project it was aimed at still exists', !!(await owner.api(`/api/projects/${p.id}`))?.id);
});

await group('#EV2  the instance can say which build it is', async () => {
  // Not on /healthz, deliberately: that endpoint is unauthenticated and answers
  // {ok:true} and nothing else, because a version string on an open endpoint
  // tells a scanner which advisories to try.
  const health = await (await raw('/healthz')).json();
  check('/healthz still says nothing but ok', JSON.stringify(health) === '{"ok":true}', JSON.stringify(health));
  // 401 from the auth preHandler, not from the handler: /api/version is not
  // under the open /api/auth/ prefix, so it needs no gate of its own.
  check('an unauthenticated caller gets no version', (await raw('/api/version')).status === 401);
  const v = await owner.api('/api/version');
  check('a logged-in caller gets the build', typeof v?.build === 'string' && v.build.length > 0, JSON.stringify(v));
  check('...and how it was determined, so "unknown" is legible',
    ['env', 'git', 'package', 'unknown'].includes(v?.source), JSON.stringify(v));
  // The image copies the tree without .git, so a container cannot derive this
  // and must be told at build time.
  const df = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
  check('the image takes a build argument for it', /ARG TEXFLEET_BUILD/.test(df) && /TEXFLEET_BUILD=\$\{TEXFLEET_BUILD\}/.test(df));
  const compose = readFileSync(new URL('./docker-compose.yml', import.meta.url), 'utf8');
  check('docker-compose.yml passes it through', /TEXFLEET_BUILD: \$\{TEXFLEET_BUILD:-\}/.test(compose));
});

await group('#RM1  the README and CLAUDE.md still describe the code they document', async () => {
  // Both drifted silently: the README advertised four token scopes when there
  // were five and 22 tools when there were 25, and CLAUDE.md's own TOKEN_SCOPES
  // line was missing `git` — in the file that is otherwise the authority. These
  // are the two numbers a reader would act on, so they are pinned to the source
  // rather than to a promise to remember.
  const api = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const claude = readFileSync(new URL('./CLAUDE.md', import.meta.url), 'utf8');

  const scopes = JSON.parse(
    (api.match(/export const TOKEN_SCOPES = (\[[^\]]*\])/)?.[1] ?? '[]').replace(/'/g, '"'));
  check('TOKEN_SCOPES is readable from the source', scopes.length > 0, JSON.stringify(scopes));
  for (const sc of scopes) {
    check(`README names the \`${sc}\` scope`, new RegExp(`\`${sc}\``).test(readme));
  }
  check('CLAUDE.md lists exactly the scopes that exist',
    claude.includes(`TOKEN_SCOPES\` (\`${scopes.join(',')}\`)`),
    `expected TOKEN_SCOPES (${scopes.join(',')})`);

  const toolCount = (mcp.match(/server\.tool\(/g) ?? []).length;
  const claimed = Number(readme.match(/(\d+) tools/)?.[1] ?? 0);
  check('the README\'s tool count matches the server', claimed === toolCount,
    `README says ${claimed}, mcp.js registers ${toolCount}`);

  // The commit author kept its namespace prefix in v0.33, deliberately — a
  // stripped byline let a token named after a colleague sign as that person.
  // The README stated the old format for three versions.
  // The documented dev workflow, guarded at the source. Vite expands a STRING
  // proxy target to `{ target, changeOrigin: true }`, and changeOrigin rewrites
  // the Host header — so the server saw Origin `localhost:5173` against Host
  // `localhost:3000` and auth.js's cross-origin check refused every
  // state-changing request. Measured on the recipe docs/development.md gives:
  // GET /api/auth/me 200, POST /api/projects 403, with the app loading and
  // reading fine so the failure looked like a bug in whatever you were saving.
  // It shipped that way for four commits because every e2e suite talks to the
  // server directly and none goes through the dev proxy.
  const vite = readFileSync(new URL('./web/vite.config.js', import.meta.url), 'utf8');
  for (const route of ['/api', '/mcp']) {
    check(`the dev proxy preserves Host for ${route}`,
      new RegExp(`'${route}': \\{ target:`).test(vite),
      `a string target implies changeOrigin: true, which breaks every write through the dev server`);
  }

  check('the README does not still promise a stripped git commit author',
    !/pushes as `<name> via TexFleet`/.test(readme),
    'the principal keeps its user:/agent: prefix on the commit');
});

await group('#SY1  a whole project can be reconciled against a local copy', async () => {
  // For a project deliberately kept OFF a git remote — the local clone owns
  // GitHub, TexFleet is just another place to edit — an agent needs to work out
  // what differs without reading every file. `project_manifest` is that: one
  // call, a sha256 per file, so the diff is computed on the client and only
  // what actually changed moves.
  const { createHash } = await import('node:crypto');
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'SY manifest' } });
  const bib = '@book{x, title={T}}';
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('hello') } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'refs.bib', content: bib } });
  const t = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'sync-bot', scopes: 'read,write' } });
  const m = mcpClient(t.token);

  const man = await m.callJson('project_manifest');
  check('the manifest lists every file in one call', man.count === man.files.length && man.count >= 2, JSON.stringify(man).slice(0, 120));
  const row = man.files.find((f) => f.path === 'refs.bib');
  // The property the whole design rests on: a client can compute the same hash
  // from its own bytes, so "differs" is decidable without transferring anything.
  check('the sha256 is of the raw bytes, so a local client computes the same one',
    row?.sha256 === createHash('sha256').update(bib).digest('hex'), row?.sha256);
  check('and it reports size and whether the file is text', typeof row.bytes === 'number' && row.text === true);

  await m.callJson('write_file', { path: 'refs.bib', content: '@book{x, title={Changed}}' });
  const after = await m.callJson('project_manifest');
  const moved = after.files.filter((f) => man.files.find((o) => o.path === f.path)?.sha256 !== f.sha256).map((f) => f.path);
  check('one edit moves exactly one hash', JSON.stringify(moved) === '["refs.bib"]', JSON.stringify(moved));

  // Build products are not in it, deliberately: syncing a compiled PDF down
  // into a working copy would be wrong, and proposing to delete it here would
  // be pointless. This needs a .pdf sitting BESIDE its .tex, which is what an
  // Overleaf import carries — a compile alone cannot produce it, since
  // `-outdir=.texfleet` puts products in a reserved directory that both file
  // views skip. A first version of this check compiled instead, so `listFiles`
  // and `projectFiles` were identical and it proved nothing; mutation testing
  // caught that by swapping one for the other and surviving.
  await owner.call(`/api/projects/${p.id}/file`, {
    method: 'PUT',
    body: { path: 'main.pdf', content: Buffer.from('%PDF-1.4 pretend').toString('base64'), encoding: 'base64' },
  });
  const withPdf = await m.callJson('project_manifest');
  check('a .pdf beside its .tex is treated as a build product and left out',
    !withPdf.files.some((f) => f.path === 'main.pdf'),
    JSON.stringify(withPdf.files.map((f) => f.path)));
  check('...while an unrelated binary IS listed, so a sync can carry figures',
    await (async () => {
      await owner.call(`/api/projects/${p.id}/file`, {
        method: 'PUT',
        body: { path: 'figure.png', content: Buffer.from('\x89PNG pretend').toString('base64'), encoding: 'base64' },
      });
      const f = (await m.callJson('project_manifest')).files.find((x) => x.path === 'figure.png');
      return !!f && f.text === false && typeof f.sha256 === 'string';
    })());
});

await group('#SY2  deleting is the half that makes a sync converge, and it is guarded', async () => {
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'SY delete' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'gone.tex', content: 'x' } });
  const rw = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rw-bot', scopes: 'read,write' } });
  const ro = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'ro-bot', scopes: 'read' } });

  check('a read-only token is offered the manifest', (await mcpClient(ro.token).listTools()).includes('project_manifest'));
  check('...but not delete_file', !(await mcpClient(ro.token).listTools()).includes('delete_file'),
    'deletion is a write, and scope gating is the only thing that says so');

  const del = await mcpClient(rw.token).callJson('delete_file', { path: 'gone.tex' });
  check('a write token deletes', del.ok === true, JSON.stringify(del));
  check('the file is gone', !(await owner.api(`/api/projects/${p.id}/files`)).some((f) => (f.path ?? f) === 'gone.tex'));
  // Revertible, like every other destructive path here.
  check('a pre-delete snapshot was taken first',
    (await owner.api(`/api/projects/${p.id}/snapshots`)).some((s) => s.label === 'pre-delete'));
  check('and it is attributed in the audit log',
    (await owner.api(`/api/projects/${p.id}/audit?limit=20`)).some((r) => r.action === 'delete_file' && r.principal === 'agent:rw-bot'));

  // A proposal carries neither a binary nor a deletion, so routing one would
  // drop it on the floor while reporting success. Refuse instead.
  const q = await owner.api('/api/projects', { method: 'POST', body: { name: 'SY proposed' } });
  await owner.call(`/api/projects/${q.id}`, { method: 'PATCH', body: { proposals_default: true } });
  await owner.call(`/api/projects/${q.id}/file`, { method: 'PUT', body: { path: 'safe.tex', content: 'x' } });
  const pb = await owner.api(`/api/projects/${q.id}/tokens`, { method: 'POST', body: { name: 'pb-bot', scopes: 'read,write' } });
  const refused = await mcpClient(pb.token).callJson('delete_file', { path: 'safe.tex' });
  check('proposals-by-default refuses a delete rather than silently routing it',
    /cannot carry a deletion/.test(refused.error ?? ''), JSON.stringify(refused).slice(0, 120));
  check('...and the file survives',
    (await owner.api(`/api/projects/${q.id}/files`)).some((f) => (f.path ?? f) === 'safe.tex'));
});

// ================================================================
// The 2026-09 review follow-ups. Everything below pins a fix from that pass;
// each group names the behaviour that was measured BEFORE it, so a check that
// starts passing for the wrong reason is at least legible.
// ================================================================

await group('#RV1  the cross-origin gate does not wait for a session', async () => {
  // The gate was `req.user && !SAFE_METHODS.has(...) && !originAllowed(req)`, so
  // it skipped every request that had no session yet — which is exactly the
  // login, the registration and the reset. A page on another origin could POST
  // the attacker's credentials into the victim's browser and everything the
  // victim then imported landed in that account.
  const u = await newUser('rv1');
  const login = (headers) => raw('/api/auth/login',
    { method: 'POST', body: { email: u.email, password: 'texfleet-dev-1' }, headers });

  const evil = await login({ origin: 'http://evil.example' });
  check('a login carrying a foreign Origin is refused', evil.status === 403, String(evil.status));
  const body = await evil.json().catch(() => ({}));
  check('...naming the Origin it saw', /evil\.example/.test(body.error ?? ''), JSON.stringify(body).slice(0, 200));
  check('...and the Host it compared against, since a Host-rewriting proxy is the other explanation',
    (body.error ?? '').includes(new URL(BASE).host), JSON.stringify(body).slice(0, 200));
  check('...and it set no session cookie', !/tf_sess=/.test(evil.headers.get('set-cookie') ?? ''));

  const none = await login({});
  check('a client that sends no Origin still logs in — it has no ambient credential to abuse',
    none.status === 200, String(none.status));
  check('...and gets a session', /tf_sess=/.test(none.headers.get('set-cookie') ?? ''));
  const same = await login({ origin: BASE });
  check('the app\'s own origin is allowed', same.status === 200, String(same.status));

  // register sits under the same open /api/auth/ prefix and behind the same gate
  const reg = await raw('/api/auth/register', {
    method: 'POST',
    body: { email: `rv1b-${uniq}@example.com`, name: `rv1b-${uniq}`, password: 'texfleet-dev-1' },
    headers: { origin: 'http://evil.example' },
  });
  check('registration is refused cross-origin too', reg.status === 403, String(reg.status));

  // MCP is exempt BY NAME now, not as a side effect of req.user being null on a
  // bearer-authenticated route — so the gate reaching /mcp must not break it.
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rv1 ${uniq}` } });
  const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv1-bot', scopes: 'read' } });
  const r = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${t.token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', origin: 'http://evil.example',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  check('/mcp keeps working with a foreign Origin — it is not a browser', r.status !== 403, String(r.status));
});

await group('#RV2  a token lifetime is a number or a refusal, never a silent "never"', async () => {
  // Number(null), Number(''), Number(false) and Number([]) are all 0, and 0
  // means "never expires" ON PURPOSE — so a client that serialised an empty
  // form field minted an immortal credential on an instance whose default is 90
  // days, and the audit row recorded it as "(no expiry)".
  const u = await newUser('rv2');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rv2 ${uniq}` } });
  const list = () => u.api(`/api/projects/${p.id}/tokens`);
  const before = (await list()).length;
  let n = 0;
  for (const days of [null, '', false, [], {}, 'abc', -1]) {
    const r = await u.call(`/api/projects/${p.id}/tokens`,
      { method: 'POST', body: { name: `rv2-bad-${n++}`, scopes: 'read', days } });
    check(`days: ${JSON.stringify(days)} is refused at mint`, r.status === 400, `${r.status} ${JSON.stringify(r.json)}`);
  }
  check('...and none of them minted anything', (await list()).length === before, String((await list()).length));

  const good = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv2-str', scopes: 'read', days: '1' } });
  check('a numeric STRING is still accepted, since a JSON body may carry "1"', !!good.expires_at, JSON.stringify(good.expires_at));
  const frac = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv2-frac', scopes: 'read', days: 0.001 } });
  check('a fractional lifetime still works — it is what makes expiry testable', !!frac.expires_at, JSON.stringify(frac.expires_at));
  const never = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv2-never', scopes: 'read', days: 0 } });
  check('0 still means never, deliberately', never.expires_at === null, JSON.stringify(never.expires_at));

  // The same rule on rotate, which is the other caller of expiryStamp.
  const rows = await list();
  const tid = rows.find((x) => x.name === 'rv2-str')?.id;
  const rotBad = await u.call(`/api/tokens/${tid}/rotate`, { method: 'POST', body: { days: null } });
  check('rotate refuses the same values', rotBad.status === 400, `${rotBad.status} ${JSON.stringify(rotBad.json)}`);
  const rotGood = await u.call(`/api/tokens/${tid}/rotate`, { method: 'POST', body: { days: 0.001 } });
  check('...and accepts the good ones', rotGood.status === 200 && !!rotGood.json?.expires_at, JSON.stringify(rotGood.json).slice(0, 120));
});

await group('#RV3  PUT /file refuses a non-string body instead of emptying the file', async () => {
  // setTextContent's delete-then-insert leaves the Y.Text EMPTY for a number,
  // a boolean, an array or an object — measured against yjs 13.6.32 — so a
  // client bug silently truncated the manuscript and reported 200.
  const p = await mkProject(`RV3 ${uniq}`, { 'main.tex': DOC('keep me') });
  const original = (await owner.api(`/api/projects/${p.id}/file?path=main.tex`)).content;
  const auditBefore = (await owner.api(`/api/projects/${p.id}/audit?limit=100`)).length;
  for (const content of [0, true, ['a'], {}, null]) {
    const r = await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content } });
    check(`content: ${JSON.stringify(content)} is refused`, r.status === 400, `${r.status} ${JSON.stringify(r.json)}`);
  }
  // The check sits before the branch split, so the base64 branch answers too.
  const b64 = await owner.call(`/api/projects/${p.id}/file`,
    { method: 'PUT', body: { path: 'main.tex', encoding: 'base64', content: 0 } });
  check('the base64 branch is covered by the same check', b64.status === 400, `${b64.status} ${JSON.stringify(b64.json)}`);
  check('...and the file still holds its original text',
    (await owner.api(`/api/projects/${p.id}/file?path=main.tex`)).content === original);
  check('...and no write was recorded',
    (await owner.api(`/api/projects/${p.id}/audit?limit=100`)).length === auditBefore);

  const empty = await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'empty.tex', content: '' } });
  check('an empty string is still legal — an empty file is a real file', empty.status === 200, String(empty.status));
  check('...and reads back empty',
    (await owner.api(`/api/projects/${p.id}/file?path=empty.tex`)).content === '');
});

await group('#RV4  the proposal readers are gated on read-or-propose, and audited', async () => {
  // Neither tool wrote an audit row, while proposalDetail returns each hunk's
  // before/after lines with two lines of context — disclosure of manuscript
  // text against the rule the read block states. The gate itself is WIDENED
  // here (they sat under `propose` alone), so `read` is the assertion that
  // pins the change and the compile/git ones are the guard that it stayed shut.
  const u = await newUser('rv4');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rv4 ${uniq}` } });
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('before') } });
  const author = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv4-author', scopes: 'write,propose' } });
  const opened = await mcpClient(author.token).callJson('propose_edit',
    { path: 'main.tex', content: DOC('UNIQUE-RV4-MANUSCRIPT-STRING'), title: 'rv4' });
  check('setup: a proposal is open', !!opened.proposal_id, JSON.stringify(opened).slice(0, 160));

  for (const scope of ['compile', 'git']) {
    const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: `rv4-${scope}`, scopes: scope } });
    const c = mcpClient(t.token);
    const tools = await c.listTools();
    check(`a ${scope}-only token is not offered the proposal readers`,
      !tools.includes('list_proposals') && !tools.includes('get_proposal'), JSON.stringify(tools));
    const anyway = await c.callJson('get_proposal', { proposal_id: opened.proposal_id });
    check(`...and calling get_proposal anyway does not return the manuscript to a ${scope} token`,
      !JSON.stringify(anyway).includes('UNIQUE-RV4-MANUSCRIPT-STRING'), JSON.stringify(anyway).slice(0, 160));
  }

  for (const scope of ['read', 'propose']) {
    const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: `rv4-${scope}`, scopes: scope } });
    const c = mcpClient(t.token);
    const tools = await c.listTools();
    check(`a ${scope}-scoped token IS offered both readers`,
      tools.includes('list_proposals') && tools.includes('get_proposal'), JSON.stringify(tools));
    // WHICH proposal each may read is a different question from whether it is
    // offered the tool, and #8c is where that line is drawn: `read` grants the
    // manuscript anyway, so it reads the one another agent opened; `propose`
    // alone sees only what it authored, so it must author one first. This
    // check used to read another agent's proposal through a propose-only
    // token and call that "its reviewer's feedback" — the disclosure #8c
    // closes, asserted as if it were the feature.
    let target = opened.proposal_id;
    let needle = 'UNIQUE-RV4-MANUSCRIPT-STRING';
    if (scope === 'propose') {
      const own = await c.callJson('propose_edit',
        { path: 'main.tex', content: DOC('UNIQUE-RV4-OWN-STRING'), title: 'rv4-own' });
      check('setup: the propose-only token opened one of its own', !!own.proposal_id, JSON.stringify(own).slice(0, 160));
      target = own.proposal_id;
      needle = 'UNIQUE-RV4-OWN-STRING';
    }
    const detail = await c.callJson('get_proposal', { proposal_id: target });
    check(scope === 'read'
      ? '...and read reads the hunks of a proposal another agent opened'
      : '...and propose reads the hunks of its OWN change-set — the feedback loop the scope exists for',
      JSON.stringify(detail).includes(needle), JSON.stringify(detail).slice(0, 160));
  }

  // The half that was genuinely missing: a row per disclosure.
  const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv4-audit', scopes: 'read' } });
  const c = mcpClient(t.token);
  await c.callJson('list_proposals', {});
  await c.callJson('get_proposal', { proposal_id: opened.proposal_id });
  await c.callJson('list_comments', {});
  await c.callJson('locate_in_pdf', { file: 'main.tex', line: 1 });
  await c.callJson('get_pdf_info', {});
  const log = await u.api(`/api/projects/${p.id}/audit?limit=100`);
  for (const action of ['list_proposals', 'get_proposal', 'list_comments', 'locate_in_pdf', 'get_pdf_info']) {
    check(`${action} writes an audit row naming the agent`,
      log.some((r) => r.action === action && r.principal === 'agent:rv4-audit'),
      JSON.stringify(log.filter((r) => r.action === action)).slice(0, 160));
  }
  const missing = await c.callJson('get_proposal', { proposal_id: 'no-such-proposal' });
  void missing;
  check('...and an id that does not resolve is still an attempted read',
    (await u.api(`/api/projects/${p.id}/audit?limit=100`))
      .some((r) => r.action === 'get_proposal' && /not found/.test(r.detail ?? '')),
    'an attempt that returns nothing is still a disclosure attempt');
});

await group('#RV5  project_manifest flushes the CRDT before it hashes', async () => {
  // ydocs.js mirrors to disk on a 400 ms debounce, so a manifest taken straight
  // after a write returned the PREVIOUS content's sha — the one thing a
  // whole-project reconciliation must never do.
  const u = await newUser('rv5');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rv5 ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'clean.tex', content: 'never rewritten\n' } });
  const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv5-bot', scopes: 'read,write' } });
  const c = mcpClient(t.token);
  const { createHash } = await import('node:crypto');
  const body = `flushed at ${Date.now()}\n`;
  await c.callJson('write_file', { path: 'fresh.tex', content: body });
  const man = await c.callJson('project_manifest', {});   // no sleep: that is the point
  const entry = (man.files ?? man ?? []).find?.((f) => f.path === 'fresh.tex');
  check('a manifest taken with no delay hashes what was just written',
    entry?.sha256 === createHash('sha256').update(body).digest('hex'),
    JSON.stringify(entry) + ' inside the 400 ms debounce this used to be the previous content\'s hash');
  const clean = (man.files ?? man ?? []).find?.((f) => f.path === 'clean.tex');
  check('...and a file nothing touched still hashes to its own bytes',
    clean?.sha256 === createHash('sha256').update('never rewritten\n').digest('hex'), JSON.stringify(clean));
});

await group('#RV6  rotation moves created_by to the rotator', async () => {
  // created_by is not provenance — it is who the credential ANSWERS TO. Leaving
  // it on the original minter meant a rotated token was still 403'd against a
  // deactivated minter, and removing the minter deleted the rotator's working
  // token and reported it as the minter's.
  const a = await newUser('rv6a');
  const b = await newUser('rv6b');
  const p = await a.api('/api/projects', { method: 'POST', body: { name: `rv6 ${uniq}` } });
  await a.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: b.email } });
  const minted = await a.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rv6-bot', scopes: 'read' } });
  const row = () => a.api(`/api/projects/${p.id}/tokens`).then((rs) => rs.find((x) => x.name === 'rv6-bot'));
  check('the mint is attributed to A', (await row())?.minted_by === a.name, JSON.stringify((await row())?.minted_by));
  const tid = (await row()).id;

  const rot = await b.call(`/api/tokens/${tid}/rotate`, { method: 'POST', body: {} });
  check('B can rotate it', rot.status === 200, `${rot.status} ${JSON.stringify(rot.json)}`);
  check('...and the row now answers to B', (await row())?.minted_by === b.name, JSON.stringify((await row())?.minted_by));
  check('...with the same id, name and scopes', (await row())?.id === tid && rot.json?.name === 'rv6-bot' && rot.json?.scopes === 'read',
    JSON.stringify(rot.json).slice(0, 120));
  check('...and the new secret authenticates over MCP',
    (await mcpClient(rot.json.token).listTools()).includes('read_file'));

  // Deactivating the ORIGINAL minter must not suspend a credential that now
  // answers to B. mcp.js's authenticate() consults created_by, so before this
  // the AGENTS panel offered "rotate" on a suspended row, an active member
  // rotated it, and the new secret was still 403'd against the old minter.
  const members = await a.api(`/api/projects/${p.id}/members`);
  const aid = members.find((m) => m.email === a.email)?.id;
  const bid = members.find((m) => m.email === b.email)?.id;
  await a.call(`/api/projects/${p.id}/members/${bid}`, { method: 'PATCH', body: { role: 'owner' } });
  const users = await owner.api('/api/admin/users');
  const dis = await owner.call(`/api/admin/users/${users.find((x) => x.email === a.email)?.id}/disable`, { method: 'POST', body: {} });
  check('setup: the original minter is deactivated', dis.status === 200, `${dis.status} ${JSON.stringify(dis.json)}`);
  void aid;
  check('the rotated token still works, because it answers to the rotator now',
    (await mcpClient(rot.json.token).listTools()).includes('read_file'),
    'created_by left on the deactivated minter answers 403 "suspended"');
});

await group('#RV7  the last-owner and last-admin guards exclude the target', async () => {
  // countOwners/countAdmins filter on disabled=0, so a DEACTIVATED co-owner was
  // excluded by the filter AND not excluded as the target: the remaining active
  // owner was told "this is the only owner" about somebody else.
  const a = await newUser('rv7a');
  const b = await newUser('rv7b');
  const p = await a.api('/api/projects', { method: 'POST', body: { name: `rv7 ${uniq}` } });
  await a.api(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: b.email } });
  const members = await a.api(`/api/projects/${p.id}/members`);
  const bid = members.find((m) => m.email === b.email)?.id;
  const promote = await a.call(`/api/projects/${p.id}/members/${bid}`, { method: 'PATCH', body: { role: 'owner' } });
  check('setup: B is an owner too', promote.status === 200, `${promote.status} ${JSON.stringify(promote.json)}`);

  // owner (the instance admin) deactivates B
  const users = await owner.api('/api/admin/users');
  const brow = users.find((x) => x.email === b.email);
  const dis = await owner.call(`/api/admin/users/${brow?.id}/disable`, { method: 'POST', body: {} });
  check('setup: B is deactivated', dis.status === 200, `${dis.status} ${JSON.stringify(dis.json)}`);

  const demote = await a.call(`/api/projects/${p.id}/members/${bid}`, { method: 'PATCH', body: { role: 'editor' } });
  check('an active owner can demote a DEACTIVATED co-owner', demote.status === 200,
    `${demote.status} ${JSON.stringify(demote.json)} — the guard counted the target twice and answered "this is the only owner"`);
  const remove = await a.call(`/api/projects/${p.id}/members/${bid}`, { method: 'DELETE' });
  check('...and can remove them', remove.status === 200, `${remove.status} ${JSON.stringify(remove.json)}`);

  // #ID6's invariant is untouched: an only-enabled owner still cannot walk out.
  const selfId = members.find((m) => m.email === a.email)?.id;
  const self = await a.call(`/api/projects/${p.id}/members/${selfId}`, { method: 'DELETE' });
  check('the last ACTIVE owner still cannot remove themselves', self.status === 400,
    `${self.status} ${JSON.stringify(self.json)}`);
});

await group('#RV8  the founding administrator is decided by one statement', async () => {
  // `before` is read ~100 ms of scrypt before the INSERT, so two registrations
  // landing together on a fresh database both saw zero and both were promoted.
  // Module-level, in the suite's own throwaway database: the server under test
  // already has a founding account, and this needs the race, not the route.
  const auth = await import('./server/src/auth.js');
  const { q } = await import('./server/src/db.js');
  check('the promotion is conditional in SQL, not in JS',
    /UPDATE users SET is_admin=1 WHERE id=\? AND NOT EXISTS \(SELECT 1 FROM users u2 WHERE u2\.is_admin=1\)/
      .test(readFileSync(new URL('./server/src/auth.js', import.meta.url), 'utf8')),
    'decided inside one statement, or neither backend serializes it');
  const admins = await auth.countAdmins();
  if (admins !== 0) { skip('#RV8 the race itself', `the suite database already holds ${admins} admin(s), so NOT EXISTS makes it vacuous`); return; }
  // existingUsers: 0 on both calls IS the race — it is what both callers read.
  const [x, y] = await Promise.all([
    auth.createUser(`rv8a-${uniq}@example.com`, `rv8a-${uniq}`, 'texfleet-dev-1', 0),
    auth.createUser(`rv8b-${uniq}@example.com`, `rv8b-${uniq}`, 'texfleet-dev-1', 0),
  ]);
  const rows = await q.all('SELECT id, is_admin FROM users WHERE id=? OR id=?', x.id, y.id);
  const promoted = rows.filter((r) => Number(r.is_admin) === 1).length;
  check('two concurrent first registrations promote exactly one account',
    promoted === 1, `${promoted} of 2 were promoted — both, before the NOT EXISTS`);
  check('...and countAdmins agrees', (await auth.countAdmins()) === 1, String(await auth.countAdmins()));
});

await group('#RV9  a project name follows one rule at both routes', async () => {
  // POST /api/projects took req.body?.name || 'Untitled' with no validation at
  // all, so PATCH's three refusals did not apply to creation, and a non-string
  // name reached .trim() and 500'd.
  const u = await newUser('rv9');
  const bad = [
    ['an empty name', '   ', /cannot be empty/i],
    ['an over-long name', 'x'.repeat(121), /at most 120/i],
    ['a name carrying a newline', 'two\nlines', /control characters/i],
  ];
  const before = (await u.api('/api/projects')).length;
  for (const [what, name, why] of bad) {
    const r = await u.call('/api/projects', { method: 'POST', body: { name } });
    check(`${what} is refused at CREATE too`, r.status === 400 && why.test(r.json?.error ?? ''),
      `${r.status} ${JSON.stringify(r.json)}`);
  }
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `rv9 ${uniq}` } });
  for (const name of [{}, [], true, null, 0]) {
    const c = await u.call('/api/projects', { method: 'POST', body: { name } });
    check(`a ${JSON.stringify(name)} name is 400 at CREATE, not 500`, c.status === 400, `${c.status} ${JSON.stringify(c.json)}`);
    const t = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { name } });
    check(`...and 400 at PATCH`, t.status === 400, `${t.status} ${JSON.stringify(t.json)}`);
  }
  check('none of the refusals created anything', (await u.api('/api/projects')).length === before + 1,
    String((await u.api('/api/projects')).length));
  const padded = await u.api('/api/projects', { method: 'POST', body: { name: '  Padded  ' } });
  check('a created name is trimmed, exactly as PATCH trims it', padded.name === 'Padded', JSON.stringify(padded.name));
  const noName = await u.api('/api/projects', { method: 'POST', body: {} });
  check('an ABSENT name still defaults to Untitled', noName.name === 'Untitled', JSON.stringify(noName.name));
  const noBody = await u.call(`/api/projects/${p.id}/tokens`, { method: 'POST' });
  check('minting with no body at all is 400, not 500', noBody.status === 400, `${noBody.status} ${JSON.stringify(noBody.json)}`);
});

await group('#RV10  redactSecrets knows TexFleet\'s own secrets, and not research filenames', async () => {
  const { redactSecrets } = await import('./server/src/redact.js');
  const { randomBytes: rb } = await import('node:crypto');
  const value = (prefix) => prefix + rb(24).toString('base64url');   // exactly 32 chars, always
  for (const prefix of ['tfk_', 'tfr_', 'sess_']) {
    const v = value(prefix);
    check(`a real ${prefix} value is redacted`, redactSecrets(v) === `${prefix}…`, redactSecrets(v));
    check(`...inside prose too`, !redactSecrets(`git failed: remote said ${v} is bad`).includes(v));
    check(`...and inside a cookie header`, !redactSecrets(`Cookie: tf_sess=${v}; other=1`).includes(v));
  }
  // The false-positive class the {24,} floor created: these are ordinary
  // research filenames, and they reach redactSecrets through compile logs.
  for (const s of [
    'sess_2024_baseline_regression_output.csv',
    'data/sess_01-eeg-baseline-condition-a.csv',
    'tfk_model_specification_robustness.tex',
    "Error: ! LaTeX Error: File `sess_2024_baseline_regression_output.csv' not found.",
    'tfr_notes.md', 'sess_a', 'tfk_',
  ]) {
    check(`an ordinary filename passes through untouched: ${s.slice(0, 44)}`, redactSecrets(s) === s, redactSecrets(s));
  }
});

await group('#RV11  the last_seen_at throttle is alive', async () => {
  // The SELECT did not fetch last_seen_at, so the staleness test was NaN and the
  // UPDATE fired on every request and every 60 s socket recheck — a serialized
  // write in front of everything, on a max:1 pg pool.
  const u = await newUser('rv11');
  await u.api('/api/auth/me');
  const seen = async () => (await u.api('/api/auth/sessions')).find((s) => s.current)?.last_seen_at;
  const first = await seen();
  check('a session records when it was last seen', typeof first === 'string' && first.length > 0, JSON.stringify(first));
  // datetime('now') has one-second resolution, so wait past it: without the
  // throttle the second read lands in a later second and moves.
  await new Promise((r) => setTimeout(r, 1400));
  await u.api('/api/auth/me');
  await u.api('/api/auth/me');
  const second = await seen();
  check('...and does not rewrite it on every request inside the throttle window',
    second === first, `${first} -> ${second} (TEXFLEET's throttle is 5 minutes)`);
});

await group('#RV12  the abandoned-compile sweep is bound, not interpolated', async () => {
  // The sweep used datetime('now', '-5 minutes'), and db.js's translate()
  // rewrites only the LITERAL datetime('now') — so on Postgres this was a
  // syntax error inside a swallowed try/catch, and rows sat 'running' for ever.
  const src = readFileSync(new URL('./server/src/index.js', import.meta.url), 'utf8');
  // The SQL only, not the comment above it — which quotes the broken spelling
  // by name and would satisfy (or defeat) a whole-file regex either way.
  const sweep = src.slice(src.indexOf("UPDATE compiles SET status='abandoned'"),
    src.indexOf("UPDATE compiles SET status='abandoned'") + 220);
  check('the cutoff is computed in JS and bound as a parameter',
    /started_at < \?/.test(sweep), 'date arithmetic in SQL is sqlite-only and CI\'s sqlite leg would pass it');
  check('...and no two-argument datetime() survives in that statement',
    !/datetime\('now',/.test(sweep), 'translate() rewrites only the literal datetime(\'now\')');
  check('...while the literal form translate() DOES rewrite is still used for finished_at',
    /finished_at=datetime\('now'\)/.test(sweep));
  if (process.env.TF_SERVER_PG !== '1') {
    skip('#RV12 against a live Postgres', 'TF_SERVER_PG is not 1: this leg is sqlite, where the old form also parsed');
  } else {
    // The whole finding is "it threw and nobody saw"; the server having booted
    // and served this suite is the observable half available from here.
    check('the server started and swept without dying on the pg leg', await alive());
  }
});

await group('#RV13  Postgres promotes a founding account that predates the column', async () => {
  const dbSrc = readFileSync(new URL('./server/src/db.js', import.meta.url), 'utf8');
  const pg = dbSrc.match(/const PG_SCHEMA = `([\s\S]*?)`;/)[1];
  const stmt = pg.split(';').map((s) => s.trim()).find((s) => /UPDATE users SET is_admin=1/.test(s));
  check('PG_SCHEMA promotes the oldest account when no admin exists', !!stmt, 'sqlite has this in the legacy-migration block; pg had nothing at all');
  check('...idempotently, so every boot is a no-op once there is an admin',
    /NOT EXISTS \(SELECT 1 FROM users u2 WHERE u2\.is_admin=1\)/.test(stmt ?? ''), (stmt ?? '').slice(0, 160));
  check('...choosing the OLDEST row deterministically',
    /ORDER BY created_at ASC, id ASC LIMIT 1/.test(stmt ?? ''), (stmt ?? '').slice(0, 160));
  // Not "stmt contains no ';'" — stmt IS an element of a split on ';', so that
  // can never be false. The real question is whether the statement survived the
  // split WHOLE, which its two closing parens answer.
  check('...and it survives PG_SCHEMA\'s split on ";" as a whole statement',
    /\)\s*$/.test(stmt ?? '') && ((stmt ?? '').match(/\(/g) ?? []).length === ((stmt ?? '').match(/\)/g) ?? []).length,
    (stmt ?? '').slice(-80));
  // Live half, on either leg: this suite registered the first account on a
  // fresh server, so it must be the instance administrator.
  const admins = await owner.api('/api/admin/users');
  check('the founding account of this instance is its administrator',
    Array.isArray(admins) && admins.filter((u) => u.is_admin).length >= 1, JSON.stringify(admins).slice(0, 160));
});

await group('#RV14  the import limiter is keyed on the address, and derived from the quota', async () => {
  // The keyGenerator read the raw tf_sess cookie, which runs at onRequest before
  // anything has authenticated it — so varying the cookie minted a fresh bucket
  // per request while every one of those requests still cost the SELECT on the
  // max:1 pg pool.
  const src = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const IMPORT_LIMIT'), src.indexOf('const IMPORT_LIMIT') + 220);
  check('IMPORT_LIMIT has no keyGenerator at all', !/keyGenerator/.test(block), block);
  check('...and its ceiling is derived from TEXFLEET_IMPORT_QUOTA, not hardcoded',
    /Number\(process\.env\.TEXFLEET_IMPORT_QUOTA \?\? 60\) \* 5/.test(block), block);
  // The comment has to keep the claim honest too: the old one described a
  // per-user NAT allowance, which is not what a per-address key is on the
  // documented topology (a TLS proxy in front, so req.ip is the proxy's).
  check('...and the comment says what an operator will actually hit',
    /instance-wide ceiling per import route/.test(src.slice(src.indexOf('// Imports unzip archives'), src.indexOf('const IMPORT_LIMIT'))),
    'the NAT sentence described a per-user allowance this key cannot give');
  // No behavioural half here, deliberately. Proving the key is the ADDRESS now
  // means driving the coarse limiter itself — 5 x TEXFLEET_IMPORT_QUOTA
  // unauthenticated requests per import route — while the assertion that the
  // per-principal budget is still the binding constraint (importQuota's 429,
  // with a numeric retry_after, rather than @fastify/rate-limit's shape) is
  // exactly what #M6 already exhausts a budget to establish, and it keeps
  // passing here at max = quota x 5.
});

await group('#RV15  rotation preserves NO-EXPIRY as a policy, not a timestamp', async () => {
  // POST /api/tokens/:tid/rotate used to compute expiresAt exactly as mint
  // does — `req.body?.days === undefined ? TOKEN_DAYS : req.body.days` — and
  // wrote it unconditionally. A token that never expires (a legacy row
  // predating expires_at, or one deliberately minted with days: 0) silently
  // became a 90-day credential the moment anyone pressed rotate — which is
  // exactly the button the docs tell you to press when a secret may have
  // leaked. The fix carries forward the POLICY (no expiry stays no expiry,
  // absent an explicit days), not the stored timestamp: preserving the
  // timestamp itself would leave an 89-day-old token rotating into one that
  // expires tomorrow, which breaks "rotate when a token is close to
  // expiring" — the workflow this whole feature exists for.
  const p = await mkProject('rv15-rotate-expiry');
  const list = () => owner.api(`/api/projects/${p.id}/tokens`);

  // Case 1 — the one that fails today: a token minted with days: 0 (no
  // expiry) rotated with an empty body must keep expires_at NULL.
  const never = await owner.api(`/api/projects/${p.id}/tokens`,
    { method: 'POST', body: { name: 'rv15-never', scopes: 'read', days: 0 } });
  check('setup: minted with days:0 has no expiry', never.expires_at === null, JSON.stringify(never.expires_at));
  const neverId = (await list()).find((t) => t.name === 'rv15-never').id;
  const neverRot = await owner.call(`/api/tokens/${neverId}/rotate`, { method: 'POST', body: {} });
  check('rotating a no-expiry token with an empty body keeps it NULL',
    neverRot.status === 200 && neverRot.json?.expires_at === null,
    JSON.stringify(neverRot.json));
  check('...and the stored row agrees, not just the one-time response',
    (await list()).find((t) => t.id === neverId)?.expires_at === null,
    JSON.stringify((await list()).find((t) => t.id === neverId)));

  // Case 2 — a token that DOES expire, rotated with an empty body, gets a
  // fresh TOKEN_DAYS stamp. Minted with a fractional lifetime so it is
  // ~43 seconds from expiring, which is what distinguishes "give it a fresh
  // full lifetime" from the wrong reading this task explicitly rules out —
  // "preserve the stored expires_at": that reading would leave this token
  // seconds from expiring, not push it back out to ~90 days.
  const soon = await owner.api(`/api/projects/${p.id}/tokens`,
    { method: 'POST', body: { name: 'rv15-soon', scopes: 'read', days: 0.0005 } });
  check('setup: minted with a short lifetime has a near expiry', !!soon.expires_at, JSON.stringify(soon.expires_at));
  const soonId = (await list()).find((t) => t.name === 'rv15-soon').id;
  const soonRot = await owner.call(`/api/tokens/${soonId}/rotate`, { method: 'POST', body: {} });
  check('rotating an expiring token with an empty body still gets an expiry',
    soonRot.status === 200 && !!soonRot.json?.expires_at, JSON.stringify(soonRot.json));
  const soonAheadMs = new Date(soonRot.json.expires_at.replace(' ', 'T') + 'Z').getTime() - Date.now();
  check('...a FRESH ~TOKEN_DAYS stamp, not the near-immediate value it had',
    soonAheadMs > 10 * 86400_000, `${soonAheadMs}ms ahead of now; the pre-rotate value was ${soon.expires_at}`);

  // Case 3 — an explicit days in the rotate request wins over the row's
  // current state either way, exactly as it does at mint.
  const explicitOnNever = await owner.call(`/api/tokens/${neverId}/rotate`, { method: 'POST', body: { days: 5 } });
  check('an explicit days on a currently-NULL row still wins',
    explicitOnNever.status === 200 && !!explicitOnNever.json?.expires_at,
    JSON.stringify(explicitOnNever.json));
  const explicitZeroOnExpiring = await owner.call(`/api/tokens/${soonId}/rotate`, { method: 'POST', body: { days: 0 } });
  check('...and days: 0 turns an expiring token into a permanent one',
    explicitZeroOnExpiring.status === 200 && explicitZeroOnExpiring.json?.expires_at === null,
    JSON.stringify(explicitZeroOnExpiring.json));

  // Case 4 — the rest of rotation (same row/name/scopes, created_by moves to
  // the rotator) is already pinned by #RV6 and deliberately not duplicated
  // here; this group only has to not break it.
});

await group('#DS3  the ceiling weighs the WHOLE document, not just getText(\'content\')', async () => {
  // The update weight sums every struct in the update, but `current` was
  // text.length — the manuscript alone. So an insert into any OTHER shared type
  // weighed its full length while `current` never moved: unbounded growth
  // through the guard that exists to stop it, broadcast to every peer and
  // persisted to the ydoc/ sidecar, repeatable for ever.
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('./server/package.json', import.meta.url));
  const Y = req('yjs');
  const { updateWeight } = await import('./server/src/syncws.js');
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'abc');
  const b = Y.encodeStateVector(doc);
  doc.getText('junk').insert(0, 'x'.repeat(1000));
  check('an update into a second shared type still weighs its 1000 characters (plus the split allowance)',
    updateWeight(Y.encodeStateAsUpdate(doc, b)) === 1002,
    'which is exactly why projecting it against the content text\'s length was the bug');

  const src = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  check('docWeight walks the struct store rather than one type',
    /for \(const structs of doc\.store\.clients\.values\(\)\)/.test(src));
  check('...and the old spelling is gone', !/const current = text\.length;/.test(src));

  // ContentDeleted, the second defect in the same function: an offline replica
  // that pasted and then undid carries the insert as ContentDeleted, whose
  // getLength() still reports the characters it once held. It weighs ONE
  // deleted run (plus the split allowance), not its 500 characters — and not
  // zero either, which is what let tombstones in for free (#OSY5).
  const d2 = new Y.Doc();
  const t2 = d2.getText('content');
  t2.insert(0, 'seed');
  const b2 = Y.encodeStateVector(d2);
  t2.insert(t2.length, 'z'.repeat(500));
  t2.delete(t2.length - 500, 500);
  check('an insert-then-delete in one update weighs one run, not its characters',
    updateWeight(Y.encodeStateAsUpdate(d2, b2)) === 3,
    'crediting it refused a reconnecting editor 4400 for content it had already deleted');

  // The socket half. #DS1 pushes into getText('content'); this pushes into a
  // second type, which is the path that used to be unbounded.
  const syncProtocol = req('y-protocols/sync');
  const encoding = req('lib0/encoding');
  const { WebSocket } = req('ws');
  const p = await owner.api('/api/projects', { method: 'POST', body: { name: 'DS3 other type' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'a.tex', content: 'seed' } });
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/sync/${p.id}/a.tex`;
  const { ws, closed } = await new Promise((res, rej) => {
    const s = new WebSocket(wsUrl, { headers: { cookie: owner.cookie } });
    s.binaryType = 'arraybuffer';
    const c = new Promise((r) => s.on('close', (code, reason) => r({ code, reason: String(reason) })));
    s.on('open', () => res({ ws: s, closed: c }));
    s.on('error', rej);
  });
  const other = new Y.Doc();
  await new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < 6; i++) {
    const before = Y.encodeStateVector(other);
    other.getText('junk').insert(0, 'y'.repeat(1_000_000));
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(other, before));
    ws.send(encoding.toUint8Array(enc));
  }
  const ended = await Promise.race([closed, new Promise((r) => setTimeout(() => r(null), 15000))]);
  // 1003, not 4400: a second shared type is now refused at its first struct
  // (unsupportedContent, #OSY1) before the size guard is asked. The property
  // pinned here is unchanged — the growth is refused, the socket does not stay
  // open taking it.
  check('growth through a shared type nobody edits is refused too',
    ended?.code === 1003, JSON.stringify(ended) + ' — the connection stayed open, which is the unbounded case');
  try { ws.close(); } catch { /* already closed */ }
});

await group('#DS4  the guard is O(1) on the message path', async () => {
  // The whole-document walk is O(structs) on the ONE event loop that serves
  // every editor, compile and MCP call — 15.7 ms at 250k structs and 322.6 ms
  // at 4M, per inbound sync frame, and a client picks its own clientID so
  // nothing merges. So it must NOT run per message.
  const src = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  const cheap = src.indexOf('let projected = current + inserted;');
  const walk = src.indexOf('current = st.weight = docWeight(doc);');
  check('the cheap projection is decided before the exact walk is even reached',
    cheap > 0 && walk > cheap, `cheap at ${cheap}, walk at ${walk}`);
  check('...and the walk is only paid for when the cheap figure says it would breach',
    /if \(projected <= DOC_MAX_CHARS\) return null;[\s\S]{0,600}if \(!st\.exact\) \{\s*current = st\.weight = docWeight\(doc\);/.test(src));
  // Charged from the document's own transactions, so a write_file or a git pull
  // counts as a keystroke does — without it the estimate never grows and the
  // ceiling stops binding.
  check('the estimate is charged by every transaction on the document',
    /doc\.on\('afterTransaction'/.test(src) && /st\.weight \+= added;/.test(src));
  check('...and never refunded: a deletion leaves deleted runs the refund would not charge',
    !/st\.weight -=/.test(src) && !/st\.other/.test(src));
});

await group('#S15  restoring the oldest surviving snapshot keeps its figures', async () => {
  // Both halves of the target used to be read AFTER the pre-restore snapshot,
  // and at TEXFLEET_SNAPSHOT_KEEP that extra row pushed the OLDEST snapshot out
  // — exactly the row someone restoring an old figure asks for. snapshotBinaries
  // then returned null, `?? {}` gave nothing to restore, and the answer was
  // {ok:true, restored:<text files>} with an EMPTY skipped.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, readFileContent, blobsDir } = await import('./server/src/store.js');
  const { takeSnapshot, listSnapshots, pruneSnapshots, restoreSnapshot } = await import('./server/src/history.js');
  const { setTextContent, dropProjectDocs } = await import('./server/src/ydocs.js');
  const pid = `s15-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'S15', 'main.tex');
  ensureProjectDirs(pid);
  const A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
  const B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09, 0x08, 0x07]);
  writeFileContent(pid, 'main.tex', Buffer.from('v1\n'));
  writeFileContent(pid, 'fig.png', A);
  const s1 = await takeSnapshot(pid, 'user:t', 'one');
  writeFileContent(pid, 'main.tex', Buffer.from('v2\n'));
  writeFileContent(pid, 'fig.png', B);
  dropProjectDocs(pid);
  await takeSnapshot(pid, 'user:t', 'two');
  // At the shipped default of 200 this bug is unreachable; the prune is what
  // makes the project sit exactly at its limit.
  await pruneSnapshots(pid, 2);

  const r = await restoreSnapshot(pid, s1.id, 'user:t', setTextContent);
  check('the restore reports both files and nothing skipped',
    r.ok === true && r.restored === 2 && !r.skipped, JSON.stringify(r));
  check('...and the figure is the one that was asked for',
    readFileContent(pid, 'fig.png').equals(A), readFileContent(pid, 'fig.png').toString('hex'));
  check('...the target\'s blob was not collected by the pre-restore prune',
    readdirSync(blobsDir(pid)).length >= 2, readdirSync(blobsDir(pid)).join(','));
  check('...and the row being restored was not evicted by it either',
    (await listSnapshots(pid)).some((x) => x.id === s1.id),
    'the pre-restore snapshot is a row the user did not ask for, so it must not cost anyone a slot');
});

await group('#S16  opening a non-UTF-8 file does not rewrite it', async () => {
  // getDoc decoded the bytes as UTF-8 and the debounced flush wrote that back,
  // so every undecodable byte became U+FFFD on disk — after which the file can
  // never again equal the remote's and conflicts on every git pull for ever.
  const { ensureProjectDirs, writeFileContent, readFileContent } = await import('./server/src/store.js');
  const { getDoc, flushProject, flushAllDocs, setTextContent, dropDoc } = await import('./server/src/ydocs.js');
  const pid = `s16-${uniq}`;
  ensureProjectDirs(pid);
  const latin1 = Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a]);   // "Müller\n" in latin-1
  writeFileContent(pid, 'refs.bib', latin1);
  writeFileContent(pid, 'ok.tex', Buffer.from('café\n', 'utf8'));

  check('the entry is marked lossy', getDoc(pid, 'refs.bib').lossy === true);
  check('...and an ordinary UTF-8 file with an accent is NOT', getDoc(pid, 'ok.tex').lossy === false);
  flushProject(pid); flushAllDocs();
  check('a flush leaves the bytes exactly as they were',
    readFileContent(pid, 'refs.bib').equals(latin1),
    'opening a latin-1 file rewrote every undecodable byte as U+FFFD, and after that it conflicts on every git pull for ever');
  // Control: the flush is still doing its job for everything else, or this
  // group passes against a server that has stopped flushing at all.
  const e = getDoc(pid, 'ok.tex');
  e.doc.transact(() => { e.text.delete(0, e.text.length); e.text.insert(0, 'edited\n'); });
  flushAllDocs();
  check('...while an ordinary file\'s edit still reaches disk',
    readFileContent(pid, 'ok.tex').toString() === 'edited\n', readFileContent(pid, 'ok.tex').toString());

  // A marked file must stay REPLACEABLE, or an agent's write lands in the doc
  // and never on disk.
  setTextContent(pid, 'refs.bib', 'Mueller\n', 'user:test');
  flushAllDocs();
  check('replacing it with UTF-8 works, and clears the mark',
    readFileContent(pid, 'refs.bib').toString() === 'Mueller\n' && getDoc(pid, 'refs.bib').lossy === false,
    readFileContent(pid, 'refs.bib').toString());
  dropDoc(pid, 'refs.bib');

  const src = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  // Positional, and against the destructuring INSIDE the connection handler —
  // ensureBroadcast destructures the same names much earlier in the file.
  const lossyAt = src.indexOf('if (entry.lossy)');
  check('and the sync room is refused BEFORE the doc is handed out',
    lossyAt > 0 && src.indexOf('const { doc, awareness } = entry;', lossyAt) > lossyAt,
    'an editor served for such a file broadcasts to peers and reaches disk never');
});

await group('#S17  concurrent snapshots do not collect each other\'s blobs', async () => {
  // pruneSnapshots builds its survivor set from snapshot_binaries; a concurrent
  // takeSnapshot has written its blob but not yet its rows, so nothing older
  // referencing that sha makes it an orphan by that survivor set's reckoning.
  // The mirror-backfill collision is the same window from the other side, and
  // it surfaces as a primary-key violation out of takeSnapshot — which fails
  // the compile that asked for it.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { takeSnapshot, listSnapshots, pruneSnapshots, restoreSnapshot } = await import('./server/src/history.js');
  const { setTextContent, dropProjectDocs } = await import('./server/src/ydocs.js');
  check('takeSnapshot holds a per-project lock over its own prune',
    /withSnapshotLock\(projectId, async \(\) =>/.test(readFileSync(new URL('./server/src/history.js', import.meta.url), 'utf8')));
  const pid = `s17-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'S17', 'main.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'main.tex', Buffer.from('x\n'));
  let rejected = 0, missing = 0;
  // A single pass passes against the unlocked code most of the time.
  for (let i = 0; i < 12; i++) {
    writeFileContent(pid, 'fig.png', Buffer.from([0x00, 0xff, i]));   // distinct bytes per round
    dropProjectDocs(pid);
    const rs = await Promise.allSettled([
      takeSnapshot(pid, 'user:a', `A${i}`),
      takeSnapshot(pid, 'user:b', `B${i}`),
    ]);
    rejected += rs.filter((r) => r.status === 'rejected').length;
    await pruneSnapshots(pid, 2);
    const newest = (await listSnapshots(pid))[0];
    const back = await restoreSnapshot(pid, newest.id, 'user:t', setTextContent, { snapshotFirst: false });
    if (back?.skipped?.length) missing++;
  }
  check('neither of two overlapping snapshots ever rejects', rejected === 0,
    `${rejected} of 24 rejected — the mirror backfill INSERTs the row the other call is about to write`);
  check('...and the newest one always restores with nothing missing', missing === 0,
    `${missing} of 12 restores reported a blob the prune had already collected`);
});

await group('#S18  a snapshot carries bytes it cannot decode, and restores them exactly', async () => {
  // takeSnapshot ran everything listFiles calls text through getTextContent, so
  // a latin-1 .bib was stored as its U+FFFD rendering — and restoring it wrote
  // that over the file. A snapshot precedes every compile, so this was on the
  // ordinary path.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, readFileContent, blobsDir } = await import('./server/src/store.js');
  const { takeSnapshot, restoreSnapshot } = await import('./server/src/history.js');
  const { setTextContent, dropProjectDocs } = await import('./server/src/ydocs.js');
  const pid = `s18-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'S18', 'main.tex');
  ensureProjectDirs(pid);
  const original = Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a]);
  writeFileContent(pid, 'main.tex', Buffer.from('hello\n'));
  writeFileContent(pid, 'refs.bib', original);
  const s = await takeSnapshot(pid, 'user:t', 'one');
  const row = await q.get('SELECT content_json, binary_json FROM snapshots WHERE id=?', s.id);
  check('the undecodable file is stored as a blob, not as text',
    !Object.keys(JSON.parse(row.content_json)).includes('refs.bib')
    && Object.keys(JSON.parse(row.binary_json ?? '{}')).includes('refs.bib'),
    `${row.content_json.slice(0, 80)} | ${(row.binary_json ?? '').slice(0, 80)}`);
  check('...and no U+FFFD was written into the snapshot',
    !row.content_json.includes('�'),
    'a snapshot stored the U+FFFD rendering, and restoring it writes that over the file');
  check('control: the ordinary UTF-8 file is still in the text half',
    Object.keys(JSON.parse(row.content_json)).includes('main.tex'),
    'or this passes against a build that has routed everything to blobs');

  writeFileContent(pid, 'refs.bib', Buffer.from([0x4b, 0xe9, 0x0a]));   // different latin-1 bytes
  dropProjectDocs(pid);
  const r = await restoreSnapshot(pid, s.id, 'user:t', setTextContent);
  check('the restore brings the bytes back exactly, not "restored"',
    readFileContent(pid, 'refs.bib').equals(original), readFileContent(pid, 'refs.bib').toString('hex'));
  check('...and the text half came back through the text path', r.restored === 2, JSON.stringify(r));

  // A database restored without its data dir has every row and no blobs, and
  // must not report success. snapshotFirst:false, or the pre-restore snapshot
  // re-stores the very blob this is about to look for.
  rmSync(blobsDir(pid), { recursive: true, force: true });
  dropProjectDocs(pid);
  const r2 = await restoreSnapshot(pid, s.id, 'user:t', setTextContent, { snapshotFirst: false });
  check('a missing blob is reported as skipped rather than counted as success',
    (r2.skipped ?? []).includes('refs.bib'), JSON.stringify(r2));
});

// Bytes that are not valid UTF-8 cannot be PUT: for a TEXT path the file route
// decodes base64 to a UTF-8 STRING (api.js) and would mangle them before they
// ever landed, which is the whole reason getTextContentChecked exists. An
// import writes the raw buffer, so that is how such a file actually arrives —
// the other way being a git pull, which #GB5 already covers.
const AdmZip = (await import('./server/node_modules/adm-zip/adm-zip.js')).default;
const LATIN1_BIB = Buffer.from('author = {M\xfcller}\n', 'latin1');
async function projectWithLossyFile(user, label) {
  const zip = new AdmZip();
  zip.addFile('main.tex', Buffer.from(DOC('ok')));
  zip.addFile('refs.bib', LATIN1_BIB);
  const fd = new FormData();
  fd.append('name', `${label} ${uniq}`);
  fd.append('file', new Blob([zip.toBuffer()]), `${label}.zip`);
  const r = await fetch(`${BASE}/api/import/zip`, { method: 'POST', headers: { cookie: user.cookie }, body: fd });
  return await r.json();
}

await group('#EN1  the encoding refusal has its own close code and one wording', async () => {
  // One code for both refusals made the editor give SIZE advice — "replace the
  // file with a shorter version" — for a latin-1 .bib, where shortening changes
  // nothing at all.
  const { createRequire } = await import('node:module');
  const { WebSocket } = createRequire(new URL('./server/package.json', import.meta.url))('ws');
  const u = await newUser('en1');
  const p = await projectWithLossyFile(u, 'EN1');
  check('setup: the imported project holds the undecodable file',
    (await u.api(`/api/projects/${p.id}/files`)).some((f) => (f.path ?? f) === 'refs.bib'),
    JSON.stringify(p).slice(0, 160));
  const ended = await new Promise((res) => {
    const s = new WebSocket(`${BASE.replace(/^http/, 'ws')}/sync/${p.id}/refs.bib`, { headers: { cookie: u.cookie } });
    s.on('close', (code, reason) => res({ code, reason: String(reason) }));
    s.on('error', () => { /* the close carries the answer */ });
    setTimeout(() => res(null), 10000);
  });
  check('a file that is not valid UTF-8 is refused its sync room', ended?.code === 4415, JSON.stringify(ended));
  check('...with a code distinct from the size ceiling, so the editor does not advise shortening it',
    ended?.code !== 4400, JSON.stringify(ended));
  const { NOT_UTF8 } = await import('./server/src/store.js');
  check('...and the reason is the one shared sentence', ended?.reason === NOT_UTF8, JSON.stringify(ended?.reason));

  const store = readFileSync(new URL('./server/src/store.js', import.meta.url), 'utf8');
  const syncws = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('./server/src/assistant/tools.js', import.meta.url), 'utf8');
  const api = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  check('the wording has ONE definition', /export const NOT_UTF8 = /.test(store));
  check('syncws uses it, not a second string', /conn\.close\(4415, NOT_UTF8\)/.test(syncws));
  check('mcp read_file uses it', /error: NOT_UTF8, path/.test(mcp));
  check('the assistant read_file uses it', /error: NOT_UTF8, path: input\.path/.test(tools));
  check('GET /file annotates with it', /note: NOT_UTF8/.test(api));
  check('no second spelling of the sentence survives',
    !/not valid UTF-8, so it cannot be edited here/.test(syncws + mcp + tools + api));
  check('the 123-byte close-reason limit is ENFORCED at import, not asserted in prose',
    /Buffer\.byteLength\(NOT_UTF8, 'utf8'\) > 123/.test(store),
    'over 123 bytes ws throws RangeError, syncws closes 1011, and Editor.jsx reconnects into it for ever');
  check('...and the shipped sentence fits',
    Buffer.byteLength(NOT_UTF8, 'utf8') <= 123, String(Buffer.byteLength(NOT_UTF8, 'utf8')));
});

await group('#EN2  agents refuse the mangled text; the human surface annotates it', async () => {
  const u = await newUser('en2');
  const p = await projectWithLossyFile(u, 'EN2');
  const t = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'en2-bot', scopes: 'read' } });
  const c = mcpClient(t.token);

  const bad = await c.callJson('read_file', { path: 'refs.bib' });
  check('read_file refuses rather than handing back the U+FFFD decoding',
    /not valid UTF-8/.test(bad.error ?? ''), JSON.stringify(bad).slice(0, 200));
  check('...and the payload carries no replacement character at all',
    !JSON.stringify(bad).includes('�'),
    'an agent that read it would bake the replacement characters in on its next write_file');
  check('...and it says how to fix it', typeof bad.recovery === 'string' && bad.recovery.length > 0, JSON.stringify(bad.recovery));
  const good = await c.callJson('read_file', { path: 'main.tex' });
  check('control: an ordinary file still reads', /documentclass/.test(good.content ?? good.text ?? JSON.stringify(good)),
    'without this the check passes against a build that refuses everything');

  const hits = await c.callJson('search_project', { query: 'ller' });
  const arr = Array.isArray(hits) ? hits : (hits.hits ?? []);
  const bibHit = arr.find((h) => h.file === 'refs.bib');
  check('search still FINDS the lossy file — dropping it would hide it from the one tool that locates it', !!bibHit,
    JSON.stringify(arr).slice(0, 200));
  check('...and says the matched line is a rendering, not the file', bibHit?.lossy === true, JSON.stringify(bibHit));
  const texHits = await c.callJson('search_project', { query: 'documentclass' });
  const texArr = Array.isArray(texHits) ? texHits : (texHits.hits ?? []);
  // Non-empty first: `[].every(...)` is true, so without this the control
  // passes against a search that has stopped returning anything at all.
  check('...while an ordinary hit is found', texArr.length >= 1, JSON.stringify(texArr).slice(0, 160));
  check('...and carries no such flag',
    texArr.length >= 1 && texArr.every((h) => h.lossy === undefined), JSON.stringify(texArr).slice(0, 160));

  const view = await u.api(`/api/projects/${p.id}/file?path=refs.bib`);
  check('the human surface still serves the file, so it can be looked at somewhere',
    typeof view.content === 'string' && view.content.length > 0, JSON.stringify(view).slice(0, 160));
  check('...labelled lossy', view.lossy === true, JSON.stringify(view).slice(0, 160));
  check('...with the shared sentence as its note',
    view.note === (await import('./server/src/store.js')).NOT_UTF8, JSON.stringify(view.note));
  const okView = await u.api(`/api/projects/${p.id}/file?path=main.tex`);
  check('...and an ordinary file carries neither', okView.lossy === undefined && okView.note === undefined,
    JSON.stringify(okView).slice(0, 120));
});

await group('#EN3  a proposal-routed restore names what it could not carry', async () => {
  // binaries:false skipped READING the binary half, so a text file whose bytes
  // are not valid UTF-8 — now stored as a blob — vanished from the answer
  // entirely: {ok:true, restored:1} with the file neither restored nor skipped.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, readFileContent } = await import('./server/src/store.js');
  const { takeSnapshot, restoreSnapshot } = await import('./server/src/history.js');
  const { setTextContent, dropProjectDocs } = await import('./server/src/ydocs.js');
  const pid = `en3-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'EN3', 'main.tex');
  ensureProjectDirs(pid);
  const original = Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a]);
  writeFileContent(pid, 'main.tex', Buffer.from('hello\n'));
  writeFileContent(pid, 'refs.bib', original);
  const s = await takeSnapshot(pid, 'user:t', 'one');
  writeFileContent(pid, 'refs.bib', Buffer.from([0x4b, 0xe9, 0x0a]));
  dropProjectDocs(pid);
  const r = await restoreSnapshot(pid, s.id, 'user:t', setTextContent, { binaries: false });
  check('a proposal-routed restore names the file it could not carry',
    (r.skipped ?? []).includes('refs.bib'),
    `${JSON.stringify(r)} — measured before the fix: {ok:true,restored:1}, neither restored nor skipped`);
  check('...and still restores the text half', r.restored === 1, JSON.stringify(r));
  dropProjectDocs(pid);
  const r2 = await restoreSnapshot(pid, s.id, 'user:t', setTextContent);
  check('control: binaries:true is unchanged', r2.restored === 2 && !r2.skipped, JSON.stringify(r2));
  check('...and byte-exact', readFileContent(pid, 'refs.bib').equals(original));

  // The layer above it, live — this is the half a review caught, so it matters
  // more than the module-level one.
  const u = await newUser('en3');
  const proj = await projectWithLossyFile(u, 'EN3 live');
  const t = await u.api(`/api/projects/${proj.id}/tokens`, { method: 'POST', body: { name: 'en3-bot', scopes: 'read,write' } });
  const c = mcpClient(t.token);
  // An import sets proposals_default, so the restore below is routed already.
  const snap = await c.callJson('snapshot', { label: 'en3' });
  const out = await c.callJson('restore_snapshot', { snapshot_id: snap.id });
  check('the agent is told WHICH files the proposal could not carry',
    (out.skipped ?? []).includes('refs.bib'), JSON.stringify(out).slice(0, 300));
  check('...and the note names them rather than saying "binary assets"',
    /refs\.bib/.test(out.note ?? ''), (out.note ?? '').slice(0, 200));
});

await group('#EN4  every private close code the socket sends is terminal in the editor', async () => {
  // 4401 shipped un-handled for as long as it did because nobody was comparing
  // the two lists: y-websocket resets its backoff once a connection has been
  // ESTABLISHED, and this socket opens before it is closed, so an unhandled
  // private code is a ~100 ms reconnect loop with no banner.
  //
  // All three senders, not just syncws.js — ydocs.js sends 4404 and index.js is
  // where the sync server is wired up. Scanning one of them is how the next
  // code gets added without a client handler, which is the thing being pinned.
  const senders = ['./server/src/syncws.js', './server/src/ydocs.js', './server/src/index.js']
    .map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  const editorRaw = readFileSync(new URL('./web/src/Editor.jsx', import.meta.url), 'utf8');
  // Comments stripped before matching: `editor.includes('4401')` is satisfied by
  // a bare mention in a comment, and a check a comment can satisfy is the kind
  // this branch has been removing.
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const editor = strip(editorRaw);
  const codes = [...new Set([...senders.matchAll(/\.close\((4\d{3})/g)].map((m) => m[1]))];
  check('the socket sends at least the four private codes this pins', codes.length >= 4, codes.join(','));
  check('...and the editor handles every one of them, in code rather than in a comment',
    codes.every((c) => editor.includes(c)),
    `senders send ${codes.join(',')}; Editor.jsx handles ${codes.filter((c) => editor.includes(c)).join(',')}`);
  check('4401 is terminal rather than a reconnect loop',
    /4401/.test(editor) && /provider\.shouldConnect = false/.test(editor),
    'the socket opens before it is closed, so the backoff counter has already been reset');
  // The RENDERED banner, not the whole file: those two diagnostic strings appear
  // in Editor.jsx's own comments explaining why the banner must not echo them,
  // so a whole-file test fails on exactly the code that satisfies the property.
  const bannerAt = editorRaw.indexOf('className="sync-refusal"');
  const banner = strip(editorRaw.slice(bannerAt, editorRaw.indexOf('</div>', bannerAt)));
  check('...and the banner does not echo the server\'s diagnostic reason for it',
    bannerAt > 0 && !/unauthorized|authorization revoked/.test(banner),
    'those are log strings, and the server cannot tell a lost session from a lost membership anyway');
  check('...while it does say what the reader can do about it',
    /Reload the page|sign in again/i.test(banner), banner.slice(0, 200));
});

await group('#SC1  neither schema string can be cut in half by a comment', async () => {
  // A `;` anywhere in PG_SCHEMA — inside a `--` comment included — cuts a
  // statement in half and boots Postgres into a syntax error, with no effect at
  // all on the sqlite path, so it ships green locally. It has now happened
  // twice: once to the index comment block, and once on this branch to a
  // blob-GC comment that quoted two timings separated by a semicolon. The
  // guard at the top of this file caught it both times; it gets a group of its
  // own here so a failure names itself instead of arriving unlabelled, and so
  // the "does it still split into statements" half exists at all.
  const dbSrc = readFileSync(new URL('./server/src/db.js', import.meta.url), 'utf8');
  for (const [which, re] of [['PG_SCHEMA', /const PG_SCHEMA = `([\s\S]*?)`;/], ['SQLITE_SCHEMA', /const SQLITE_SCHEMA = `([\s\S]*?)`;/]]) {
    const s = dbSrc.match(re)[1];
    const bad = s.split('\n').filter((l) => l.trim().startsWith('--') && l.includes(';'));
    // Both, because the two schema strings carry the same comments on purpose
    // and a divergence there is how the pg one drifts back.
    check(`no semicolon hides in a ${which} comment`, bad.length === 0,
      bad.slice(0, 2).map((l) => l.trim().slice(0, 80)).join(' | '));
  }
  const pg = dbSrc.match(/const PG_SCHEMA = `([\s\S]*?)`;/)[1];
  const stmts = pg.split(';').map((s) => s.trim()).filter(Boolean);
  check('PG_SCHEMA still splits into whole statements', stmts.length > 30, String(stmts.length));
  const truncated = stmts.filter((s) => /^(CREATE|ALTER|UPDATE|INSERT)/i.test(s) && !/\)|=|EXISTS/i.test(s));
  check('...and none of them is a fragment', truncated.length === 0,
    truncated.slice(0, 2).map((s) => s.slice(0, 70)).join(' | '));
});

await group('#GB13  a pull does not resurrect a file the user deleted locally', async () => {
  // The pull's "the remote still has it and we do not" branch read a missing
  // path as "never seen" and re-added it, so deleting a coauthor's file in the
  // browser survived exactly until the next pull. git_pulled_at is the
  // precondition that tells the two apart.
  const f = await bridgeFixture('gb13', { 'main.tex': DOC('mine'), 'extra.tex': 'Delete me locally.\n' });
  try {
    const del = await f.u.call(`/api/projects/${f.p.id}/file?path=extra.tex`, { method: 'DELETE' });
    check('setup: the file is deleted locally', del.status === 200, `${del.status} ${JSON.stringify(del.json)}`);
    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull adds nothing back', (pull.added ?? 0) === 0, JSON.stringify(pull).slice(0, 220));
    check('...and the file is still gone',
      !(await f.u.api(`/api/projects/${f.p.id}/files`)).some((x) => (x.path ?? x) === 'extra.tex'));
    const st = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('...and nothing is left unreconciled for it',
      !JSON.stringify(st.unresolved ?? null).includes('extra.tex'), JSON.stringify(st.unresolved));
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'drop extra' } });
    check('...so the deletion can be pushed', push.ok === true && !push.overwrites, JSON.stringify(push).slice(0, 220));
    check('...and the remote no longer carries it',
      !execSync(`git -C ${f.bare} ls-tree -r --name-only main`).toString().includes('extra.tex'),
      execSync(`git -C ${f.bare} ls-tree -r --name-only main`).toString());
  } finally { f.cleanup(); }

  // The guard against over-fixing: a project that has NEVER pulled must still
  // receive what the remote holds. This is bridgeFixture's own first pull.
  const bare = mkdtempSync(join(tmpdir(), 'tf-gb13b-bare-'));
  const work = mkdtempSync(join(tmpdir(), 'tf-gb13b-work-'));
  try {
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git clone -q file://${bare} ${work} 2>/dev/null`);
    writeFileSync(join(work, 'colleague.tex'), 'From the remote.\n');
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${work} push -q origin main`);
    const p = await owner.api('/api/projects', { method: 'POST', body: { name: `gb13b ${uniq}`, demo: false } });
    await owner.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });
    const first = await owner.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    check('a project that has never pulled still receives the remote\'s files',
      (first.added ?? 0) >= 1, JSON.stringify(first).slice(0, 220));
  } finally { for (const d of [bare, work]) rmSync(d, { recursive: true, force: true }); }
});

await group('#GB14  a clone failure that is not "the remote is empty" says so', async () => {
  // Any non-auth clone failure was read as an empty remote, so ensureBridge
  // git init'd a fresh repository and the next push offered to overwrite
  // everything on a remote that was merely unreachable.
  const u = await newUser('gb14');
  const empty = mkdtempSync(join(tmpdir(), 'tf-gb14-empty-'));
  const notRepo = mkdtempSync(join(tmpdir(), 'tf-gb14-notrepo-'));
  const gutted = mkdtempSync(join(tmpdir(), 'tf-gb14-gutted-'));
  const gw = mkdtempSync(join(tmpdir(), 'tf-gb14-gw-'));
  try {
    execSync(`git init -q --bare -b main ${empty}`);
    execSync(`git init -q --bare -b main ${gutted}`);
    execSync(`git clone -q file://${gutted} ${gw} 2>/dev/null`);
    writeFileSync(join(gw, 'main.tex'), DOC('remote'));
    execSync(`git -C ${gw} add -A && git -C ${gw} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${gw} push -q origin main`);
    // Refs still list; the objects they name are gone, so the clone fails.
    // The objects DIRECTORY stays: without it git stops recognising the path as
    // a repository at all, which is the other case (gb14-notrepo) and not this
    // one — and `git show-ref` at the end of this group would fail too.
    for (const e of readdirSync(join(gutted, 'objects'))) {
      rmSync(join(gutted, 'objects', e), { recursive: true, force: true });
    }

    const mk = async (name, remote) => {
      const p = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}`, demo: false } });
      await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('ours') } });
      await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { git_remote: remote } });
      return p;
    };
    const a = await mk('gb14-empty', `file://${empty}`);
    const pa = await u.api(`/api/projects/${a.id}/git/push`, { method: 'POST', body: { message: 'first' } });
    check('a genuinely empty remote is still initialised and pushed to',
      pa.ok === true, JSON.stringify(pa).slice(0, 220));

    const b = await mk('gb14-notrepo', `file://${notRepo}`);
    const pb = await u.api(`/api/projects/${b.id}/git/push`, { method: 'POST', body: { message: 'first' } });
    check('a path that is not a repository is an error, not an empty remote',
      /clone failed/.test(pb.error ?? ''), JSON.stringify(pb).slice(0, 260));
    check('...and it says the ref listing failed too, which is what distinguishes the two',
      /listing the remote's refs failed/.test(pb.error ?? ''), JSON.stringify(pb).slice(0, 260));
    check('...and nothing was pushed', pb.pushed !== true, JSON.stringify(pb).slice(0, 160));

    const c = await mk('gb14-gutted', `file://${gutted}`);
    const pc = await u.api(`/api/projects/${c.id}/git/push`, { method: 'POST', body: { message: 'first' } });
    check('a remote whose refs list but whose clone fails is named as such',
      /not an empty repository/.test(pc.error ?? ''), JSON.stringify(pc).slice(0, 260));
    // ls-remote, not show-ref: show-ref exits non-zero when a ref names an
    // object that is gone, which is the state this fixture is in on purpose.
    // ls-remote is also the call the server itself makes to tell this case from
    // an empty remote, so it is the right question to ask.
    check('...and the remote was not re-initialised over',
      execSync(`git ls-remote file://${gutted}`).toString().includes('refs/heads/main'),
      execSync(`git ls-remote file://${gutted}`).toString());
    check('...and nothing was pushed to it', pc.pushed !== true, JSON.stringify(pc).slice(0, 160));
  } finally {
    for (const d of [empty, notRepo, gutted, gw]) rmSync(d, { recursive: true, force: true });
  }
});

await group('#S3b  a hunk anchor that fails to rematch is kept, not dropped', async () => {
  // Anchors that did not overlap anything in the recomputed diff were dropped,
  // so a reviewer's comment thread on a hunk that momentarily merged with its
  // neighbour lost its id for ever — and the thread with it.
  const u = await newUser('s3b');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `s3b ${uniq}` } });
  const BASE_TEXT = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n') + '\n';
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: BASE_TEXT } });
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 's3b-bot', scopes: 'write,propose' } });
  const c = mcpClient(tok.token);
  const edit = (a, b) => BASE_TEXT.split('\n').map((l, i) => (i === 2 ? a : i === 20 ? b : l)).join('\n');

  const first = await c.callJson('propose_edit', { path: 'main.tex', content: edit('EDIT A', 'EDIT B'), title: 's3b' });
  const d1 = await u.api(`/api/projects/${p.id}/proposals/${first.proposal_id}`);
  const ids1 = (d1.files?.[0]?.hunks ?? []).map((h) => h.id);
  check('setup: the first proposal has two well-separated hunks', ids1.length === 2, JSON.stringify(ids1));
  const secondHunk = (d1.files?.[0]?.hunks ?? [])[1];
  const thread = await c.callJson('comment_on_hunk',
    { proposal_id: first.proposal_id, hunk_id: secondHunk.id, body: 'a remark on the second hunk' });
  check('setup: a comment is anchored to the second hunk', !!(thread.thread_id ?? thread.id), JSON.stringify(thread).slice(0, 160));

  // A revision that merges the two edits into one hunk, then back again.
  await c.callJson('propose_edit', { path: 'main.tex', content: BASE_TEXT.replace(/line \d+\n/g, 'MERGED\n') });
  const dMerged = await u.api(`/api/projects/${p.id}/proposals/${first.proposal_id}`);
  check('the merged revision is well-formed', (dMerged.files?.[0]?.hunks ?? []).length >= 1,
    JSON.stringify((dMerged.files?.[0]?.hunks ?? []).map((h) => h.id)));
  await c.callJson('propose_edit', { path: 'main.tex', content: edit('EDIT A', 'EDIT B') });
  const d3 = await u.api(`/api/projects/${p.id}/proposals/${first.proposal_id}`);
  const ids3 = (d3.files?.[0]?.hunks ?? []).map((h) => h.id);
  check('coming back to the original shape restores the SAME hunk ids',
    ids3.length === ids1.length && ids1.every((i) => ids3.includes(i)),
    `${JSON.stringify(ids1)} -> ${JSON.stringify(ids3)} — a dropped anchor orphans the reviewer's thread for ever`);
  const back = (d3.files?.[0]?.hunks ?? []).find((h) => h.id === secondHunk.id);
  check('...and the reviewer\'s thread is still on its hunk',
    JSON.stringify(back?.comments ?? back?.thread ?? null).includes('a remark on the second hunk'),
    JSON.stringify(back).slice(0, 240));
});

await group('#S3c  a propose_edit racing a resolve never lands in a closed proposal', async () => {
  // The SELECT that finds the agent's open row does not hold the lock a resolve
  // takes, so the row could be closed between the two. Without status='open' in
  // the UPDATE the write landed in a CLOSED proposal and the agent was told it
  // was recorded — content nobody will ever review, and a diff that disagrees
  // with resolution_json.
  const props = readFileSync(new URL('./server/src/proposals.js', import.meta.url), 'utf8');
  check('the UPDATE carries the status guard',
    /WHERE id=\? AND status='open'"/.test(props), 'the SELECT above it cannot give this');
  check('...and the miss is DETECTED by re-reading, since q.run reports no row count',
    /const after = await q\.get\('SELECT status FROM proposals WHERE id=\?', row\.id\);/.test(props));
  check('...and the refusal says the edit was NOT saved',
    /so the edit was NOT saved/.test(props), 'a success-shaped answer is what made this silent');

  const u = await newUser('s3c');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `s3c ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('base') } });
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 's3c-bot', scopes: 'write,propose' } });
  const c = mcpClient(tok.token);
  const first = await c.callJson('propose_edit', { path: 'main.tex', content: DOC('FIRST'), title: 's3c' });
  const detail = await u.api(`/api/projects/${p.id}/proposals/${first.proposal_id}`);
  const decisions = Object.fromEntries((detail.files?.[0]?.hunks ?? []).map((h) => [h.id, 'accept']));
  // Fired together, not awaited in sequence: either ordering is acceptable,
  // but the row a SUCCESSFUL propose_edit names must always be open.
  const [resolved, proposed] = await Promise.all([
    u.api(`/api/projects/${p.id}/proposals/${first.proposal_id}/resolve`,
      { method: 'POST', body: { decisions, version: detail.version } }),
    c.callJson('propose_edit', { path: 'main.tex', content: DOC('SECOND') }),
  ]);
  const rows = await u.api(`/api/projects/${p.id}/proposals`);
  const named = proposed.proposal_id ? rows.find((r) => r.id === proposed.proposal_id) : null;
  check('a propose_edit that reports success names a proposal that is OPEN',
    !proposed.proposal_id || named?.status === 'open',
    `${JSON.stringify(proposed).slice(0, 200)} -> ${JSON.stringify(named)}`);
  // The two checks that used to sit here were true by construction and could
  // never have failed: proposeEdit returns only {error} or {proposal_id}, and
  // resolveProposal's `status` has a single assignment whose two values were
  // both in the accepted list. What is NOT true by construction is whether the
  // CONTENT the call reported as recorded is somewhere a reviewer will see it —
  // which is the actual failure this group exists for, content landing in a
  // closed row while the agent is told it was saved.
  const holds = async (pid) => JSON.stringify(
    (await u.api(`/api/projects/${p.id}/proposals/${pid}`))?.files ?? []).includes('SECOND');
  if (proposed.proposal_id) {
    check('...and the content it reported as recorded is IN the row it names',
      await holds(proposed.proposal_id), JSON.stringify(proposed).slice(0, 200));
  } else {
    // Refused: the content must be nowhere at all. A row still holding SECOND
    // here is precisely the silent write into a closed proposal.
    const anywhere = [];
    for (const r of rows) anywhere.push(await holds(r.id));
    check('...and a REFUSED propose_edit leaves its content in no proposal at all',
      !anywhere.some(Boolean),
      `${JSON.stringify(proposed).slice(0, 200)} -> ${JSON.stringify(rows.map((r) => r.status))}`);
  }
  // The resolve settled the row it named, whichever way the race went: a
  // proposal left 'open' after a resolve reported an outcome is the same class
  // of disagreement between the reply and the database.
  const firstRow = rows.find((r) => r.id === first.proposal_id);
  check('...and the resolve either settled its proposal or was refused, never reported both',
    resolved.error ? true : (!!resolved.status && firstRow?.status === resolved.status),
    `${JSON.stringify(resolved).slice(0, 160)} -> ${JSON.stringify(firstRow)}`);
});

await group('#S10b  "is this instance reachable" reads any value, and the startup line agrees', async () => {
  // PROXIED tested === '1', so TEXFLEET_TRUST_PROXY=2 (two proxies), a CIDR
  // list, or TEXFLEET_SECURE_COOKIES=true left the instance looking
  // loopback-only — and an unsandboxed LaTeX compile then DEGRADED on a
  // network-reachable server instead of being refused.
  const probe = (env) => spawnSync(process.execPath,
    ['--input-type=module', '-e', "import('./server/src/compile/sandbox.js').then(m=>console.log(m.sandboxLoopback()))"],
    { encoding: 'utf8', cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, ...env } }).stdout?.trim();
  for (const [env, want, why] of [
    [{}, 'true', 'nothing declared'],
    [{ TEXFLEET_TRUST_PROXY: '1' }, 'false', 'one proxy in front'],
    [{ TEXFLEET_TRUST_PROXY: '2' }, 'false', 'a HOP COUNT of two — the value that used to be ignored'],
    [{ TEXFLEET_TRUST_PROXY: '10.0.0.0/8' }, 'false', 'a CIDR list, which is the documented other spelling'],
    [{ TEXFLEET_TRUST_PROXY: '0' }, 'true', '0 means no proxy, and must stay loopback'],
    [{ TEXFLEET_SECURE_COOKIES: 'true' }, 'false', 'the other reachability marker, spelled as a word'],
  ]) {
    // The child inherits this process's TEXFLEET_* — clear the two under test.
    const clean = { TEXFLEET_TRUST_PROXY: '', TEXFLEET_SECURE_COOKIES: '', ...env };
    check(`sandboxLoopback() is ${want} for ${why}`, probe(clean) === want, `${probe(clean)} for ${JSON.stringify(env)}`);
  }
  // The rule the reading feeds, in-process, beside #S10's matrix.
  const { sandboxDecision } = await import('./server/src/compile/sandbox.js');
  check('a proxied instance with no bwrap refuses a LaTeX compile',
    sandboxDecision({ mode: 'auto', available: false, loopback: false, format: 'latex', host: '127.0.0.1' }) !== null);
  check('...while a genuinely loopback-only one still degrades',
    sandboxDecision({ mode: 'auto', available: false, loopback: true, format: 'latex', host: '127.0.0.1' }) === null);

  // And the startup line, which restated the rule as loopback(HOST) and so said
  // "loopback-only server" about an instance whose next compile is refused.
  const idx = readFileSync(new URL('./server/src/index.js', import.meta.url), 'utf8');
  const block = idx.slice(idx.indexOf('const { sandboxAvailable, sandboxDecision'));
  check('the startup line imports sandboxLoopback from the module that owns the rule',
    /sandboxLoopback/.test(block.slice(0, 200)), block.slice(0, 200));
  check('...and uses it rather than re-deriving from HOST',
    /const lb = sandboxLoopback\(\);/.test(block) && !/const lb = loopback\(/.test(block),
    block.slice(0, 400));
  check('...while the BIND warning still tests the bind address, which is a different question',
    /if \(!loopback\(HOST\)\)/.test(idx));
});

await group('#MD6b  front matter: comments, flow mappings, and no super-linear scan', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  // Two bypasses, both reproduced against pandoc 3.1.3 before they were closed:
  // a comment line between a key and its block list ended the scan, and a flow
  // MAPPING was not scanned at all.
  check('a comment between the key and its block list does not end the scan',
    frontMatterPathRefusal('---\nbibliography:\n# a note\n  - ../canary.bib\n---\n') !== null);
  check('a flow mapping is scanned',
    frontMatterPathRefusal('---\n{title: T, bibliography: ../canary.bib}\n---\n') !== null);
  // These matter as much: they are what catches a future tightening that starts
  // refusing ordinary documents.
  check('a comment inside a legitimate block list is still allowed',
    frontMatterPathRefusal('---\nbibliography:\n  # the main file\n  - refs.bib\n---\n') === null);
  check('a flow mapping with a local path is allowed',
    frontMatterPathRefusal('---\n{title: T, bibliography: refs.bib}\n---\n') === null);
  // The spellings pandoc actually reads, which the scan's bounding must never
  // stop seeing.
  check('a single-head multi-line flow sequence is still seen',
    frontMatterPathRefusal('---\nbibliography: [\n../x.bib\n]\n---\n') !== null);
  check('a folded block scalar is still seen',
    frontMatterPathRefusal('---\nbibliography: >\n  ../x.bib\n---\n') !== null);

  // Timing. Each of these was super-linear and reachable by any member through
  // a .md root plus a compile — on the event loop, 60x per 10 minutes. The
  // bounds are generous on purpose: the pre-fix figures are seconds to minutes,
  // so there is no room for flakiness.
  const timed = (label, input, budgetMs, was) => {
    const t0 = Date.now();
    frontMatterPathRefusal(input);
    const ms = Date.now() - t0;
    check(label, ms < budgetMs, `${ms} ms (budget ${budgetMs} ms; ${was})`);
  };
  timed('a 400 KB unterminated key/value line scans in well under a second',
    '---\n' + ' '.repeat(200000) + ':' + ' '.repeat(200000) + 'x\n---\n', 1000, 'over four minutes before the fix');
  timed('4000 unterminated flow-sequence heads do too',
    '---\n' + 'bibliography: [\n'.repeat(4000) + '---\n', 1000, '22.6 s before the fix');
  timed('...and the ]-terminated variant, which failed for a different reason',
    '---\n' + 'bibliography: [\n'.repeat(4000) + ']\n---\n', 1000, 'fixed by a different change');
  timed('1400 block-scalar heads do too',
    '---\n' + Array.from({ length: 1400 }, (_, k) => ' '.repeat(k + 1) + 'bibliography: >').join('\n') + '\n---\n',
    1000, '4.2 s before the fix');

  // The ceiling underneath all of the above: a bound can only ever bound the
  // instances it has FOUND, so a document is refused outright above 512 KB of
  // metadata rather than scanned. REFUSED, not skipped — skipping would be the
  // bypass a line-length cap was rejected over.
  const over = '---\n' + 'x: y\n'.repeat(140000) + '---\n\nBody.\n';
  const refusal = frontMatterPathRefusal(over);
  check('a document presenting more metadata than the scanner will read is refused',
    typeof refusal === 'string' && refusal.length > 0, String(refusal).slice(0, 120));
  check('...and the refusal names the ceiling it hit', /512|metadata/.test(String(refusal)), String(refusal).slice(0, 200));
  check('...while ordinary front matter of any plausible size is not',
    frontMatterPathRefusal('---\ntitle: T\nabstract: ' + 'word '.repeat(20000) + '\n---\n\nBody.\n') === null);
});

await group('#MD6c  a Markdown root whose metadata is over the ceiling does not compile', async () => {
  // The REST half of the ceiling above: a refusal that only exists as a string
  // returned by a pure function is not a refusal until the compile stops.
  const u = await newUser('md6c');
  const mk = async (name, body) => {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `${name} ${uniq}` } });
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'paper.md', content: body } });
    await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
    return p;
  };
  const ok = await mk('md6c-ok', '---\ntitle: Fine\ndate: 2026-01-01\nabstract: ' + 'word '.repeat(20000) + '\n---\n\nBody.\n');
  const okc = await u.api(`/api/projects/${ok.id}/compile`, { method: 'POST', body: {} });
  const why = markdownUnavailable(okc.status, JSON.stringify(okc.log ?? ''));
  if (why) { skip('#MD6c', why); return; }
  check('control: a large but ordinary manuscript still compiles',
    okc.status?.startsWith('success'), `${okc.status} ${JSON.stringify(okc.log?.entries?.slice(0, 2))}`);

  const big = await mk('md6c-over', '---\n' + 'x: y\n'.repeat(140000) + '---\n\nBody.\n');
  const c = await u.api(`/api/projects/${big.id}/compile`, { method: 'POST', body: {} });
  check('a document over the metadata ceiling fails the compile', c.status === 'failed', String(c.status));
  check('...producing no PDF', c.pdf === false, String(c.pdf));
  check('...and saying why, rather than skipping the check and building anyway',
    /metadata/i.test(JSON.stringify(c.log ?? '')), JSON.stringify(c.log?.entries?.[0]).slice(0, 240));
});

await group('#CP4  a compile that floods its own output is bounded, and the project still builds', async () => {
  // An unsandboxed run that was killed never settled at all: the per-project
  // `running` chain kept a promise that never resolved, so the project could
  // never compile again. The overflow kill is the same kill path as the
  // timeout's, so it is reachable on this server as it is booted.
  const u = await newUser('cp4');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `cp4 ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, {
    method: 'PUT',
    body: {
      path: 'main.tex',
      content: '\\documentclass{article}\\begin{document}\\newcount\\n\\loop\\advance\\n by 1 \\message{spinning \\the\\n}\\ifnum\\n>0\\repeat\\end{document}\n',
    },
  });
  const t0 = Date.now();
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('the compile RETURNS at all', typeof c.status === 'string', `${Date.now() - t0} ms, ${JSON.stringify(c).slice(0, 160)}`);
  check('...as a failure, not a PDF latexmk rewrote before being killed',
    c.status === 'failed' && c.pdf === false, `${c.status} pdf=${c.pdf}`);
  check('...saying it produced too much output',
    /produced more than/.test(JSON.stringify(c.log ?? '')), JSON.stringify(c.log?.entries?.[0]).slice(0, 200));

  // This second half is the actual regression: it is what fails if the project's
  // `running` chain is left holding a promise that never settles.
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('recovered') } });
  const again = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('and the SAME project compiles again afterwards', again.status?.startsWith('success'),
    `${again.status} ${JSON.stringify(again.log?.entries?.slice(0, 2))}`);
});

await group('#CP5  a compile row never outlives the request that started it', async () => {
  // A throw before the first UPDATE left the row 'running' for ever: the sweep
  // in index.js only runs at boot, and the per-project lock keys on the row.
  const src = readFileSync(new URL('./server/src/compile/compiler.js', import.meta.url), 'utf8');
  check('a throw before the first UPDATE still finishes the row',
    /'failed', 0, JSON\.stringify\(parsed\), id\);/.test(src)
    && /WHERE id=\? AND finished_at IS NULL/.test(src),
    'without it lastCompile reported "compiling..." until a restart swept the row');
  const u = await newUser('cp5');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `cp5 ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: '\\documentclass{article}\\begin{document}\\nosuchcommandxyz\\end{document}\n' } });
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a broken document fails rather than hanging', c.status === 'failed', `${c.status}`);
  const latest = await u.api(`/api/projects/${p.id}/compile/latest`);
  check('...and once the request has returned no row is still "running"',
    latest.status !== 'running' && latest.status !== 'queued', JSON.stringify(latest).slice(0, 200));
  check('...with a finish time recorded', !!latest.finished_at, JSON.stringify(latest).slice(0, 200));
});

await group('#CP6  per-compile PDFs are pruned rather than kept for ever', async () => {
  // A copy per compile, kept for ever: on a project compiled a few hundred
  // times that is the manuscript's PDF size times the number of builds, on the
  // one volume the database lives on.
  const src = readFileSync(new URL('./server/src/compile/compiler.js', import.meta.url), 'utf8');
  check('the retention is a knob, not a constant',
    /TEXFLEET_COMPILE_PDF_KEEP/.test(src), 'an operator must be able to raise it');
  check('...and pruning actually runs after a compile', /await prunePdfs\(project\.id\);/.test(src));
  const body = src.slice(src.indexOf('async function prunePdfs'), src.indexOf('const PANDOC_TIMEOUT_MS'));
  check('...skipping latest.pdf, which is the copy GET /pdf actually serves',
    /if \(f === 'latest\.pdf' \|\| !f\.endsWith\('\.pdf'\)\) continue;/.test(body), body.slice(0, 200));
  check('...and NULLing the pdf_path of every row whose file it deleted',
    /UPDATE compiles SET pdf_path=NULL WHERE id=\? AND project_id=\?/.test(body),
    'a row naming a deleted file is the compile lying about its own output');
  // No behavioural half: the default keeps 50 and TEXFLEET_COMPILE_PDF_KEEP is
  // not one of the knobs scripts/e2e-regressions.sh threads through, so driving
  // it would need 51 compiles against a 12-compile quota.
  skip('#CP6 the behavioural half', 'needs TEXFLEET_COMPILE_PDF_KEEP on the server; the wrapper does not set it and 51 compiles exceed the test quota');
});

await group('#GR2  a git import records that it has been shown the remote', async () => {
  // The import stamped git_base_sha and not git_pulled_at, so an imported
  // project's FIRST pull still re-added a file the user had deleted — the very
  // bug #GB13 pins, arriving through the other door.
  const bare = mkdtempSync(join(tmpdir(), 'tf-gr2-bare-'));
  const work = mkdtempSync(join(tmpdir(), 'tf-gr2-work-'));
  const bare2 = mkdtempSync(join(tmpdir(), 'tf-gr2-bare2-'));
  const work2 = mkdtempSync(join(tmpdir(), 'tf-gr2-work2-'));
  const u = await newUser('gr2');
  try {
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git clone -q file://${bare} ${work} 2>/dev/null`);
    writeFileSync(join(work, 'main.tex'), DOC('mine'));
    writeFileSync(join(work, 'colleague.tex'), 'Theirs.\n');
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${work} push -q origin main`);
    const p = await u.api('/api/import/git', { method: 'POST', body: { url: `file://${bare}`, name: `gr2 ${uniq}` } });
    check('setup: the import landed whole', !(p.skipped_files ?? []).length && !p.truncated,
      JSON.stringify({ skipped: p.skipped_files, truncated: p.truncated }));
    await u.call(`/api/projects/${p.id}/file?path=colleague.tex`, { method: 'DELETE' });
    const pull = await u.api(`/api/projects/${p.id}/git/pull`, { method: 'POST', body: {} });
    check('the first pull after an import does not re-add a locally deleted file',
      !(await u.api(`/api/projects/${p.id}/files`)).some((f) => (f.path ?? f) === 'colleague.tex'),
      JSON.stringify(pull).slice(0, 220));
    const push = await u.api(`/api/projects/${p.id}/git/push`, { method: 'POST', body: { message: 'drop theirs' } });
    check('...and the deletion reaches the remote', push.ok === true, JSON.stringify(push).slice(0, 220));
    check('...with nothing kept back', (push.kept_remote ?? 0) === 0, JSON.stringify(push).slice(0, 220));

    // The negative half, which pins the CONDITION rather than only the stamp: an
    // import that could not carry everything must NOT unlock deletion mirroring,
    // or the first push deletes from the remote what the import merely dropped.
    execSync(`git init -q --bare -b main ${bare2}`);
    execSync(`git clone -q file://${bare2} ${work2} 2>/dev/null`);
    writeFileSync(join(work2, 'main.tex'), DOC('mine'));
    writeFileSync(join(work2, 'huge.png'), Buffer.alloc(11 * 1024 * 1024, 7));
    writeFileSync(join(work2, 'colleague.tex'), 'Theirs.\n');
    execSync(`git -C ${work2} add -A && git -C ${work2} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${work2} push -q origin main`);
    const q2 = await u.api('/api/import/git', { method: 'POST', body: { url: `file://${bare2}`, name: `gr2b ${uniq}` } });
    check('setup: the oversize file was skipped', (q2.skipped_files ?? []).length >= 1, JSON.stringify(q2.skipped_files));
    await u.call(`/api/projects/${q2.id}/file?path=colleague.tex`, { method: 'DELETE' });
    // A local edit as well, or the push has nothing to do and answers "nothing
    // to push" without ever reaching the keep decision this is about.
    await u.call(`/api/projects/${q2.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('edited locally') } });
    const push2 = await u.api(`/api/projects/${q2.id}/git/push`, { method: 'POST', body: { message: 'careful' } });
    check('a push from a partial import keeps the file the import could not carry',
      (push2.kept_remote ?? 0) >= 1, JSON.stringify(push2).slice(0, 260));
    check('...and it is still on the remote',
      execSync(`git -C ${bare2} ls-tree -r --name-only main`).toString().includes('huge.png'),
      execSync(`git -C ${bare2} ls-tree -r --name-only main`).toString());
  } finally {
    for (const d of [bare, work, bare2, work2]) rmSync(d, { recursive: true, force: true });
  }
});

await group('#TK3  revoking a token attributes the close to the human who did it', async () => {
  // closeOpenProposals audited as the AGENT, so the log said the agent had
  // withdrawn its own proposal at the moment a human revoked its credential —
  // and there were two rows for one close.
  const u = await newUser('tk3');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `tk3 ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('base') } });
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'tk3-bot', scopes: 'write,propose' } });
  const opened = await mcpClient(tok.token).callJson('propose_edit', { path: 'main.tex', content: DOC('agent edit'), title: 'tk3' });
  check('setup: the agent has an open proposal', !!opened.proposal_id, JSON.stringify(opened).slice(0, 160));
  const tid = (await u.api(`/api/projects/${p.id}/tokens`)).find((t) => t.name === 'tk3-bot')?.id;
  await u.call(`/api/tokens/${tid}`, { method: 'DELETE' });
  const log = await u.api(`/api/projects/${p.id}/audit?limit=100`);
  const rows = log.filter((r) => r.action === 'close_proposal' && (r.detail ?? '').includes(opened.proposal_id));
  check('exactly one close_proposal row is written', rows.length === 1,
    JSON.stringify(rows) + ' — there were two, the first of them the agent\'s');
  check('...and it names the person who revoked the credential', /^user:/.test(rows[0]?.principal ?? ''),
    JSON.stringify(rows[0]));
  check('...not the agent whose proposal it was', rows[0]?.principal !== 'agent:tk3-bot', JSON.stringify(rows[0]));
});

await group('#PR1  a failed propose_edit does not arrive wearing a success note', async () => {
  // mcp.js and assistant/tools.js spread {...res} and appended "this edit awaits
  // human review" unconditionally, so an error return reached the agent beside a
  // sentence telling it the edit was recorded.
  const u = await newUser('pr1');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `pr1 ${uniq}` } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('base') } });
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'pr1-bot', scopes: 'write' } });
  const c = mcpClient(tok.token);
  // A refused PATH is the whole class in one call, and needs no race: '-x.tex'
  // is option-like, '.git/notes.tex' is reserved.
  for (const path of ['-x.tex', '.git/notes.tex']) {
    const r = await c.callJson('write_file', { path, content: 'nope' });
    check(`a refused path (${path}) answers with an error`, typeof r.error === 'string', JSON.stringify(r).slice(0, 200));
    check('...and no "awaits human review" note beside it', r.note === undefined, JSON.stringify(r).slice(0, 200));
    check('...and no routed_to_proposal flag', r.routed_to_proposal === undefined, JSON.stringify(r).slice(0, 200));
  }
  const ok = await c.callJson('write_file', { path: 'main.tex', content: DOC('routed') });
  check('control: a legitimate write still reports the routing', ok.routed_to_proposal === true, JSON.stringify(ok).slice(0, 200));
  check('...with its note', typeof ok.note === 'string' && /human review/.test(ok.note), JSON.stringify(ok.note));

  const mcpSrc = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const toolsSrc = readFileSync(new URL('./server/src/assistant/tools.js', import.meta.url), 'utf8');
  check('the assistant surface carries the same guard — it is the other spread site',
    /if \(res\.error\)/.test(toolsSrc), 'the assistant has no scopes, so the tool shape is its containment');
  check('...and so does MCP', /if \(res\.error\) return text\(res\);/.test(mcpSrc));
});

await group('#WB1  the web client fixes, pinned where a browser-free suite can reach them', async () => {
  // Task 5 is browser-only by nature. What is pinnable here is the SOURCE shape
  // of each fix; the interactions themselves belong in the matrix suites, and
  // are named in the report rather than asserted twice.
  // Comments stripped everywhere below: each of these fixes left a comment
  // NAMING the shape it removed (`Object.assign(project, p)`, `var(--paper)`),
  // so a raw-source regex would test the explanation rather than the code.
  const decomment = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const app = decomment(readFileSync(new URL('./web/src/App.jsx', import.meta.url), 'utf8'));
  const review = decomment(readFileSync(new URL('./web/src/ProposalReview.jsx', import.meta.url), 'utf8'));
  const editor = decomment(readFileSync(new URL('./web/src/Editor.jsx', import.meta.url), 'utf8'));
  const css = readFileSync(new URL('./web/src/style.css', import.meta.url), 'utf8');

  // 1. Three pieces of state survived a project switch: a stale proposal
  // overlay that 404s on Apply, the previous project's assistant transcript,
  // and a minted token secret still on screen. The reset effect is the one that
  // also clears openPath — several effects key on [project.id], so anchor on
  // the body rather than on the dependency array.
  const resetAt = app.indexOf('setOpenPath(null);');
  const resetBlock = app.slice(resetAt, app.indexOf('[project.id]', resetAt));
  for (const setter of ['setReview(null)', 'setChat([])', 'setMintedToken(null)']) {
    check(`a project switch clears ${setter}`, resetAt > 0 && resetBlock.includes(setter),
      'the reset effect keyed on [project.id] is where this belongs');
  }
  // 2. Confirmations with no text. All three now use the object dialog.
  check('no bare template-string confirm survives', !/await confirm\(`/.test(app),
    'the object form is what carries a message; the bare one rendered a title and nothing else');
  check('...and no bare notify(e.message) either', !/notify\(e\.message\)/.test(app),
    'a blank TEXFLEET dialog carrying only the server\'s sentence');
  // 3. Every hunk read REJECTED after a same-id reload, because `outcome` was
  // seeded only when the proposal ID changed.
  // The fix is `resolutionKey` being in the effect's DEPENDENCY ARRAY. A test
  // for the identifier anywhere in the file passes with it deleted from the
  // array — which is exactly the regression — so anchor on the array, and on
  // the value it is derived from.
  check('the review effect is derived from the resolution',
    /const resolutionKey = JSON\.stringify\(proposal\.resolution\);/.test(review), 'resolutionKey is gone');
  const deps = review.match(/\}, \[proposal\.id[^\]]*\]\);/)?.[0] ?? '';
  check('...and reseeds its outcome when the resolution changes, not only when the id does',
    /resolutionKey/.test(deps),
    `${deps} — without it a second reviewer resolving the same id left every hunk rendered as rejected`);
  check('...unconditionally, not only on a fresh proposal id',
    /pidRef\.current = proposal\.id;\s*\n\s*setOutcome\(proposal\.resolution\);/.test(review),
    'the `if (fresh)` guard around setOutcome is what the new dependency alone could not fix');
  // 4. The 4400 banner promised a recovery that cannot work.
  check('the size banner no longer tells the reader to reopen the file',
    !/reopen the file/i.test(editor),
    'reopening mounts a fresh Y.Doc from the server\'s still-oversized copy and discards what was typed');
  check('...and names a route that actually reaches the server\'s copy',
    /FILES panel/.test(editor), 'setTextContent carries no character ceiling; this socket is disconnected');
  // 5. The banner was unreadable in dark mode: --paper is #121210 there.
  const rule = decomment(css.slice(css.indexOf('.sync-refusal'), css.indexOf('.sync-refusal') + 600));
  check('the sync-refusal banner uses the explicit text-on-red white',
    /color:\s*#FFFFFF/i.test(rule) && !/color:\s*var\(--paper\)/.test(rule), rule.slice(0, 200));
  // 6. Rename desynced the two copies of a project object.
  check('no mutation-in-place of the project object remains',
    !/Object\.assign\(project,/.test(app),
    'Workspace holds a DIFFERENT object from the entry in the projects array; onRenamed updates both');
});

await group('#EN6  a comment thread on a non-UTF-8 file says so instead of quoting mojibake', async () => {
  // The last surface still reading text unchecked. comments.js anchors a thread
  // by storing the quoted LINE and re-finding it later, and that quote is also
  // what the COMMENTS panel renders (`.thread-quote`) — so on a latin-1 .bib it
  // displayed a line of replacement characters as if that were the file.
  //
  // Refusing the comment would have been the wrong fix, and is why this was
  // left open rather than patched: every other surface refuses because it would
  // otherwise WRITE the mangled text back, and a comment never touches the
  // file. The anchor is not broken either — both sides decode the same way, so
  // it re-finds itself. What was wrong is only what the reader is shown.
  const u = await newUser('en6');
  const p = await projectWithLossyFile(u, 'EN6');

  const mk = async (file, line) => (await u.call(`/api/projects/${p.id}/comments`,
    { method: 'POST', body: { file, line, body: `note on ${file}` } }));
  check('setup: a thread on the undecodable file is accepted', (await mk('refs.bib', 1)).ok);
  check('setup: a thread on an ordinary file is accepted', (await mk('main.tex', 1)).ok);

  const threads = await u.api(`/api/projects/${p.id}/comments`);
  const bad = threads.find((t) => t.file === 'refs.bib');
  const good = threads.find((t) => t.file === 'main.tex');
  check('setup: both threads come back', !!bad && !!good, JSON.stringify(threads.map((t) => t.file)));
  if (!bad || !good) return;

  check('the thread on the undecodable file is marked lossy', bad.lossy === true, JSON.stringify(bad).slice(0, 200));
  check('...and an ordinary file carries no such mark', !good.lossy, JSON.stringify(good).slice(0, 200));
  // The anchor still has to work: this is a display fix, not a retreat to
  // line-number anchoring, which is strictly worse for these files — they only
  // ever change by WHOLE-FILE replacement (upload, git pull, restore), which is
  // exactly the case a quote survives and a bare line number does not.
  check('...and it still anchors to the line it was filed against', bad.line === 1, JSON.stringify(bad).slice(0, 200));

  // The panel must have something true to render in place of the quote. Source
  // shape, because driving the COMMENTS panel needs a browser — so comments are
  // stripped first (a mention of `t.lossy` in prose must not satisfy this) and
  // the match is anchored on the element itself carrying the condition.
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const app = strip(readFileSync(new URL('./web/src/App.jsx', import.meta.url), 'utf8'));
  check('the comments panel renders the mark rather than the raw quote',
    /thread-quote[\s\S]{0,200}t\.lossy\s*\?/.test(app),
    'thread-quote is the element that rendered the replacement characters verbatim');
});

await group('#EN5  a proposal is never computed from, or written back over, mangled text', async () => {
  // proposals.js was the ONE text reader the non-UTF-8 work did not convert,
  // and it is the only one that is also a WRITER. Measured before this: a
  // latin-1 .bib byte 0xfc became ef bf bd when a reviewer accepted an
  // UNRELATED hunk, because proposeEdit captured the base through the unchecked
  // getTextContent and resolveProposal wrote it back through setTextContent —
  // which clears the lossy mark (ydocs.js), so nothing downstream noticed.
  // After that the file conflicts on every git pull for ever.
  const props = readFileSync(new URL('./server/src/proposals.js', import.meta.url), 'utf8');
  check('proposals.js no longer reads text unchecked',
    !/\bgetTextContent\(/.test(props) && /getTextContentChecked\(/.test(props),
    'getTextContent is the reader that cannot tell a faithful decoding from U+FFFD');

  // ---- authoring, over MCP against the live server ----
  const u = await newUser('en5');
  const p = await projectWithLossyFile(u, 'EN5');
  const t = await u.api(`/api/projects/${p.id}/tokens`,
    { method: 'POST', body: { name: 'en5-bot', scopes: 'read,write,propose' } });
  const c = mcpClient(t.token);

  const refused = await c.callJson('propose_edit', { path: 'refs.bib', content: 'author = {Mueller}\n' });
  check('propose_edit against a non-UTF-8 file is REFUSED',
    /not valid UTF-8/.test(refused.error ?? ''), JSON.stringify(refused).slice(0, 240));
  check('...and no proposal id comes back with the refusal',
    !refused.proposal_id, JSON.stringify(refused).slice(0, 200));
  check('...and the reply carries no replacement character',
    !JSON.stringify(refused).includes('�'),
    'a base captured as U+FFFD is what the reviewer would have been shown a diff of');
  // The refusal must not have the side effect of a success. The row is INSERTed
  // before the base is captured, so a check placed down at the base capture
  // left an empty open proposal holding this agent's one slot.
  const after0 = await u.api(`/api/projects/${p.id}/proposals`);
  check('...and it opened no proposal at all', after0.length === 0, JSON.stringify(after0).slice(0, 200));

  // Control: the same token on an ordinary file still proposes, or the checks
  // above would pass against a build that refuses everything.
  const ok = await c.callJson('propose_edit', { path: 'main.tex', content: DOC('EN5 EDIT'), title: 'en5' });
  check('control: an ordinary file is still proposable', !!ok.proposal_id, JSON.stringify(ok).slice(0, 200));

  // ---- apply time, in this process ----
  // A file can BECOME undecodable after its base was captured: a git pull
  // writes non-UTF-8 bytes straight to disk with writeFileContent + dropDoc,
  // deliberately bypassing the CRDT. Driven through the modules directly rather
  // than over HTTP, because the suite's TEXFLEET_DATA is a different directory
  // from the server's on purpose — a write from here is not the file the server
  // resolves, and the server's own Y.Doc would flush straight over it.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, readFileContent } = await import('./server/src/store.js');
  const { dropDoc, dropProjectDocs } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveProposal } = await import('./server/src/proposals.js');
  const pid = `en5-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'EN5-local', 'main.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'main.tex', Buffer.from(DOC('base')));
  dropProjectDocs(pid);

  const opened = await proposeEdit(pid, 'agent:en5-local', 'main.tex', DOC('EDITED'), 'en5', 'token:en5');
  check('a proposal opens against the still-decodable file', !!opened.proposal_id, JSON.stringify(opened).slice(0, 200));

  // Now the file turns undecodable underneath the open proposal.
  const mangleable = Buffer.concat([Buffer.from(DOC('base')), Buffer.from([0xfc, 0x0a])]);
  writeFileContent(pid, 'main.tex', mangleable);
  dropDoc(pid, 'main.tex');

  const detail = await proposalDetail(pid, opened.proposal_id);
  const decisions = Object.fromEntries((detail.files?.[0]?.hunks ?? []).map((h) => [h.id, 'accept']));
  check('the proposal has hunks to accept', Object.keys(decisions).length > 0, JSON.stringify(detail.files).slice(0, 200));
  const res = await resolveProposal(pid, opened.proposal_id, decisions, 'user:en5-reviewer', detail.version);
  check('the accepted hunks come back as conflicts, not applied',
    Object.keys(res.outcome ?? {}).length > 0
      && Object.values(res.outcome).every((v) => v === 'conflict'), JSON.stringify(res).slice(0, 300));
  check('...the reviewer is TOLD which path could not be carried',
    Array.isArray(res.undecodable) && res.undecodable.includes('main.tex'), JSON.stringify(res).slice(0, 300));
  check('...with the shared sentence, not a bare outcome map',
    /not valid UTF-8/.test(res.note ?? ''), JSON.stringify(res.note));
  check('...and the file on disk is BYTE-IDENTICAL',
    readFileContent(pid, 'main.tex').equals(mangleable),
    'an accept used to write the U+FFFD rendering back over it');
  check('...so the path is not reported as settled to the git bridge',
    !(res.paths ?? []).includes('main.tex'), JSON.stringify(res.paths));
  const auditRows = await q.all("SELECT action, detail FROM audit_log WHERE project_id=? AND action='resolve_proposal'", pid);
  check('...and the audit row says so too',
    auditRows.some((r) => /not valid UTF-8/.test(r.detail ?? '')), JSON.stringify(auditRows).slice(0, 300));
  // Fix-round-1 review, finding 2: resolveProposal's contract is BATCH — it
  // decided every hunk that existed (all of them, all 'accept'), so it must
  // close regardless of the fact that every one of those decisions came back
  // 'conflict'. Before the fix, resolveHunks' own `remaining > 0` rule (right
  // for the incremental function) leaked into the batch wrapper too, and a
  // proposal where nothing could be applied stayed 'open' forever: the slot
  // never freed, and the reviewer's own decision was never recorded.
  check('...and resolveProposal still CLOSES the change-set, conflicts included',
    res.status === 'applied' || res.status === 'rejected', JSON.stringify(res).slice(0, 200));
  const conflictRow = await q.get('SELECT status, resolved_at, resolution_json FROM proposals WHERE id=?', opened.proposal_id);
  check('...and the ROW itself is closed, not left open forever',
    conflictRow.status !== 'open' && !!conflictRow.resolved_at && !!conflictRow.resolution_json,
    JSON.stringify(conflictRow));

  // Control on the same path in the same process: a decodable file still
  // applies, or every check above passes against a resolve that has simply
  // stopped working.
  writeFileContent(pid, 'main.tex', Buffer.from(DOC('base')));
  dropDoc(pid, 'main.tex');
  const ok2 = await proposeEdit(pid, 'agent:en5-local', 'main.tex', DOC('EDITED2'), 'en5', 'token:en5');
  const d2 = await proposalDetail(pid, ok2.proposal_id);
  const dec2 = Object.fromEntries((d2.files?.[0]?.hunks ?? []).map((h) => [h.id, 'accept']));
  const res2 = await resolveProposal(pid, ok2.proposal_id, dec2, 'user:en5-reviewer', d2.version);
  check('control: a decodable file still applies, with no undecodable report',
    res2.status === 'applied' && res2.undecodable === undefined, JSON.stringify(res2).slice(0, 240));
});

await group('#SY6  a database hiccup in the sync authorizer is transient, not terminal', async () => {
  // #EN4 pins that 4401 IS terminal in the editor. This pins the other half of
  // that decision: index.js's authorizer is two queries against a pool
  // deliberately max=1 on Postgres, so a THROW there is not a denial. Erasing
  // the difference with `catch { ok = false }` turned a transient database
  // error into every open editor on the instance closing with a permanent
  // "your session ended", losing everything typed after the close.
  const { authorizeOutcome } = await import('./server/src/syncws.js');
  check('syncws exports the three-way answer', typeof authorizeOutcome === 'function');
  check('a true authorizer is ok', await authorizeOutcome(() => true, {}, 'p') === 'ok');
  check('a false authorizer is DENIED', await authorizeOutcome(() => false, {}, 'p') === 'denied');
  check('a throwing authorizer is ERROR, not denied',
    await authorizeOutcome(() => { throw new Error('pool timeout'); }, {}, 'p') === 'error',
    'this is the distinction the old `catch { ok = false }` erased');
  check('...and a REJECTING async authorizer too',
    await authorizeOutcome(async () => { throw new Error('ECONNRESET'); }, {}, 'p') === 'error');
  // A non-boolean falsy answer is still a denial: nothing here may read
  // "undefined" as "let them in".
  check('...while undefined is still a denial', await authorizeOutcome(() => undefined, {}, 'p') === 'denied');

  const src = readFileSync(new URL('./server/src/syncws.js', import.meta.url), 'utf8');
  check('no `catch { ok = false }` remains',
    !/catch\s*\{\s*ok\s*=\s*false;?\s*\}/.test(src), 'that spelling is what made a hiccup a revocation');
  check('the connect site closes 4401 only on a DENIAL',
    /auth === 'denied'\) return conn\.close\(4401/.test(src));
  check('...and 1011, which the client does not treat as terminal, on an error',
    /auth === 'error'\) return conn\.close\(1011/.test(src));
  check('the recheck tolerates consecutive errors before dropping anything',
    /const AUTH_ERROR_TOLERANCE = \d+;/.test(src) && /conn\.tfAuthErrors < AUTH_ERROR_TOLERANCE\) continue;/.test(src),
    'closing every socket in one tick sends them all back at the database that just failed');
  check('...resets the counter on a good answer',
    /auth === 'ok'\) \{ conn\.tfAuthErrors = 0; continue; \}/.test(src),
    'without the reset, three errors spread over an hour would close a healthy socket');
  check('...and when it does drop one, it drops it RETRYABLY',
    /conn\.close\(1011, 'authorization check unavailable'\)/.test(src));
  check('...while a real revocation still closes 4401',
    /conn\.close\(4401, 'authorization revoked'\)/.test(src));

  // The pairing that makes all of the above true, and the one #EN4 cannot see
  // because it only looks at codes the socket sends in the 4xxx range: 1011
  // must NOT be in the client's terminal set, or the retryable close is
  // terminal after all.
  const editor = readFileSync(new URL('./web/src/Editor.jsx', import.meta.url), 'utf8');
  const terminal = editor.match(/if \(code !== \d+ && code !== \d+ && code !== \d+\) return;/)?.[0] ?? '';
  check('Editor.jsx treats exactly 4400, 4415 and 4401 as terminal',
    /4400/.test(terminal) && /4415/.test(terminal) && /4401/.test(terminal), terminal || 'the guard changed shape');
  check('...and 1011 is not among them', !!terminal && !/1011/.test(terminal), terminal);
});

await group('#GB15  a repoint clears ALL THREE sync-state columns, not two of them', async () => {
  // git_base_sha and git_unresolved_json were cleared; git_pulled_at was not.
  // It is the precondition for the push's deletion mirroring and for reading
  // "the project does not have this path" as a deletion on a pull, so a stale
  // one made every file the NEW remote holds look like a file this project had
  // deleted. Safe today only because the push's overwrite gate refuses that —
  // one guard deep, and a refusal that misdescribes its own cause.
  const gr = readFileSync(new URL('./server/src/gitremote.js', import.meta.url), 'utf8');
  for (const col of ['git_base_sha', 'git_unresolved_json', 'git_pulled_at']) {
    check(`the remote repoint clears ${col}`,
      new RegExp(`SET git_remote=\\?[^']*${col}=NULL`).test(gr), 'gitremote.js is the ONE writer of these');
    check(`the branch change clears ${col}`,
      new RegExp(`SET git_branch=\\?[^']*${col}=NULL`).test(gr), 'a different branch is a different tree');
  }

  // Driven through the module in this process: the suite's TEXFLEET_DATA and
  // database are deliberately separate from the server's, so a project made
  // over REST is not a row this process can read back.
  const { q } = await import('./server/src/db.js');
  const { setGitRemote, setGitBranch } = await import('./server/src/gitremote.js');
  const pid = `gb15-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'GB15', 'main.tex');
  const row = () => q.get('SELECT * FROM projects WHERE id=?', pid);
  const stamp = () => q.run(
    "UPDATE projects SET git_base_sha=?, git_unresolved_json=?, git_pulled_at=datetime('now') WHERE id=?",
    'deadbeef', JSON.stringify(['intro.tex']), pid);

  // A FIRST write of the remote is not a repoint: the git import records the
  // sha it cloned and then points the project at the url it cloned FROM, and
  // clearing there would throw away the very sync point that first push needs.
  const first = await setGitRemote(await row(), 'https://github.com/octocat/Hello-World.git', 'user:gb15');
  check('setting a remote on a project that had none succeeds', !first.error, JSON.stringify(first).slice(0, 200));
  await stamp();
  const same = await setGitRemote(await row(), 'https://github.com/octocat/Hello-World.git', 'user:gb15');
  check('re-setting the SAME remote is not a repoint', !same.error, JSON.stringify(same).slice(0, 200));
  const kept = await row();
  check('...so the sync point survives it',
    kept.git_base_sha === 'deadbeef' && !!kept.git_pulled_at && !!kept.git_unresolved_json, JSON.stringify(kept).slice(0, 200));

  const moved = await setGitRemote(await row(), 'https://gitlab.com/octocat/Hello-World.git', 'user:gb15');
  check('repointing to another remote succeeds', !moved.error, JSON.stringify(moved).slice(0, 200));
  const afterRepoint = await row();
  check('...and clears git_base_sha', afterRepoint.git_base_sha === null, JSON.stringify(afterRepoint).slice(0, 200));
  check('...and git_unresolved_json', afterRepoint.git_unresolved_json === null, JSON.stringify(afterRepoint).slice(0, 200));
  check('...and git_pulled_at, the one that used to survive',
    afterRepoint.git_pulled_at === null,
    'a stale pull stamp makes every file the new remote has look like a deletion this project made');

  await stamp();
  const branched = await setGitBranch(await row(), 'other-branch', 'user:gb15');
  check('changing the branch succeeds', branched.changed === true, JSON.stringify(branched).slice(0, 200));
  const afterBranch = await row();
  check('...and clears all three there too',
    afterBranch.git_base_sha === null && afterBranch.git_unresolved_json === null && afterBranch.git_pulled_at === null,
    JSON.stringify(afterBranch).slice(0, 200));
});

await group('#FD1  a file delete answers honestly about what it deleted', async () => {
  // The FILES rail is gaining a per-row delete, which puts this route one click
  // away from every member instead of behind curl and MCP. Three of its answers
  // were wrong in a way nobody noticed while only agents called it, and each was
  // found by driving the live route rather than by reading it.
  const owner = await newUser('fd1');
  const p = (await owner.call('/api/projects', { method: 'POST', body: { name: 'delete answers' } })).json;
  const put = (path, content) =>
    owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
  await put('code/build.R', 'x <- 1\n');
  await put('keep.tex', 'hello\n');

  const snapCount = async () => (await owner.api(`/api/projects/${p.id}/snapshots`) ?? []).length;
  const deleteRows = async () =>
    (await owner.api(`/api/projects/${p.id}/audit?limit=200`) ?? []).filter((r) => r.action === 'delete_file');

  // A DIRECTORY is not a file. rmSync without `recursive` throws EISDIR, which
  // nothing catches, so the route 500s — and Fastify's default error body
  // carries the message, which is node's and names the ABSOLUTE server path.
  const beforeDir = await snapCount();
  const dir = await owner.call(`/api/projects/${p.id}/file?path=code`, { method: 'DELETE' });
  check('deleting a DIRECTORY is refused as a bad request, not a server error',
    dir.status === 400, `http ${dir.status}`);
  check('...and the refusal does not leak a server filesystem path',
    !JSON.stringify(dir.json ?? {}).includes('/projects/'), JSON.stringify(dir.json ?? {}).slice(0, 200));
  check('...and it costs no snapshot, since the refusal must precede the snapshot',
    (await snapCount()) === beforeDir, `${beforeDir} -> ${await snapCount()}`);
  check('...and the file inside that directory is still there',
    (await owner.call(`/api/projects/${p.id}/file?path=${encodeURIComponent('code/build.R')}`)).status === 200);

  // A path that is not there deleted nothing. Answering 200 makes the rail
  // report a success for a file another member removed a moment earlier, and
  // it writes a full-project snapshot plus an audit row saying a file went.
  const beforeMissing = await snapCount();
  const missingRowsBefore = (await deleteRows()).length;
  const missing = await owner.call(`/api/projects/${p.id}/file?path=never-existed.tex`, { method: 'DELETE' });
  check('deleting a path that does not exist is a 404', missing.status === 404, `http ${missing.status}`);
  check('...and it costs no snapshot', (await snapCount()) === beforeMissing, `${beforeMissing} -> ${await snapCount()}`);
  check('...and writes no delete_file audit row for a file that was never deleted',
    (await deleteRows()).length === missingRowsBefore, `${missingRowsBefore} -> ${(await deleteRows()).length}`);

  // The control. Everything above must not have broken the ordinary case.
  const beforeReal = await snapCount();
  const real = await owner.call(`/api/projects/${p.id}/file?path=keep.tex`, { method: 'DELETE' });
  check('deleting a real file still succeeds', real.status === 200, `http ${real.status}`);
  check('...and it IS gone',
    (await owner.call(`/api/projects/${p.id}/file?path=keep.tex`)).status === 404);
  check('...and it took the pre-delete snapshot that makes it revertible',
    (await snapCount()) > beforeReal, `${beforeReal} -> ${await snapCount()}`);
  check('...and it audited the delete',
    (await deleteRows()).some((r) => r.detail === 'keep.tex'), JSON.stringify(await deleteRows()).slice(0, 200));
});

await group('#FD2  MCP delete_file answers the same way the REST route does', async () => {
  // The two surfaces run the identical snapshot/delete/dropDoc/audit sequence,
  // so #FD1's two bugs were in both. Parity here is the product's own
  // invariant, and an agent is the caller MORE likely to name a path that is
  // not there — it works from a listing it fetched some time ago.
  const owner = await newUser('fd2');
  const p = (await owner.call('/api/projects', { method: 'POST', body: { name: 'agent deletes' } })).json;
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'code/build.R', content: 'x <- 1\n' } });
  await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'keep.tex', content: 'hello\n' } });
  const minted = await owner.api(`/api/projects/${p.id}/tokens`, {
    method: 'POST', body: { name: 'fd2-agent', scopes: 'read,write' },
  });
  const mcp = mcpClient(minted.token);
  const snapCount = async () => (await owner.api(`/api/projects/${p.id}/snapshots`) ?? []).length;

  const beforeDir = await snapCount();
  const dir = await mcp.callJson('delete_file', { path: 'code' });
  check('an agent deleting a DIRECTORY is refused', !!dir.error, JSON.stringify(dir).slice(0, 200));
  check('...and the refusal does not leak a server filesystem path',
    !JSON.stringify(dir).includes('/projects/'), JSON.stringify(dir).slice(0, 200));
  check('...and it costs no snapshot', (await snapCount()) === beforeDir, `${beforeDir} -> ${await snapCount()}`);

  const beforeMissing = await snapCount();
  const missing = await mcp.callJson('delete_file', { path: 'never-existed.tex' });
  check('an agent deleting a path that does not exist is told so', !!missing.error, JSON.stringify(missing).slice(0, 200));
  check('...and it costs no snapshot', (await snapCount()) === beforeMissing, `${beforeMissing} -> ${await snapCount()}`);

  const real = await mcp.callJson('delete_file', { path: 'keep.tex' });
  check('an agent deleting a real file still succeeds', real.ok === true, JSON.stringify(real).slice(0, 200));
  check('...and it IS gone',
    (await owner.call(`/api/projects/${p.id}/file?path=keep.tex`)).status === 404);
});

await group('#RN1  a file can be renamed or moved, over REST and MCP alike', async () => {
  // There was no way to change a file's name once it existed: the only route
  // was delete-and-recreate, which loses the comment threads and, for the
  // root, leaves the project uncompilable. Both surfaces call rename.js.
  const owner = await newUser('rn1');
  const p = (await owner.call('/api/projects', { method: 'POST', body: { name: 'renames' } })).json;
  const put = (path, content) => owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
  const ren = (from, to) => owner.call(`/api/projects/${p.id}/file/rename`, { method: 'POST', body: { from, to } });
  const read = (path) => owner.call(`/api/projects/${p.id}/file?path=${encodeURIComponent(path)}`);
  const snapCount = async () => (await owner.api(`/api/projects/${p.id}/snapshots`) ?? []).length;
  await put('intro.tex', 'line one\nline two\n');
  await put('other.tex', 'other\n');
  await put('code/build.R', 'x <- 1\n');
  await owner.call(`/api/projects/${p.id}/comments`, { method: 'POST', body: { file: 'intro.tex', line: 2, body: 'check this' } });

  const before = await snapCount();
  for (const [name, from, to, status] of [
    ['a missing source', 'nope.tex', 'x.tex', 404],
    ['an existing target', 'intro.tex', 'other.tex', 409],
    ['a directory', 'code', 'src', 400],
    ['the same name', 'intro.tex', './intro.tex', 400],
    ['a traversing target', 'intro.tex', '../x.tex', 400],
    ['a reserved target', 'intro.tex', '.git/config', 400],
    ['an option-like target', 'intro.tex', '-x.tex', 400],
    ['a build-artifact target', 'intro.tex', 'intro.aux', 400],
    ['a target under an existing FILE', 'intro.tex', 'other.tex/intro.tex', 400],
  ]) {
    const r = await ren(from, to);
    check(`renaming to/from ${name} is refused (${status})`, r.status === status, `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
    check('...without leaking a server filesystem path', !JSON.stringify(r.json).includes('/projects/'), JSON.stringify(r.json).slice(0, 200));
  }
  check('a refused rename leaves the file where it was', (await read('intro.tex')).json?.content === 'line one\nline two\n');
  // The last case passes every check and fails at the move itself, so it is
  // the one refusal that has already paid for its snapshot.
  check('...and only the refusal at the move itself cost a snapshot', (await snapCount()) <= before + 1, `${before} -> ${await snapCount()}`);

  const moved = await ren('intro.tex', 'sections/intro.tex');
  check('a rename into a new folder succeeds', moved.status === 200 && moved.json?.to === 'sections/intro.tex', JSON.stringify(moved.json).slice(0, 200));
  check('...the content is at the new path', (await read('sections/intro.tex')).json?.content === 'line one\nline two\n');
  check('...and gone from the old one', (await read('intro.tex')).status === 404);
  const threads = await owner.api(`/api/projects/${p.id}/comments`);
  check('...its comment thread followed it', threads.length === 1 && threads[0].file === 'sections/intro.tex', JSON.stringify(threads).slice(0, 200));
  check('...and the audit row names both paths',
    (await owner.api(`/api/projects/${p.id}/audit?limit=50`)).some((r) => r.action === 'rename_file' && r.detail === 'intro.tex -> sections/intro.tex'));
  check('...behind a pre-rename snapshot',
    (await owner.api(`/api/projects/${p.id}/snapshots`)).some((s) => s.label === 'pre-rename'));

  // The root follows its file, and may only become another selectable root.
  const root = (await owner.api(`/api/projects/${p.id}`)).root_file;
  const badRoot = await ren(root, 'main.txt');
  check('the root file cannot be renamed to an unselectable extension', badRoot.status === 400, JSON.stringify(badRoot.json).slice(0, 200));
  const newRoot = await ren(root, 'paper.tex');
  check('renaming the root file reports the new root', newRoot.json?.root_file === 'paper.tex', JSON.stringify(newRoot.json).slice(0, 200));
  check('...and the project now points at it', (await owner.api(`/api/projects/${p.id}`)).root_file === 'paper.tex');

  // A write after the rename must land on the new name only: a cached Y.Doc
  // for the old one flushing back would resurrect it.
  await put('sections/intro.tex', 'edited\n');
  await new Promise((r) => setTimeout(r, 700));
  check('the old name is not resurrected by a later write', (await read('intro.tex')).status === 404);

  // An open change-set on the file blocks the rename rather than being orphaned.
  await owner.call(`/api/projects/${p.id}/suggestion`, { method: 'PUT', body: { path: 'other.tex', content: 'other, suggested\n' } });
  const blocked = await ren('other.tex', 'another.tex');
  check('a file with an open change-set is not renamed underneath it', blocked.status === 409 && /change-set/.test(blocked.json?.error ?? ''), JSON.stringify(blocked.json).slice(0, 200));

  // MCP: same function, the write scope, and the proposals-by-default refusal.
  const rw = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rn1-rw', scopes: 'read,write' } });
  const ro = await owner.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'rn1-ro', scopes: 'read' } });
  check('a read-only token is not offered rename_file', !(await mcpClient(ro.token).listTools()).includes('rename_file'));
  const viaMcp = await mcpClient(rw.token).callJson('rename_file', { from: 'code/build.R', to: 'code/make_tables.R' });
  check('an agent can rename a file', viaMcp.ok === true && viaMcp.to === 'code/make_tables.R', JSON.stringify(viaMcp).slice(0, 200));
  check('...attributed to the agent',
    (await owner.api(`/api/projects/${p.id}/audit?limit=50`)).some((r) => r.action === 'rename_file' && r.principal === 'agent:rn1-rw'));
  const mcpMissing = await mcpClient(rw.token).callJson('rename_file', { from: 'code/build.R', to: 'x.R' });
  check('...and is told when the source is gone', !!mcpMissing.error, JSON.stringify(mcpMissing).slice(0, 200));
  await owner.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { proposals_default: true } });
  const routed = await mcpClient(rw.token).callJson('rename_file', { from: 'code/make_tables.R', to: 'code/t.R' });
  check('an agent rename is refused on a proposals-by-default project', /proposal/.test(routed.error ?? ''), JSON.stringify(routed).slice(0, 200));
});

await group('#PQ1  the page-render quota is charged per render, not per request', async () => {
  // The viewer asked for every page after every compile and each request cost
  // a unit of a 600-per-ten-minutes budget, so a 100-page paper showed nothing
  // but broken images after six compiles. A page already rastered for this PDF
  // is a file read; only a poppler child is what the budget bounds.
  const u = await newUser('pq1');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'page quota' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: p.root_file, content: DOC('One page.') } });
  const res = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  if (!res.status?.startsWith('success')) { skip('page-render quota', 'TeX toolchain unavailable in this environment'); return; }
  const first = await u.call(`/api/projects/${p.id}/pdf/page/1`);
  check('the first request renders the page', first.status === 200, `got ${first.status}`);
  const statuses = new Set();
  for (let i = 0; i < 650; i++) {
    const r = await fetch(BASE + `/api/projects/${p.id}/pdf/page/1`, { headers: { cookie: u.cookie } });
    await r.arrayBuffer();
    statuses.add(r.status);
  }
  check('650 further requests for the SAME rendered page are all served', statuses.size === 1 && statuses.has(200), [...statuses].join(','));
});

await group('#TC1  a change-set can be settled one hunk at a time', async () => {
  // Driven through the modules directly, like #EN5 above — proposeEdit and
  // resolveHunks are not exposed over REST yet (that is a later task), and the
  // suite's TEXFLEET_DATA is a separate directory from the server's, so a
  // project created over REST (owner.call) is invisible to a module imported
  // into THIS process. The project is therefore created the same way #EN5's
  // is: a direct row insert plus a direct store.js write.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, readFileContent } = await import('./server/src/store.js');
  const { dropProjectDocs } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const pid = `tc1-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'TC1', 'paper.tex');
  ensureProjectDirs(pid);
  // three well-separated paragraphs, so the diff is three hunks and not one
  const L = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
  writeFileContent(pid, 'paper.tex', Buffer.from(L(30).join('\n') + '\n'));
  dropProjectDocs(pid);
  const liveText = () => readFileContent(pid, 'paper.tex').toString('utf8');

  const edited = L(30);
  edited[2] = 'CHANGED THREE';
  edited[14] = 'CHANGED FIFTEEN';
  edited[26] = 'CHANGED TWENTYSEVEN';
  const opened = await proposeEdit(pid, 'user:tc1', 'paper.tex', edited.join('\n') + '\n', 'three edits', 'user:tc1');
  check('the change-set opened', !!opened.proposal_id, JSON.stringify(opened).slice(0, 200));

  const before = await proposalDetail(pid, opened.proposal_id);
  const hunks = before.files.flatMap((f) => f.hunks);
  check('it has three hunks', hunks.length === 3, String(hunks.length));

  const res = await resolveHunks(pid, opened.proposal_id, { [hunks[0].id]: 'accept' }, 'user:tc1', before.version);
  check('accepting one hunk reports it applied', res.outcome?.[hunks[0].id] === 'applied', JSON.stringify(res).slice(0, 300));
  check('...and leaves the change-set OPEN', res.status === 'open', String(res.status));
  check('...and says two are still undecided', res.remaining === 2, String(res.remaining));

  const after = await proposalDetail(pid, opened.proposal_id);
  check('...and the accepted hunk is gone from the recomputed diff',
    after.files.flatMap((f) => f.hunks).length === 2, String(after.files.flatMap((f) => f.hunks).length));
  check('...and the version changed, so a stale accept is refused',
    after.version !== before.version, `${before.version} -> ${after.version}`);
  const stale = await resolveHunks(pid, opened.proposal_id, { [hunks[1].id]: 'accept' }, 'user:tc1', before.version);
  check('...and resolving against the old version IS refused', stale.code === 'stale', JSON.stringify(stale).slice(0, 200));

  const live = liveText();
  check('the accepted hunk reached the live document', live.includes('CHANGED THREE'), live.slice(0, 80));
  check('...and the undecided ones did NOT', !live.includes('CHANGED FIFTEEN'), live.slice(0, 200));

  const rej = await resolveHunks(pid, opened.proposal_id, { [hunks[1].id]: 'reject' }, 'user:tc1', after.version);
  check('rejecting one hunk reports it rejected', rej.outcome?.[hunks[1].id] === 'rejected', JSON.stringify(rej).slice(0, 300));
  check('...and one remains', rej.remaining === 1, String(rej.remaining));
  const last = await proposalDetail(pid, opened.proposal_id);
  check('...and the rejected hunk is gone from the diff too',
    last.files.flatMap((f) => f.hunks).length === 1, String(last.files.flatMap((f) => f.hunks).length));
  check('...and it did NOT reach the document', !liveText().includes('CHANGED FIFTEEN'));

  const done = await resolveHunks(pid, opened.proposal_id, { [hunks[2].id]: 'accept' }, 'user:tc1', last.version);
  check('deciding the last hunk CLOSES the change-set', done.status === 'applied', String(done.status));
  check('...with nothing remaining', done.remaining === 0, String(done.remaining));
});

await group('#TC1b  fix-round-1: an undecided hunk survives a partial resolve, and anchors stay found', async () => {
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { dropProjectDocs } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const L = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

  // ---- Finding 1a: resolveHunks with an EMPTY decisions map must be a
  // byte-for-byte no-op on both base_json and proposed_json. This is the
  // binding invariant the review named directly: nothing named in `decisions`
  // means nothing may be touched, full stop, not even by the JSON round-trip.
  const pidA = `tc1b-noop-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pidA, 'TC1b-noop', 'a.tex');
  ensureProjectDirs(pidA);
  writeFileContent(pidA, 'a.tex', Buffer.from('line1\nline2\nline3\n'));
  dropProjectDocs(pidA);
  const openedA = await proposeEdit(pidA, 'user:tc1b', 'a.tex', 'line1\nCHANGED\nline3\n', 'noop', 'user:tc1b');
  const beforeRowA = await q.get('SELECT base_json, proposed_json FROM proposals WHERE id=?', openedA.proposal_id);
  const detailA = await proposalDetail(pidA, openedA.proposal_id);
  const resA = await resolveHunks(pidA, openedA.proposal_id, {}, 'user:tc1b', detailA.version);
  check('an empty decisions map decides nothing', Object.keys(resA.outcome ?? {}).length === 0, JSON.stringify(resA).slice(0, 200));
  check('...and leaves the change-set open', resA.status === 'open', String(resA.status));
  const afterRowA = await q.get('SELECT base_json, proposed_json FROM proposals WHERE id=?', openedA.proposal_id);
  check('...and base_json is untouched, byte for byte',
    afterRowA.base_json === beforeRowA.base_json, 'an empty-decisions call must not rewrite base_json at all');
  check('...and proposed_json is untouched, byte for byte',
    afterRowA.proposed_json === beforeRowA.proposed_json, 'an empty-decisions call must not rewrite proposed_json at all');

  // ---- Finding 1b: a hunk whose only content is a trailing-newline
  // transition ("\ No newline at end of file") must not silently vanish when
  // left undecided while a DIFFERENT hunk in the same file is decided. An
  // LLM propose_edit that omits the final newline is an everyday input, and
  // applyToBase's want/repl filtering drops that marker exactly like
  // applyHunk does — so unless it is carried through as an explicit step, an
  // undecided newline-only hunk is a complete no-op through the rebuild and
  // reads as already-settled.
  const pidB = `tc1b-nl-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pidB, 'TC1b-nl', 'b.tex');
  ensureProjectDirs(pidB);
  writeFileContent(pidB, 'b.tex', Buffer.from(L(30).join('\n') + '\n')); // trailing newline
  dropProjectDocs(pidB);
  const editedB = L(30);
  editedB[2] = 'CHANGED THREE';
  const openedB = await proposeEdit(pidB, 'user:tc1b', 'b.tex', editedB.join('\n'), 'nl', 'user:tc1b'); // no trailing newline
  const detailB = await proposalDetail(pidB, openedB.proposal_id);
  const hunksB = detailB.files.flatMap((f) => f.hunks);
  check('the newline-drop proposal has two hunks', hunksB.length === 2, String(hunksB.length));
  const resB = await resolveHunks(pidB, openedB.proposal_id, { [hunksB[0].id]: 'accept' }, 'user:tc1b', detailB.version);
  check('accepting the ordinary hunk applies it', resB.outcome?.[hunksB[0].id] === 'applied', JSON.stringify(resB).slice(0, 200));
  check('...and the newline-only hunk is NOT silently decided',
    !(hunksB[1].id in (resB.outcome ?? {})), JSON.stringify(resB.outcome));
  check('...and it stays live in the diff — remaining is 1, not 0',
    resB.remaining === 1, String(resB.remaining));
  check('...and the change-set stays OPEN, not closed as if fully reviewed',
    resB.status === 'open', String(resB.status));
  const afterB = await proposalDetail(pidB, openedB.proposal_id);
  check('...and the recomputed diff still shows it',
    afterB.files.flatMap((f) => f.hunks).length === 1, String(afterB.files.flatMap((f) => f.hunks).length));

  // ---- Finding 3: base_json is no longer frozen once the proposal opens —
  // folding an ACCEPTED hunk that changes the line count (an insertion) must
  // shift every LATER hunk's stored anchor by the same delta, or the next
  // read's overlap-match either finds nothing (a fresh id, orphaning the
  // reviewer's thread) or drifts onto a neighbour's range (stealing its id).
  const pidC = `tc1b-anchor-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pidC, 'TC1b-anchor', 'c.tex');
  ensureProjectDirs(pidC);
  writeFileContent(pidC, 'c.tex', Buffer.from(L(30).join('\n') + '\n'));
  dropProjectDocs(pidC);
  const editedC = L(30);
  // An 8-line insertion right after line 2, well clear of the second edit
  // near the end so the two stay separate hunks under context:2.
  editedC.splice(2, 0, ...Array.from({ length: 8 }, (_, i) => `INSERTED ${i + 1}`));
  editedC[editedC.length - 1] = 'CHANGED LAST';
  const openedC = await proposeEdit(pidC, 'user:tc1b', 'c.tex', editedC.join('\n') + '\n', 'anchor', 'user:tc1b');
  const detailC = await proposalDetail(pidC, openedC.proposal_id);
  const hunksC = detailC.files.flatMap((f) => f.hunks);
  check('the insertion proposal has two hunks', hunksC.length === 2, String(hunksC.length));
  const secondIdC = hunksC[1].id;
  const secondOldStartC = hunksC[1].oldStart;
  const resC = await resolveHunks(pidC, openedC.proposal_id, { [hunksC[0].id]: 'accept' }, 'user:tc1b', detailC.version);
  check('accepting the insertion applies it', resC.outcome?.[hunksC[0].id] === 'applied', JSON.stringify(resC).slice(0, 200));
  const afterC = await proposalDetail(pidC, openedC.proposal_id);
  const laterHunksC = afterC.files.flatMap((f) => f.hunks);
  check('one hunk remains', laterHunksC.length === 1, String(laterHunksC.length));
  check('...and the LATER hunk keeps its id across the partial resolve',
    laterHunksC[0]?.id === secondIdC, `${secondIdC} -> ${laterHunksC[0]?.id}`);
  check("...its oldStart really did shift by the fold's own delta (+8), so the id match is not a fluke",
    laterHunksC[0]?.oldStart === secondOldStartC + 8, `${secondOldStartC} -> ${laterHunksC[0]?.oldStart}`);
});

await group('#TC2  an accepted hunk is audited to the person who suggested it', async () => {
  // Driven through the modules directly, like #TC1 above, and for the same
  // reason: the suite's TEXFLEET_DATA is a separate directory from the
  // server's (scripts/e2e-regressions.sh), so a project created over REST
  // (owner.call) is invisible to a module imported into THIS process. The
  // project is a direct row insert plus a direct store.js write, and since
  // there is no REST session for a project that was never shared with a
  // user, the audit rows are read the same way — straight off the table —
  // rather than through GET /api/projects/:id/audit.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { dropProjectDocs } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const pid = `tc2-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'TC2-attribution', 'paper.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'paper.tex', Buffer.from('alpha\nbeta\ngamma\n'));
  dropProjectDocs(pid);

  const opened = await proposeEdit(pid, 'user:Suggester', 'paper.tex', 'alpha\nBETA\ngamma\n', 'one edit', 'user:sug-id');
  const detail = await proposalDetail(pid, opened.proposal_id);
  const h = detail.files.flatMap((f) => f.hunks)[0];
  await resolveHunks(pid, opened.proposal_id, { [h.id]: 'accept' }, 'user:Reviewer', detail.version);

  const rows = await q.all('SELECT principal, action, detail FROM audit_log WHERE project_id=? ORDER BY id ASC', pid);
  const write = rows.find((r) => r.action === 'write_file' && r.detail?.includes('paper.tex'));
  check('the write is audited', !!write, JSON.stringify(rows.slice(0, 3)));
  check('...naming the REVIEWER as the principal who applied it',
    write.principal === 'user:Reviewer', String(write?.principal));
  check('...and naming the SUGGESTER in the detail',
    /suggested by user:Suggester/.test(write.detail ?? ''), String(write?.detail));
});

await group('#TC3  a member can author a change-set, keyed on their account id', async () => {
  const a = await newUser('tc3a');
  const p = (await a.call('/api/projects', { method: 'POST', body: { name: 'human suggestions' } })).json;
  await a.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'paper.tex', content: 'alpha\nbeta\n' } });

  const made = await a.call(`/api/projects/${p.id}/suggestion`, {
    method: 'PUT', body: { path: 'paper.tex', content: 'alpha\nBETA\n', title: 'tighten beta' },
  });
  check('a member can open one', made.status === 200 && !!made.json?.proposal_id, `http ${made.status} ${JSON.stringify(made.json).slice(0, 160)}`);
  check('...and it does NOT touch the live document',
    (await a.api(`/api/projects/${p.id}/file?path=paper.tex`)).content === 'alpha\nbeta\n');

  const list = await a.api(`/api/projects/${p.id}/proposals`);
  const mine = list.find((r) => r.id === made.json.proposal_id);
  check('...and it is listed', !!mine, JSON.stringify(list).slice(0, 200));

  // Fix round 1, finding 2: the route must not audit alongside proposeEdit,
  // which already writes unconditionally on every success — open_proposal on
  // this first call, and propose_edit on every call including this one. A
  // second, route-level audit() call would double every row a suggestion ever
  // writes, which under debounced suggest mode is a repeating write, not a
  // one-off. Checked over REST (GET /api/projects/:id/audit) rather than by
  // importing db.js, for the same reason the author_key check below can't:
  // this project lives in the SERVER's database, a separate one from the
  // suite's own TEXFLEET_DATA.
  const auditAfterOpen = await a.api(`/api/projects/${p.id}/audit`);
  check('...and the one suggestion wrote exactly one propose_edit row',
    auditAfterOpen.filter((r) => r.action === 'propose_edit').length === 1,
    JSON.stringify(auditAfterOpen).slice(0, 400));
  check('...and no separate suggest_edit row exists at all',
    auditAfterOpen.filter((r) => r.action === 'suggest_edit').length === 0,
    JSON.stringify(auditAfterOpen).slice(0, 400));

  // The slot rule is unchanged: extending replaces, it does not open a second.
  const again = await a.call(`/api/projects/${p.id}/suggestion`, {
    method: 'PUT', body: { path: 'paper.tex', content: 'ALPHA\nBETA\n' },
  });
  check('extending it reuses the same change-set',
    again.json?.proposal_id === made.json.proposal_id, `${made.json.proposal_id} vs ${again.json?.proposal_id}`);

  // Fix round 1, finding 1: proposeEdit's UPDATE is title=COALESCE(?, title),
  // so a non-null title on the extend call above (which supplied none) must
  // NOT have clobbered the title chosen when the change-set was opened.
  const listAfterExtend = await a.api(`/api/projects/${p.id}/proposals`);
  const mineAfterExtend = listAfterExtend.find((r) => r.id === made.json.proposal_id);
  check('...and the chosen title survives an extend that omits one',
    mineAfterExtend?.title === 'tighten beta', JSON.stringify(mineAfterExtend));

  // proposeEdit refuses a file whose bytes do not survive a UTF-8 round trip,
  // and the new route must inherit that rather than route around it.
  //
  // Writing the bad bytes through PUT /file (base64) does NOT reach this
  // case, measured: that route's text branch (isTextPath('refs.bib') is
  // true) decodes the base64 as UTF-8 before it ever writes anything, so an
  // invalid lead byte like 0xfc becomes U+FFFD and the bytes that land on
  // disk are a faithful — if silently mangled — UTF-8 encoding of that
  // string, which getTextContentChecked reads back as NOT lossy. A file
  // only carries the lossy mark when its original bytes reach disk without
  // passing through that decode, which is what a zip import does
  // (importer.js writes raw bytes with writeFileContent) — the same
  // technique projectWithLossyFile above already uses for #EN1/#EN5.
  const lossyProject = await projectWithLossyFile(a, 'TC3-lossy');
  const lossy = await a.call(`/api/projects/${lossyProject.id}/suggestion`, {
    method: 'PUT', body: { path: 'refs.bib', content: 'whatever\n' },
  });
  check('suggesting against a non-UTF-8 file is refused', lossy.status === 400, `http ${lossy.status}`);

  const stranger = await newUser('tc3b');
  check('a non-member cannot author one',
    (await stranger.call(`/api/projects/${p.id}/suggestion`, { method: 'PUT', body: { path: 'paper.tex', content: 'x\n' } })).status === 403);

  // The brief's original check re-read `author_key` by importing db.js into
  // this process and querying the row directly — which cannot work here,
  // because scripts/e2e-regressions.sh gives this suite its own TEXFLEET_DATA
  // (line 49), separate from the server's, so a row the server wrote is
  // invisible to a db.js imported into THIS process. And author_key is not
  // returned by any REST response, so it cannot be re-read over HTTP either.
  //
  // What's tested instead is the property author_key exists to guarantee:
  // two accounts sharing a display name must not share a suggestion slot.
  // Registration enforces uniqueness on email, never on name (auth.js), so
  // two people really can share one — and if the slot were keyed on the
  // display name instead of `user:<id>`, the second account's PUT would
  // silently extend the first account's change-set rather than opening its
  // own. `raw` is used directly (not newUser) so both accounts can be given
  // the identical `name`.
  const dupName = `dup-name-${uniq}`;
  const emailA = `tc3-dup-a-${uniq}@example.com`;
  const emailB = `tc3-dup-b-${uniq}@example.com`;
  const regA = await raw('/api/auth/register', { method: 'POST', body: { email: emailA, name: dupName, password: 'texfleet-dev-1' } });
  const regB = await raw('/api/auth/register', { method: 'POST', body: { email: emailB, name: dupName, password: 'texfleet-dev-1' } });
  check('setup: both accounts register under the same display name',
    regA.ok && regB.ok, `${regA.status} / ${regB.status}`);
  const cookieA = (regA.headers.get('set-cookie') ?? '').split(';')[0];
  const cookieB = (regB.headers.get('set-cookie') ?? '').split(';')[0];
  const callAs = (cookie) => async (path, opts = {}) => {
    const res = await raw(path, opts, cookie);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
    return { status: res.status, ok: res.ok, json };
  };
  const dupA = callAs(cookieA), dupB = callAs(cookieB);

  const p2 = (await a.call('/api/projects', { method: 'POST', body: { name: 'shared-name project' } })).json;
  await a.call(`/api/projects/${p2.id}/file`, { method: 'PUT', body: { path: 'paper.tex', content: 'one\ntwo\n' } });
  await a.call(`/api/projects/${p2.id}/share`, { method: 'POST', body: { email: emailA } });
  await a.call(`/api/projects/${p2.id}/share`, { method: 'POST', body: { email: emailB } });

  const madeA = await dupA(`/api/projects/${p2.id}/suggestion`, { method: 'PUT', body: { path: 'paper.tex', content: 'ONE\ntwo\n' } });
  const madeB = await dupB(`/api/projects/${p2.id}/suggestion`, { method: 'PUT', body: { path: 'paper.tex', content: 'one\nTWO\n' } });
  check('...keyed on the account id, not the display name: two same-named members get two distinct change-sets',
    madeA.status === 200 && madeB.status === 200 && !!madeA.json?.proposal_id && !!madeB.json?.proposal_id
      && madeA.json.proposal_id !== madeB.json.proposal_id,
    `${JSON.stringify(madeA.json)} / ${JSON.stringify(madeB.json)}`);

  const extendA = await dupA(`/api/projects/${p2.id}/suggestion`, { method: 'PUT', body: { path: 'paper.tex', content: 'ONE!\ntwo\n' } });
  check("...and a second PUT from the first account extends ITS OWN change-set, not the other same-named account's",
    extendA.json?.proposal_id === madeA.json?.proposal_id, `${madeA.json?.proposal_id} vs ${extendA.json?.proposal_id}`);
});

await group('#TC4  a hunk is positioned in the live text the way the applier finds it', async () => {
  const { locateHunks } = await import('./web/src/trackedChanges.js');
  const text = ['alpha', 'beta', 'gamma', 'delta'].join('\n') + '\n';
  const files = [{ path: 'p.tex', hunks: [{
    id: 'p.tex#aaaa1111', oldStart: 2, oldLines: 1, newStart: 2, newLines: 1,
    lines: [' alpha', '-beta', '+BETA', ' gamma'], comments: [],
  }] }];

  // proposalId/version/since ride alongside author on every call below, so
  // the pass-through check further down exercises the same call the rest of
  // this group already relies on rather than a bespoke extra one.
  const got = locateHunks(text, files, {
    author: 'user:Someone', proposalId: 'pr_abc123', version: 'v-hash-1', since: '2026-09-01T00:00:00.000Z',
  });
  check('one hunk is located', got.length === 1, JSON.stringify(got).slice(0, 200));
  check('...at the offset of the line it replaces',
    text.slice(got[0].from, got[0].to) === 'beta\n', JSON.stringify(text.slice(got[0].from, got[0].to)));
  check('...carrying the inserted text', got[0].inserted === 'BETA\n', JSON.stringify(got[0].inserted));
  check('...and the removed text', got[0].removed === 'beta\n', JSON.stringify(got[0].removed));
  check('...and it is not a conflict', got[0].conflict === false);

  // Task 5 needs the proposal id and version to accept a hunk, and the
  // timestamp to show a suggestion's age — none of which the brief's own
  // author-only assertions above would catch if the pass-through broke.
  check('...and proposalId/version/since pass through from opts, beside author',
    got[0].proposalId === 'pr_abc123' && got[0].version === 'v-hash-1' && got[0].since === '2026-09-01T00:00:00.000Z'
      && got[0].author === 'user:Someone',
    JSON.stringify(got[0]));

  // The document has drifted: two lines inserted above. The applier finds the
  // hunk by searching outward from oldStart, and so must this.
  const drifted = ['one', 'two', 'alpha', 'beta', 'gamma', 'delta'].join('\n') + '\n';
  const moved = locateHunks(drifted, files, { author: 'user:Someone' });
  check('a drifted hunk is still found', moved[0].conflict === false, JSON.stringify(moved).slice(0, 200));
  check('...at its new offset',
    drifted.slice(moved[0].from, moved[0].to) === 'beta\n', JSON.stringify(drifted.slice(moved[0].from, moved[0].to)));

  // Context gone entirely: a conflict, reported rather than guessed at.
  const rewritten = ['nothing', 'like', 'the', 'original'].join('\n') + '\n';
  check('a hunk whose context is gone is a conflict',
    locateHunks(rewritten, files, { author: 'user:Someone' })[0].conflict === true);
});

await group('#TC6  a file with no trailing newline is located, not dropped', async () => {
  // Driven from REAL structuredPatch output rather than hand-written `lines`,
  // because the bug this group exists for lives in a pseudo-line only jsdiff
  // emits: `\ No newline at end of file`, present in any hunk touching the end
  // of a file that does not end in one. Hand-writing fixtures is exactly how it
  // was missed — every fixture in #TC4 above ends in a newline, and CodeMirror
  // never appends one, so this is ordinary input rather than a corner.
  //
  // The same `diff` the applier uses, resolved the way proposals.js resolves
  // it: the package is a server dependency and is not reachable from the repo
  // root, and a second copy at a different version would defeat the point.
  const { locateHunks } = await import('./web/src/trackedChanges.js');
  const { createRequire } = await import('node:module');
  const { structuredPatch } = createRequire(new URL('./server/src/proposals.js', import.meta.url))('diff');

  const locate = (base, proposed) => {
    const patch = structuredPatch('main.tex', 'main.tex', base, proposed, '', '', { context: 2 });
    return locateHunks(base, [{
      path: 'main.tex',
      hunks: patch.hunks.map((h, i) => ({ id: `main.tex#h${i}`, ...h })),
    }], { author: 'user:Someone' });
  };

  // (a) The LAST line of a newline-less file. `to` overshoots the document by
  // exactly one — the phantom newline the offset table assumes — which is the
  // contract Editor.jsx clamps against. Pinned as a number so a later change
  // to either side cannot drift silently.
  const tail = 'one\ntwo\nthree';
  const t = locate(tail, 'one\ntwo\nTHREE');
  check('an edit to the last line of a newline-less file is located',
    t.length === 1 && t[0].conflict === false, JSON.stringify(t).slice(0, 200));
  check('...at the line it replaces, once clamped to the document',
    tail.slice(t[0].from, Math.min(t[0].to, tail.length)) === 'three',
    JSON.stringify(tail.slice(t[0].from, Math.min(t[0].to, tail.length))));
  check('...with `to` exactly one past the end, never further',
    t[0].to === tail.length + 1, `to=${t[0].to} len=${tail.length}`);

  // (b) The FIRST line of a short newline-less file. The whole file fits inside
  // one context window, so the marker rides in the SAME hunk — and read as a
  // changed line it made the backward scan run to the end, reporting the entire
  // file as removed and putting the span out of range, after which the renderer
  // drew nothing at all.
  const head = locate(tail, 'ONE\ntwo\nthree');
  check('an edit to the first line of a short newline-less file is located',
    head.length === 1 && head[0].conflict === false, JSON.stringify(head).slice(0, 200));
  check('...spanning that line ALONE, not the rest of the file',
    tail.slice(head[0].from, head[0].to) === 'one\n',
    JSON.stringify(tail.slice(head[0].from, head[0].to)));
  check('...and reporting only that line as removed and replaced',
    head[0].removed === 'one\n' && head[0].inserted === 'ONE\n',
    JSON.stringify({ removed: head[0].removed, inserted: head[0].inserted }));

  // The control: the same edit in a file that DOES end in a newline is
  // unchanged by any of the above, so the fix cannot have been a shift.
  const withNl = 'alpha\nbeta\ngamma\n';
  const mid = locate(withNl, 'alpha\nBETA\ngamma\n');
  check('a file that ends in a newline is unaffected',
    withNl.slice(mid[0].from, mid[0].to) === 'beta\n' && mid[0].to <= withNl.length,
    JSON.stringify(withNl.slice(mid[0].from, mid[0].to)));
});

await group('#TC5  accepting a hunk does not resurrect a deleted file', async () => {
  // Driven through the modules directly, like #TC1/#TC2 above, and for the
  // same reason: the suite's TEXFLEET_DATA is a separate directory from the
  // server's, so a project created over REST (owner.call) would be invisible
  // to proposeEdit/resolveHunks imported into THIS process — and,
  // symmetrically, a project created here (a direct row insert) is invisible
  // to the running server, so there is no REST leg to this test at all: the
  // brief's owner.call DELETE and owner.call GET both addressed a project the
  // server has never heard of and would 404 regardless of what happened on
  // disk. The delete is done the same way DELETE /api/projects/:id/file does
  // it internally (server/src/api.js) — deleteFile off disk, then dropDoc so
  // a cached Y.Doc doesn't flush the file straight back — and "gone" is
  // checked the same way, off listFiles, rather than through an HTTP status
  // that can't reach this project.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, deleteFile, listFiles } = await import('./server/src/store.js');
  const { dropProjectDocs, dropDoc } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const pid = `tc5-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'TC5-resurrection', 'doomed.tex');
  ensureProjectDirs(pid);
  // Empty on disk at propose time, deliberately: diffing '' against new content
  // produces a hunk with NO context or removed lines (applyHunk's "pure
  // insertion into empty/new context" branch, which splices unconditionally —
  // no context search, so nothing about it can fail). That is the shape that
  // actually resurrects a deleted file, and the reason is the SAME empty
  // string appears on both sides of the bug: once the file is gone,
  // resolveHunks' read of the live text (getTextContentChecked) throws and is
  // caught into `text = ''` — indistinguishable, to applyHunk, from a file
  // that is merely new and empty. A hunk with real context (e.g. a one-word
  // substitution on a non-empty file) is a poor reproduction here: applyHunk's
  // context search against that same empty string fails on its own and
  // reports 'conflict' by accident, which would make this test pass whether
  // or not the presence guard exists. Verified with `diff`'s structuredPatch
  // directly: base '' vs 'resurrected content\n' yields exactly one hunk,
  // `{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+resurrected content"] }`
  // — no ' ' or '-' line, so oldBlock is empty and the insertion branch fires.
  writeFileContent(pid, 'doomed.tex', Buffer.from(''));
  dropProjectDocs(pid);

  const opened = await proposeEdit(pid, 'user:tc5', 'doomed.tex', 'resurrected content\n', 'edit', 'user:tc5');
  const detail = await proposalDetail(pid, opened.proposal_id);
  const h = detail.files.flatMap((f) => f.hunks)[0];

  deleteFile(pid, 'doomed.tex');
  dropDoc(pid, 'doomed.tex');
  const gone = () => !listFiles(pid).some((x) => x.path === 'doomed.tex');
  check('setup: the file is deleted', gone(), JSON.stringify(listFiles(pid)));

  const res = await resolveHunks(pid, opened.proposal_id, { [h.id]: 'accept' }, 'user:tc5', detail.version);
  check('accepting against the deleted path is a CONFLICT', res.outcome?.[h.id] === 'conflict', JSON.stringify(res).slice(0, 300));
  check('...and the file stays gone', gone());
  check('...and the hunk is still undecided, so it can be dealt with deliberately',
    res.remaining === 1, String(res.remaining));
});

await group('#TC5b  rejecting a hunk against a deleted file is honoured, not forced into conflict', async () => {
  // Same shape as #TC5 immediately above, and for the same reasons (module
  // imports rather than REST, an empty base so the single hunk is a pure
  // insertion, delete mirrored via deleteFile+dropDoc) — but the reviewer
  // decides REJECT this round instead of accept. Fix-round-1 found the
  // presence guard as first written swept BOTH decisions on a missing path
  // into 'conflict', and a reject is not the case the guard exists for: it
  // writes nothing to any document and cannot resurrect anything, so folding
  // it out of `proposed` is exactly as safe here as on any other path. Forcing
  // it to conflict meant such a hunk could never be resolved at all — accept
  // conflicts (correctly) and reject conflicted too, so the change-set could
  // never close.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, deleteFile, listFiles } = await import('./server/src/store.js');
  const { dropProjectDocs, dropDoc } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const pid = `tc5b-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'TC5b-reject-deleted', 'doomed.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'doomed.tex', Buffer.from(''));
  dropProjectDocs(pid);

  const opened = await proposeEdit(pid, 'user:tc5b', 'doomed.tex', 'resurrected content\n', 'edit', 'user:tc5b');
  const detail = await proposalDetail(pid, opened.proposal_id);
  const h = detail.files.flatMap((f) => f.hunks)[0];

  deleteFile(pid, 'doomed.tex');
  dropDoc(pid, 'doomed.tex');
  const gone = () => !listFiles(pid).some((x) => x.path === 'doomed.tex');
  check('setup: the file is deleted', gone(), JSON.stringify(listFiles(pid)));

  const res = await resolveHunks(pid, opened.proposal_id, { [h.id]: 'reject' }, 'user:tc5b', detail.version);
  check('rejecting against the deleted path is honoured, not forced into CONFLICT',
    res.outcome?.[h.id] === 'rejected', JSON.stringify(res).slice(0, 300));
  check('...and the file stays gone', gone());
  check('...and remaining drops (this proposal had one hunk, so it drops to zero)',
    res.remaining === 0, String(res.remaining));

  const after = await proposalDetail(pid, opened.proposal_id);
  check('...and the hunk is absent from the recomputed diff',
    after.files.flatMap((f) => f.hunks).length === 0, String(after.files.flatMap((f) => f.hunks).length));
});

await group('#TC7  a resolve that decides nothing writes nothing, and the route is metered', async () => {
  // The whole of this group is over REST, deliberately: #TC1/#TC1b drive
  // resolveHunks as a module, so until now the ROUTE — its quota, its status
  // codes, and the snapshot the handler's callee takes — had no coverage
  // outside Chromium at all.
  //
  // The bug it pins was measured on this branch. resolveHunks took a
  // full-project takeSnapshot unconditionally, before the decisions were
  // partitioned, and the route carried no opQuota. Because the incremental
  // route deliberately leaves the change-set OPEN, and because a call that
  // decides nothing changes neither blob, the version did not move and the
  // IDENTICAL request replayed for ever: ten empty-decision calls wrote ten
  // snapshots and 2,000,480 bytes, and at TEXFLEET_SNAPSHOT_KEEP=5 six of them
  // evicted a snapshot labelled BEFORE-THE-BIG-DELETE. Any member could throw
  // away a project's whole retained revert history through the review UI's own
  // button.
  const a = await newUser('tc7');
  const p = (await a.call('/api/projects', { method: 'POST', body: { name: `incremental review ${uniq}` } })).json;
  const L = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
  await a.call(`/api/projects/${p.id}/file`,
    { method: 'PUT', body: { path: 'paper.tex', content: L(30).join('\n') + '\n' } });
  // three well-separated edits, so the diff is three hunks and not one
  const edited = L(30);
  edited[2] = 'CHANGED THREE';
  edited[14] = 'CHANGED FIFTEEN';
  edited[26] = 'CHANGED TWENTYSEVEN';
  const made = await a.call(`/api/projects/${p.id}/suggestion`,
    { method: 'PUT', body: { path: 'paper.tex', content: edited.join('\n') + '\n', title: 'three edits' } });
  const pid = made.json?.proposal_id;
  check('setup: the change-set opened over REST', !!pid, JSON.stringify(made.json).slice(0, 200));

  const detail = () => a.api(`/api/projects/${p.id}/proposals/${pid}`);
  const hunkIds = async () => (await detail()).files.flatMap((f) => f.hunks).map((h) => h.id);
  // The snapshot list is the observable this group turns on. A PUT /file takes
  // no pre-write snapshot (unlike a delete, a restore or a compile), and this
  // project has never compiled, so the count starts at zero and every change
  // in it below is one this route caused.
  const snaps = async () => ((await a.api(`/api/projects/${p.id}/snapshots`)) ?? []).length;
  const text = async () => (await a.api(`/api/projects/${p.id}/file?path=paper.tex`)).content;
  const resolveHunksAs = (u, body) =>
    u.call(`/api/projects/${p.id}/proposals/${pid}/resolve-hunks`, { method: 'POST', body });

  const d0 = await detail();
  const ids = await hunkIds();
  check('setup: three hunks', ids.length === 3, String(ids.length));
  const s0 = await snaps();
  check('setup: no snapshots yet', s0 === 0, String(s0));

  // ---- a no-op call ----
  const noop = await resolveHunksAs(a, { decisions: {}, version: d0.version });
  check('an empty decisions map is accepted and decides nothing',
    noop.status === 200 && Object.keys(noop.json?.outcome ?? {}).length === 0, `http ${noop.status} ${JSON.stringify(noop.json).slice(0, 200)}`);
  check('...leaving the change-set open with all three hunks', noop.json?.remaining === 3, String(noop.json?.remaining));
  check('...and it takes NO snapshot', (await snaps()) === s0, `${s0} -> ${await snaps()}`);
  // The replay itself: the version is unmoved, so the identical request is
  // accepted again — which is exactly why it must be free.
  const d1 = await detail();
  check('...and the version is unmoved, so the same request replays', d1.version === d0.version, `${d0.version} -> ${d1.version}`);
  const noop2 = await resolveHunksAs(a, { decisions: {}, version: d0.version });
  check('...and the replay still takes no snapshot',
    noop2.status === 200 && (await snaps()) === s0, `http ${noop2.status}, snapshots ${await snaps()}`);

  // ---- decisions that name nothing ----
  const bogus = await resolveHunksAs(a, { decisions: { 'paper.tex#deadbeef': 'accept' }, version: d0.version });
  check('a hunk id that names nothing is refused, not silently ignored',
    bogus.status === 400 && Array.isArray(bogus.json?.unknown) && bogus.json.unknown.includes('paper.tex#deadbeef'),
    `http ${bogus.status} ${JSON.stringify(bogus.json).slice(0, 200)}`);
  const badValue = await resolveHunksAs(a, { decisions: { [ids[0]]: 'Accept' }, version: d0.version });
  check('...and so is a decision that is neither accept nor reject',
    badValue.status === 400 && (badValue.json?.unknown ?? []).includes(ids[0]),
    `http ${badValue.status} ${JSON.stringify(badValue.json).slice(0, 200)}`);
  check('...neither of which took a snapshot either', (await snaps()) === s0, String(await snaps()));

  // ---- a pure-reject round ----
  const before = await text();
  const rej = await resolveHunksAs(a, { decisions: { [ids[0]]: 'reject' }, version: d0.version });
  check('rejecting a hunk is recorded', rej.json?.outcome?.[ids[0]] === 'rejected', JSON.stringify(rej.json).slice(0, 200));
  check('...and writes nothing to the document', (await text()) === before);
  check('...so it takes no snapshot either: a reject touches no file',
    (await snaps()) === s0, `${s0} -> ${await snaps()}`);
  const d2 = await detail();
  check('...but it DID move the version, so this one cannot be replayed',
    d2.version !== d0.version, `${d0.version} -> ${d2.version}`);

  // ---- an accept ----
  const acc = await resolveHunksAs(a, { decisions: { [ids[1]]: 'accept' }, version: d2.version });
  check('accepting a hunk applies it', acc.json?.outcome?.[ids[1]] === 'applied', JSON.stringify(acc.json).slice(0, 200));
  check('...and it reaches the live document', (await text()).includes('CHANGED FIFTEEN'));
  check('...and THAT is the call that earns a snapshot',
    (await snaps()) === s0 + 1, `${s0} -> ${await snaps()}`);
  check('...one snapshot, not one per decision so far',
    (await snaps()) === 1, String(await snaps()));

  // ---- a real decision alongside an unrecognised one ----
  const d3 = await detail();
  const last = (await hunkIds())[0];
  const mixed = await resolveHunksAs(a, { decisions: { [last]: 'accept', 'paper.tex#nope': 'reject' }, version: d3.version });
  check('a call that decides something reports the ids that decided nothing',
    mixed.json?.outcome?.[last] === 'applied' && (mixed.json?.unknown ?? []).includes('paper.tex#nope'),
    JSON.stringify(mixed.json).slice(0, 250));
  check('...and settling the last hunk closes the change-set',
    mixed.json?.status === 'applied' && mixed.json?.remaining === 0, JSON.stringify(mixed.json).slice(0, 200));

  // ---- the quota ----
  // A FRESH user with their own project: the budget is per principal, and `a`
  // has spent several of theirs above. The loop replays the EMPTY-decisions
  // call on purpose — that is the request the finding was written about, and
  // it is now free of everything except this quota, so the quota is the only
  // thing that can stop it.
  const quota = Number(process.env.TF_RESOLVE_QUOTA ?? 0);
  if (!quota) {
    skip('resolve-hunks quota',
      'set TEXFLEET_RESOLVE_QUOTA=12 on the server and TF_RESOLVE_QUOTA=12 here (smaller and the checks above spend their own budget first)');
  } else {
    const u = await newUser('tc7q');
    const p2 = (await u.call('/api/projects', { method: 'POST', body: { name: `review quota ${uniq}` } })).json;
    await u.call(`/api/projects/${p2.id}/file`, { method: 'PUT', body: { path: 'q.tex', content: 'one\ntwo\n' } });
    const m2 = await u.call(`/api/projects/${p2.id}/suggestion`, { method: 'PUT', body: { path: 'q.tex', content: 'one\nTWO\n' } });
    const v2 = (await u.api(`/api/projects/${p2.id}/proposals/${m2.json.proposal_id}`)).version;
    const statuses = [];
    for (let i = 0; i < quota + 1; i++) {
      statuses.push(await u.status(`/api/projects/${p2.id}/proposals/${m2.json.proposal_id}/resolve-hunks`,
        { method: 'POST', body: { decisions: {}, version: v2 } }));
    }
    // Both halves matter. "the next one is 429" alone would pass against an
    // opQuota call with the wrong arity — `max` undefined makes every call
    // look over budget — which is the exact defect the plan shipped for the
    // sibling suggestion quota and a human caught by hand.
    check(`${quota} resolve-hunks calls go through`, statuses.slice(0, quota).every((c) => c === 200), statuses.join(','));
    check('...and the next one is 429', statuses[quota] === 429, statuses.join(','));
    // A third account, made a member of the SAME project whose budget was just
    // exhausted: the bucket is `resolvehunks:user:<id>`, so this must go
    // through. Keyed on the project instead, one reviewer would lock out their
    // coauthors.
    const bystander = await newUser('tc7r');
    await u.call(`/api/projects/${p2.id}/share`, { method: 'POST', body: { email: bystander.email } });
    check('...and the budget is per principal: another member of the same project still reviews',
      (await bystander.status(`/api/projects/${p2.id}/proposals/${m2.json.proposal_id}/resolve-hunks`,
        { method: 'POST', body: { decisions: {}, version: v2 } })) === 200);
  }
});

await group('#TC8  the suggestion quota exists and bites', async () => {
  // TEXFLEET_SUGGEST_QUOTA had no test anywhere, and it is the knob whose
  // opQuota call arity the plan got wrong — `opQuota('suggest:<id>', MAX)`
  // against a real `(name, principal, max, windowMs, now)` puts the ceiling in
  // the `principal` slot and leaves `max` undefined, so `ts.length >= undefined`
  // is false for ever. An implementer caught it by hand.
  //
  // BOTH checks below are load-bearing, and which one catches that mistake
  // depends on how the refusal is spelled — measured, by reintroducing the bad
  // arity on this branch. Against the plan's `if (over)` (the returned object is
  // truthy) it 429s EVERY call, and the first check catches it. Against the
  // route's actual `if (!budget.ok)` the quota simply never bites: nine calls,
  // nine 200s, and only the second check notices. Neither alone is enough.
  const quota = Number(process.env.TF_SUGGEST_QUOTA ?? 0);
  if (!quota) {
    skip('suggestion quota', 'set TEXFLEET_SUGGEST_QUOTA=8 on the server and TF_SUGGEST_QUOTA=8 here');
    return;
  }
  const u = await newUser('tc8');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: `suggest quota ${uniq}` } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'paper.tex', content: 'alpha\nbeta\n' } });
  const statuses = [];
  for (let i = 0; i < quota + 1; i++) {
    // Each call extends the SAME change-set (one open per author), which is
    // what suggest mode's debounce does — so this is the shape of the traffic
    // the quota is for, not an artificial one.
    statuses.push(await u.status(`/api/projects/${p.id}/suggestion`,
      { method: 'PUT', body: { path: 'paper.tex', content: `alpha\nBETA ${i}\n` } }));
  }
  check(`${quota} suggestions go through`, statuses.slice(0, quota).every((c) => c === 200), statuses.join(','));
  check('...and the next one is 429', statuses[quota] === 429, statuses.join(','));
  const other = await newUser('tc8b');
  await u.call(`/api/projects/${p.id}/share`, { method: 'POST', body: { email: other.email } });
  check('...and the budget is per user, not per project',
    (await other.status(`/api/projects/${p.id}/suggestion`,
      { method: 'PUT', body: { path: 'paper.tex', content: 'ALPHA\nbeta\n' } })) === 200);
});

await group('#TC9  the pre-write snapshot moved above the loop, closing the lost-update window', async () => {
  // The final whole-branch review of track-changes found the pre-write
  // snapshot in resolveHunks' apply loop taken LAZILY, from inside the loop,
  // at the single line about to write to the live document: `if (changed) {
  // await snapshotBeforeWriting(); ... setTextContent(...) }`. That put an
  // `await` between this loop's read of the live document
  // (getTextContentChecked) and its write back (setTextContent) — a sequence
  // that used to be entirely synchronous, one tick, no window. takeSnapshot
  // walks every text file in the project and awaits two INSERTs, so the
  // window scaled with project size, not with the hunk being applied. The two
  // proposal locks held around the whole function exclude another resolve and
  // a propose_edit; they exclude nothing else — not the sync WebSocket, not
  // MCP write_file, not the assistant, not a git pull. Anything any of those
  // did to this Y.Doc during that window was silently discarded: `text` had
  // already been read before the await, and setTextContent replaces the WHOLE
  // document with whatever `text` holds. That fails toward lost keystrokes.
  //
  // The fix hoists the snapshot above the loop, gated on the round containing
  // at least one ACCEPT rather than on whether the loop actually wrote
  // anything. Two things follow, and both are pinned below rather than only
  // reasoned about:
  //
  // (1) BEHAVIOUR: a round whose every planned accept turns out to conflict
  // now takes a snapshot #TC7's economy would have shown as zero — that is
  // the accepted cost of closing the window, one snapshot per round that
  // genuinely attempted a write, bounded by TEXFLEET_RESOLVE_QUOTA. #TC7's own
  // no-op/pure-reject/plain-accept assertions are unchanged by this fix and
  // are not repeated here.
  //
  // (2) STRUCTURE: a timing race cannot be reproduced in this suite without
  // an artificial delay, so what is actually checked is the source shape that
  // makes the race impossible — the same kind of assertion #SY6 makes for
  // syncws.js's removed `catch { ok = false }`. There must be exactly one
  // takeSnapshot call site in this file, positioned before the apply loop
  // (not inside it), and no `await` may appear anywhere between the loop's
  // live-document read and its write back.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent, deleteFile, listFiles } = await import('./server/src/store.js');
  const { dropProjectDocs, dropDoc } = await import('./server/src/ydocs.js');
  const { proposeEdit, proposalDetail, resolveHunks } = await import('./server/src/proposals.js');
  const { listSnapshots } = await import('./server/src/history.js');

  // ---- (1) behaviour: an all-conflict round still costs one snapshot ----
  //
  // Driven through the modules directly, like #TC5/#TC5b above and for the
  // same reason: the suite's TEXFLEET_DATA is a different directory from the
  // server's, so a project made here has no REST leg. The construction is
  // #TC5's: an empty base at propose time makes the diff a pure insertion (no
  // context to fail on its own), so the ONLY thing that can make this accept
  // conflict is the presence guard — a path the project no longer has —
  // rather than an accidental context-search failure.
  const pid = `tc9-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'TC9-all-conflict', 'doomed.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'doomed.tex', Buffer.from(''));
  dropProjectDocs(pid);

  const opened = await proposeEdit(pid, 'user:tc9', 'doomed.tex', 'never lands\n', 'edit', 'user:tc9');
  const detail = await proposalDetail(pid, opened.proposal_id);
  const h = detail.files.flatMap((f) => f.hunks)[0];
  check('setup: one hunk to accept', !!h, JSON.stringify(detail.files).slice(0, 200));

  deleteFile(pid, 'doomed.tex');
  dropDoc(pid, 'doomed.tex');
  const gone = () => !listFiles(pid).some((x) => x.path === 'doomed.tex');
  check('setup: the file is deleted', gone(), JSON.stringify(listFiles(pid)));

  const before = (await listSnapshots(pid)).length;
  check('setup: no snapshots yet', before === 0, String(before));

  const res = await resolveHunks(pid, opened.proposal_id, { [h.id]: 'accept' }, 'user:tc9', detail.version);
  check('the accept conflicts: the path is gone', res.outcome?.[h.id] === 'conflict', JSON.stringify(res).slice(0, 300));
  const after = (await listSnapshots(pid)).length;
  check('...and the round still takes exactly one snapshot, even though nothing landed',
    after === before + 1, `${before} -> ${after}`);

  // base_json/proposed_json come back byte-identical for this path (the
  // conflicting accept is folded right back into `proposed`, same as it went
  // in), so the version is unmoved and the SAME request can be resolved
  // again — unlike #TC7's no-op replay, this one is not free: it plans an
  // accept again, so it snapshots again.
  const res2 = await resolveHunks(pid, opened.proposal_id, { [h.id]: 'accept' }, 'user:tc9', detail.version);
  check('a repeated all-conflict round is accepted (the version really did not move)',
    res2.outcome?.[h.id] === 'conflict', JSON.stringify(res2).slice(0, 300));
  const after2 = (await listSnapshots(pid)).length;
  check('...and it takes another snapshot: the gate is "an accept was planned", not "one ever landed"',
    after2 === before + 2, `${before} -> ${after2}`);

  // ---- (2) structure: no await between the read and the write ----
  const propsSrc = readFileSync(new URL('./server/src/proposals.js', import.meta.url), 'utf8');
  const snapshotCalls = propsSrc.match(/\btakeSnapshot\(/g) ?? [];
  check('exactly one takeSnapshot call site remains in proposals.js',
    snapshotCalls.length === 1, String(snapshotCalls.length));
  const loopAt = propsSrc.indexOf('for (const { f, accepted, rejected, undecided } of planned)');
  const snapshotAt = propsSrc.indexOf('takeSnapshot(');
  const readAt = propsSrc.indexOf('getTextContentChecked(projectId, f.path)');
  const writeAt = propsSrc.indexOf('setTextContent(projectId, f.path,');
  check('the read and the write markers are both found, in order',
    loopAt !== -1 && snapshotAt !== -1 && readAt !== -1 && writeAt !== -1 && readAt < writeAt,
    `loop@${loopAt} snapshot@${snapshotAt} read@${readAt} write@${writeAt}`);
  // Weaker than its name suggests, and deliberately kept anyway: this compares
  // TEXTUAL positions, not call-graph shape. The bug it is named after —
  // a snapshot helper defined above the loop but INVOKED lazily inside it —
  // satisfies it, and was measured passing against the pre-fix source. The
  // check below is the one that discriminates; this one pins today's layout so
  // a future reader is not misled about which is which.
  check('the one takeSnapshot call site is textually before the apply loop',
    snapshotAt < loopAt && loopAt < readAt, `snapshot@${snapshotAt} loop@${loopAt} read@${readAt}`);
  // Comments stripped before the scan, the same way #EN4 strips App.jsx before
  // matching `thread-quote` — this fix's own comments say "await" in prose
  // (explaining what must NOT be there), and a raw scan would fail against its
  // own documentation rather than against code.
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const strippedSrc = strip(propsSrc);
  const strippedReadAt = strippedSrc.indexOf('getTextContentChecked(projectId, f.path)');
  const strippedWriteAt = strippedSrc.indexOf('setTextContent(projectId, f.path,');
  const betweenReadAndWrite = strippedSrc.slice(strippedReadAt, strippedWriteAt);
  check('nothing awaits between the live-document read and the write back',
    strippedReadAt !== -1 && strippedWriteAt !== -1 && strippedReadAt < strippedWriteAt && !/\bawait\b/.test(betweenReadAndWrite),
    'an await here reopens the lost-update window this fix closes — this is the honest instrument for a race that cannot be timed in this suite');
});

await group('#SG1  a saved draft becomes edits on a freshly seeded fork', async () => {
  const { seedEdits } = await import('./web/src/suggestFork.js');

  // One hunk: replace lines 1-1 with new text. Offsets are into `text`.
  const one = [{ from: 0, to: 2, inserted: 'A\n', removed: 'a\n', conflict: false }];
  const e1 = seedEdits('a\nb\n', one);
  check('one hunk becomes one edit',
    e1.length === 1 && e1[0].from === 0 && e1[0].to === 2 && e1[0].insert === 'A\n');

  // Two hunks must come back bottom-up, or applying the first shifts the second.
  const two = [
    { from: 0, to: 2, inserted: 'A\n', removed: 'a\n', conflict: false },
    { from: 4, to: 6, inserted: 'C\n', removed: 'c\n', conflict: false },
  ];
  const e2 = seedEdits('a\nb\nc\n', two);
  check('edits come back bottom-up', e2.length === 2 && e2[0].from === 4 && e2[1].from === 0);

  // A hunk whose context could not be found has from/to of 0 and must be
  // skipped — applying it would splice its text over the head of the file.
  const withConflict = [
    { from: 0, to: 0, inserted: 'X\n', removed: '', conflict: true },
    { from: 2, to: 4, inserted: 'B\n', removed: 'b\n', conflict: false },
  ];
  const e3 = seedEdits('a\nb\n', withConflict);
  check('a conflicted hunk is skipped', e3.length === 1 && e3[0].from === 2);

  // The phantom newline: a hunk on the last line of a file that does not end
  // in one reports `to` as text.length + 1. Unclamped, this throws in Y.Text.
  const tail = [{ from: 2, to: 4, inserted: 'B\n', removed: 'b', conflict: false }];
  const e4 = seedEdits('a\nb', tail);
  check('to is clamped to the text length', e4.length === 1 && e4[0].to === 3);

  // `inserted` always ends in a newline for the line it stands for, whether or
  // not the DRAFT ends in one — so it has to be trimmed for a draft that does
  // not, and left alone for a draft that does. Those are two different facts
  // and `noNewlineNew` is the only thing that separates them; the clamp above
  // is about the BASE and answers neither. Same base text, same span, opposite
  // draft endings, opposite answers.
  const tailNoNl = [{ from: 2, to: 4, inserted: 'B\n', removed: 'b', conflict: false, noNewlineNew: true }];
  check('a draft with no trailing newline has the fabricated one trimmed',
    seedEdits('a\nb', tailNoNl)[0].insert === 'B', JSON.stringify(seedEdits('a\nb', tailNoNl)));
  const tailNl = [{ from: 2, to: 4, inserted: 'B\n', removed: 'b', conflict: false, noNewlineNew: false }];
  check('...and a draft that DOES end in one keeps it',
    seedEdits('a\nb', tailNl)[0].insert === 'B\n', JSON.stringify(seedEdits('a\nb', tailNl)));

  // Two hunks that would overlap after clamping are not both applied: the
  // second would splice into text the first has already replaced.
  const overlap = [
    { from: 0, to: 4, inserted: 'X\n', removed: 'a\nb\n', conflict: false },
    { from: 2, to: 4, inserted: 'Y\n', removed: 'b\n', conflict: false },
  ];
  check('overlapping hunks yield one edit', seedEdits('a\nb\n', overlap).length === 1);

  // A pure insertion: `to === from`, something inserted. locateHunks emits
  // this shape for a line added into the middle of a file — nothing to
  // delete, only to insert. Nothing above produces one.
  const insertion = [{ from: 3, to: 3, inserted: 'NEW\n', removed: '', conflict: false }];
  const e5 = seedEdits('a\nb\nc\n', insertion);
  check('a pure insertion survives',
    e5.length === 1 && e5[0].from === 3 && e5[0].to === 3 && e5[0].insert === 'NEW\n',
    JSON.stringify(e5));

  // A pure deletion: `insert === ''`, `to > from`. locateHunks emits this
  // shape for a line removed outright. The conflicted record above is also
  // `{0,0}` but is filtered by the conflict guard before it ever reaches the
  // applier's delete-only path, so nothing above exercises this either.
  const deletion = [{ from: 2, to: 4, inserted: '', removed: 'b\n', conflict: false }];
  const e6 = seedEdits('a\nb\nc\n', deletion);
  check('a pure deletion survives',
    e6.length === 1 && e6[0].from === 2 && e6[0].to === 4 && e6[0].insert === '',
    JSON.stringify(e6));

  // A record whose span cannot fit this text at all — more than the one
  // phantom newline past the end a newline-less last line accounts for — is
  // not a stale offset to clamp, it is a hunk located against a different
  // text than this one. Editor.jsx's decoration pass refuses the same record
  // the same way, before it ever clamps (Editor.jsx:176); mirrored here.
  const stale = [{ from: 100, to: 104, inserted: 'X\n', removed: 'zz\n', conflict: false }];
  const e7 = seedEdits('a\nb\n', stale);
  check('a hunk whose span cannot fit this text at all is refused, not clamped',
    e7.length === 0, JSON.stringify(e7));

  // A hunk that neither deletes nor inserts must not be emitted: kept, it
  // would claim the overlap floor below and silently drop a real edit behind
  // it, leaving a fork the next flush sends as the unchanged shared text.
  const noop = [{ from: 2, to: 2, inserted: '', removed: '', conflict: false }];
  const e8 = seedEdits('a\nb\n', noop);
  check('a zero-width no-op hunk is skipped, not emitted', e8.length === 0, JSON.stringify(e8));

  // Two hunks that are ADJACENT, not overlapping — the first's `to` equals
  // the second's `from` — must both survive: half-open ranges do not overlap
  // at a shared boundary. This pins `>` rather than `>=` in the overlap
  // filter; `>=` silently drops the earlier of any adjacent pair and passes
  // every other check in this group.
  const adjacent = [
    { from: 0, to: 2, inserted: 'A\n', removed: 'a\n', conflict: false },
    { from: 2, to: 4, inserted: 'B\n', removed: 'b\n', conflict: false },
  ];
  const e9 = seedEdits('a\nb\n', adjacent);
  check('adjacent (non-overlapping) hunks both survive', e9.length === 2, JSON.stringify(e9));
});

await group('#SG2  a draft round-trips through a real diff, on every trailing-newline combination', async () => {
  // #SG1 drives seedEdits on hand-built records. That cannot reach this bug:
  // the two draft endings produce BYTE-IDENTICAL hand-written fixtures, because
  // locateHunks appends a newline to every new-side line either way and the
  // only thing that distinguishes them is jsdiff's `\ No newline at end of
  // file` marker — which exists solely in real diff output. So this group runs
  // the whole pipeline: structuredPatch -> locateHunks -> seedEdits -> the
  // applier, and asserts the fork ends up holding the draft EXACTLY.
  //
  // Keying the trim on the clamp (`h.to > len`, a fact about the BASE) instead
  // of on the marker (a fact about the DRAFT) was measured wrong in both
  // directions over tens of thousands of generated pairs: it dropped a newline
  // the author typed by pressing Enter at the end of a file, and it put back
  // one the author had deleted.
  // Resolved through the server's own package the way #TC6 does, NOT by
  // reaching into `server/node_modules/diff/libesm/`. That path is the
  // package's internal build layout, which it is free to change; the package
  // is a server dependency and is not reachable from the repo root, so
  // createRequire against server/package.json is the sanctioned way to it.
  const { createRequire } = await import('node:module');
  const { structuredPatch } = createRequire(new URL('./server/package.json', import.meta.url))('diff');
  const { locateHunks } = await import('./web/src/trackedChanges.js');
  const { seedEdits } = await import('./web/src/suggestFork.js');

  // Exactly what Editor.jsx's fork seeding does with these edits, bottom-up.
  const apply = (text, edits) => {
    let out = text;
    for (const e of edits) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
    return out;
  };
  const roundTrip = (base, draft) => {
    const p = structuredPatch('f', 'f', base, draft, '', '', { context: 2 });
    const files = [{ path: 'f', hunks: p.hunks.map((h, i) => ({ ...h, id: `h${i}` })) }];
    return apply(base, seedEdits(base, locateHunks(base, files, {})));
  };

  const CASES = [
    ['base and draft both lack a trailing newline', 'one\ntwo\nthree', 'one\ntwo\nTHREE'],
    ['the draft ADDS a trailing newline the base lacks', 'one\ntwo\nthree', 'one\ntwo\nthree\n'],
    ['the draft REMOVES the trailing newline the base has', 'one\ntwo\nthree\n', 'one\ntwo\nthree'],
    ['base and draft both end in a newline', 'one\ntwo\nthree\n', 'one\ntwo\nTHREE\n'],
    ['a line appended to a base with no trailing newline', 'one\ntwo\nthree', 'one\ntwo\nthree\nfour'],
    ['the last line of a newline-less base deleted', 'one\ntwo\nthree', 'one\ntwo'],
    // Trailing CONTEXT after the change is what separates "the marker is about
    // this record's text" from "the marker is about a later line". The marker
    // sits on the hunk's LAST line, while `inserted` holds only the changed
    // CORE, so a marker must only be believed when the core runs to the end of
    // that side. These two cases are the ones that pin it: the change is near
    // enough to the end that its hunk carries the marker, but far enough that
    // trailing context follows the core. Believe the marker there and the
    // newline BETWEEN the change and its trailing context disappears —
    // `four\nfive` becomes `fourfive`, in the middle of the file.
    //
    // A change on the very last line does NOT discriminate this (no trailing
    // context), and neither does one far enough back that its hunk misses the
    // marker altogether. Both were tried and both passed against the bug.
    ['the second-to-last line of a file with no trailing newline',
      'one\ntwo\nthree\nfour\nfive\nsix', 'one\ntwo\nthree\nfour\nFIVE\nsix'],
    ['the third-to-last line of a file with no trailing newline',
      'one\ntwo\nthree\nfour\nfive\nsix', 'one\ntwo\nthree\nFOUR\nfive\nsix'],
    ['two separate changes, the file ending without a newline',
      'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine',
      'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nNINE'],
  ];
  for (const [name, base, draft] of CASES) {
    const got = roundTrip(base, draft);
    check(name, got === draft, `want ${JSON.stringify(draft)} got ${JSON.stringify(got)}`);
  }

  // ---- the DRIFT case: the fork is not the text the hunks were located against
  //
  // Every case above locates and seeds against the same string, which is the
  // one thing this module says is NOT guaranteed: draftHunks are located
  // against the copy the last fetch returned, while seedEdits runs against the
  // live fork at the moment suggest mode is entered. A coauthor's edit, an
  // agent's write, or this reader's own EDIT-mode typing lands in between.
  //
  // With the trim keyed on `noNewlineNew` alone, a hunk on the last line of a
  // newline-less file deleted the line break between the suggested line and
  // whatever had since been appended — gluing them, and then filing the glued
  // text as the change-set's proposed content.
  const seedInto = (base, draft, fork) => {
    const p = structuredPatch('f', 'f', base, draft, '', '', { context: 2 });
    const files = [{ path: 'f', hunks: p.hunks.map((h, i) => ({ ...h, id: `h${i}` })) }];
    return apply(fork, seedEdits(fork, locateHunks(base, files, {})));
  };
  check('a hunk seeded into a fork that has GAINED a line keeps the line break',
    seedInto('one\ntwo\nthree', 'one\ntwo\nTHREE', 'one\ntwo\nthree\nfour')
      === 'one\ntwo\nTHREE\nfour',
    JSON.stringify(seedInto('one\ntwo\nthree', 'one\ntwo\nTHREE', 'one\ntwo\nthree\nfour')));
  // ...and the case that must keep trimming, so the guard is not simply "never
  // trim": here the span DOES reach the end of the fork.
  check('...while a draft that drops the final newline still has it trimmed',
    seedInto('one\ntwo\nthree\n', 'one\ntwo\nthree', 'one\ntwo\nthree\n')
      === 'one\ntwo\nthree',
    JSON.stringify(seedInto('one\ntwo\nthree\n', 'one\ntwo\nthree', 'one\ntwo\nthree\n')));
});

await group('#DM1  a suggest-mode fork knows which text the reader typed', async () => {
  // The rule underneath the marks a reader sees while drafting. Driven against
  // real Yjs rather than a fixture, because the whole claim is about how Yjs
  // stamps structs with the creating client — a hand-built object would assert
  // my belief about that instead of the behaviour.
  const { createRequire } = await import('node:module');
  const Y = createRequire(new URL('./web/package.json', import.meta.url))('yjs');
  const { localRanges } = await import('./web/src/draftMarks.js');

  // Exactly how Editor.jsx builds the fork: a true fork of the shared doc,
  // with remote updates forwarded in under an explicit origin.
  const makeFork = (text) => {
    const shared = new Y.Doc();
    shared.getText('content').insert(0, text);
    const fork = new Y.Doc();
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(shared));
    shared.on('update', (u) => Y.applyUpdate(fork, u, 'texfleet-remote'));
    return { shared, fork, ft: fork.getText('content'), st: shared.getText('content') };
  };
  const slices = (ft, rs) => rs.map((r) => ft.toString().slice(r.from, r.to));

  {
    const { ft } = makeFork('alpha\nbeta\ngamma\n');
    check('a freshly seeded fork has nothing of the reader\'s own',
      localRanges(ft, ft.doc.clientID).length === 0);
  }
  {
    const { ft } = makeFork('alpha\nbeta\ngamma\n');
    ft.insert(6, 'MINE');
    check('text typed into the fork is the reader\'s',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))) === '["MINE"]',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))));
  }
  {
    // The one that matters: a coauthor's edit MERGES into the draft, and must
    // not be drawn as something the reader wrote.
    const { st, ft } = makeFork('alpha\nbeta\ngamma\n');
    ft.insert(6, 'MINE');
    st.insert(0, 'THEIRS ');
    const r = localRanges(ft, ft.doc.clientID);
    check('a coauthor\'s merged edit is NOT the reader\'s',
      JSON.stringify(slices(ft, r)) === '["MINE"]', JSON.stringify(slices(ft, r)));
    check('...and the reader\'s own range moved with the text',
      r.length === 1 && ft.toString().slice(r[0].from, r[0].to) === 'MINE'
      && r[0].from === ft.toString().indexOf('MINE'), JSON.stringify(r));
  }
  {
    const { ft } = makeFork('alpha\nbeta\ngamma\n');
    ft.insert(0, 'ONE');
    ft.insert(ft.length, 'TWO');
    check('two separate runs come back separately',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))) === '["ONE","TWO"]',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))));
  }
  {
    // Yjs SPLITS an item when something is inserted INSIDE it, and the pieces
    // are all the reader's. Uncoalesced they draw as several underlines with
    // seams between them. Typing straight ahead does NOT split — Yjs coalesces
    // sequential appends into one item — so this types out of order on
    // purpose, which is what a person editing a word they just wrote does.
    // Measured: 'AD' then 'BC' inside it takes the list from 2 items to 4.
    const { ft } = makeFork('alpha\n');
    ft.insert(6, 'AD');
    ft.insert(7, 'BC');
    const r = localRanges(ft, ft.doc.clientID);
    check('a run split into several items draws as ONE range',
      r.length === 1 && ft.toString().slice(r[0].from, r[0].to) === 'ABCD',
      JSON.stringify(slices(ft, r)));
  }
  {
    // A restored draft is applied locally by enterSuggest, so it is the
    // reader's own by construction — which is what we want it drawn as.
    const { ft } = makeFork('one\ntwo\nthree\n');
    ft.doc.transact(() => { ft.delete(4, 4); ft.insert(4, 'TWO\n'); }, 'texfleet-remote');
    check('a restored draft counts as the reader\'s own',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))) === '["TWO\\n"]',
      JSON.stringify(slices(ft, localRanges(ft, ft.doc.clientID))));
  }
});

await group('#DM2  a suggest-mode fork knows what the reader deleted, and what it said', async () => {
  // The other half, and a different question from #DM1: Yjs does not record
  // WHO deleted anything — a removed run carries the id of whoever originally
  // wrote it — so the clientID that answers insertions cannot answer this.
  // What answers it is "deleted here, still live in the SHARED doc", since a
  // coauthor's deletion is forwarded in and so appears on both sides.
  const { createRequire } = await import('node:module');
  const Y = createRequire(new URL('./web/package.json', import.meta.url))('yjs');
  const { localDeletions, buildSharedIndex } = await import('./web/src/draftMarks.js');

  const makeFork = (text) => {
    const shared = new Y.Doc();
    shared.getText('content').insert(0, text);
    const fork = new Y.Doc();
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(shared));
    shared.on('update', (u) => Y.applyUpdate(fork, u, 'texfleet-remote'));
    return { ft: fork.getText('content'), st: shared.getText('content') };
  };

  {
    const { ft, st } = makeFork('one\ntwo\nthree\n');
    check('an untouched fork has deleted nothing', localDeletions(ft, buildSharedIndex(st)).length === 0);
  }
  {
    const { ft, st } = makeFork('one\ntwo\nthree\n');
    ft.delete(4, 4);
    check('a line the reader deleted is reported, WITH its text',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))) === '[{"at":4,"text":"two\\n"}]',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))));
  }
  {
    // The discriminating one. A coauthor's deletion reaches the fork through
    // the forward, so it is deleted on BOTH sides and is not the reader's.
    const { ft, st } = makeFork('one\ntwo\nthree\nfour\n');
    ft.delete(4, 4);                                   // reader removes "two\n"
    st.delete(st.toString().indexOf('four\n'), 5);      // coauthor removes "four\n"
    check('a COAUTHOR\'s deletion is not reported as the reader\'s',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))) === '[{"at":4,"text":"two\\n"}]',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))));
  }
  {
    // Both delete the SAME text. It is gone from both sides, so there is
    // nothing of the reader's to show — and nothing to read the text from.
    const { ft, st } = makeFork('one\ntwo\nthree\n');
    ft.delete(4, 4);
    st.delete(4, 4);
    check('text both of them deleted is reported by neither',
      localDeletions(ft, buildSharedIndex(st)).length === 0, JSON.stringify(localDeletions(ft, buildSharedIndex(st))));
  }
  {
    // The item is SPLIT on one side and not the other, which is what happens
    // as soon as anything is inserted inside it — so the two sides can only be
    // compared by intersecting clock ranges, never by matching ids.
    const { ft, st } = makeFork('abcdefgh\n');
    st.insert(4, 'XY');                                // splits the shared item
    ft.delete(1, 3);                                   // reader removes "bcd"
    check('a deletion is found even when the two sides split differently',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))) === '[{"at":1,"text":"bcd"}]',
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))) + ' shared=' + JSON.stringify(st.toString()));
  }
  {
    const { ft, st } = makeFork('one\ntwo\nthree\nfour\n');
    ft.delete(0, 4);                                   // "one\n"
    ft.delete(4, 6);                                   // "three\n", offsets after the first
    const r = localDeletions(ft, buildSharedIndex(st));
    check('two separate deletions come back separately, in order',
      r.length === 2 && r[0].at <= r[1].at
      && r[0].text === 'one\n' && r[1].text === 'three\n', JSON.stringify(r));
  }
  {
    // Replacing a line is a deletion AND an insertion at the same offset; the
    // gap must still report what was there.
    const { ft, st } = makeFork('one\ntwo\nthree\n');
    ft.delete(4, 4);
    ft.insert(4, 'TWO\n');
    check('a replaced line still reports what it used to say',
      localDeletions(ft, buildSharedIndex(st)).some((d) => d.text === 'two\n'),
      JSON.stringify(localDeletions(ft, buildSharedIndex(st))) + ' fork=' + JSON.stringify(ft.toString()));
  }
});

await group('#SB1  scripts/e2e-sandbox-off.sh removes its data directory, and only after the server has drained', async () => {
  // The script created its TEXFLEET_DATA directory with `mktemp -d` and never
  // removed it — its only trap killed the server. Every `pnpm test:sandbox-off`
  // run, pass or fail, leaked a database, project files, compiled PDFs and a
  // server.log into /tmp. Its two siblings (e2e-regressions.sh's DATA,
  // e2e-matrix.sh's SRV_DATA) both remove it, and only on a PASSING run, and
  // only after killing the server and `wait`ing for it: a plain `rm -rf`
  // under a live server races its own SIGTERM drain (flushing every open
  // Y.Doc, checkpointing the WAL), which is why both siblings comment on the
  // ordering. This script boots its OWN server on its OWN port, so a leak or
  // a mis-ordered kill/rm cannot be observed by running it once from inside
  // this suite — the same situation #SY6 and #TC9 are in, and the same fix:
  // check the source shape that makes the race and the leak impossible,
  // rather than the behaviour directly.
  const src = readFileSync(new URL('./scripts/e2e-sandbox-off.sh', import.meta.url), 'utf8');

  const rmAt = src.indexOf('rm -rf "$DATA"');
  check('the script removes its $DATA directory somewhere',
    rmAt !== -1, 'no `rm -rf "$DATA"` anywhere in the file — the leak this group is named after');

  const rcAt = src.indexOf('rc=$?');
  check('...only after the exit code of the check is known',
    rcAt !== -1 && rmAt > rcAt, `rc@${rcAt} rm@${rmAt}`);

  // Two `kill $SRV` / `wait $SRV` sites are expected: the EXIT trap (fires on
  // every exit, pass or fail, and so is not by itself evidence of ordering
  // against the rm) and a second, explicit kill-then-wait in the pass path —
  // the same shape as e2e-regressions.sh:71 and e2e-matrix.sh:90. Requiring
  // the rm to fall after the LAST of each, not merely after some occurrence,
  // is what actually pins "stopped and drained before removed" rather than
  // "a kill exists somewhere in the file".
  const killSites = [...src.matchAll(/kill \$SRV/g)].map((m) => m.index);
  const waitSites = [...src.matchAll(/wait \$SRV/g)].map((m) => m.index);
  check('there are two kill/wait sites — the trap, and an explicit one guarding the remove',
    killSites.length >= 2 && waitSites.length >= 2, `kills=${killSites.length} waits=${waitSites.length}`);
  const lastKillAt = killSites.at(-1) ?? -1;
  const lastWaitAt = waitSites.at(-1) ?? -1;
  check('the LAST kill and the LAST wait both precede the rm',
    rmAt !== -1 && lastKillAt !== -1 && lastWaitAt !== -1 && lastKillAt < rmAt && lastWaitAt < rmAt,
    `kill@${lastKillAt} wait@${lastWaitAt} rm@${rmAt}`);

  // Success-only: the rm must sit in the branch taken when the check PASSED,
  // not the one that prints the log tail for a failure. Both siblings spell
  // that as `if [ $rc -ne 0 ] ... else ... fi`; check the rm falls after the
  // `else` that follows the failure test, and that the failure branch itself
  // — the text between the test and that `else` — contains no `rm -rf` of its
  // own, so a failed run still leaves the directory and its server.log for
  // inspection, which is the documented, deliberate behaviour being preserved
  // rather than only the leak being closed.
  const neTestAt = src.indexOf('$rc -ne 0');
  const elseAt = neTestAt === -1 ? -1 : src.indexOf('else', neTestAt);
  check('the remove sits after an `else` guarding the pass path, not the `rc -ne 0` failure branch',
    neTestAt !== -1 && elseAt !== -1 && elseAt < rmAt,
    `ne@${neTestAt} else@${elseAt} rm@${rmAt}`);
  const failureBranch = neTestAt !== -1 && elseAt !== -1 ? src.slice(neTestAt, elseAt) : '';
  check('...and the failure branch removes nothing, so a failed run can still be inspected',
    neTestAt !== -1 && elseAt !== -1 && !/rm -rf/.test(failureBranch),
    'a failed run must leave $DATA (and server.log inside it) for inspection');
});

await group('#OSS1  a new project\'s welcome document is signed by its creator, escaped for its format', async () => {
  // The three welcome templates used to carry one hard-coded personal name as
  // their byline, shipped to every user of every instance. They now carry the
  // creating user's display name — which is arbitrary text a person typed at
  // registration, so it lands in LaTeX, YAML-then-Markdown-then-LaTeX, and
  // Typst source, three languages where a backslash, a brace, a quote, a hash
  // or a newline is code. A name must come out as TEXT in the PDF: never
  // executed, and never the reason a new user's first compile fails.
  const register = async (label, name) => {
    const email = `${label}-${uniq}@example.com`;
    const r = await raw('/api/auth/register', { method: 'POST', body: { email, name, password: 'texfleet-dev-1' } });
    if (!r.ok) return null;
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
    const call = async (path, opts = {}) => {
      const res = await raw(path, opts, cookie);
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
      return { status: res.status, ok: res.ok, json };
    };
    return { email, cookie, name, call, api: async (p, o) => (await call(p, o)).json };
  };
  const pdfText = async (u, pid) => {
    const res = await fetch(`${BASE}/api/projects/${pid}/pdf`, { headers: { cookie: u.cookie } });
    if (res.status !== 200) return null;
    const dir = mkdtempSync(join(tmpdir(), 'tf-oss1-'));
    const path = join(dir, 'out.pdf');
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    const t = spawnSync('pdftotext', [path, '-'], { encoding: 'utf8' });
    rmSync(dir, { recursive: true, force: true });
    return t.error ? undefined : String(t.stdout ?? '');
  };
  const ROOT = { latex: 'main.tex', markdown: 'main.md', typst: 'main.typ' };
  // One live compile per (user, format); the skip guards are the same ones
  // #MD11 and #TY5 use, so a missing toolchain skips and a broken template fails.
  const seedAndCompile = async (u, format) => {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `oss1 ${format} ${uniq}`, format } });
    const src = (await u.api(`/api/projects/${p.id}/file?path=${ROOT[format]}`))?.content ?? '';
    const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    const why = format === 'markdown' ? markdownUnavailable(c.status, JSON.stringify(c.errors ?? c.log ?? ''))
      : format === 'typst' ? typstSkip(c) : null;
    return { p, src, c, why };
  };

  const plain = await register('oss1-plain', `Ada Example ${uniq}`);
  check('a user with an ordinary name can register', !!plain);
  if (!plain) return;
  for (const format of ['latex', 'markdown', 'typst']) {
    const { p, src, c, why } = await seedAndCompile(plain, format);
    check(`${format}: the welcome document names its creator`, src.includes(plain.name), src.slice(0, 200));
    check(`${format}: and not the placeholder`, !src.includes('Your Name'), src.slice(0, 200));
    if (why) { skip(`${format}: the plain-name welcome document compiles`, why); continue; }
    check(`${format}: the plain-name welcome document compiles`, c.status?.startsWith('success'),
      `${c.status} ${JSON.stringify(c.errors ?? c.log?.entries?.slice(0, 2) ?? '').slice(0, 300)}`);
    const text = await pdfText(plain, p.id);
    if (text === undefined) skip(`${format}: the name is typeset`, 'pdftotext (poppler-utils) is not installed here');
    else check(`${format}: the name is typeset in the PDF`, (text ?? '').includes(uniq), JSON.stringify((text ?? '').slice(0, 160)));
  }

  // Every character class that is syntax in one of the three languages, plus
  // a payload per language that would FAIL the compile if it ran as code
  // rather than printing as text: \errmessage aborts LaTeX (and reaches LaTeX
  // through pandoc's raw-TeX passthrough if the Markdown is not escaped),
  // #panic aborts Typst, and a newline would start a second YAML key —
  // `bibliography:` with a path, which frontmatter.js refuses outright.
  // The uniq goes first: the byline is capped (see demoAuthor in api.js), and
  // this payload has to fit under the cap whole to be tested whole.
  const HOSTILE = `${uniq} \\errmessage{INJECTED} \\input{/etc/hostname} "); #panic("INJECTED") *em* [x](y) $x^2$ {}%&#_~<>|@=-- \`c\``;
  let hostile = await register('oss1-hostile', `${HOSTILE}\nbibliography: /etc/passwd`);
  // A server that refuses a control character in a display name is also
  // safe; fall back to the same payload on one line so the escaping is still
  // exercised.
  if (!hostile) hostile = await register('oss1-hostile1', HOSTILE);
  check('a user with a name full of markup can register', !!hostile);
  if (!hostile) return;
  for (const format of ['latex', 'markdown', 'typst']) {
    const { p, src, c, why } = await seedAndCompile(hostile, format);
    check(`${format}: the hostile name does not open a second metadata key`, !/^bibliography:/m.test(src), src.slice(0, 300));
    if (why) { skip(`${format}: the hostile-name welcome document compiles`, why); continue; }
    check(`${format}: the hostile-name welcome document still compiles (nothing in the name ran)`,
      c.status?.startsWith('success'),
      `${c.status} ${JSON.stringify(c.errors ?? c.log?.entries?.slice(0, 2) ?? '').slice(0, 300)}`);
    const text = await pdfText(hostile, p.id);
    if (text === undefined) { skip(`${format}: the hostile name is typeset as text`, 'pdftotext is not installed here'); continue; }
    check(`${format}: the hostile name is typeset as literal text`,
      (text ?? '').includes('INJECTED') && (text ?? '').includes(uniq), JSON.stringify((text ?? '').slice(0, 300)));
  }

  // A name pdflatex has no glyphs for must not be what breaks a new user's
  // first compile: the LaTeX and Markdown templates fall back to a
  // placeholder, while Typst (which takes any Unicode) keeps the name.
  const wide = await register('oss1-wide', `王小明 ${uniq}`);
  check('a user with a non-Latin name can register', !!wide);
  if (!wide) return;
  for (const format of ['latex', 'markdown', 'typst']) {
    const { src, c, why } = await seedAndCompile(wide, format);
    if (format === 'typst') check('typst: keeps a non-Latin name', src.includes('王小明'), src.slice(0, 200));
    if (why) { skip(`${format}: the non-Latin-name welcome document compiles`, why); continue; }
    check(`${format}: the non-Latin-name welcome document compiles`, c.status?.startsWith('success'),
      `${c.status} ${JSON.stringify(c.errors ?? c.log?.entries?.slice(0, 2) ?? '').slice(0, 300)}`);
  }
});

// ---------------------------------------------------------------- open-source release
await group('#OSO1  the UI\'s fonts are served by the instance, never fetched from Google', async () => {
  // Every page view used to load Archivo / IBM Plex Mono from
  // fonts.googleapis.com + fonts.gstatic.com: each visitor's address went to a
  // third party, the UI lost its faces on an offline instance, and the CSP
  // carried two foreign origins for it. The fonts now ship in web/public/fonts
  // and the CSP names no host but this one.
  const home = await fetch(BASE + '/');
  const csp = home.headers.get('content-security-policy') ?? '';
  check('CSP names neither Google Fonts host', csp.length > 0 && !/googleapis|gstatic/.test(csp), csp);
  const directive = (name) => (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) ?? '');
  check("CSP: style-src is 'self' plus inline styles, nothing else",
    directive('style-src') === "style-src 'self' 'unsafe-inline'", directive('style-src'));
  check("CSP: font-src is 'self' plus data:, nothing else",
    directive('font-src') === "font-src 'self' data:", directive('font-src'));

  const html = readFileSync(new URL('./web/index.html', import.meta.url), 'utf8');
  check('web/index.html loads nothing from Google Fonts', !/googleapis|gstatic/.test(html),
    (html.match(/.*(googleapis|gstatic).*/) ?? [''])[0].trim());

  const css = readFileSync(new URL('./web/src/style.css', import.meta.url), 'utf8');
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]);
  const fam = (f) => (f.match(/font-family:\s*'([^']+)'/) ?? [])[1];
  for (const family of ['Archivo', 'Archivo Black', 'IBM Plex Mono']) {
    check(`style.css declares @font-face for ${family}`, faces.some((f) => fam(f) === family),
      faces.map(fam).join(','));
  }
  check('...and IBM Plex Mono at both weights the UI uses (400 and 500)',
    ['400', '500'].every((w) => faces.some((f) => fam(f) === 'IBM Plex Mono' && new RegExp(`font-weight:\\s*${w}\\b`).test(f))));
  const urls = faces.flatMap((f) => [...f.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]));
  check('every @font-face src is a same-origin /fonts/ path', urls.length > 0 && urls.every((u) => u.startsWith('/fonts/')),
    urls.join(','));
  const missing = urls.filter((u) => {
    const p = new URL('./web/public' + u, import.meta.url);
    return !existsSync(p) || readFileSync(p).subarray(0, 4).toString('latin1') !== 'wOF2';
  });
  check('...and every one of them is a woff2 file in web/public/fonts', urls.length > 0 && missing.length === 0,
    missing.join(','));
  const fontDir = new URL('./web/public/fonts/', import.meta.url);
  const licences = existsSync(fontDir) ? readdirSync(fontDir).filter((n) => /^OFL.*\.txt$/.test(n)) : [];
  check('the SIL Open Font License travels with the fonts, one text per family',
    licences.length === 3 && licences.every((n) => /SIL OPEN FONT LICENSE Version 1\.1/.test(readFileSync(new URL(n, fontDir), 'utf8'))),
    licences.join(','));

  // Served for real only when this server has a built UI to serve.
  const served = await fetch(BASE + (urls[0] ?? '/fonts/none.woff2'));
  if ((home.headers.get('content-type') ?? '').startsWith('text/html')) {
    const body = Buffer.from(await served.arrayBuffer());
    check('the server answers a font path with the woff2 itself', served.status === 200 && body.subarray(0, 4).toString('latin1') === 'wOF2',
      `${served.status} ${served.headers.get('content-type')}`);
  } else {
    skip('the server answers a font path with the woff2 itself', 'this server has no built web/dist to serve');
  }
});

// ---------------------------------------------------------------- #OSA: auth decided on the routed request
// One HTTP request exactly as written: no URL normalisation, no header policy.
// fetch() resolves dot segments and refuses to let a caller set Host, which is
// precisely what these groups need to control.
const { default: osaHttp } = await import('node:http');
function osaRequest(path, { method = 'GET', headers = {}, body, base = BASE } = {}) {
  const u = new URL(base);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = osaHttp.request({
      host: u.hostname, port: u.port, method, path,
      headers: { ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

await group('#OSA1 a percent-encoded path cannot route past the login and membership checks', async () => {
  const SECRET = `osa1-secret-${uniq}`;
  const p = await mkProject('osa1', { 'main.tex': DOC(SECRET) });
  const id = p.id;
  const enc = (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase();
  // Every spelling the router might resolve to /api/projects/<id>/<rest> while
  // the raw string says something else. Some of these the router answers 404
  // and some it routes; neither is allowed to answer as the project.
  const prefixes = [
    `/${enc('a')}pi/projects/${id}`,                 // /%61pi — the reported bypass
    `/api/${enc('p')}rojects/${id}`,                 // /api/%70rojects
    `/${enc('a')}${enc('p')}${enc('i')}/projects/${id}`,
    `/api/projects/${enc(id[0])}${id.slice(1)}`,     // the id itself encoded
    `/api/proj%65cts/${id}`,
    `//api/projects/${id}`,                          // duplicate slash
    `/api/./projects/${id}`,                         // dot segment, sent verbatim
    `/api/%2e/projects/${id}`,
    `/x/../api/projects/${id}`,
    `/API/projects/${id}`,                           // case
    `/api;x/projects/${id}`,                         // matrix param
    `/%2561pi/projects/${id}`,                       // double-encoded
    `/api%2Fprojects/${id}`,                         // encoded separator
  ];
  const routes = [
    { method: 'GET', rest: '/files' },
    { method: 'GET', rest: '/file?path=main.tex' },
    { method: 'GET', rest: '/tokens' },
    { method: 'GET', rest: '/audit?limit=5' },
    { method: 'PUT', rest: '/file', body: { path: `osa1-pwn.tex`, content: 'pwned' } },
    { method: 'POST', rest: '/tokens', body: { name: `osa1-${uniq}`, scopes: 'read,write,compile,propose,git' } },
    { method: 'DELETE', rest: '/file?path=main.tex' },
  ];
  const leaks = [];
  const crashes = [];
  for (const who of ['anonymous', 'non-member']) {
    const cookie = who === 'non-member' ? { cookie: stranger.cookie } : {};
    for (const pre of prefixes) {
      for (const r of routes) {
        const res = await osaRequest(pre + r.rest, { method: r.method, body: r.body, headers: cookie });
        const tag = `${who} ${r.method} ${pre}${r.rest} → ${res.status}`;
        if (res.status >= 200 && res.status < 300) leaks.push(tag);
        else if (res.text.includes(SECRET) || /tfk_/.test(res.text)) leaks.push(`${tag} (body leaked)`);
        if (res.status >= 500) crashes.push(tag);
      }
    }
  }
  check('no encoded spelling answers 2xx (or leaks content) to an anonymous caller or a non-member',
    leaks.length === 0, leaks.slice(0, 6).join('; '));
  check('...and none of them crashes the handler with a 500', crashes.length === 0, crashes.slice(0, 6).join('; '));

  // The precise answers for the spellings the router DOES resolve: the same
  // refusal the plain path gets, from the same gate.
  const anonPlain = (await osaRequest(`/api/projects/${id}/files`)).status;
  const anonEnc = (await osaRequest(`/%61pi/projects/${id}/files`)).status;
  check('anonymous /%61pi/projects/<id>/files is 401, exactly like the plain path', anonPlain === 401 && anonEnc === 401, `plain=${anonPlain} encoded=${anonEnc}`);
  const strangerEnc = (await osaRequest(`/api/%70rojects/${id}/files`, { headers: { cookie: stranger.cookie } })).status;
  check('a non-member on /api/%70rojects/<id>/files is 403', strangerEnc === 403, `got ${strangerEnc}`);
  const anonDel = (await osaRequest(`/%61pi/projects/${id}/file?path=main.tex`, { method: 'DELETE' })).status;
  check('anonymous DELETE through /%61pi is 401', anonDel === 401, `got ${anonDel}`);

  // Nothing above changed the project.
  const files = await owner.api(`/api/projects/${id}/files`);
  const names = (Array.isArray(files) ? files : files?.files ?? []).map((f) => f.path);
  check('main.tex survived every DELETE', names.includes('main.tex'), JSON.stringify(names));
  check('no write landed', !names.includes('osa1-pwn.tex'), JSON.stringify(names));
  const toks = await owner.api(`/api/projects/${id}/tokens`);
  check('no token was minted', Array.isArray(toks) && toks.length === 0, JSON.stringify(toks).slice(0, 200));
  const log = await owner.api(`/api/projects/${id}/audit?limit=200`);
  check('no audit row from user:anonymous or the stranger',
    Array.isArray(log) && !log.some((r) => /anonymous|stranger/.test(String(r.principal))),
    JSON.stringify(log).slice(0, 300));
});

await group('#OSA2 deciding on the routed request keeps the open surfaces open and members unaffected', async () => {
  const p = await mkProject('osa2', { 'main.tex': DOC('osa2') });
  // A member who spells the id with an escape now reaches the project the
  // router resolved, rather than being refused for a project id that does not exist.
  const enc = `/api/projects/%${p.id.charCodeAt(0).toString(16)}${p.id.slice(1)}/files`;
  const mine = await osaRequest(enc, { headers: { cookie: owner.cookie } });
  check('a member reaches their own project through an encoded id', mine.status === 200, `got ${mine.status}`);
  check('/healthz stays open', (await osaRequest('/healthz')).status === 200);
  const me = await osaRequest('/api/auth/me');
  check('/api/auth/me is answered by its own route (401 not logged in), not by the gate', me.status === 401 && /not logged in/.test(me.text), `${me.status} ${me.text}`);
  const meEnc = await osaRequest('/api/%61uth/me', { headers: { cookie: owner.cookie } });
  check('an encoded /api/auth/ route is still open to its own handler', meEnc.status === 200 && meEnc.text.includes(owner.email), `${meEnc.status}`);
  // /mcp is exempt from the origin rule by name; its encoded spelling routes to
  // the same handler, which then demands a bearer token of its own.
  const mcpEnc = await osaRequest('/%6dcp', { method: 'POST', headers: { origin: 'http://evil.example', accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  check('an encoded /mcp still reaches the MCP handler, which refuses without a bearer token',
    mcpEnc.status === 401 && /bearer/.test(mcpEnc.text), `${mcpEnc.status} ${mcpEnc.text.slice(0, 120)}`);
  // The sync socket parses its own URL once (splitRoom) and authorizes the id
  // that same parse produced, so an encoded id is the same project to both.
  const wsBase = BASE.replace(/^http/, 'ws');
  const encId = `%${p.id.charCodeAt(0).toString(16)}${p.id.slice(1)}`;
  const openWs = (path, cookie) => new Promise((resolve) => {
    const ws = new WebSocket(wsBase + path, cookie ? { headers: { cookie } } : {});
    const done = (v) => { try { ws.terminate(); } catch { /* gone */ } resolve(v); };
    ws.on('open', () => done('open'));
    ws.on('unexpected-response', (_req, res) => done(res.statusCode));
    ws.on('error', () => done('error'));
    setTimeout(() => done('timeout'), 5000);
  });
  check('sync: a non-member is refused on an encoded room id', (await openWs(`/sync/${encId}/main.tex`, stranger.cookie)) === 401);
  check('sync: anonymous is refused on an encoded room id', (await openWs(`/sync/${encId}/main.tex`)) === 401);
  const encPrefix = await openWs(`/%73ync/${p.id}/main.tex`, stranger.cookie);
  check('sync: an encoded /sync prefix is not a way in', encPrefix !== 'open', String(encPrefix));
  check('sync: the owner opens the same encoded room', (await openWs(`/sync/${encId}/main.tex`, owner.cookie)) === 'open');
  const unknown = await osaRequest('/%61pi/no-such-route');
  check('an unknown /api route spelled with an escape is a JSON 404, not the app shell',
    unknown.status === 404 && /not found/.test(unknown.text) && !/<html/i.test(unknown.text), `${unknown.status} ${unknown.text.slice(0, 80)}`);
});

// A second, throwaway server with NO accounts — the bootstrap rule can only be
// observed on a fresh instance, and this suite's own server has had accounts
// since its first line. Booted exactly like a documented host install:
// loopback bind, TEXFLEET_TRUST_PROXY=1, no open registration.
async function osaFreshServer(extraEnv = {}) {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const dir = mkdtempSync(join(tmpdir(), 'tf-osa-'));
  const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), TEXFLEET_DATA: dir, TEXFLEET_TRUST_PROXY: '1', TEXFLEET_EVENT_LOG: '0', ...extraEnv };
  for (const k of ['TEXFLEET_OPEN_REGISTRATION', 'TEXFLEET_INVITE_CODE', 'DATABASE_URL']) delete env[k];
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['server/src/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
  child.stderr.on('data', (d) => { out = (out + d).slice(-4000); });
  const base = `http://127.0.0.1:${port}`;
  const up = await waitFor(async () => (await fetch(base + '/healthz').catch(() => null))?.ok, 30000);
  const stop = async () => {
    if (child.exitCode === null) {
      const gone = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { base, port, up, stop, log: () => out };
}

await group('#OSA3 the first account cannot be claimed through a same-host proxy or a rebound hostname', async () => {
  const srv = await osaFreshServer();
  try {
    check('a fresh no-accounts server booted', !!srv.up, srv.log().slice(-400));
    if (!srv.up) return;
    const reg = (headers, label) => osaRequest('/api/auth/register', {
      method: 'POST', base: srv.base, headers,
      body: { email: `osa3-${label}-${uniq}@example.com`, name: `osa3 ${label}`, password: 'texfleet-dev-1' },
    });
    const host = `127.0.0.1:${srv.port}`;
    // What the shipped nginx and Caddy configs send: the socket peer is
    // 127.0.0.1 because the proxy runs on the same machine.
    const proxied = [
      ['X-Forwarded-For', { host: 'texfleet.example.org', 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' }],
      ['X-Forwarded-For alone, loopback Host', { host, 'x-forwarded-for': '203.0.113.7' }],
      ['Forwarded', { host, forwarded: 'for=203.0.113.7;proto=https' }],
      ['X-Real-IP', { host, 'x-real-ip': '203.0.113.7' }],
      ['X-Forwarded-Host', { host, 'x-forwarded-host': 'texfleet.example.org' }],
      ['Via', { host, via: '1.1 proxy' }],
      // A proxy that preserves Host but adds nothing, and the DNS-rebinding
      // page, whose Origin and Host both name the attacker's domain (so the
      // cross-origin rule passes them).
      ['public Host, no forwarding header', { host: 'texfleet.example.org' }],
      ['DNS rebinding', { host: `rebind.example:${srv.port}`, origin: `http://rebind.example:${srv.port}` }],
      ['loopback Host, foreign Origin', { host, origin: 'http://rebind.example' }],
    ];
    for (const [label, headers] of proxied) {
      const r = await reg(headers, label.replace(/\W+/g, '-'));
      check(`zero accounts + ${label} → refused`, r.status === 403, `${r.status} ${r.text.slice(0, 160)}`);
    }
    // The sanctioned path still works on this exact configuration
    // (TEXFLEET_TRUST_PROXY=1, as deploy/texfleet.env.example ships it).
    const cli = spawnSync(process.execPath, ['server/bin/texfleet-register.mjs', `osa3-cli-${uniq}@example.com`, 'OSA Admin'], {
      env: { ...process.env, PORT: String(srv.port) }, input: 'texfleet-dev-1\n', encoding: 'utf8', timeout: 20000,
    });
    check('texfleet-register.mjs still creates the first account', cli.status === 0 && /created/.test(cli.stdout) && /administrator/.test(cli.stdout),
      `exit ${cli.status} ${cli.stdout} ${cli.stderr}`);
    // And the local browser on the machine itself: Host and Origin both loopback.
    const after = await reg({ host: `localhost:${srv.port}`, origin: `http://localhost:${srv.port}` }, 'second');
    check('...after which registration is closed even from loopback', after.status === 403, `${after.status}`);
  } finally { await srv.stop(); }

  // The browser on the machine itself (http://localhost:PORT) can still claim
  // a fresh instance, which getting-started.md documents.
  const srv2 = await osaFreshServer();
  try {
    if (!srv2.up) { check('a second fresh server booted', false, srv2.log().slice(-400)); return; }
    const r = await osaRequest('/api/auth/register', {
      method: 'POST', base: srv2.base,
      headers: { host: `localhost:${srv2.port}`, origin: `http://localhost:${srv2.port}` },
      body: { email: `osa3-browser-${uniq}@example.com`, name: 'osa3 browser', password: 'texfleet-dev-1' },
    });
    check('a local browser (Host and Origin localhost) claims a fresh instance', r.status === 200 && /"is_admin":\s*(true|1)/.test(r.text), `${r.status} ${r.text.slice(0, 160)}`);
  } finally { await srv2.stop(); }
});

await group('#OSA4 error bodies carry no host paths or internal exception text', async () => {
  const p = await mkProject('osa4', { 'figs/a.tex': 'x' });
  const dirWrite = await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'figs', content: 'x' } });
  const dirText = JSON.stringify(dirWrite.json);
  check('writing over a directory is refused with a 4xx', dirWrite.status >= 400 && dirWrite.status < 500, `${dirWrite.status}`);
  check('...whose message names no absolute path and no errno', !/\/(tmp|home|var|srv|opt)\/|EISDIR|ENOTDIR|projects\/[^/]+\/files/.test(dirText), dirText);

  const under = await owner.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'figs/a.tex/b.tex', content: 'x' } });
  const underText = JSON.stringify(under.json);
  check('writing beneath a file is refused without naming the data directory',
    under.status >= 400 && under.status < 500 && !/\/(tmp|home|var|srv|opt)\/|ENOTDIR|EEXIST/.test(underText), `${under.status} ${underText}`);
  // The refused write left an in-memory doc for `figs/a.tex/b.tex` whose every
  // flush threw, and the flush is the barrier before each snapshot and compile.
  const after = await owner.call(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'after a refused write' } });
  check('the project can still be snapshotted after a refused write', after.status === 200 && !!after.json?.id, `${after.status} ${JSON.stringify(after.json)}`);

  const snap = await owner.call(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: { a: 1 } } });
  check('a non-string snapshot label is a 400, not a database error', snap.status === 400, `${snap.status} ${JSON.stringify(snap.json)}`);
  check('...and the body does not name the database', !/SQLite|sqlite|bound|parameter|postgres/i.test(JSON.stringify(snap.json)), JSON.stringify(snap.json));

  const login = await raw('/api/auth/login', { method: 'POST', body: { email: owner.email, password: ['x'] } });
  const loginText = await login.text();
  check('a non-string password is refused, not a 500', login.status !== 500 && login.status >= 400, `${login.status} ${loginText}`);
  check('...without node exception text', !/TypeError|is not a function|Cannot read|argument/i.test(loginText), loginText);

  // Import is the same leak with a wider audience: any logged-in user, not
  // only a member. A per-file write the filesystem refuses becomes a
  // skipped_files entry, and its reason used to be node's err.message.
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  const zip = new AdmZip();
  zip.addFile('main.tex', Buffer.from('\\documentclass{article}\\begin{document}x\\end{document}\n'));
  zip.addFile('a.tex', Buffer.from('a'));
  zip.addFile('a.tex/b.tex', Buffer.from('b'));
  const zform = new FormData();
  zform.append('name', 'osa4 import');
  zform.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'p.zip');
  const zr = await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: owner.cookie }, body: zform });
  const zj = await zr.json().catch(() => null);
  const sk = (zj?.skipped_files ?? []).find((s) => s.path === 'a.tex/b.tex');
  check('a zip entry beneath a file is imported as skipped', zr.status === 200 && !!sk, `${zr.status} ${JSON.stringify(zj).slice(0, 300)}`);
  check('...with a reason that names no absolute path and no errno',
    !!sk && !/\/(tmp|home|var|srv|opt)\/|EEXIST|ENOTDIR|EISDIR|mkdir|projects\/[^/]+\/files/.test(sk.reason), JSON.stringify(sk));

  const bad = new FormData();
  bad.append('name', 'osa4 garbage');
  bad.append('file', new Blob([Buffer.from('this is not a zip')], { type: 'application/zip' }), 'p.zip');
  const br = await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: owner.cookie }, body: bad });
  const bt = await br.text();
  check('an unreadable zip is still a 400 that says so', br.status === 400 && /could not read zip/.test(bt), `${br.status} ${bt}`);

  // The generic 5xx body itself, from the app error handler: a handler that
  // throws must answer with no exception text at all. The server's own source
  // is the only place to see this without planting a crashing route.
  const idx = readFileSync(new URL('./server/src/index.js', import.meta.url), 'utf8');
  check('index.js installs an app-wide error handler', /app\.setErrorHandler\(/.test(idx));
});

// ---------------------------------------------------------------- compile: root names and the build directory
//
// Three facts these groups hold the compile to. A root file's NAME reaches a
// shell: latexmk runs its engine command line through /bin/sh with the root in
// double quotes, and inside double quotes a backtick still substitutes. The
// build directory is read from — and, for Markdown, deleted from — by the
// SERVER, outside any namespace, so a symlink there resolves against the host.
// And the build directory is the one place a compile may write, so it is where
// a compile's disk use has to be bounded.
const { lstatSync: oscLstat } = await import('node:fs');
const oscFiles = (pid) => (process.env.TF_SERVER_DATA ? join(process.env.TF_SERVER_DATA, 'projects', pid, 'files') : null);
// Every entry under `dir` whose name starts with `prefix`, at any depth,
// without following a symlink.
const oscFind = (dir, prefix) => {
  const out = [];
  const walk = (d) => {
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(prefix)) out.push(join(d, e.name));
      if (e.isDirectory()) walk(join(d, e.name));
    }
  };
  walk(dir);
  return out;
};
const oscBytes = (dir) => {
  let n = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else try { n += oscLstat(p).size; } catch { /* raced */ }
    }
  };
  walk(dir);
  return n;
};
const oscProject = async (u, label, files = {}) => {
  const p = await u.api('/api/projects', { method: 'POST', body: { name: `${label} ${uniq}`, demo: false } });
  for (const [path, content] of Object.entries(files)) {
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path, content } });
  }
  return p;
};
const oscZip = async (u, label, files) => {
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  const zip = new AdmZip();
  for (const [path, content] of Object.entries(files)) zip.addFile(path, Buffer.from(content));
  const form = new FormData();
  form.append('name', `${label} ${uniq}`);
  form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'p.zip');
  return (await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: u.cookie }, body: form })).json();
};
const OSC_RULE = /letters, digits/;

await group('#OSC1  a root name a shell would act on is refused wherever a root is chosen', async () => {
  const u = await newUser('osc1');
  const p = await oscProject(u, 'osc1', { 'main.tex': DOC('fine') });
  const files = oscFiles(p.id);
  const evil = 'a`touch OSC1_PWNED`.tex';
  const put = await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: evil, content: DOC('evil') } });
  check('such a name is still an ordinary project FILE', put.ok, `got ${put.status} ${JSON.stringify(put.json).slice(0, 160)}`);

  const patch = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: evil } });
  check('PATCH root_file refuses a backtick in the name', patch.status === 400, `got ${patch.status} ${JSON.stringify(patch.json).slice(0, 200)}`);
  check('...with the sentence that names the rule', OSC_RULE.test(patch.json?.error ?? ''), JSON.stringify(patch.json).slice(0, 200));

  // Compile whatever the root is now: main.tex when the PATCH was refused, the
  // backtick name when it was not — which is what makes this the proof.
  await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  if (files) check('no command in the name ran', oscFind(files, 'OSC1_PWNED').length === 0, oscFind(files, 'OSC1_PWNED').join(', '));
  else skip('#OSC1 no command ran', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)');
  await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'main.tex' } });

  const ren = await u.call(`/api/projects/${p.id}/file/rename`, { method: 'POST', body: { from: 'main.tex', to: 'b`touch OSC1_PWNED_R`.tex' } });
  check('renaming the ROOT onto such a name is refused (REST)', ren.status === 400 && OSC_RULE.test(ren.json?.error ?? ''),
    `got ${ren.status} ${JSON.stringify(ren.json).slice(0, 200)}`);
  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'osc1-agent', scopes: 'read,write' } });
  const mren = await mcpClient(tok.token).callJson('rename_file', { from: 'main.tex', to: 'c`touch OSC1_PWNED_M`.tex' });
  check('...and over MCP rename_file', OSC_RULE.test(mren.error ?? ''), JSON.stringify(mren).slice(0, 200));
  check('the root is still main.tex', (await u.api(`/api/projects/${p.id}`)).root_file === 'main.tex');
  // The rule is about what may be COMPILED, not about what may exist.
  const side = await u.call(`/api/projects/${p.id}/file/rename`, { method: 'POST', body: { from: evil, to: 'd`x`.tex' } });
  check('a file that is not the root may still carry such a name', side.ok, `got ${side.status} ${JSON.stringify(side.json).slice(0, 160)}`);

  // Import picks a root with no human choosing it: an archive whose only
  // \documentclass file has such a name must not get it as its root.
  const imp = await oscZip(u, 'osc1-zip', { 'e`touch OSC1_PWNED_Z`.tex': DOC('imported') });
  check('zip import succeeds', !!imp.id, JSON.stringify(imp).slice(0, 160));
  check('...and does not choose the backtick file as its root', imp.root_file !== 'e`touch OSC1_PWNED_Z`.tex', String(imp.root_file));
  if (imp.id) await u.api(`/api/projects/${imp.id}/compile`, { method: 'POST', body: {} });
  const impFiles = imp.id ? oscFiles(imp.id) : null;
  if (impFiles) check('...and compiling the import runs nothing', oscFind(impFiles, 'OSC1_PWNED_Z').length === 0, oscFind(impFiles, 'OSC1_PWNED_Z').join(', '));
  // Beside a usable root, the usable one is chosen exactly as before.
  const imp2 = await oscZip(u, 'osc1-zip2', { 'f`x`.tex': DOC('evil'), 'paper.tex': DOC('real') });
  check('beside a usable root, import picks the usable one', imp2.root_file === 'paper.tex', String(imp2.root_file));
});

await group('#OSC2  a root already stored with such a name is refused at compile time', async () => {
  if (!process.env.TF_SERVER_DATA) { skip('#OSC2', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  if (process.env.TF_SERVER_PG === '1') { skip('#OSC2', 'the stored row is planted through the server\'s SQLite file'); return; }
  const u = await newUser('osc2');
  const tex = 'g`touch OSC2_PWNED`.tex';
  const md = 'h`touch OSC2_PWNED_MD`.md';
  const p = await oscProject(u, 'osc2', { 'main.tex': DOC('fine'), [tex]: DOC('evil'), [md]: '# evil\n' });
  const files = oscFiles(p.id);
  // A row written before the name rule existed. Only the database can hold one
  // now, so plant it there.
  const { DatabaseSync } = await import('node:sqlite');
  const plant = (rf) => {
    const db = new DatabaseSync(join(process.env.TF_SERVER_DATA, 'texfleet.db'));
    try { db.exec('PRAGMA busy_timeout = 5000'); db.prepare('UPDATE projects SET root_file=? WHERE id=?').run(rf, p.id); }
    finally { db.close(); }
  };
  for (const [rf, marker] of [[tex, 'OSC2_PWNED'], [md, 'OSC2_PWNED_MD']]) {
    plant(rf);
    const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check(`a stored ${rf.slice(-3)} root with a backtick fails to compile`, c.status === 'failed', `status ${c.status}`);
    check('...saying why', OSC_RULE.test(JSON.stringify(c.log ?? {})), JSON.stringify(c.log ?? {}).slice(0, 240));
    check('...and runs nothing', oscFind(files, marker).length === 0, oscFind(files, marker).join(', '));
  }
  plant('main.tex');
});

await group('#OSC3  the server never reads or deletes through a symlink in the build path', async () => {
  if (!process.env.TF_SERVER_DATA) { skip('#OSC3', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  const u = await newUser('osc3');
  const host = mkdtempSync(join(tmpdir(), 'osc3-host-'));
  try {
    writeFileSync(join(host, 'main.log'), '! OSC3-HOST-SECRET-LOG-LINE\n');
    writeFileSync(join(host, 'paper.tex'), 'OSC3-HOST-SECRET-TEX\n');

    // LaTeX: the .log is read by the server after every build.
    const p = await oscProject(u, 'osc3', { 'main.tex': DOC('osc3') });
    const files = oscFiles(p.id);
    rmSync(join(files, '.texfleet'), { recursive: true, force: true });
    symlinkSync(host, join(files, '.texfleet'));
    const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check('the compile log does not carry a host file', !JSON.stringify(c.log ?? {}).includes('OSC3-HOST-SECRET'), JSON.stringify(c.log ?? {}).slice(0, 240));
    const st = oscLstat(join(files, '.texfleet'));
    check('the build directory is a real directory again', st.isDirectory() && !st.isSymbolicLink());
    check('the host directory it pointed at is untouched',
      readFileSync(join(host, 'main.log'), 'utf8').includes('OSC3-HOST-SECRET') && readdirSync(host).length === 2, readdirSync(host).join(', '));
    check('...and the build ran on its own outputs', String(c.status).startsWith('success'), `status ${c.status}`);

    // Markdown: GET /build/source reads the generated .tex, and stage 1 deletes it.
    const m = await oscProject(u, 'osc3-md', { 'paper.md': '# osc3\n' });
    await u.api(`/api/projects/${m.id}`, { method: 'PATCH', body: { root_file: 'paper.md' } });
    const mfiles = oscFiles(m.id);
    rmSync(join(mfiles, '.texfleet'), { recursive: true, force: true });
    symlinkSync(host, join(mfiles, '.texfleet'));
    const bs = await u.call(`/api/projects/${m.id}/build/source`);
    check('GET /build/source does not serve a host file', !JSON.stringify(bs.json ?? {}).includes('OSC3-HOST-SECRET'), JSON.stringify(bs.json).slice(0, 160));
    if (sandboxUnusable()) skip('#OSC3 Markdown stage 1', 'a Markdown root requires the compile sandbox, which this machine cannot build');
    else {
      await u.api(`/api/projects/${m.id}/compile`, { method: 'POST', body: {} });
      check('a Markdown compile does not delete the host file of the same name', existsSync(join(host, 'paper.tex')));
    }

    // A root reached through a symlinked DIRECTORY: the compile would run on a
    // host file, and create its build directory beside it.
    const host2 = mkdtempSync(join(tmpdir(), 'osc3-root-'));
    try {
      writeFileSync(join(host2, 'main.tex'), DOC('OSC3-HOST-ROOT'));
      const z = await oscZip(u, 'osc3-sub', { 'sub/main.tex': DOC('sub') });
      await u.api(`/api/projects/${z.id}`, { method: 'PATCH', body: { root_file: 'sub/main.tex' } });
      const zfiles = oscFiles(z.id);
      rmSync(join(zfiles, 'sub'), { recursive: true, force: true });
      symlinkSync(host2, join(zfiles, 'sub'));
      const zc = await u.api(`/api/projects/${z.id}/compile`, { method: 'POST', body: {} });
      check('a root behind a symlinked directory is not compiled', zc.status === 'failed', `status ${zc.status}`);
      check('...and nothing is created in the host directory', readdirSync(host2).join(',') === 'main.tex', readdirSync(host2).join(', '));
    } finally { rmSync(host2, { recursive: true, force: true }); }
  } finally { rmSync(host, { recursive: true, force: true }); }
});

await group('#OSC4  the build directory is bounded, and only the current root keeps one', async () => {
  const capMb = Number(process.env.TF_BUILD_MAX_MB ?? 0);
  if (!capMb) { skip('#OSC4', 'set TEXFLEET_COMPILE_BUILD_MAX_MB on the server and TF_BUILD_MAX_MB here (scripts/e2e-regressions.sh does)'); return; }
  const u = await newUser('osc4');
  // ~2.5x the ceiling, written into the build directory with \openout: legal
  // under -outdir, inside the per-file limit, and nothing else bounded it.
  const lines = Math.ceil(capMb * 2.5 * 1024);
  const writer = `\\documentclass{article}
\\def\\a{xxxxxxxxxx}\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}
\\newwrite\\w \\immediate\\openout\\w=fill.dat
\\newcount\\n \\n=0
\\loop\\advance\\n by 1 \\immediate\\write\\w{\\c}\\ifnum\\n<${lines}\\repeat
\\immediate\\closeout\\w
\\begin{document}
filled
\\end{document}
`;
  const p = await oscProject(u, 'osc4', { 'main.tex': writer });
  const files = oscFiles(p.id);
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a build that outgrows the ceiling fails', c.status === 'failed', `status ${c.status}`);
  check('...naming the setting', /TEXFLEET_COMPILE_BUILD_MAX_MB/.test(JSON.stringify(c.log ?? {})), JSON.stringify(c.log ?? {}).slice(0, 240));
  if (files) {
    const left = oscBytes(join(files, '.texfleet'));
    check('...and leaves no more than the ceiling on disk', left <= capMb * 1024 * 1024, `${left} bytes left`);
  }
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('small again') } });
  const c2 = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('the next ordinary build succeeds', String(c2.status).startsWith('success'), `status ${c2.status}`);
  if (files) {
    check('...and leaves its outputs for SyncTeX', existsSync(join(files, '.texfleet', 'main.synctex.gz')));
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'sub/other.tex', content: DOC('other') } });
    await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'sub/other.tex' } });
    const c3 = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check('a build of a new root succeeds', String(c3.status).startsWith('success'), `status ${c3.status}`);
    check('...and the previous root\'s build directory is gone', !existsSync(join(files, '.texfleet')));
    check('...while the new one\'s is there', existsSync(join(files, 'sub', '.texfleet', 'other.pdf')));
  }
});

await group('#OSC5  a name taken from the document never reaches a shell, whatever the root is called', async () => {
  if (!process.env.TF_SERVER_DATA) { skip('#OSC5', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  const u = await newUser('osc5');
  const bib = '@book{a, title={T}, author={A}, year={2000}, publisher={P}}\n';
  // Each payload is in an ordinary main.tex: the root's name is not involved.
  // `sh<x.txt` runs x.txt, which is planted where latexmk's own cwd is when it
  // reaches that sink — the project for the lookup and aux reads, the build
  // directory (via \openout) for bibtex and makeindex, which run there.
  const plant = (marker) => `\\immediate\\openout6=x.txt \\immediate\\write6{touch ${marker}}\\immediate\\closeout6 `;
  const cases = [
    // kpsewhich: latexmk looks the \bibdata name up through a shell pipe.
    ['a \\bibliography name (kpsewhich)', 'OSC5_PWNED_KPSE',
      '\\documentclass{article}\\begin{document}\\cite{a}\\bibliographystyle{plain}\\bibliography{zz`sh<x.txt`}\\end{document}\n'],
    // parse_aux1: a two-argument Perl open of an \\@input name from the .aux.
    ['an \\@input line in the .aux (Perl open)', 'OSC5_PWNED_AUX',
      '\\documentclass{article}\\makeatletter\\AtBeginDocument{\\immediate\\write\\@auxout{\\string\\@input{x;sh<x.txt|}}}\\makeatother'
      + '\\begin{document}\\cite{a}\\bibliographystyle{plain}\\bibliography{refs}\\end{document}\n'],
    // makeindex: an index file name read from the log, run through system().
    ['an index file name in the log (makeindex)', 'OSC5_PWNED_IDX',
      '\\documentclass{article}\\begin{document}hi' + plant('OSC5_PWNED_IDX')
      + '\\immediate\\write16{Writing index file zz`sh<x.txt`.idx}\\immediate\\openout5=zz`sh<x.txt`.idx \\immediate\\write5{x}\\immediate\\closeout5 \\end{document}\n'],
    // bibtex: a missing .bbl name read from the log, run through system().
    ['a missing .bbl name in the log (bibtex)', 'OSC5_PWNED_BBL',
      '\\documentclass{article}\\begin{document}hi' + plant('OSC5_PWNED_BBL')
      + '\\immediate\\write16{No file zz`sh<x.txt`.bbl.}\\immediate\\openout5=zz`sh<x.txt`.aux '
      + '\\immediate\\write5{\\string\\bibdata{refs}}\\immediate\\write5{\\string\\citation{a}}\\immediate\\write5{\\string\\bibstyle{plain}}\\immediate\\closeout5 \\end{document}\n'],
  ];
  for (const [label, marker, tex] of cases) {
    const p = await oscProject(u, `osc5 ${marker}`, { 'main.tex': tex, 'refs.bib': bib, 'x.txt': `touch ${marker}\n` });
    const files = oscFiles(p.id);
    const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check(`${label}: the compile finishes`, ['success', 'success_with_errors', 'failed'].includes(c.status), `status ${c.status}`);
    check(`...and runs nothing (${marker})`, oscFind(files, marker).length === 0, oscFind(files, marker).join(', '));
  }
  // A Markdown root reaches the same latexmk: pandoc passes a raw block through.
  const md = '---\ntitle: osc5\n---\n\nText \\cite{a}.\n\n```{=latex}\n\\bibliographystyle{plain}\\bibliography{zz`sh<x.txt`}\n```\n';
  const pm = await oscProject(u, 'osc5 md', { 'main.md': md, 'refs.bib': bib, 'x.txt': 'touch OSC5_PWNED_MD\n' });
  await u.api(`/api/projects/${pm.id}`, { method: 'PATCH', body: { root_file: 'main.md' } });
  const cm = await u.api(`/api/projects/${pm.id}/compile`, { method: 'POST', body: {} });
  if (/sandbox/i.test(JSON.stringify(cm.log ?? {})) && cm.status === 'failed') skip('#OSC5 markdown', 'Markdown needs the sandbox');
  else check('a Markdown root\'s raw \\bibliography runs nothing', oscFind(oscFiles(pm.id), 'OSC5_PWNED_MD').length === 0,
    `${cm.status} ${oscFind(oscFiles(pm.id), 'OSC5_PWNED_MD').join(', ')}`);

  // The hardening must not cost what latexmk is for: a local .bib, one found in
  // TEXMF only by kpsewhich, and an index all still build.
  const good = '\\documentclass{article}\\usepackage{makeidx}\\makeindex\\begin{document}Word\\index{word} \\cite{a} \\cite{whole-set}'
    + '\\bibliographystyle{plain}\\bibliography{refs,xampl}\\printindex\\end{document}\n';
  const pg = await oscProject(u, 'osc5 good', { 'main.tex': good, 'refs.bib': bib });
  const cg = await u.api(`/api/projects/${pg.id}/compile`, { method: 'POST', body: {} });
  check('an ordinary bibliography and index still compile', String(cg.status).startsWith('success'), `status ${cg.status} ${JSON.stringify(cg.log ?? {}).slice(0, 240)}`);
  const gf = oscFiles(pg.id);
  const bbl = existsSync(join(gf, '.texfleet', 'main.bbl')) ? readFileSync(join(gf, '.texfleet', 'main.bbl'), 'utf8') : '';
  check('...bibtex ran on the local and the TEXMF .bib', /\\bibitem\{a\}/.test(bbl) && /\\bibitem\{whole-set\}/.test(bbl), bbl.slice(0, 200));
  check('...and makeindex ran', existsSync(join(gf, '.texfleet', 'main.ind')));
});

// ---------------------------------------------------------------- event-loop stalls (#OSD)
//
// Every scan in this block runs synchronously on the one event loop that
// serves every editor socket, compile and MCP call, and each was super-linear
// on an input any account holder can supply. The timing inputs are sized so
// the OLD code took seconds on them (figures in each `was`), while the new
// code takes milliseconds, so the budgets have a wide margin either way. Each
// timing sits beside checks that ordinary input still gives the same answer,
// and the rewritten scans are held to the expressions they replaced by a
// differential fuzz on inputs short enough for those to be fast.

// A small seeded PRNG, so a fuzz failure reproduces.
function osdRng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const osdFuzz = (seed, tokens, maxLen) => {
  const r = osdRng(seed);
  return () => {
    let s = '';
    const n = Math.floor(r() * maxLen);
    for (let i = 0; i < n; i++) s += tokens[Math.floor(r() * tokens.length)];
    return s;
  };
};
const osdTimed = (label, fn, budgetMs, was) => {
  const t0 = performance.now();
  const out = fn();
  const ms = Math.round(performance.now() - t0);
  check(label, ms < budgetMs, `${ms} ms (budget ${budgetMs} ms; ${was})`);
  return out;
};
// U+2028 / U+2029: line terminators to JS regex `.` and `$`, but not to the
// \r?\n splits these scanners use, so they stay inside a "line".
const OSD_LS = String.fromCharCode(0x2028);
const OSD_PS = String.fromCharCode(0x2029);

await group('#OSD1  front matter: the key and list-item scans are linear, and a separator no longer hides a key', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  const n = 32000;
  osdTimed('a key line of 32 K spaces ending in U+2028 scans in well under a second',
    () => frontMatterPathRefusal('---\nbibliography:' + ' '.repeat(n) + 'a' + OSD_LS + 'b\n---\n'), 250, '2.7 s before the fix');
  osdTimed('...and with a lone \\r instead',
    () => frontMatterPathRefusal('---\nbibliography:' + ' '.repeat(n) + 'a\rb\n---\n'), 250, '2.6 s before the fix');
  osdTimed('a list item of 32 K spaces ending in \\r does too',
    () => frontMatterPathRefusal('---\nbibliography:\n- ' + ' '.repeat(n) + 'a\rb\r\n---\n'), 250, 'about 3 s before the fix');
  osdTimed('the worst of those at the metadata ceiling (500 K characters) does too',
    () => frontMatterPathRefusal('---\nbibliography:' + ' '.repeat(500000) + 'a' + OSD_LS + 'b\n---\n'), 500,
    'about four minutes before the fix, quadratic');

  // The same failed match also hid the key: to pandoc 3.1.3's YAML parser
  // U+2028/U+2029 are LINE BREAKS, so the path before one is a whole value and
  // pandoc DEREFERENCES it (measured: a sibling's canary.bib was cited), while
  // the scanner never saw the line. #OSD1b has the rest of that model.
  for (const [label, src] of [
    ['a traversing bibliography ending in U+2028', `bibliography: ../canary.bib${OSD_LS}`],
    ['...ending in U+2029', `bibliography: ../canary.bib${OSD_PS}`],
    ['...as a block-list item', `bibliography:\n  - ../canary.bib${OSD_LS}`],
    ['...a csl', `csl: ../style.csl${OSD_LS}`],
    ['...a citation-abbreviations', `citation-abbreviations: /etc/passwd${OSD_PS}`],
  ]) {
    check(`${label} is refused`, frontMatterPathRefusal(`---\n${src}\n---\n\nBody.\n`) !== null, JSON.stringify(src));
  }
  check('a local bibliography ending in U+2028 is still allowed',
    frontMatterPathRefusal(`---\nbibliography: refs.bib${OSD_LS}\n---\n\nBody.\n`) === null);

  // Ordinary spellings of the head and the item, unchanged.
  for (const [label, src, refused] of [
    ['an indented quoted key', `  'bibliography' : ../x.bib`, true],
    ['a double-quoted key, upper case', `"BIBLIOGRAPHY":../x.bib`, true],
    ['a tab before the colon', `csl\t: ../x.csl`, true],
    ['a list item behind tabs', `bibliography:\n\t-\t../x.bib`, true],
    ['a local list', `bibliography:\n  - a.bib\n  - "b.bib"`, false],
    ['a key that only starts like one', `bibliographyx: ../x.bib`, false],
    ['a key with no colon', `bibliography ../x.bib`, false],
  ]) {
    const r = frontMatterPathRefusal(`---\n${src}\n---\n\nBody.\n`);
    check(`${label}: ${refused ? 'refused' : 'allowed'}`, (r !== null) === refused, String(r).slice(0, 120));
  }
});

await group('#OSD1b  front matter is read on pandoc\'s line model: \\r deleted, U+2028/U+2029/NEL break YAML lines, fences exact', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  const NEL = String.fromCharCode(0x85);
  // Every one of these was ALLOWED by the scanner and, measured against pandoc
  // 3.1.3 with `--citeproc` and canary.bib one level above the project, cited
  // the canary entry (csl: /etc/passwd made pandoc open /etc/passwd.csl).
  // pandoc deletes every \r before it parses, so a lone \r is nothing; its YAML
  // parser breaks lines at U+2028, U+2029 and U+0085, so a key AFTER one of
  // those is a key of its own. A separator at the END of a key's line is #OSD1.
  for (const [label, src] of [
    ['a key after U+2028 on the title line', `---\ntitle: t${OSD_LS}bibliography: ../canary.bib\n---\n`],
    ['...after U+2029', `---\ntitle: t${OSD_PS}bibliography: ../canary.bib\n---\n`],
    ['...after NEL (U+0085)', `---\ntitle: t${NEL}bibliography: ../canary.bib\n---\n`],
    ['a csl after U+2028 on an abstract line', `---\nabstract: hello${OSD_LS}csl: /etc/passwd\n---\n`],
    ['a block-list item after U+2028 on the key line', `---\nbibliography:${OSD_LS}  - ../canary.bib\n---\n`],
    ['a key with a lone \\r inside its name', '---\nbibli\rography: ../canary.bib\n---\n'],
    ['a value with a lone \\r inside its ..', '---\nbibliography: .\r./canary.bib\n---\n'],
    // The fences. pandoc closes a block only on a line that IS `---` or `...`
    // at column 0 (trailing spaces and tabs allowed); JS trim() also removed
    // leading blanks and U+2028, so the scanner closed early and never read
    // the key pandoc then took from the rest of the block.
    ['an indented --- that does not close the block', '---\ntitle: t\n   ---\nbibliography: ../canary.bib\n---\n'],
    ['a --- followed by U+2028 that does not close it', `---\ntitle: t\n---${OSD_LS}\nbibliography: ../canary.bib\n---\n`],
    // A --- followed by a blank line is a thematic break to pandoc, not an
    // opener; reading it as one paired it with the NEXT ---, the real opener.
    ['a block opened right after a thematic break', 'Text.\n\n---\n\n---\nbibliography: ../canary.bib\n---\n'],
  ]) {
    check(`${label} is refused`, frontMatterPathRefusal(`${src}\nBody.\n`) !== null, JSON.stringify(src));
  }
  for (const [label, src] of [
    ['a local bibliography after U+2028', `---\ntitle: t${OSD_LS}bibliography: refs.bib\n---\n`],
    ['CRLF front matter with a local bibliography', '---\r\ntitle: t\r\nbibliography: refs.bib\r\n---\r\n'],
    ['a terminator with trailing spaces, then body text naming ../x', '---\ntitle: t\n---  \n\nSee ../x.bib.\n'],
    ['thematic breaks around body text', 'Text.\n\n---\n\nbibliography: ../x.bib is prose here\n\n---\n\nEnd.\n'],
    ['a ... terminator', '---\ntitle: t\nbibliography: refs.bib\n...\n'],
  ]) {
    const r = frontMatterPathRefusal(`${src}\nBody.\n`);
    check(`${label} is allowed`, r === null, String(r).slice(0, 160));
  }
  // The split adds lines, never re-walks them: separators at the ceiling.
  osdTimed('a block of flow-sequence heads separated by U+2028, at the metadata ceiling, scans quickly',
    () => frontMatterPathRefusal('---\n' + `bibliography: [${OSD_LS}`.repeat(30000) + ']\n---\n'), 500, 'new input shape');
  osdTimed('...and one of lone \\r characters',
    () => frontMatterPathRefusal('---\nbibliography: ' + 'a\r'.repeat(250000) + '\n---\n'), 500, 'new input shape');
});

await group('#OSD2  secret redaction and the compile-log parsers are linear, and redact exactly what they did', async () => {
  const { redactSecrets } = await import('./server/src/redact.js');
  const { parseTypstLog } = await import('./server/src/compile/typstlog.js');
  const { parsePandocLog } = await import('./server/src/compile/pandoclog.js');

  osdTimed('redactSecrets on a 32 K run of letters', () => redactSecrets('a'.repeat(32000)), 250, '4.0 s before the fix');
  osdTimed('redactSecrets on a scheme run, ://, and an unterminated userinfo run',
    () => redactSecrets('a'.repeat(16000) + '://' + 'b'.repeat(16000)), 250, 'about 3 s before the fix');
  osdTimed('redactSecrets on two megabytes, the typst log ceiling', () => redactSecrets('a'.repeat(2 * 1024 * 1024)), 500,
    'hours before the fix');

  // The rewrite against the expression it replaced, on inputs short enough for
  // that expression to be fast. The alphabet holds every character the old
  // pattern distinguished, and none of the token prefixes the other patterns
  // look for, so redactSecrets must equal the userinfo replace alone.
  const OLD_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
  const gen = osdFuzz(20261201, ['a', 'Z', '1', '+', '.', '-', ':', '/', '//', '://', '@', ' ', '\n', '\t', 'x', '%', 'é'], 40);
  let diffs = 0, first = null;
  for (let i = 0; i < 20000; i++) {
    const s = gen();
    const want = s.replace(OLD_USERINFO, '$1***@');
    const got = redactSecrets(s);
    if (got !== want) { diffs++; first ??= { s, want, got }; }
  }
  check('redactSecrets matches the old userinfo expression on 20,000 fuzzed strings', diffs === 0,
    `${diffs} differ; first ${JSON.stringify(first)}`);
  for (const [s, want] of [
    ['https://git:olp_abc123DEF456ghi7@git.overleaf.com/x', 'https://***@git.overleaf.com/x'],
    ['clone 1abc://u:p@h failed', 'clone 1abc://***@h failed'],
    ['a://u@b://v@c', 'a://***@b://***@c'],
    ['https://@host', 'https://@host'],
    ['https://u p@host', 'https://u p@host'],
    ['ssh://u@h and HTTPS://t@h2', 'ssh://***@h and HTTPS://***@h2'],
  ]) check(`redacts ${JSON.stringify(s)} as before`, redactSecrets(s) === want, redactSecrets(s));

  // typst --diagnostic-format short, one diagnostic per line.
  osdTimed('parseTypstLog on a diagnostic of 40 K spaces ending in U+2028',
    () => parseTypstLog('q:1:1: error:' + ' '.repeat(40000) + 'x' + OSD_LS + 'y', { failed: true }), 250, 'about 4 s before the fix');
  const OLD_SHORT = /^(.*?):(\d+):(\d+):\s+(error|warning)\s*:\s*(.*)$/;
  const tgen = osdFuzz(7, ['a', 'b.typ', ':', '1', '0', '23', ' ', '\t', 'error', 'warning', ': ', 'x', '/'], 18);
  let tdiffs = 0, tfirst = null;
  for (let i = 0; i < 20000; i++) {
    const line = tgen();
    const m = OLD_SHORT.exec(line.trim());
    const want = m ? [m[4], m[1], Number(m[2]), m[3] === '0' ? m[5] : `${m[5]} (column ${m[3]})`] : null;
    const e = parseTypstLog(line, { failed: false }).entries[0];
    const got = e ? [e.severity, e.file, e.line, e.message] : null;
    if (JSON.stringify(got) !== JSON.stringify(want)) { tdiffs++; tfirst ??= { line, want, got }; }
  }
  check('parseTypstLog reads every fuzzed line the old expression did, the same way', tdiffs === 0,
    `${tdiffs} differ; first ${JSON.stringify(tfirst)}`);
  const typ = parseTypstLog('paper.typ:3:7: error: file not found (searched at /work/missing.png)', { failed: true });
  check('an ordinary typst diagnostic parses as before',
    typ.entries[0]?.file === 'paper.typ' && typ.entries[0]?.line === 3
      && typ.entries[0]?.message === 'file not found (searched at missing.png) (column 7)', JSON.stringify(typ.entries[0]));

  osdTimed('parsePandocLog on a [WARNING] line of 32 K spaces ending in U+2028',
    () => parsePandocLog('[WARNING]' + ' '.repeat(32000) + 'a' + OSD_LS + 'b', 'p.md', { failed: false }), 250,
    'about 3 s before the fix');
  const pw = parsePandocLog('[WARNING] Citeproc: citation k not found\n  detail line', 'p.md', { failed: false });
  check('an ordinary pandoc warning parses as before',
    pw.entries.length === 1 && pw.entries[0].message === 'Citeproc: citation k not found\n  detail line', JSON.stringify(pw.entries));
  const pt = parsePandocLog('[WARNING]\tspaced', 'p.md', { failed: false });
  check('...including whitespace other than one space after the tag', pt.entries[0]?.message === 'spaced', JSON.stringify(pt.entries));
});

await group('#OSD3  root detection on import is linear in every file it reads', async () => {
  const { extractIncludes, TYP_DOC_SET, MD_FRONT_MATTER } = await import('./server/src/rootdetect.js');
  osdTimed('extractIncludes on \\input{ and 1,500 spaces with no closing brace',
    () => extractIncludes('\\input{' + ' '.repeat(1500)), 100, 'about 4 s before the fix, cubic');
  osdTimed('...and on 200 K characters of them',
    () => extractIncludes('\\input{' + ' '.repeat(200000)), 100, 'would not finish before the fix');
  osdTimed('...and on 20,000 unclosed \\input{ commands',
    () => extractIncludes('\\input{a '.repeat(20000)), 100, 'quadratic without the early stop');
  const OLD_INCLUDE = /\\(?:input|include)\{\s*([^}]+?)\s*\}/g;
  const igen = osdFuzz(42, ['\\input{', '\\include{', '}', '{', ' ', '\n', '\t', 'a', 'b.tex', '\\', 'input'], 16);
  let idiffs = 0, ifirst = null;
  for (let i = 0; i < 20000; i++) {
    const s = igen();
    const want = [...s.matchAll(OLD_INCLUDE)].map((m) => m[1]);
    const got = extractIncludes(s);
    if (JSON.stringify(got) !== JSON.stringify(want)) { idiffs++; ifirst ??= { s, want, got }; }
  }
  check('extractIncludes matches the old expression on 20,000 fuzzed sources', idiffs === 0,
    `${idiffs} differ; first ${JSON.stringify(ifirst)}`);

  osdTimed('the Typst root signal on 48 K blank lines', () => TYP_DOC_SET.test('\n'.repeat(48000) + 'x'), 100,
    'about 4 s before the fix');
  const OLD_TYP = /^\s*#set\s+(document|page|text)\s*\(/m;
  const ygen = osdFuzz(99, ['#set', ' ', '\t', '\n', '\r', OSD_LS, '\u00a0', 'page', 'text', 'document', '(', 'x', '#'], 14);
  let ydiffs = 0, yfirst = null;
  for (let i = 0; i < 20000; i++) {
    const s = ygen();
    if (TYP_DOC_SET.test(s) !== OLD_TYP.test(s)) { ydiffs++; yfirst ??= s; }
  }
  check('the Typst root signal matches the old expression on 20,000 fuzzed sources', ydiffs === 0,
    `${ydiffs} differ; first ${JSON.stringify(yfirst)}`);
  check('the Markdown root signal still reads front matter', MD_FRONT_MATTER.test('---\ntitle: T\n---\n'));

  // The real path: a zip import, which runs these synchronously in the
  // request handler on every .tex (two \documentclass files) or every .typ.
  const u = await newUser('osd3');
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  const upload = async (label, files) => {
    const zip = new AdmZip();
    for (const [path, content] of Object.entries(files)) zip.addFile(path, Buffer.from(content));
    const form = new FormData();
    form.append('name', `${label} ${uniq}`);
    form.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'p.zip');
    const t0 = performance.now();
    const r = await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: u.cookie }, body: form });
    return { status: r.status, json: await r.json(), ms: Math.round(performance.now() - t0) };
  };
  const tex = await upload('osd3 tex', {
    'main.tex': '\\documentclass{article}\n\\begin{document}\\input{intro}\\end{document}\n',
    'intro.tex': 'Hello.\n',
    'si.tex': '\\documentclass{article}\n\\input{' + ' '.repeat(1500),
  });
  check('a zip whose second root opens \\input{ on 1,500 spaces imports promptly', tex.status === 200 && tex.ms < 1500,
    `${tex.status} in ${tex.ms} ms (about 4 s of include scan alone before the fix)`);
  check('...and still picks main.tex', tex.json?.root_file === 'main.tex', tex.json?.root_file);
  const typ = await upload('osd3 typ', {
    'main.typ': '#set page(width: 10cm)\nHello.\n',
    'notes.typ': '\n'.repeat(48000) + 'x\n',
  });
  check('a Typst zip with 48 K blank lines in one file imports promptly', typ.status === 200 && typ.ms < 1500,
    `${typ.status} in ${typ.ms} ms (about 4 s of signal scan alone before the fix)`);
  check('...and still picks the file that sets up the document', typ.json?.root_file === 'main.typ', typ.json?.root_file);
});

await group('#OSD4  a zip\'s central directory is bounded before adm-zip parses it', async () => {
  const { crc32 } = await import('node:zlib');
  const { zipDirectoryRefusal, MAX_ARCHIVE_ENTRIES, MAX_ENTRY_DEPTH } = await import('./server/src/zipguard.js');
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  // A stored zip written by hand, so the test controls the records adm-zip
  // reads, including a zip64 end record for more than 65,535 entries.
  const rawZip = (entries, { zip64 = false } = {}) => {
    const parts = [], cens = [];
    let off = 0;
    for (const [name, content = ''] of entries) {
      const nb = Buffer.from(name), data = Buffer.from(content), crc = crc32(data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(10, 4); lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
      parts.push(lh, nb, data);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(10, 6); ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28);
      ch.writeUInt32LE(off, 42);
      cens.push(ch, nb);
      off += 30 + nb.length + data.length;
    }
    const cen = Buffer.concat(cens);
    const tail = [];
    if (zip64) {
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0); rec.writeUInt32LE(44, 4); rec.writeUInt16LE(45, 12); rec.writeUInt16LE(45, 14);
      rec.writeUInt32LE(entries.length, 24); rec.writeUInt32LE(entries.length, 32);
      rec.writeUInt32LE(cen.length, 40); rec.writeUInt32LE(off, 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0); loc.writeUInt32LE(off + cen.length, 8); loc.writeUInt32LE(1, 16);
      tail.push(rec, loc);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(zip64 ? 0xffff : entries.length, 8); eocd.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
    eocd.writeUInt32LE(zip64 ? 0xffffffff : cen.length, 12); eocd.writeUInt32LE(zip64 ? 0xffffffff : off, 16);
    return Buffer.concat([...parts, cen, ...tail, eocd]);
  };
  const u = await newUser('osd4');
  const upload = async (label, buf) => {
    const form = new FormData();
    form.append('name', `${label} ${uniq}`);
    form.append('file', new Blob([buf], { type: 'application/zip' }), 'p.zip');
    const t0 = performance.now();
    const r = await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: u.cookie }, body: form });
    return { status: r.status, json: await r.json(), ms: Math.round(performance.now() - t0) };
  };
  const MAIN = ['main.tex', '\\documentclass{article}\\begin{document}x\\end{document}\n'];

  // Pure function first: adm-zip's own writer, and this file's, agree with it.
  const legit = new AdmZip();
  legit.addFile('a/b/c/main.tex', Buffer.from(MAIN[1]));
  legit.addFile('fig/x.png', Buffer.from('png'));
  const lb = legit.toBuffer();
  check('an ordinary archive passes the directory check', zipDirectoryRefusal(lb, new AdmZip(lb).getEntryCount()) === null);
  const deepOk = rawZip([[`${'d/'.repeat(MAX_ENTRY_DEPTH)}main.tex`, MAIN[1]]]);
  check(`a name exactly ${MAX_ENTRY_DEPTH} folders deep passes`, zipDirectoryRefusal(deepOk, 1) === null);
  check('a count that disagrees with adm-zip\'s own is refused', zipDirectoryRefusal(deepOk, 2) !== null);

  // 70,000 entries, zip64: adm-zip used to build every record (here ~3.5 s
  // and ~600 MB of heap) before the entry count was compared with anything.
  const many = rawZip(Array.from({ length: 70000 }, (_, i) => [`f${i}.tex`]), { zip64: true });
  const t0 = performance.now();
  const manyRefusal = zipDirectoryRefusal(many, new AdmZip(many).getEntryCount());
  check('a 70,000-entry zip64 directory is refused from its end record alone',
    /70000 entries/.test(manyRefusal ?? ''), String(manyRefusal));
  check('...in milliseconds', performance.now() - t0 < 100, `${Math.round(performance.now() - t0)} ms`);
  const manyR = await upload('osd4 many', many);
  check('...and the import route refuses it promptly', manyR.status === 400 && manyR.ms < 1500,
    `${manyR.status} in ${manyR.ms} ms: ${JSON.stringify(manyR.json).slice(0, 160)}`);
  check('...naming the ceiling', new RegExp(`limit ${MAX_ARCHIVE_ENTRIES}`).test(manyR.json?.error ?? ''), manyR.json?.error);

  // One name 12,000 folders deep: adm-zip rebuilds every parent path of every
  // name, which is the square of its depth.
  const deep = rawZip([MAIN, [`${'a/'.repeat(12000)}x.tex`, 'x']]);
  const deepR = await upload('osd4 deep', deep);
  check('a 24 KB name 12,000 folders deep is refused promptly', deepR.status === 400 && deepR.ms < 1500,
    `${deepR.status} in ${deepR.ms} ms (about 5 s of adm-zip parsing before the fix): ${JSON.stringify(deepR.json).slice(0, 160)}`);
  check('...saying why', /nested more than/.test(deepR.json?.error ?? ''), deepR.json?.error);

  // What must NOT change: entries importZip screens out (build artifacts,
  // folders) still do not count toward MAX_ENTRIES, so an archive heavy with
  // them imports as it did, up to the directory ceiling.
  const junk = rawZip([MAIN, ...Array.from({ length: 5500 }, (_, i) => [`build/x${i}.aux`, 'aux'])]);
  const junkR = await upload('osd4 junk', junk);
  check('5,500 build artifacts beside one source still import', junkR.status === 200 && junkR.json?.root_file === 'main.tex',
    `${junkR.status} ${JSON.stringify(junkR.json).slice(0, 200)}`);
  const over = rawZip([MAIN, ...Array.from({ length: MAX_ARCHIVE_ENTRIES }, (_, i) => [`build/x${i}.aux`])]);
  const overR = await upload('osd4 over', over);
  check(`...while ${MAX_ARCHIVE_ENTRIES + 1} records in all are refused`, overR.status === 400
    && new RegExp(`${MAX_ARCHIVE_ENTRIES + 1} entries`).test(overR.json?.error ?? ''), JSON.stringify(overR.json).slice(0, 200));
  const nested = rawZip([['paper/sections/deep/er/main.tex', MAIN[1]], ['paper/sections/intro.tex', 'x']]);
  const nestedR = await upload('osd4 nested', nested);
  check('an ordinary nested project imports as before', nestedR.status === 200
    && nestedR.json?.root_file === 'sections/deep/er/main.tex', `${nestedR.status} ${JSON.stringify(nestedR.json).slice(0, 200)}`);
});

await group('#OSD4b  what adm-zip builds for a zip\'s folders is bounded, not only its record count and depth', async () => {
  const { zipDirectoryRefusal, MAX_ARCHIVE_FOLDERS, MAX_NAME_BYTES, MAX_PREFIX_BYTES, MAX_PARENT_PATHS } = await import('./server/src/zipguard.js');
  const { default: AdmZip } = await import('./server/node_modules/adm-zip/adm-zip.js');
  // A central directory and nothing else: getEntries() never reads a local
  // header, so this is all an attacker has to send, and the most records that
  // fit under the 40 MB multipart limit.
  const LIMIT = 40 * 1024 * 1024 - 1024;
  const dirOnly = (nameOf, max = Infinity) => {
    const recs = [];
    let total = 22;
    for (let i = 0; i < max; i++) {
      const n = Buffer.from(nameOf(i));
      if (total + 46 + n.length > LIMIT) break;
      const rec = Buffer.alloc(46 + n.length);
      rec.writeUInt32LE(0x02014b50, 0); rec.writeUInt16LE(20, 4); rec.writeUInt16LE(20, 6);
      rec.writeUInt16LE(n.length, 28); n.copy(rec, 46);
      recs.push(rec); total += rec.length;
    }
    const cd = Buffer.concat(recs);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(recs.length, 8); end.writeUInt16LE(recs.length, 10);
    end.writeUInt32LE(cd.length, 12);
    return Buffer.concat([cd, end]);
  };
  // `depth` folders, each segment `seg` bytes, the first one unique per record.
  const deepName = (depth, seg) => (i) => [String(i).padStart(8, '0').padEnd(seg, 'a'),
    ...Array.from({ length: depth }, () => 'a'.repeat(seg))].join('/');
  const refusedFast = (label, buf, was, re) => {
    const t0 = performance.now();
    const r = zipDirectoryRefusal(buf, new AdmZip(buf).getEntryCount());
    const ms = Math.round(performance.now() - t0);
    check(`${label} is refused before adm-zip reads it`, r !== null && (!re || re.test(r)), `${r} (${was})`);
    check('...in milliseconds', ms < 250, `${ms} ms`);
  };
  // Each of these passed the record and depth ceilings (32 folders exactly).
  refusedFast('10,000 records 32 one-letter folders deep, every folder distinct',
    dirOnly(deepName(32, 1), 10000), '20 s and 3.2 GB of heap before the fix', /folders/);
  refusedFast('32-deep names of 4 KB filling 40 MB',
    dirOnly(deepName(32, 128)), '62 s and 4.8 GB before the fix');
  refusedFast('32-deep names of 64 KB filling 40 MB',
    dirOnly(deepName(32, 1984)), '8 s and 1.8 GB before the fix');
  refusedFast('10,000 records that all share 32 folders of 1 KB names',
    dirOnly((i) => `${'b'.repeat(1000)}/`.repeat(32) + i, 10000), 'every record re-joins the same long prefixes', /folder names/);
  refusedFast('10,000 flat names of 4 KB', dirOnly((i) => String(i).padEnd(4000, 'n'), 10000), '0.8 s before the fix', /names/);
  refusedFast('10,000 records 24 deep in shared one-letter folders',
    dirOnly((i) => `${'a/'.repeat(24)}${i}`, 10000), '0.84 s inside every other ceiling', /folders in all/);

  // The edges, and what must keep working.
  const atFolders = dirOnly((i) => `d${i}/x.tex`, MAX_ARCHIVE_FOLDERS);
  check(`exactly ${MAX_ARCHIVE_FOLDERS} distinct folders pass`, zipDirectoryRefusal(atFolders, MAX_ARCHIVE_FOLDERS) === null);
  const overFolders = dirOnly((i) => `d${i}/x.tex`, MAX_ARCHIVE_FOLDERS + 1);
  check('...one more is refused, naming the ceiling',
    new RegExp(`limit ${MAX_ARCHIVE_FOLDERS}`).test(zipDirectoryRefusal(overFolders, MAX_ARCHIVE_FOLDERS + 1) ?? ''),
    zipDirectoryRefusal(overFolders, MAX_ARCHIVE_FOLDERS + 1));
  const shared = dirOnly((i) => `paper/figures/chapter${i % 20}/sub/fig${i}.pdf`, 9000);
  check('9,000 files in 20 shared four-deep folders pass', zipDirectoryRefusal(shared, 9000) === null,
    `${zipDirectoryRefusal(shared, 9000)} (name bytes ${MAX_NAME_BYTES}, prefix bytes ${MAX_PREFIX_BYTES}, parent paths ${MAX_PARENT_PATHS})`);
  const t0 = performance.now();
  new AdmZip(shared).getEntries();
  // 2 s, not 500 ms: this is a LEGITIMATE archive timed inside the suite's own
  // process, and a loaded machine measured 565 ms. The shapes refused above took
  // 0.8 s to 62 s, so 2 s still separates them.
  check('...and adm-zip parses that directory quickly', performance.now() - t0 < 2000, `${Math.round(performance.now() - t0)} ms`);

  // Through the route: the 10,000-record distinct-folder archive is 1.2 MB.
  const u = await newUser('osd4b');
  const form = new FormData();
  form.append('name', `osd4b ${uniq}`);
  form.append('file', new Blob([dirOnly(deepName(32, 1), 10000)], { type: 'application/zip' }), 'p.zip');
  const t1 = performance.now();
  const r = await fetch(BASE + '/api/import/zip', { method: 'POST', headers: { cookie: u.cookie }, body: form });
  const ms = Math.round(performance.now() - t1);
  const json = await r.json();
  check('the import route refuses the distinct-folder archive promptly', r.status === 400 && ms < 1500,
    `${r.status} in ${ms} ms: ${JSON.stringify(json).slice(0, 200)}`);
  check('...naming the folder ceiling', new RegExp(`limit ${MAX_ARCHIVE_FOLDERS}`).test(json?.error ?? ''), json?.error);
});

await group('#OSD5  a git clone\'s stderr is collected with a ceiling', async () => {
  // A stand-in `git` that does what a hostile https remote can make the real
  // one do: stream sideband text (`remote: ...`, which --quiet does not
  // silence) for as long as the clone runs. importGit runs in this process,
  // as in #M2b, so PATH decides which git it starts.
  const { importGit } = await import('./server/src/importer.js');
  const bin = mkdtempSync(join(tmpdir(), 'tf-osd5-'));
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const line = Buffer.from('remote: flooding the clone with sideband text\\n');
const chunk = Buffer.alloc(65536);
for (let i = 0; i < chunk.length; i++) chunk[i] = line[i % line.length];
for (let n = 0; n < 512; n++) require('fs').writeSync(2, chunk);
process.exit(128);
`, { mode: 0o755 });
  const prevPath = process.env.PATH, prevAllow = process.env.TEXFLEET_ALLOW_FILE_IMPORT;
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.TEXFLEET_ALLOW_FILE_IMPORT = '1';
  let r, ms;
  try {
    const t0 = performance.now();
    r = await importGit('osd5', `file://${join(bin, 'no-such-repo')}`, 'user:osd5', null, { timeoutMs: 30000 });
    ms = Math.round(performance.now() - t0);
  } finally {
    process.env.PATH = prevPath;
    if (prevAllow === undefined) delete process.env.TEXFLEET_ALLOW_FILE_IMPORT;
    else process.env.TEXFLEET_ALLOW_FILE_IMPORT = prevAllow;
    rmSync(bin, { recursive: true, force: true });
  }
  check('the flooded clone fails', !!r?.error, JSON.stringify(r).slice(0, 200));
  // collectCapped keeps its tail in whole pipe chunks (64 KB here), so the
  // bound is the 256 KB head plus one chunk, not plus the nominal 16 KB.
  check('...keeping the 256 KB head and a tail, not 32 MB of stderr', (r?.stderr?.length ?? Infinity) < 384 * 1024,
    `${r?.stderr?.length} characters kept`);
  check('...saying it was cut', /output truncated at 262144 bytes/.test(r?.stderr ?? ''), String(r?.stderr).slice(-300));
  check('...and quoting git\'s last line, not the whole stream', (r?.error?.length ?? Infinity) < 400, r?.error?.slice(0, 200));
  check('...promptly', ms < 5000, `${ms} ms`);
});

// ---------------------------------------------------------------- the git bridge before a public release
//
// Four holes in the bridge, each reachable by an ordinary member with a remote
// they control: a symlink the remote tracks read through on a pull, a pull that
// answered to neither the per-file nor the per-project ceiling, an SSRF gate
// whose answer git never used, and a push that proposals-by-default did not
// contain. Then two the first fixes left open: a checkout that expanded a
// compressible remote past the bridge bound (#OSG6), and a too-large file the
// project held that the next push silently reverted upstream (#OSG7).

await group('#OSG1  a pull re-checking unresolved paths does not read through a symlink the remote put there', async () => {
  // The reconciliation pass at the end of a pull asks, for every path a previous
  // pull could not reconcile, whether the two sides now agree — and it read the
  // bridge's copy with existsSync + readFileSync, both of which FOLLOW a symlink.
  // walkFiles skips symlinks, and a file->symlink change is a `T` in the diff,
  // so such a path is neither applied, nor deleted, nor held: it reaches that
  // pass. Two things followed. A symlink at a host file whose bytes the member
  // guesses into the project retired the entry — a yes/no oracle on any file
  // the server can read. And a symlink at /dev/zero (here a FIFO with no writer,
  // which blocks the same synchronous read without eating the machine's memory)
  // froze the one event loop every editing session runs on.
  const fs = await import('node:fs');
  const f = await bridgeFixture('osg1', { 'main.tex': DOC('mine'), 'a.tex': 'Original A.\n', 'b.tex': 'Original B.\n' });
  const side = mkdtempSync(join(tmpdir(), 'tf-osg1-host-'));
  const secret = join(side, 'secret.txt');
  const fifo = join(side, 'fifo');
  try {
    // Both paths conflict once, so they land in git_unresolved_json.
    for (const p of ['a.tex', 'b.tex']) {
      await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: p, content: `Local ${p}.\n` } });
    }
    writeFileSync(join(f.work, 'a.tex'), 'Remote A.\n');
    writeFileSync(join(f.work, 'b.tex'), 'Remote B.\n');
    execSync(`git -C ${f.work} add -A && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm both && git -C ${f.work} push -q origin main`);
    const first = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the setup pull conflicts on both paths', first.conflicts === 2, JSON.stringify(first).slice(0, 240));
    const st0 = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('...and both are unresolved', ['a.tex', 'b.tex'].every((p) => (st0.unresolved ?? []).includes(p)), JSON.stringify(st0.unresolved));

    // A "host file" whose content the member puts into the project as a guess.
    const guess = `host secret ${uniq}\n`;
    writeFileSync(secret, guess);
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'a.tex', content: guess } });
    execSync(`mkfifo ${fifo}`);
    // The remote replaces both files with symlinks out of the clone.
    rmSync(join(f.work, 'a.tex')); symlinkSync(secret, join(f.work, 'a.tex'));
    rmSync(join(f.work, 'b.tex')); symlinkSync(fifo, join(f.work, 'b.tex'));
    execSync(`git -C ${f.work} add -A && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm links && git -C ${f.work} push -q origin main`);

    let pull = null, hung = false;
    try {
      const r = await raw(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {}, signal: AbortSignal.timeout(15000) }, f.u.cookie);
      pull = await r.json();
    } catch { hung = true; }
    if (hung) {
      // Unblock a server stuck opening the FIFO: a non-blocking open for
      // writing succeeds only when a reader is waiting, and closing it hands
      // that reader EOF. Without a reader it throws ENXIO and nothing waits.
      try { fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* nobody was reading */ }
    }
    check('the pull answers instead of blocking on a FIFO the remote pointed at', !hung && pull?.ok === true, hung ? 'timed out after 15s' : JSON.stringify(pull).slice(0, 240));
    check('...and the server is still alive', await alive());
    const st = await f.u.api(`/api/projects/${f.p.id}/git/status`);
    check('a symlink at a host file whose bytes match the guess does NOT retire the entry — no read through it',
      (st.unresolved ?? []).includes('a.tex'), JSON.stringify(st.unresolved));
    check('...and the FIFO path stays unresolved too', (st.unresolved ?? []).includes('b.tex'), JSON.stringify(st.unresolved));
  } finally { f.cleanup(); rmSync(side, { recursive: true, force: true }); }
});

await group('#OSG2  a pull holds back a file over the per-file limit, and the next push does not delete it upstream', async () => {
  // The pull read every incoming file whole and wrote it into the project with
  // no size check, so a remote of the member's choosing landed files the
  // upload and import routes refuse (MAX_FILE, 10 MiB). Skipping one is not
  // the whole fix: once a pull has run, a file the remote has and the project
  // does not reads as a deletion to the push, which would then delete the
  // skipped file upstream with nobody deciding.
  const MAX = 10 * 1024 * 1024;
  const f = await bridgeFixture('osg2', { 'main.tex': DOC('mine') });
  try {
    writeFileSync(join(f.work, 'big.dat'), Buffer.alloc(MAX + 1, 0x61));
    writeFileSync(join(f.work, 'small.txt'), 'small\n');
    execSync(`git -C ${f.work} add -A && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm big && git -C ${f.work} push -q origin main`);
    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull succeeds', pull.ok === true, JSON.stringify(pull).slice(0, 240));
    check('...applies the small file', pull.added === 1, JSON.stringify(pull).slice(0, 240));
    check('...and reports the oversize one as too large instead of applying it',
      Array.isArray(pull.too_large) && pull.too_large.includes('big.dat'), JSON.stringify(pull).slice(0, 240));
    const files = (await f.u.api(`/api/projects/${f.p.id}/files`)).map((x) => x.path);
    check('...so the project does not hold it', !files.includes('big.dat') && files.includes('small.txt'), files.join(','));

    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('mine, edited') } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'edit' } });
    check('the next push goes through', push.ok === true && push.pushed === true, JSON.stringify(push).slice(0, 240));
    let still = true;
    try { execSync(`git -C ${f.bare} cat-file -e main:big.dat`); } catch { still = false; }
    check('...and the oversize file is still on the remote — the push did not delete what the pull held back', still);
  } finally { f.cleanup(); }
});

await group('#OSG3  a pull answers to the project byte ceiling', async () => {
  // TEXFLEET_PROJECT_MAX_BYTES was documented as exempting git pull because it
  // "re-instates content already accounted for". A pull brings NEW content from
  // a remote of the member's choosing, so pointing git_remote at a large
  // repository and pulling walked straight past the ceiling. The pull now
  // checks the whole incoming tree against it before the snapshot, grow-only,
  // and refuses the pull outright rather than applying part of it — a partial
  // apply would leave remote files the next push reads as deletions.
  //
  // The regressions server runs the shipped 500 MB default, so — like #PB1 —
  // the predicate is driven in-process with an explicit ceiling, and the wiring
  // is checked in the source.
  const { writesOverBudget, ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  check('the batch form of the ceiling exists', typeof writesOverBudget === 'function');
  if (typeof writesOverBudget === 'function') {
    const pid = 'osg3-' + Math.random().toString(36).slice(2, 8);
    ensureProjectDirs(pid);
    writeFileContent(pid, 'a.dat', Buffer.alloc(30000, 1));
    writeFileContent(pid, 'b.dat', Buffer.alloc(10000, 1));
    check('a pull that fits is allowed',
      writesOverBudget(pid, [{ path: 'c.dat', bytes: 10000 }, { path: 'd.dat', bytes: 5000 }], 60000, 'this pull') === null);
    const over = writesOverBudget(pid, [{ path: 'c.dat', bytes: 15000 }, { path: 'd.dat', bytes: 15000 }], 60000, 'this pull');
    check('several files that only TOGETHER cross the ceiling are refused', typeof over === 'string', String(over));
    check('...and the refusal says what is being refused and names the variable',
      /this pull would take it to 70000/.test(over ?? '') && /TEXFLEET_PROJECT_MAX_BYTES/.test(over ?? ''), String(over));
    check('replacing files counts only the difference',
      writesOverBudget(pid, [{ path: 'a.dat', bytes: 40000 }, { path: 'b.dat', bytes: 15000 }], 60000, 'this pull') === null);
    check('grow-only: a pull that shrinks an over-budget project is allowed',
      writesOverBudget(pid, [{ path: 'a.dat', bytes: 1000 }], 1000, 'this pull') === null);
  }
  const bridge = readFileSync(new URL('./server/src/gitbridge.js', import.meta.url), 'utf8');
  const pullBody = bridge.slice(bridge.indexOf('async function gitPullLocked'), bridge.indexOf('export async function gitStatus'));
  const budgetAt = pullBody.indexOf('writesOverBudget(projectId,');
  check('gitPullLocked checks the ceiling, the configured one',
    budgetAt !== -1 && pullBody.slice(budgetAt, budgetAt + 400).includes('PROJECT_MAX_BYTES'));
  check('...before the snapshot, so a refused pull costs nothing', budgetAt !== -1 && budgetAt < pullBody.indexOf("takeSnapshot(projectId, principal, 'pre-git-pull')"));
  const env = readFileSync(new URL('./docs/internals/environment.md', import.meta.url), 'utf8');
  check('the environment page no longer says a pull re-instates content already accounted for',
    !/git pull and proposal apply are exempt/i.test(env) && /Git pull is not exempt/.test(env), 'a pull brings new content from a remote');
});

await group('#OSG4  git connects to the address the SSRF gate checked, not a second DNS answer', async () => {
  // gitHostRefusal resolved the host, approved it, and returned nothing — then
  // git resolved the name AGAIN when it connected. A low-TTL name answering a
  // public address to the first lookup and a private one to the second passed
  // the gate and reached the private network. The checked addresses now travel
  // with the call: `http.curloptResolve` for https, `HostName` (with the name
  // kept as `HostKeyAlias`, so known_hosts still pins the host) for ssh.
  const imp = await import('./server/src/importer.js');
  const { gitInvocation } = await import('./server/src/gitcreds.js');
  check('the gate can return the addresses it checked', typeof imp.gitHostPin === 'function');
  if (typeof imp.gitHostPin !== 'function') return;

  // A rebinding resolver: public first, private every time after.
  let calls = 0;
  const rebinding = async () => (calls++ === 0 ? [{ address: '203.0.113.7', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
  const pinned = await imp.gitHostPin('https://rebind.example/o/r.git', 'git url', rebinding);
  check('the first (public) answer passes and is returned as the pin',
    !pinned.error && pinned.pin?.host === 'rebind.example' && pinned.pin?.port === 443
    && JSON.stringify(pinned.pin?.addresses) === JSON.stringify(['203.0.113.7']), JSON.stringify(pinned));
  check('...after exactly one lookup', calls === 1, String(calls));
  const inv = gitInvocation(null, 'https://rebind.example/o/r.git', pinned.pin);
  inv.cleanup();
  check('the https invocation pins curl to that address',
    inv.args.join(' ').includes('http.curloptResolve=rebind.example:443:203.0.113.7'), inv.args.join(' '));
  const priv = await imp.gitHostPin('https://rebind.example/o/r.git', 'git url', async () => [{ address: '10.1.2.3', family: 4 }]);
  check('a private answer is still refused, with no pin', !!priv.error && !priv.pin, JSON.stringify(priv));
  const v6 = await imp.gitHostPin('https://six.example:8443/r.git', 'git url', async () => [{ address: '2001:db8:1::5', family: 6 }]);
  const inv6 = gitInvocation(null, 'https://six.example:8443/r.git', v6.pin); inv6.cleanup();
  check('an IPv6 pin is bracketed and keeps the URL\'s port',
    inv6.args.join(' ').includes('http.curloptResolve=six.example:8443:[2001:db8:1::5]'), inv6.args.join(' '));

  const sshPin = await imp.gitHostPin('git@pinned.example:o/r.git', 'git url', async () => [{ address: '203.0.113.9', family: 4 }]);
  const invSsh = gitInvocation(null, 'git@pinned.example:o/r.git', sshPin.pin); invSsh.cleanup();
  check('the ssh invocation connects to the checked address and keeps the name for known_hosts',
    / -o HostName=203\.0\.113\.9 /.test(invSsh.env.GIT_SSH_COMMAND + ' ') && / -o HostKeyAlias=pinned\.example( |$)/.test(invSsh.env.GIT_SSH_COMMAND),
    invSsh.env.GIT_SSH_COMMAND);
  const shelly = await imp.gitHostPin('git@a$(id)b:o/r.git', 'git url', async () => [{ address: '203.0.113.9', family: 4 }]);
  check('a host that is not a plain hostname is refused — GIT_SSH_COMMAND goes through a shell', !!shelly.error, JSON.stringify(shelly));

  // And git really does use it: `pinned.invalid` can never resolve, so a TCP
  // connection to this listener is proof the pin, not DNS, chose the address.
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const url = `https://pinned.invalid:${port}/r.git`;
  const { spawn } = await import('node:child_process');
  const attempt = (pin) => new Promise((resolve) => {
    let hit = false, err = '';
    const i = gitInvocation(null, url, pin);
    const child = spawn('git', [...imp.GIT_SAFE, ...i.args, 'ls-remote', url], { env: i.env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (d) => { err += d; });
    // The listener answers nothing, so a connected git would wait out its TLS
    // handshake: the first connection is the answer, and ends the attempt.
    const onConn = () => { hit = true; child.kill('SIGKILL'); };
    srv.on('connection', onConn);
    const t = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('close', () => { clearTimeout(t); srv.off('connection', onConn); i.cleanup(); resolve({ hit, err }); });
  });
  const without = await attempt(null);
  check('control: without the pin git cannot even resolve the name', !without.hit && /resolve/i.test(without.err ?? ''), String(without.err).slice(0, 200));
  const withPin = await attempt({ host: 'pinned.invalid', port, addresses: ['127.0.0.1'], scheme: 'https' });
  check('with the pin git connects to the checked address', withPin.hit, String(withPin.err).slice(0, 200));
  srv.close();

  // Every network call site carries the pin: the import clone and the bridge's
  // clone, ls-remote, fetch and push.
  const isrc = readFileSync(new URL('./server/src/importer.js', import.meta.url), 'utf8');
  const bsrc = readFileSync(new URL('./server/src/gitbridge.js', import.meta.url), 'utf8');
  check('the import clone uses the pinned invocation', /gitInvocation\(cred, url, pin\)/.test(isrc));
  check('ensureBridge takes its pin from the gate', /await gitHostPin\(remote, 'git remote'\)/.test(bsrc));
  for (const [what, re] of [
    ['clone', /git\(\['clone', '--no-checkout', remote, dir, '--quiet'\], projectDir\(projectId\), conn/],
    ['ls-remote', /git\(\['ls-remote', '--quiet', remote\], projectDir\(projectId\), conn/],
    ['fetch', /git\(\['fetch', 'origin', '--quiet'\], dir, conn/],
    ['push', /git\(\['push', '-q', 'origin', `HEAD:refs\/heads\/\$\{b\.branch\}`\], b\.dir, b\.conn/],
  ]) check(`the bridge ${what} carries the pin`, re.test(bsrc));
  const sec = readFileSync(new URL('./docs/security-deployment.md', import.meta.url), 'utf8');
  check('the security page says the checked address is the one git connects to', /rebind/i.test(sec));
});

await group('#OSG5  proposals-by-default contains an agent push, not only an agent pull', async () => {
  // A git import records the URL it cloned as the project's remote, and turns
  // proposals-by-default on because the content is someone else's. Every agent
  // WRITE on such a project became a proposal and an agent PULL was refused —
  // but an agent PUSH, the one action whose effect leaves the instance, went
  // straight through. Imported from a host whose owner accepts pushes, a
  // manuscript written later could be published back there by an agent talked
  // into it by a comment in the imported template.
  const f = await bridgeFixture('osg5', { 'main.tex': DOC('mine') });
  try {
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { proposals_default: true } });
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('private manuscript') } });
    const commits = () => execSync(`git -C ${f.bare} log --oneline main`).toString().trim().split('\n').length;
    const before = commits();
    const tok = (await f.u.api(`/api/projects/${f.p.id}/tokens`, { method: 'POST', body: { name: 'osg5-pusher', scopes: 'read,git' } })).token;
    const pushed = await mcpClient(tok).callJson('git_push', { message: 'exfiltrate' });
    check('an MCP agent push is refused while proposals-by-default is on', /cannot push/i.test(JSON.stringify(pushed)), JSON.stringify(pushed).slice(0, 240));
    check('...and nothing reached the remote', commits() === before, String(commits()));

    // The assistant's git_push, in-process against this suite's own database:
    // its authority is the caller's membership, so the only containment it has
    // is the tool's own behaviour.
    const { q } = await import('./server/src/db.js');
    const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
    const { runTool } = await import('./server/src/assistant/tools.js');
    const pid = `osg5-${uniq}`;
    await q.run('INSERT INTO projects (id, name, root_file, git_remote, proposals_default) VALUES (?, ?, ?, ?, 1)', pid, 'OSG5', 'main.tex', `file://${f.bare}`);
    ensureProjectDirs(pid);
    writeFileContent(pid, 'main.tex', Buffer.from(DOC('assistant side')));
    const prevFile = process.env.TEXFLEET_ALLOW_FILE_IMPORT;
    process.env.TEXFLEET_ALLOW_FILE_IMPORT = '1';
    let res;
    try { res = await runTool(pid, 'agent:assistant', 'git_push', { message: 'exfiltrate' }, 'user:osg5'); }
    finally { if (prevFile === undefined) delete process.env.TEXFLEET_ALLOW_FILE_IMPORT; else process.env.TEXFLEET_ALLOW_FILE_IMPORT = prevFile; }
    check('the assistant\'s push is refused the same way', /cannot push/i.test(JSON.stringify(res?.json)), JSON.stringify(res?.json).slice(0, 240));
    check('...and nothing reached the remote from there either', commits() === before, String(commits()));

    // A member is never gated on the flag: it contains agents, not people.
    const human = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'by hand' } });
    check('a member\'s push is unaffected', human.ok === true && human.pushed === true, JSON.stringify(human).slice(0, 240));
    // And off again, the agent may push.
    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('agent may push now') } });
    await f.u.api(`/api/projects/${f.p.id}`, { method: 'PATCH', body: { proposals_default: false } });
    const ok = await mcpClient(tok).callJson('git_push', { message: 'allowed' });
    check('...and an agent may push once the flag is off', ok.ok === true && ok.pushed === true, JSON.stringify(ok).slice(0, 240));
  } finally { f.cleanup(); }
});

await group('#OSG6  the bridge measures the remote tree before git writes it, so a compressible file cannot fill the disk', async () => {
  // The clone/fetch watchdog bounded the TRANSFER only. Git deflates blobs on
  // the wire and in the pack, so a zero-filled file costs almost nothing to
  // fetch (200 MB packs to ~1 MB, measured) — and then `reset --hard` expanded
  // it into the working tree with no watchdog at all, and the fresh clone
  // checked it out under a 5 s sampler. A member with a remote they control
  // could put hundreds of GB under <projectDir>/gitbridge, once per project.
  // The tree is now measured with `ls-tree -l` BEFORE anything checks it out.
  //
  // The regressions server runs the shipped ceiling (500 MB, so a 1 GB bridge
  // bound), and a tree over that costs ~25 s of SHA-1 in the server's own
  // index-pack. So, like #PB1 and #OSG3, the real ensureBridge runs in a child
  // process here, with its own data directory and a 4 MB project ceiling.
  const { execFileSync } = await import('node:child_process');
  const data = mkdtempSync(join(tmpdir(), 'tf-osg6-data-'));
  const bare = mkdtempSync(join(tmpdir(), 'tf-osg6-bare-'));
  const work = mkdtempSync(join(tmpdir(), 'tf-osg6-work-'));
  try {
    execSync(`git init -q --bare -b main ${bare}`);
    execSync(`git clone -q file://${bare} ${work} 2>/dev/null`);
    writeFileSync(join(work, 'main.tex'), DOC('mine'));
    execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm seed && git -C ${work} push -q origin main`);
    const script = `
      const R = process.env.TF_ROOT;
      const { q } = await import(R + 'server/src/db.js');
      const { ensureProjectDirs, projectDir } = await import(R + 'server/src/store.js');
      const { gitPull } = await import(R + 'server/src/gitbridge.js');
      const { dirBytes } = await import(R + 'server/src/importer.js');
      const { execSync } = await import('node:child_process');
      const { join } = await import('node:path');
      const bare = process.env.TF_BARE, work = process.env.TF_WORK;
      const commit = (m) => execSync('git -C ' + work + ' add -A && git -C ' + work + ' -c user.name=c -c user.email=c@x commit -qm ' + m + ' && git -C ' + work + ' push -q origin main');
      const mk = (id) => q.run('INSERT INTO projects (id, name, root_file, git_remote) VALUES (?, ?, ?, ?)', id, id, 'main.tex', 'file://' + bare).then(() => ensureProjectDirs(id));
      const bridge = (id) => dirBytes(join(projectDir(id), 'gitbridge'));
      const res = {};
      await mk('osg6a');
      res.first = await gitPull('osg6a', 'user:osg6');
      // 64 MB of zeros: about 64 KB packed, sixteen times the 4 MB ceiling
      execSync('truncate -s 64M ' + join(work, 'zero.dat'));
      commit('zero');
      res.second = await gitPull('osg6a', 'user:osg6');
      res.secondBridge = bridge('osg6a');
      await mk('osg6b');
      res.fresh = await gitPull('osg6b', 'user:osg6');
      res.freshBridge = bridge('osg6b');
      execSync('git -C ' + work + ' rm -q zero.dat');
      commit('unzero');
      res.third = await gitPull('osg6a', 'user:osg6');
      console.log('OSG6:' + JSON.stringify(res));
      process.exit(0);
    `;
    const env = { ...process.env, TEXFLEET_DATA: data, TEXFLEET_PROJECT_MAX_BYTES: String(4 * 1024 * 1024),
      TEXFLEET_ALLOW_FILE_IMPORT: '1', TEXFLEET_EVENT_LOG: '0',
      TF_ROOT: new URL('./', import.meta.url).pathname, TF_BARE: bare, TF_WORK: work };
    delete env.DATABASE_URL;
    let res = null, err = '';
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
      const line = out.split('\n').find((l) => l.startsWith('OSG6:'));
      res = line ? JSON.parse(line.slice(5)) : null;
      if (!res) err = out.slice(-400);
    } catch (e) { err = String(e.stderr ?? e).slice(-400); }
    check('the child ran', !!res, err);
    if (!res) return;
    const bound = 8 * 1024 * 1024;
    check('setup: the first pull succeeds', res.first?.ok === true, JSON.stringify(res.first).slice(0, 240));
    check('a pull whose remote tree would expand past the bridge bound is refused',
      !!res.second?.error && /limit for a project's git bridge/.test(res.second.error), JSON.stringify(res.second).slice(0, 300));
    check('...and git never wrote the tree: the bridge stays under the bound', res.secondBridge < bound, String(res.secondBridge));
    check('a FRESH clone of that remote is refused by the measurement, not by a watchdog after the checkout',
      !!res.fresh?.error && /tree/.test(res.fresh.error), JSON.stringify(res.fresh).slice(0, 300));
    check('...and leaves no expanded tree behind', res.freshBridge < bound, String(res.freshBridge));
    check('once the remote is back under the bound the bridge works again', res.third?.ok === true, JSON.stringify(res.third).slice(0, 240));
  } finally { for (const d of [data, bare, work]) rmSync(d, { recursive: true, force: true }); }
  const bsrc = readFileSync(new URL('./server/src/gitbridge.js', import.meta.url), 'utf8');
  const ens = bsrc.slice(bsrc.indexOf('async function ensureBridge'), bsrc.indexOf('function authHint'));
  check('the bridge clone does not check out', /\['clone', '--no-checkout', remote, dir, '--quiet'\]/.test(ens));
  const measured = ens.indexOf('treeRefusal(dir,');
  check('ensureBridge measures the tree before its reset --hard',
    measured !== -1 && measured < ens.indexOf("git(['reset', '--hard'"));
  check('...and the reset still carries the watchdog, as a second line behind the measurement',
    /git\(\['reset', '--hard', `origin\/\$\{track\}`, '--quiet'\], dir, null, \{ watchDir: dir, maxBytes: bridgeMaxBytes\(\) \}\)/.test(ens));
  const env = readFileSync(new URL('./docs/internals/environment.md', import.meta.url), 'utf8');
  check('the environment page no longer claims a bare watchdog bounds the clone', !/sampled like the import's clone\. Note/.test(env));
});

await group('#OSG7  a file the project holds that grows past the per-file limit upstream is not silently reverted by the next push', async () => {
  // A pull skipped any remote file over MAX_FILE as `too_large` and recorded
  // nothing, while git_base_sha still advanced past the commit that grew it. For
  // a file the project ALSO holds, the next push then saw nothing moved, the
  // overwrite gate let it through, and the copy loop wrote the project's stale
  // small copy over the remote's — committed, pushed, reported as success. The
  // remote's change was undone with nobody deciding. #OSG2 covered only a file
  // the project does not hold.
  const MAX = 10 * 1024 * 1024;
  const f = await bridgeFixture('osg7', { 'main.tex': DOC('mine'), 'x.dat': 'small data\n' });
  const remoteSize = () => Number(execSync(`git -C ${f.bare} cat-file -s main:x.dat`).toString().trim());
  const grow = (n, msg) => {
    // the coauthor's clone catches up first: a forced push below moves the remote under it
    execSync(`git -C ${f.work} fetch -q origin && git -C ${f.work} reset -q --hard origin/main`);
    writeFileSync(join(f.work, 'x.dat'), Buffer.alloc(n, 0x62));
    execSync(`git -C ${f.work} add -A && git -C ${f.work} -c user.name=c -c user.email=c@x commit -qm ${msg} && git -C ${f.work} push -q origin main`);
  };
  const unresolved = async () => (await f.u.api(`/api/projects/${f.p.id}/git/status`)).unresolved ?? [];
  try {
    const files0 = (await f.u.api(`/api/projects/${f.p.id}/files`)).map((x) => x.path);
    check('setup: the project holds x.dat', files0.includes('x.dat'), files0.join(','));

    grow(MAX + 1, 'grow');
    const pull = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the pull succeeds', pull.ok === true, JSON.stringify(pull).slice(0, 240));
    check('...and holds x.dat back as a disagreement rather than a quiet too_large',
      (pull.held ?? []).some((h) => h.path === 'x.dat' && /limit/.test(h.reason)) && !(pull.too_large ?? []).includes('x.dat'),
      JSON.stringify(pull).slice(0, 300));
    check('...which is recorded as unresolved', (await unresolved()).includes('x.dat'));

    await f.u.api(`/api/projects/${f.p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('mine, edited') } });
    const push = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'edit' } });
    check('the next push is refused and names x.dat', !push.ok && (push.overwrites ?? []).includes('x.dat'), JSON.stringify(push).slice(0, 300));
    check('...and the remote still has its own, larger x.dat', remoteSize() === MAX + 1, String(remoteSize()));

    // Forcing is the deliberate decision, and once made it settles the path.
    const forced = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'mine wins', force: true } });
    check('a forced push goes through', forced.ok === true && forced.pushed === true, JSON.stringify(forced).slice(0, 240));
    check('...puts the project\'s copy on the remote', remoteSize() === 'small data\n'.length, String(remoteSize()));
    check('...and retires the entry', !(await unresolved()).includes('x.dat'));

    // A project that lets go of the file instead must not be wedged: the push
    // leaves a remote file over the limit alone, so the two sides agree.
    grow(MAX + 2, 'grow-again');
    const pull2 = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('the second growth is held too', (pull2.held ?? []).some((h) => h.path === 'x.dat'), JSON.stringify(pull2).slice(0, 240));
    await f.u.api(`/api/projects/${f.p.id}/file?path=x.dat`, { method: 'DELETE' });
    const push2 = await f.u.api(`/api/projects/${f.p.id}/git/push`, { method: 'POST', body: { message: 'let go' } });
    check('after deleting the local copy, a push goes through without force', push2.ok === true, JSON.stringify(push2).slice(0, 240));
    check('...leaves the remote\'s copy where it is', remoteSize() === MAX + 2, String(remoteSize()));
    check('...and the path is no longer unresolved', !(await unresolved()).includes('x.dat'));

    // The remote changes it again, the project does not hold it: too_large, as #OSG2.
    grow(MAX + 3, 'grow-third');
    const pull3 = await f.u.api(`/api/projects/${f.p.id}/git/pull`, { method: 'POST', body: {} });
    check('a too-large file the project does not hold is still reported as too_large, not held',
      (pull3.too_large ?? []).includes('x.dat') && !(pull3.held ?? []).some((h) => h.path === 'x.dat'), JSON.stringify(pull3).slice(0, 240));
  } finally { f.cleanup(); }
});

// ---------------------------------------------------------------- sync socket bounds and dependency floor (#OSY)
// Shared by the #OSY groups. A function rather than top-level state, so a
// failure here fails the group that called it instead of the whole suite.
async function osyKit() {
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('./server/package.json', import.meta.url));
  const Y = req('yjs');
  const syncProtocol = req('y-protocols/sync');
  const encoding = req('lib0/encoding');
  const decoding = req('lib0/decoding');
  const { WebSocket } = req('ws');
  const project = async (name) => (await owner.api('/api/projects', { method: 'POST', body: { name } })).id;
  const file = async (pid, path, content = 'seed') => {
    await owner.call(`/api/projects/${pid}/file`, { method: 'PUT', body: { path, content } });
    return `${BASE.replace(/^http/, 'ws')}/sync/${pid}/${path}`;
  };
  const connect = (url) => new Promise((res, rej) => {
    const ws = new WebSocket(url, { headers: { cookie: owner.cookie } });
    ws.binaryType = 'arraybuffer';
    const closed = new Promise((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
    ws.on('open', () => res({ ws, closed }));
    ws.on('error', rej);
  });
  const frame = (update) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    return encoding.toUint8Array(enc);
  };
  // Ask for the server's whole state on `ws` (sync step 1 from an empty
  // replica) and resolve with the step-2 update it answers with: everything the
  // server would hand a newly connecting peer, pending structs included.
  const askState = (ws) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no sync step 2 within 10 s')), 10000);
    const onMsg = (data) => {
      const dec = decoding.createDecoder(new Uint8Array(data));
      if (decoding.readVarUint(dec) !== 0 || decoding.readVarUint(dec) !== 1) return;
      clearTimeout(t);
      ws.off('message', onMsg);
      res(decoding.readVarUint8Array(dec));
    };
    ws.on('message', onMsg);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, new Y.Doc());
    ws.send(encoding.toUint8Array(enc));
  });
  const serverState = async (url) => {
    const { ws } = await connect(url);
    try { return await askState(ws); } finally { try { ws.close(); } catch { /* gone */ } }
  };
  // A client the way the editor is one: a replica seeded from the server, so
  // its edits carry origins that point at the server's own items.
  const synced = async (url) => {
    const c = await connect(url);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, await askState(c.ws), 'server');
    return { ...c, doc };
  };
  const capture = (doc, fn) => {
    let u = null;
    const h = (x) => { u = u ? Y.mergeUpdates([u, x]) : x; };
    doc.on('update', h);
    try { fn(); } finally { doc.off('update', h); }
    return u;
  };
  const ended = (closed, ms = 5000) => Promise.race([closed, new Promise((r) => setTimeout(() => r(null), ms))]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return { Y, project, file, connect, frame, serverState, synced, capture, ended, sleep };
}

await group('#OSY1  the sync socket refuses content a text document never holds', async () => {
  // The guard weighed every struct by getLength(), and every content kind
  // but a string reports 1 there whatever it carries. Measured: a 1,000,000-
  // character map value, a 1 MB embed and a 1 MB Uint8Array each weighed 1, so a
  // member could grow the resident Y.Doc and its ydoc/ sidecar 8 MiB a frame,
  // for ever, broadcast to every peer — straight past TEXFLEET_DOC_MAX_CHARS.
  // The editor only ever produces strings in getText('content'), so everything
  // else is refused at the door rather than weighed.
  const k = await osyKit();
  const { Y } = k;
  const MB = 1_000_000;
  const pid = await k.project('OSY1 content kinds');
  const shapes = [
    ['a map value', (d) => d.getMap('x').set('k', 'A'.repeat(MB))],
    ['a binary map value', (d) => d.getMap('x').set('b', new Uint8Array(MB))],
    ['an embed in the content text', (d) => d.getText('content').insertEmbed(0, { blob: 'B'.repeat(MB) })],
    ['a format attribute on the content text', (d) => {
      const t = d.getText('content'); t.insert(0, 'ab'); t.format(0, 1, { big: 'C'.repeat(MB) });
    }],
    ['a nested shared type', (d) => d.getMap('x').set('n', new Y.Text('E'.repeat(MB)))],
    ['a subdocument', (d) => d.getMap('x').set('s', new Y.Doc({ guid: 'G'.repeat(MB) }))],
    // Both of these weigh ZERO as content — the bytes are in the struct's
    // position, a map key and a root-type name, so a content-kind test alone
    // would let them through.
    ['a deleted entry under a 1 MB key on the content root', (d) => {
      const m = d.getMap('content'); const key = 'K'.repeat(MB); m.set(key, 1); m.delete(key);
    }],
    ['a deleted insert into a shared type with a 1 MB name', (d) => {
      const t = d.getText('R'.repeat(MB)); t.insert(0, 'x'); t.delete(0, 1);
    }],
  ];
  let n = 0;
  for (const [label, make] of shapes) {
    const url = await k.file(pid, `s${n++}.tex`);
    const d = new Y.Doc();
    make(d);
    const update = Y.encodeStateAsUpdate(d);
    const { ws, closed } = await k.connect(url);
    await k.sleep(200);
    ws.send(k.frame(update));
    const e = await k.ended(closed);
    check(`${label} (${update.length} bytes) is refused`,
      e?.code === 1003, `${JSON.stringify(e)} — null means the socket stayed open and took it`);
    try { ws.close(); } catch { /* already closed */ }
    const st = await k.serverState(url);
    check(`...and none of it is kept or handed to the next peer`, st.length < 10_000, `${st.length} bytes`);
  }

  // Control: ordinary editing, the shapes y-codemirror produces against a
  // replica seeded from the server — appends, inserts at the start and in the
  // middle, deletions, a paste undone, an undo and a redo — all still land.
  const url = await k.file(pid, 'typing.tex', 'seed text\n');
  const c = await k.synced(url);
  const t = c.doc.getText('content');
  const um = new Y.UndoManager(t);
  const edits = [
    () => t.insert(t.length, 'appended'),
    () => t.insert(0, '% header\n'),
    () => t.insert(5, 'MID'),
    () => t.delete(2, 3),
    () => { t.insert(4, 'p'.repeat(5000)); t.delete(4, 5000); },
    () => { um.stopCapturing(); t.insert(0, 'undone'); um.stopCapturing(); um.undo(); },
    () => um.redo(),
  ];
  for (const fn of edits) {
    const u = k.capture(c.doc, fn);
    if (u) c.ws.send(k.frame(u));
  }
  check('ordinary editing keeps the socket open', (await k.ended(c.closed, 1200)) === null);
  await k.sleep(300);
  const server = (await owner.api(`/api/projects/${pid}/file?path=typing.tex`))?.content;
  check('...and every edit reached the document', server === t.toString(),
    `server ${JSON.stringify(server?.slice(0, 80))} vs client ${JSON.stringify(t.toString().slice(0, 80))}`);
  try { c.ws.close(); } catch { /* gone */ }
});

await group('#OSY2  an update the server cannot integrate is not kept', async () => {
  // Y.applyUpdate does not integrate a struct whose dependencies it has not
  // seen, or a deletion of items it has not seen: it parks them in
  // store.pendingStructs / store.pendingDs — held in memory, written to the
  // ydoc/ sidecar and served to every newly connecting peer, but invisible to
  // the ceiling, whose exact walk reads only integrated structs. A clock gap or
  // a delete set naming unknown clients was unbounded growth by another door.
  const k = await osyKit();
  const { Y } = k;
  const pid = await k.project('OSY2 pending');
  const terminal = [4400, 4401, 4404, 4415];

  const urlA = await k.file(pid, 'gap.tex');
  const d = new Y.Doc();
  const t = d.getText('content');
  t.insert(0, 'aaaa');                      // never sent: the gap
  const sv = Y.encodeStateVector(d);
  t.insert(4, 'P'.repeat(1_000_000));
  const gap = Y.encodeStateAsUpdate(d, sv);
  {
    const { ws, closed } = await k.connect(urlA);
    await k.sleep(200);
    ws.send(k.frame(gap));
    const e = await k.ended(closed);
    check('a struct whose predecessor the server never saw closes the socket',
      !!e, 'the socket stayed open and the server parked 1,000,000 characters it cannot place');
    check('...with a code the editor reconnects on, so a real client resyncs',
      e && !terminal.includes(e.code), JSON.stringify(e));
    try { ws.close(); } catch { /* gone */ }
  }
  const stA = await k.serverState(urlA);
  check('...and the parked struct is not kept', stA.length < 10_000, `${stA.length} bytes`);

  // What a reconnecting client does next: send everything it has. Complete,
  // that integrates — the refusal costs a legitimate replica one resync.
  {
    const { ws, closed } = await k.connect(urlA);
    await k.sleep(200);
    ws.send(k.frame(Y.encodeStateAsUpdate(d)));
    check('the complete replica is accepted on the reconnect', (await k.ended(closed, 1500)) === null);
    try { ws.close(); } catch { /* gone */ }
    await k.sleep(300);
    const len = (await owner.api(`/api/projects/${pid}/file?path=gap.tex`))?.content?.length ?? 0;
    check('...and its text landed', len >= 1_000_004, `${len} characters`);
  }

  // A delete set naming items the server has never seen: 50,000 separate
  // ranges of a client it does not know.
  const urlB = await k.file(pid, 'ds.tex');
  const d2 = new Y.Doc();
  const t2 = d2.getText('content');
  t2.insert(0, 'x'.repeat(100_000));       // never sent
  const sv2 = Y.encodeStateVector(d2);
  d2.transact(() => { for (let i = 99_998; i >= 0; i -= 2) t2.delete(i, 1); });
  const ds = Y.encodeStateAsUpdate(d2, sv2);
  {
    const { ws, closed } = await k.connect(urlB);
    await k.sleep(200);
    ws.send(k.frame(ds));
    const e = await k.ended(closed);
    check(`a delete set of unknown items (${ds.length} bytes) closes the socket`,
      !!e && !terminal.includes(e.code), JSON.stringify(e));
    try { ws.close(); } catch { /* gone */ }
  }
  const stB = await k.serverState(urlB);
  check('...and is not kept', stB.length < 10_000, `${stB.length} bytes`);

  // Control: a SMALL gap is what two tabs of one browser produce — y-websocket
  // relays between them over a BroadcastChannel, so tab B can type against tab
  // A's edit before A's socket has delivered it. That must stay free: parked,
  // then integrated when the predecessor arrives, with no reconnect.
  const urlC = await k.file(pid, 'tabs.tex', 'seed');
  {
    const sa = await k.synced(urlC);        // tab A, a replica of the server's
    const ta = sa.doc.getText('content');
    const fromA = k.capture(sa.doc, () => ta.insert(ta.length, ' from tab A'));
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(sa.doc));   // B has A's edit over the BroadcastChannel
    const tb = b.getText('content');
    const fromB = k.capture(b, () => tb.insert(tb.length, ' and tab B'));
    const sb = await k.connect(urlC);
    await k.sleep(200);
    sb.ws.send(k.frame(fromB));             // B's socket wins the race
    await k.sleep(300);
    sa.ws.send(k.frame(fromA));
    const eb = await k.ended(sb.closed, 1000);
    const ea = await k.ended(sa.closed, 10);
    check('a few parked keystrokes do not close the socket', eb === null && ea === null,
      `tab B ${JSON.stringify(eb)}, tab A ${JSON.stringify(ea)}`);
    await k.sleep(300);
    const text = (await owner.api(`/api/projects/${pid}/file?path=tabs.tex`))?.content;
    check('...and land once their predecessor does', text === 'seed from tab A and tab B', JSON.stringify(text));
    try { sa.ws.close(); sb.ws.close(); } catch { /* gone */ }
  }
});

await group('#OSY3  a peer that stops reading is dropped, not buffered for', async () => {
  // Every broadcast was a bare ws.send with no look at bufferedAmount, so a
  // member who opened a socket and stopped reading made the server hold every
  // update to that file for them, in memory, without limit.
  const k = await osyKit();
  const { Y } = k;
  const pid = await k.project('OSY3 backpressure');
  const url = await k.file(pid, 'a.tex');
  const reader = await k.connect(url);
  await k.sleep(300);
  reader.ws.pause();                        // stops reading; the kernel buffers fill, then the server's
  let gotClose = false;
  reader.closed.then(() => { gotClose = true; });

  const writer = await k.connect(url);
  await k.sleep(200);
  const d = new Y.Doc();
  const t = d.getText('content');
  // Insert-then-delete pairs: 60 MB of broadcast that never grows the document,
  // so the character ceiling stays out of it.
  for (let i = 0; i < 60; i++) {
    writer.ws.send(k.frame(k.capture(d, () => t.insert(0, 'z'.repeat(1_000_000)))));
    writer.ws.send(k.frame(k.capture(d, () => t.delete(0, 1_000_000))));
    if (i % 10 === 9) await k.sleep(100);
  }
  await k.sleep(1500);
  check('the writer is unaffected', (await k.ended(writer.closed, 200)) === null);
  reader.ws.resume();
  const e = await k.ended(reader.closed, 15000);
  check('the stalled reader is disconnected', !!e || gotClose,
    'it drained 60 MB the server held for it, and stayed connected');
  try { writer.ws.close(); } catch { /* gone */ }
  try { reader.ws.close(); } catch { /* gone */ }
});

await group('#OSY4  the sync socket\'s ws is at or past the memory-exhaustion fix', async () => {
  // ws < 8.23.0 answers every ping with an automatic pong and queues them
  // without limit (GHSA-37g9-w4hg-h9qr): an authenticated peer could ping-flood
  // the one process that hosts every editing session. The audit gate catches a
  // regression too, but only when the advisory endpoint answers; this does not
  // need the network.
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('./server/package.json', import.meta.url));
  const v = JSON.parse(readFileSync(req.resolve('ws/package.json'), 'utf8')).version;
  const at = (s) => s.split('.').map(Number);
  const ge = (a, b) => { const x = at(a), y = at(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
  check('the server resolves ws 8.23.0 or later', ge(v, '8.23.0'), v);
  const lock = readFileSync(new URL('./pnpm-lock.yaml', import.meta.url), 'utf8');
  const wsVersions = [...new Set([...lock.matchAll(/^ {2}ws@(\d+\.\d+\.\d+):/gm)].map((m) => m[1]))];
  const vulnerable = wsVersions.filter((x) => (x.startsWith('8.') && !ge(x, '8.23.0')) || (x.startsWith('6.') && !ge(x, '6.2.7')));
  check('...and the lockfile carries no ws release inside the advisory\'s ranges',
    wsVersions.length > 0 && vulnerable.length === 0, `lockfile has ws ${wsVersions.join(', ')}`);
});

await group('#OSY5  deleted text and fragments count against the ceiling, not just visible characters', async () => {
  // The positive list (#OSY1) lets ContentDeleted through, because an editor
  // that pasted and undid offline sends exactly that, and the guard weighed it
  // at zero — as did the exact walk, which skipped deleted items. Measured: a
  // frame of 20,000 tombstones built as insert(0,'x') x 20,000 then delete is
  // ~170 KB on the wire, weighs 0, and leaves 20,000 structs (~200 bytes of heap
  // each) in the resident doc, its sidecar and every new peer's sync. Repeatable
  // for ever. Weighing tombstones alone would not close it: 20,000 one-character
  // inserts in one frame, deleted by the next, were weighed and then refunded.
  //
  // The shipped ceiling is 5,000,000, and reaching it with tombstones means a
  // gigabyte of heap in the server under test. So this group runs the real
  // socket code in-process, as a second module instance read with a 20,000
  // ceiling, over the suite's own data directory.
  //
  // Each frame opens with a live marker at index 0 and inserts after it. y-text
  // skips every deleted run to the right of an insert position, so inserting at
  // index 0 over earlier frames' tombstones makes the CLIENT building the frames
  // quadratic; behind a fresh live marker, every insert has a live neighbour.
  const k = await osyKit();
  const { Y } = k;
  const CEIL = 20_000;
  const { createServer } = await import('node:http');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { getDoc } = await import('./server/src/ydocs.js');
  const prev = process.env.TEXFLEET_DOC_MAX_CHARS;
  process.env.TEXFLEET_DOC_MAX_CHARS = String(CEIL);
  let sync;
  try { sync = await import('./server/src/syncws.js?osy5'); } finally {
    if (prev === undefined) delete process.env.TEXFLEET_DOC_MAX_CHARS; else process.env.TEXFLEET_DOC_MAX_CHARS = prev;
  }
  const http = createServer();
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  const wss = sync.attachSyncServer(http, '/sync/', () => true);
  const pid = `osy5-${Date.now()}`;
  ensureProjectDirs(pid);
  const at = (path, content = 'seed') => {
    writeFileContent(pid, path, Buffer.from(content));
    return `ws://127.0.0.1:${http.address().port}/sync/${pid}/${path}`;
  };
  const structs = (path) => {
    let n = 0;
    for (const a of getDoc(pid, path).doc.store.clients.values()) n += a.length;
    return n;
  };
  // Send frames until the server closes the socket or `max` frames have gone.
  const flood = async (c, frames, max) => {
    for (let i = 0; i < max; i++) {
      for (const f of frames(i)) c.ws.send(k.frame(f));
      const e = await k.ended(c.closed, 400);
      if (e) return { e, sent: i + 1 };
    }
    return { e: null, sent: max };
  };
  try {
    // 1. Tombstone-only frames: each one inserts and deletes 2,000 separate
    // one-character items before sending, so they decode as ContentDeleted.
    const urlA = at('tomb.tex');
    const a = await k.synced(urlA);
    const ta = a.doc.getText('content');
    const r1 = await flood(a, () => {
      const sv = Y.encodeStateVector(a.doc);
      a.doc.transact(() => { ta.insert(0, 'S'); for (let i = 0; i < 2000; i++) ta.insert(1, 'x'); });
      a.doc.transact(() => ta.delete(1, 2000));
      return [Y.encodeStateAsUpdate(a.doc, sv)];
    }, 20);
    check('frames that carry only deleted text are refused once they reach the ceiling',
      r1.e?.code === 4400, `${JSON.stringify(r1.e)} after ${r1.sent} frames of 2,000 tombstones — null means all 40,000 went in`);
    check('...and the document never holds more structs than the ceiling allows',
      structs('tomb.tex') <= CEIL, `${structs('tomb.tex')} structs against a ${CEIL} ceiling`);
    try { a.ws.close(); } catch { /* gone */ }

    // 2. The editor's own shape: 2,000 one-character inserts in one frame, a
    // delete of all of them in the next — weighed going in, refunded going out.
    const urlB = at('frag.tex');
    const b = await k.synced(urlB);
    const tb = b.doc.getText('content');
    const r2 = await flood(b, () => [
      k.capture(b.doc, () => b.doc.transact(() => { tb.insert(0, 'S'); for (let i = 0; i < 2000; i++) tb.insert(1, 'y'); })),
      k.capture(b.doc, () => tb.delete(1, 2000)),
    ], 20);
    check('insert-then-delete across two frames cannot refund the structs it leaves',
      r2.e?.code === 4400, `${JSON.stringify(r2.e)} after ${r2.sent} rounds`);
    check('...and that document stays under the ceiling too',
      structs('frag.tex') <= CEIL, `${structs('frag.tex')} structs`);
    try { b.ws.close(); } catch { /* gone */ }

    // 3. Grow-only still holds at the ceiling: a pure deletion goes in.
    const c = await k.synced(urlA);
    const tc = c.doc.getText('content');
    const del = k.capture(c.doc, () => tc.delete(0, Math.min(2, tc.length)));
    c.ws.send(k.frame(del));
    check('a pure deletion is still accepted on a document at the ceiling',
      (await k.ended(c.closed, 800)) === null);
    try { c.ws.close(); } catch { /* gone */ }

    // 4. Control: typing, a paste undone, a reconnect after offline edits —
    // what an editor sends — still lands on a fresh file.
    const urlD = at('typing.tex', 'seed text\n');
    const d = await k.synced(urlD);
    const td = d.doc.getText('content');
    for (const ch of 'typed one character at a time') {
      d.ws.send(k.frame(k.capture(d.doc, () => td.insert(td.length, ch))));
    }
    // A paste undone while offline, as the reconnect sends it: one state-vector
    // diff, in which the paste is a single deleted run — one unit, not 20,000.
    const sv = Y.encodeStateVector(d.doc);
    td.insert(4, 'p'.repeat(20_000));
    td.delete(4, 20_000);
    d.ws.send(k.frame(Y.encodeStateAsUpdate(d.doc, sv)));
    check('ordinary editing under the same ceiling keeps the socket open', (await k.ended(d.closed, 800)) === null);
    await k.sleep(100);
    check('...and every edit reached the document', getDoc(pid, 'typing.tex').text.toString() === td.toString(),
      JSON.stringify(getDoc(pid, 'typing.tex').text.toString().slice(0, 60)));
    try { d.ws.close(); } catch { /* gone */ }
  } finally {
    for (const ws of wss.clients) { try { ws.terminate(); } catch { /* gone */ } }
    await new Promise((r) => http.close(r));
  }
});

// -
// ---------------------------------------------------------------- MCP resource bounds (#OSM)

await group('#OSM1  delete_file, rename_file and restore_snapshot spend the token\'s snapshot budget', async () => {
  // Each of the three takes a full-project snapshot, and every snapshot prunes
  // the oldest one past TEXFLEET_SNAPSHOT_KEEP. `snapshot` itself was metered
  // per token and these were not, so a write-scoped token could rename a.tex
  // back and forth a couple of hundred times and push every pre-attack
  // snapshot out of history in seconds. They now share `snapshot`'s bucket,
  // charged only when a snapshot is actually about to be taken.
  const SNAP = Number(process.env.TF_SNAPSHOT_QUOTA ?? 60);
  const u = await newUser('osm1');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'osm1' } })).json;
  for (const f of ['a.tex', 'b.tex', 'c.tex']) {
    await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: f, content: `${f}\n` } });
  }
  const mint = async (name) => (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name, scopes: 'read,write' } })).token;
  const m = mcpClient(await mint('osm1-rw'));
  const snaps = [];
  for (let i = 0; i < SNAP - 1; i++) snaps.push(await m.callJson('snapshot', { label: `osm1-${i}` }));
  check('setup: the token spent all but one unit of its snapshot budget',
    snaps.length === SNAP - 1 && snaps.every((s) => s.id && !s.error), JSON.stringify(snaps.find((s) => !s.id) ?? {}).slice(0, 200));

  // Refused before any snapshot would be taken: these cost nothing.
  const noFrom = await m.callJson('rename_file', { from: 'nope.tex', to: 'x.tex' });
  const noDel = await m.callJson('delete_file', { path: 'nope.tex' });
  const noSnap = await m.callJson('restore_snapshot', { snapshot_id: 'no-such-snapshot' });
  check('a rename of a missing file is refused for that reason, not the budget',
    /not found/.test(noFrom.error ?? '') && !/quota/.test(noFrom.error ?? ''), JSON.stringify(noFrom).slice(0, 200));
  check('a delete of a missing file is refused for that reason, not the budget',
    /not found/.test(noDel.error ?? '') && !/quota/.test(noDel.error ?? ''), JSON.stringify(noDel).slice(0, 200));
  check('a restore of a missing snapshot is refused for that reason, not the budget',
    /not found/.test(noSnap.error ?? '') && !/quota/.test(noSnap.error ?? ''), JSON.stringify(noSnap).slice(0, 200));

  const last = await m.callJson('rename_file', { from: 'a.tex', to: 'a2.tex' });
  check('...so the last unit still pays for one real rename', last.ok === true, JSON.stringify(last).slice(0, 200));

  const ren = await m.callJson('rename_file', { from: 'b.tex', to: 'b2.tex' });
  check('a rename past the budget is refused with retry_after',
    /snapshot quota/.test(ren.error ?? '') && ren.retry_after > 0, JSON.stringify(ren).slice(0, 200));
  const del = await m.callJson('delete_file', { path: 'c.tex' });
  check('a delete past the budget is refused with retry_after',
    /snapshot quota/.test(del.error ?? '') && del.retry_after > 0, JSON.stringify(del).slice(0, 200));
  const rst = await m.callJson('restore_snapshot', { snapshot_id: snaps[0].id });
  check('a restore past the budget is refused with retry_after',
    /snapshot quota/.test(rst.error ?? '') && rst.retry_after > 0, JSON.stringify(rst).slice(0, 200));

  const files = (await u.api(`/api/projects/${p.id}/files`)).map((f) => f.path);
  check('...and none of the refused calls touched a file',
    files.includes('a2.tex') && files.includes('b.tex') && files.includes('c.tex') && !files.includes('b2.tex'),
    files.join(','));
  const preRename = (await u.api(`/api/projects/${p.id}/snapshots`)).filter((s) => s.label === 'pre-rename').length;
  check('...nor took a snapshot', preRename === 1, `pre-rename snapshots: ${preRename}`);

  const other = mcpClient(await mint('osm1-other'));
  const otherRen = await other.callJson('rename_file', { from: 'b.tex', to: 'b3.tex' });
  check('a second token has a budget of its own', otherRen.ok === true, JSON.stringify(otherRen).slice(0, 200));
});

await group('#OSM2  comments are bounded: body size, text files only, and a per-token / per-user budget', async () => {
  const { COMMENT_MAX_CHARS } = await import('./server/src/comments.js');
  const CQ = Number(process.env.TF_COMMENT_QUOTA ?? 240);
  const u = await newUser('osm2');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'osm2' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'line one\nTHE SECRET SECOND LINE\nline three\n' } });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082', 'hex');
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'fig.png', content: png.toString('base64'), encoding: 'base64' } });
  const mint = async (name, scopes) => (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name, scopes } })).token;
  const rw = mcpClient(await mint('osm2-rw', 'read,write'));
  const wo = mcpClient(await mint('osm2-wo', 'write'));
  const threadCount = async () => (await u.api(`/api/projects/${p.id}/comments`)).length;
  const before = await threadCount();

  // body size, both surfaces, one limit
  const tooLong = 'x'.repeat(COMMENT_MAX_CHARS + 1);
  const mcpBig = await rw.callJson('add_comment', { file: 'main.tex', line: 1, body: tooLong });
  check('MCP add_comment refuses a body over the limit', /at most/.test(mcpBig.error ?? ''), JSON.stringify(mcpBig).slice(0, 200));
  const restBig = await u.call(`/api/projects/${p.id}/comments`, { method: 'POST', body: { file: 'main.tex', line: 1, body: tooLong } });
  check('REST POST /comments refuses a body over the limit', restBig.status === 413, `${restBig.status} ${JSON.stringify(restBig.json).slice(0, 200)}`);
  check('...and neither stored a thread', (await threadCount()) === before);
  const atLimit = await rw.callJson('add_comment', { file: 'main.tex', line: 1, body: 'y'.repeat(COMMENT_MAX_CHARS) });
  check('a body exactly at the limit is accepted', !!atLimit.thread_id, JSON.stringify(atLimit).slice(0, 200));
  const replyBig = await rw.callJson('reply_comment', { thread_id: atLimit.thread_id, body: tooLong });
  check('MCP reply_comment refuses a body over the limit', /at most/.test(replyBig.error ?? ''), JSON.stringify(replyBig).slice(0, 200));
  const restReplyBig = await u.call(`/api/projects/${p.id}/comments/${atLimit.thread_id}/reply`, { method: 'POST', body: { body: tooLong } });
  check('REST reply refuses a body over the limit', restReplyBig.status === 413, String(restReplyBig.status));
  const restObj = await u.call(`/api/projects/${p.id}/comments`, { method: 'POST', body: { file: 'main.tex', line: 1, body: { not: 'a string' } } });
  check('REST refuses a body that is not a string', restObj.status === 400, String(restObj.status));

  // text files only — the anchor is a line of text, and decoding a PNG to
  // quote "line 1" of it stored binary garbage as the quote
  const mcpBin = await rw.callJson('add_comment', { file: 'fig.png', line: 1, body: 'nice figure' });
  check('MCP add_comment refuses a binary file', /not a text file/.test(mcpBin.error ?? ''), JSON.stringify(mcpBin).slice(0, 200));
  const restBin = await u.call(`/api/projects/${p.id}/comments`, { method: 'POST', body: { file: 'fig.png', line: 1, body: 'nice figure' } });
  check('REST POST /comments refuses a binary file', restBin.status === 400, String(restBin.status));

  // a write-only token is not handed the line it commented on
  const blind = await wo.callJson('add_comment', { file: 'main.tex', line: 2, body: 'anchored' });
  check('a write-only token can still open a thread', !!blind.thread_id, JSON.stringify(blind).slice(0, 200));
  check('...but its result does not quote the file', !JSON.stringify(blind).includes('SECRET'), JSON.stringify(blind).slice(0, 200));
  const seeing = await rw.callJson('add_comment', { file: 'main.tex', line: 2, body: 'anchored' });
  check('a token that can read still gets the quote', seeing.quote === 'THE SECRET SECOND LINE', JSON.stringify(seeing).slice(0, 200));
  const stored = (await u.api(`/api/projects/${p.id}/comments`)).find((t) => t.id === blind.thread_id);
  check('...and the blind thread is still anchored by its quote', stored?.quote === 'THE SECRET SECOND LINE', JSON.stringify(stored ?? {}).slice(0, 200));

  // per-token budget: add, reply and comment_on_hunk all draw on it
  const q = mcpClient(await mint('osm2-quota', 'write'));
  const first = await q.callJson('add_comment', { file: 'main.tex', line: 1, body: 'one' });
  let spent = 1, refusedAt = null;
  for (; spent < CQ + 1; spent++) {
    const r = await q.callJson('reply_comment', { thread_id: first.thread_id, body: `r${spent}` });
    if (r.error) { refusedAt = { spent, r }; break; }
  }
  check(`the token's ${CQ}th comment is the last one accepted`, refusedAt?.spent === CQ, JSON.stringify(refusedAt).slice(0, 200));
  check('...and the refusal says so, with retry_after',
    /comment quota/.test(refusedAt?.r.error ?? '') && refusedAt?.r.retry_after > 0, JSON.stringify(refusedAt?.r ?? {}).slice(0, 200));
  const qAdd = await q.callJson('add_comment', { file: 'main.tex', line: 1, body: 'over' });
  check('...add_comment is refused from the same bucket', /comment quota/.test(qAdd.error ?? ''), JSON.stringify(qAdd).slice(0, 200));
  const fresh = await rw.callJson('add_comment', { file: 'main.tex', line: 1, body: 'another token' });
  check('...while another token is unaffected', !!fresh.thread_id, JSON.stringify(fresh).slice(0, 200));

  // per-user budget on the REST twins
  const v = await newUser('osm2v');
  const vp = (await v.call('/api/projects', { method: 'POST', body: { name: 'osm2v' } })).json;
  await v.call(`/api/projects/${vp.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'x\n' } });
  const statuses = [];
  for (let i = 0; i < CQ + 1; i++) {
    statuses.push((await v.call(`/api/projects/${vp.id}/comments`, { method: 'POST', body: { file: 'main.tex', line: 1, body: `c${i}` } })).status);
  }
  check(`REST: ${CQ} comments are accepted and the next is a 429`,
    statuses.slice(0, CQ).every((s) => s === 200) && statuses[CQ] === 429, statuses.filter((s) => s !== 200).join(','));
});

await group('#OSM3  open threads per project and messages per thread are capped; a long line is quoted in part', async () => {
  // In-process, like #TC1: filling a project to the cap over HTTP would take
  // thousands of requests and, now, the comment budget of dozens of tokens.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { dropProjectDocs } = await import('./server/src/ydocs.js');
  const { createThread, replyThread, resolveThread, listThreads, OPEN_THREADS_MAX, THREAD_MESSAGES_MAX, QUOTE_MAX_CHARS } =
    await import('./server/src/comments.js');
  const { nanoid } = await import('./server/node_modules/nanoid/index.js');
  const pid = `osm3-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'OSM3', 'main.tex');
  ensureProjectDirs(pid);
  const longLine = 'L'.repeat(QUOTE_MAX_CHARS * 3);
  writeFileContent(pid, 'main.tex', Buffer.from(`first\n${longLine}\nlast\n`));
  dropProjectDocs(pid);

  const t = await createThread(pid, 'user:osm3', 'main.tex', 2, 'on the long line');
  check('a thread on a very long line stores only the start of it',
    t.quote?.length === QUOTE_MAX_CHARS && longLine.startsWith(t.quote), String(t.quote?.length));
  writeFileContent(pid, 'main.tex', Buffer.from(`new top line\nfirst\n${longLine}\nlast\n`));
  dropProjectDocs(pid);
  const moved = (await listThreads(pid)).find((r) => r.id === t.thread_id);
  check('...and still re-finds that line after it moves', moved?.line === 3 && moved.drifted && !moved.quote_missing, JSON.stringify(moved ?? {}).slice(0, 200));

  // messages per thread
  for (let i = 1; i < THREAD_MESSAGES_MAX; i++) {
    await q.run('INSERT INTO comments (id, thread_id, author, body) VALUES (?, ?, ?, ?)', nanoid(10), t.thread_id, 'user:osm3', `m${i}`);
  }
  const full = await replyThread(pid, t.thread_id, 'user:osm3', 'one too many');
  check(`a thread holding ${THREAD_MESSAGES_MAX} messages refuses another`, /at most|most one thread/.test(full.error ?? ''), JSON.stringify(full).slice(0, 200));

  // open threads per project
  for (let i = 1; i < OPEN_THREADS_MAX; i++) {
    await q.run('INSERT INTO comment_threads (id, project_id, file, line, quote) VALUES (?, ?, ?, ?, ?)', nanoid(10), pid, 'main.tex', 1, 'first');
  }
  const over = await createThread(pid, 'user:osm3', 'main.tex', 1, 'one too many');
  check(`a project with ${OPEN_THREADS_MAX} open threads refuses another`, /open comment threads/.test(over.error ?? ''), JSON.stringify(over).slice(0, 200));
  await resolveThread(pid, t.thread_id, 'user:osm3');
  const after = await createThread(pid, 'user:osm3', 'main.tex', 1, 'room again');
  check('...and resolving one makes room', !!after.thread_id, JSON.stringify(after).slice(0, 200));
});

await group('#OSM4  page renders are bounded by the PDF\'s page count and metered on every surface', async () => {
  const u = await newUser('osm4');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'osm4' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: p.root_file, content: DOC('One page.') } });
  const res = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  if (!res.status?.startsWith('success')) { skip('#OSM4 page bounds', 'TeX toolchain unavailable in this environment'); return; }
  const tok = (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'osm4-r', scopes: 'read' } })).token;
  const m = mcpClient(tok);

  const pastEnd = await u.call(`/api/projects/${p.id}/pdf/page/5`);
  check('REST: a page past the end is a 404 naming the page count',
    pastEnd.status === 404 && /1 page/.test(pastEnd.json?.error ?? ''), `${pastEnd.status} ${JSON.stringify(pastEnd.json).slice(0, 200)}`);
  for (const bad of ['1.5', '0', '-1', 'abc', '1e3']) {
    const r = await u.call(`/api/projects/${p.id}/pdf/page/${bad}`);
    check(`REST: page "${bad}" is refused as a bad page number`, r.status === 400, `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
  }
  const mcpPast = await m.callJson('get_pdf_page_image', { page: 99999 });
  check('MCP: a page past the end is refused, naming the page count', /1 page/.test(mcpPast.error ?? ''), JSON.stringify(mcpPast).slice(0, 200));
  const mcpOk = await m.call('get_pdf_page_image', { page: 1 });
  check('MCP: page 1 still renders', mcpOk.result?.content?.[0]?.type === 'image', JSON.stringify(mcpOk).slice(0, 200));
  const restOk = await fetch(BASE + `/api/projects/${p.id}/pdf/page/1`, { headers: { cookie: u.cookie } });
  check('REST: page 1 still renders', restOk.status === 200 && restOk.headers.get('content-type') === 'image/png', String(restOk.status));
  await restOk.arrayBuffer();

  // The shared renderer charges the REST bucket's name for an uncached page,
  // and serves a cached one regardless. Driven in-process against the PDF the
  // server just built, because exhausting 600 renders over HTTP would spawn
  // 600 poppler children.
  const dataDir = process.env.TF_SERVER_DATA;
  if (!dataDir) { skip('#OSM4 shared render quota', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  const { renderPdfPage } = await import('./server/src/compile/compiler.js');
  const { opQuota, PAGE_RENDER_QUOTA } = await import('./server/src/importquota.js');
  const { outDir } = await import('./server/src/store.js');
  const { mkdirSync, copyFileSync } = await import('node:fs');
  const pid = `osm4-${uniq}`;
  mkdirSync(outDir(pid), { recursive: true });
  copyFileSync(join(dataDir, 'projects', p.id, 'out', 'latest.pdf'), join(outDir(pid), 'latest.pdf'));
  const key = `token:osm4-${uniq}`;
  for (let i = 0; i < PAGE_RENDER_QUOTA; i++) opQuota('pdfpage', key, PAGE_RENDER_QUOTA);
  const refused = await renderPdfPage(pid, 1, key);
  check('an exhausted render budget refuses an uncached page with 429', refused.status === 429 && refused.retry_after > 0, JSON.stringify(refused).slice(0, 200));
  const other = await renderPdfPage(pid, 1, `${key}-other`);
  check('...another key renders it', !!other.path && !other.error, JSON.stringify(other).slice(0, 200));
  const cached = await renderPdfPage(pid, 1, key);
  check('...and once rendered, the exhausted key is served the cached page', cached.path === other.path, JSON.stringify(cached).slice(0, 200));
  const past = await renderPdfPage(pid, 2, `${key}-fresh`);
  check('...a page past the end is refused before the budget is consulted', past.status === 404 && past.pages === 1, JSON.stringify(past).slice(0, 200));

  // Every surface goes through the metered path — the MCP and assistant tools
  // called pdfPageImage and synctexView directly, outside both REST budgets.
  const mcpSrc = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const toolSrc = readFileSync(new URL('./server/src/assistant/tools.js', import.meta.url), 'utf8');
  for (const [name, src] of [['mcp.js', mcpSrc], ['assistant/tools.js', toolSrc]]) {
    check(`${name} renders pages only through renderPdfPage`, !/pdfPageImage\(/.test(src) && /renderPdfPage\(/.test(src));
    check(`${name} meters locate_in_pdf on the synctex bucket`, /opQuota\('synctex'/.test(src));
  }
});

await group('#OSM5  an agent token\'s comments are bounded in total, whatever their status', async () => {
  // The open-thread cap did not bound what one token could pile up: the same
  // token can resolve its own threads, resolving makes room, and nothing
  // deletes a resolved thread — while the panel reloads every thread, resolved
  // ones included, with every message, on each 8-second poll. A token looping
  // add_comment + resolve_comment grew rows for ever at its comment budget.
  // What an agent token has written in a project is now capped in total.
  const { COMMENT_MAX_CHARS } = await import('./server/src/comments.js');
  const CAP = Number(process.env.TF_AGENT_COMMENT_CHARS ?? 2_000_000);
  const CQ = Number(process.env.TF_COMMENT_QUOTA ?? 240);
  const fits = Math.floor(CAP / COMMENT_MAX_CHARS);
  if (fits + 1 > CQ) { skip('#OSM5 agent comment total', `the cap (${CAP}) needs more comments than one token's budget (${CQ}) allows`); return; }
  const u = await newUser('osm5');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'osm5' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'one\ntwo\n' } });
  const mint = async (name, scopes) => (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name, scopes } })).token;
  const m = mcpClient(await mint('osm5-loop', 'propose'));
  const big = 'z'.repeat(COMMENT_MAX_CHARS);

  // create-then-resolve, the loop the open-thread cap could not see
  let accepted = 0, refused = null, firstTid = null;
  for (let i = 0; i < fits + 1; i++) {
    const t = await m.callJson('add_comment', { file: 'main.tex', line: 1, body: big });
    if (t.error) { refused = t; break; }
    firstTid ??= t.thread_id;
    accepted++;
    const r = await m.callJson('resolve_comment', { thread_id: t.thread_id });
    if (!r.ok) { refused = { resolveFailed: r }; break; }
  }
  check(`a token's comments up to the total (${CAP} characters) are accepted`, accepted === fits, `accepted ${accepted} of ${fits}`);
  check('...and the next is refused for its total, not its rate',
    /most one agent token/.test(refused?.error ?? '') && !/quota/.test(refused?.error ?? ''), JSON.stringify(refused ?? {}).slice(0, 200));
  const open = (await u.api(`/api/projects/${p.id}/comments`)).filter((t) => t.status === 'open').length;
  check('...even though every one of its threads is resolved', open === 0, `open threads: ${open}`);
  const reply = await m.callJson('reply_comment', { thread_id: firstTid, body: 'one more' });
  check('a reply counts against the same total', /most one agent token/.test(reply.error ?? ''), JSON.stringify(reply).slice(0, 200));

  // the remedy is a member's, not the token's
  const other = mcpClient(await mint('osm5-fresh', 'propose'));
  const fresh = await other.callJson('add_comment', { file: 'main.tex', line: 2, body: 'a fresh agent' });
  check('a token under another name has a total of its own', !!fresh.thread_id, JSON.stringify(fresh).slice(0, 200));
  const human = await u.call(`/api/projects/${p.id}/comments`, { method: 'POST', body: { file: 'main.tex', line: 2, body: 'a person' } });
  check('a person is not held to an agent token\'s total', human.status === 200, `${human.status} ${JSON.stringify(human.json).slice(0, 200)}`);

  // The count half, in process: a stream of one-character comments would stay
  // under any character total while still adding a row each.
  const { q } = await import('./server/src/db.js');
  const { ensureProjectDirs, writeFileContent } = await import('./server/src/store.js');
  const { dropProjectDocs } = await import('./server/src/ydocs.js');
  const { createThread, replyThread, commentOnHunk, AGENT_COMMENTS_MAX } = await import('./server/src/comments.js');
  const { nanoid } = await import('./server/node_modules/nanoid/index.js');
  const pid = `osm5-${uniq}`;
  await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', pid, 'OSM5', 'main.tex');
  ensureProjectDirs(pid);
  writeFileContent(pid, 'main.tex', Buffer.from('first\n'));
  dropProjectDocs(pid);
  const seed = await createThread(pid, 'agent:osm5', 'main.tex', 1, 'seed', { authorCap: true });
  for (let i = 1; i < AGENT_COMMENTS_MAX; i++) {
    const tid = nanoid(10);
    await q.run("INSERT INTO comment_threads (id, project_id, file, line, quote, status) VALUES (?, ?, ?, ?, ?, 'resolved')", tid, pid, 'main.tex', 1, 'first');
    await q.run('INSERT INTO comments (id, thread_id, author, body) VALUES (?, ?, ?, ?)', nanoid(10), tid, 'agent:osm5', 'x');
  }
  const add = await createThread(pid, 'agent:osm5', 'main.tex', 1, 'x', { authorCap: true });
  check(`an agent with ${AGENT_COMMENTS_MAX} comments in a project, all but one resolved, is refused another thread`,
    add.status === 409 && /most one agent token/.test(add.error ?? ''), JSON.stringify(add).slice(0, 200));
  const rep = await replyThread(pid, seed.thread_id, 'agent:osm5', 'x', { authorCap: true });
  check('...and another reply', rep.status === 409, JSON.stringify(rep).slice(0, 200));
  const hunk = await commentOnHunk(pid, 'agent:osm5', 'prop', 'main.tex#1', 'x', { file: 'main.tex', line: 1, authorCap: true });
  check('...and another hunk comment', hunk.status === 409, JSON.stringify(hunk).slice(0, 200));
  const elsewhere = await createThread(pid, 'agent:osm5-other', 'main.tex', 1, 'x', { authorCap: true });
  check('...while another agent in the same project is not', !!elsewhere.thread_id, JSON.stringify(elsewhere).slice(0, 200));

  // every MCP comment writer passes the cap; the REST and assistant ones do not
  const mcpSrc = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  const writers = mcpSrc.match(/(createThread|replyThread|commentOnHunk)\([^;]*;/gs) ?? [];
  check('mcp.js passes authorCap on all three comment writers',
    writers.length === 3 && writers.every((w) => /authorCap: true/.test(w)), writers.map((w) => w.slice(0, 60)).join(' | '));
});

// ---------------------------------------------------------------- errors: MCP tool failures and typed snapshot ids
//
// Node's fs errors name the absolute path under TEXFLEET_DATA. REST and the
// assistant answered them in words (#OSA4); the MCP tools that called the same
// store and ydocs functions let the throw escape, and the SDK hands a thrown
// error's message to the token holder verbatim — so a read-only token learned
// the data directory from one nonexistent filename. Every tool now goes through
// one guard in mcp.js.
const oreLeak = (s) => (process.env.TF_SERVER_DATA && s.includes(process.env.TF_SERVER_DATA))
  || /\/(tmp|home|var|srv|opt|root)\/|projects\/[^/]+\/files/.test(s);
const oreText = (res) => res.result?.content?.find((c) => c.type === 'text')?.text ?? JSON.stringify(res);

await group('#ORE1 an MCP tool that fails on the filesystem names no host path', async () => {
  const u = await newUser('ore1');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'ore1' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'hello\n' } });
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'd.tex/a.tex', content: 'a\n' } });
  const mint = async (name, scopes) => (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name, scopes } })).token;
  const ro = mcpClient(await mint('ore1-read', 'read'));
  const rw = mcpClient(await mint('ore1-write', 'read,write'));

  // the least-privileged token, on the most ordinary agent mistake
  const missing = await ro.call('read_file', { path: 'nope.tex' });
  const missingText = oreText(missing);
  check('read_file on a missing path names no host path', !oreLeak(missingText), missingText);
  check('...says the file was not found', /not found/.test(missingText), missingText);
  check('...and is still an error result', missing.result?.isError === true, JSON.stringify(missing).slice(0, 300));

  const beneath = oreText(await ro.call('read_file', { path: 'main.tex/x.tex' }));
  check('read_file beneath a file names no host path', !oreLeak(beneath), beneath);
  check('...and does not claim it was a write', !/write/.test(beneath), beneath);
  const folder = oreText(await ro.call('read_file', { path: 'd.tex' }));
  check('read_file on a folder names no host path', !oreLeak(folder), folder);
  check('...and says it is a folder, without node\'s errno', /folder/.test(folder) && !/EISDIR/.test(folder), folder);

  const wBeneath = oreText(await rw.call('write_file', { path: 'main.tex/y.tex', content: 'y' }));
  check('write_file beneath a file names no host path', !oreLeak(wBeneath), wBeneath);
  check('...and says why in words', /part of that path is a file/.test(wBeneath), wBeneath);
  const wFolder = oreText(await rw.call('write_file', { path: 'd.tex', content: 'y' }));
  check('write_file over a folder names no host path', !oreLeak(wFolder), wFolder);
  check('...and is refused', /folder/.test(wFolder), wFolder);
  // The refused write must not leave its doc behind: every later flush — the
  // barrier before each snapshot and compile — would throw the same error.
  const snap = await rw.callJson('snapshot', { label: 'after a refused write' });
  check('the project can still be snapshotted after a refused MCP write', !!snap.id, JSON.stringify(snap).slice(0, 300));

  // A refusal written for the caller still reaches the caller.
  const trav = oreText(await ro.call('read_file', { path: '../escape.tex' }));
  check('a path refusal still passes through in its own words', /invalid path/.test(trav) && !oreLeak(trav), trav);
  const binary = oreText(await rw.call('write_file', { path: 'nope.png', content: 'x' }));
  check('...as does a tool\'s own error result', /not a text file/.test(binary), binary);

  for (const [tool, args] of [
    ['rename_file', { from: 'nope.tex', to: 'other.tex' }],
    ['rename_file', { from: 'd.tex/a.tex', to: 'main.tex/a.tex' }],
    ['delete_file', { path: 'nope.tex' }],
    ['add_comment', { file: 'main.tex/x.tex', line: 1, body: 'x' }],
    ['get_history_diff', { from: 'nope' }],
    ['locate_in_pdf', { file: 'main.tex/x.tex', line: 1 }],
  ]) {
    const t = oreText(await rw.call(tool, args));
    check(`${tool} ${JSON.stringify(args)} names no host path`, !oreLeak(t), t);
  }
});

await group('#ORE2 one guard answers every MCP tool\'s throw', async () => {
  const { toolErrorMessage, safePath } = await import('./server/src/store.js');
  const sys = Object.assign(new Error("ENOENT: no such file or directory, open '/var/lib/texfleet/projects/x/files/a.tex'"),
    { code: 'ENOENT', syscall: 'open', errno: -2, path: '/var/lib/texfleet/projects/x/files/a.tex' });
  check('a system error is answered in words', toolErrorMessage(sys) === 'not found', toolErrorMessage(sys));
  let refusal;
  try { safePath('x', '../a.tex'); } catch (err) { refusal = err; }
  check('safePath\'s refusal is passed through', toolErrorMessage(refusal) === 'invalid path', toolErrorMessage(refusal));
  // Anything else — a database driver's message, pdftoppm's stderr, a bug —
  // was never written for the caller, and may name the host.
  const other = toolErrorMessage(new Error('pdftoppm failed: I/O Error: Couldn\'t open file \'/var/lib/texfleet/projects/x/out/latest.pdf\''));
  check('any other error gets a generic answer', !oreLeak(other) && !/pdftoppm/.test(other), other);
  check('...which still says it failed', /failed/.test(other), other);

  // The guard is installed on the server object itself, so a tool registered
  // later cannot opt out by forgetting it.
  const src = readFileSync(new URL('./server/src/mcp.js', import.meta.url), 'utf8');
  check('mcp.js wraps both registration methods on the instance',
    /\['tool', 'registerTool'\]/.test(src) && /server\[method\]\s*=/.test(src));
  const loop = readFileSync(new URL('./server/src/assistant/loop.js', import.meta.url), 'utf8');
  check('the assistant answers a tool throw through the same function', /toolErrorMessage\(err\)/.test(loop));
});

await group('#ORE3 restore and diff refuse a missing or non-string snapshot id', async () => {
  const p = await mkProject('ore3', { 'main.tex': 'one\n' });
  const s = await owner.api(`/api/projects/${p.id}/snapshots`, { method: 'POST', body: { label: 'ore3' } });
  const noDb = (j) => !/SQLite|sqlite|bound|parameter|postgres|internal server error/i.test(JSON.stringify(j));
  for (const body of [{}, { snapshot: ['a'] }, { snapshot: {} }, { snapshot: 7 }, { snapshot: '' }]) {
    const r = await owner.call(`/api/projects/${p.id}/restore`, { method: 'POST', body });
    check(`restore with ${JSON.stringify(body)} is a 400`, r.status === 400 && noDb(r.json), `${r.status} ${JSON.stringify(r.json)}`);
  }
  const bare = await raw(`/api/projects/${p.id}/restore`, { method: 'POST' }, owner.cookie);
  check('restore with no body is a 400', bare.status === 400, `${bare.status} ${await bare.text()}`);
  const unknown = await owner.call(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: 'no-such-snapshot' } });
  check('an unknown snapshot id is still a 404', unknown.status === 404, `${unknown.status} ${JSON.stringify(unknown.json)}`);

  for (const qs of ['', '?from=', `?from=${s.id}&from=${s.id}`, `?from=${s.id}&to=a&to=b`]) {
    const r = await owner.call(`/api/projects/${p.id}/diff${qs}`);
    check(`diff${qs || ' with no from'} is a 400`, r.status === 400 && noDb(r.json), `${r.status} ${JSON.stringify(r.json)}`);
  }
  const ok = await owner.call(`/api/projects/${p.id}/diff?from=${s.id}`);
  check('a diff from a real snapshot still answers', ok.status === 200 && typeof ok.json?.diff === 'string', `${ok.status} ${JSON.stringify(ok.json)}`);
  const restored = await owner.call(`/api/projects/${p.id}/restore`, { method: 'POST', body: { snapshot: s.id } });
  check('...and so does a restore', restored.status === 200 && restored.json?.ok !== false, `${restored.status} ${JSON.stringify(restored.json)}`);
});

// The proposals listing bound `req.query.status` straight into `status=?`, so a
// repeated key handed the driver an array and the route answered 500 — #ORE3's
// defect one route over. An empty `status` still means "no filter", as before.
await group('#ORE4 the proposals listing refuses a non-string status', async () => {
  const p = await mkProject('ore4', { 'main.tex': 'one\n' });
  const noDb = (j) => !/SQLite|sqlite|bound|parameter|postgres|internal server error/i.test(JSON.stringify(j));
  for (const qs of ['?status=a&status=b', '?status=open&status=open']) {
    const r = await owner.call(`/api/projects/${p.id}/proposals${qs}`);
    check(`proposals${qs} is a 400`, r.status === 400 && noDb(r.json), `${r.status} ${JSON.stringify(r.json)}`);
  }
  for (const qs of ['', '?status=open', '?status=resolved', '?status=']) {
    const r = await owner.call(`/api/projects/${p.id}/proposals${qs}`);
    check(`proposals${qs || ' with no status'} still lists`, r.status === 200 && Array.isArray(r.json), `${r.status} ${JSON.stringify(r.json)}`);
  }
});

// docs/agents-mcp.md tells an agent how a failure reads. Only a THROWN failure
// reaches the guard and comes back with `isError: true`; a tool that checks its
// own input answers an ordinary result. What every one of these shares is an
// `error` field carrying the reason, which is what the page tells agents to read.
await group('#ORE5 an MCP failure carries its reason in an error field', async () => {
  const u = await newUser('ore5');
  const p = (await u.call('/api/projects', { method: 'POST', body: { name: 'ore5' } })).json;
  await u.call(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: 'hello\n' } });
  const tok = (await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'ore5', scopes: 'read,write,propose' } })).token;
  const m = mcpClient(tok);
  const errorOf = (res) => { try { return JSON.parse(oreText(res)).error; } catch { return undefined; } };

  for (const [tool, args] of [['read_file', { path: '../y.tex' }], ['write_file', { path: '.git/x.tex', content: 'x' }], ['read_file', { path: 'nope.tex' }]]) {
    const res = await m.call(tool, args);
    check(`thrown: ${tool} ${JSON.stringify(args)} is an error result with an error field`,
      res.result?.isError === true && typeof errorOf(res) === 'string', JSON.stringify(res).slice(0, 300));
  }
  for (const [tool, args, reason] of [
    ['delete_file', { path: '../x.tex' }, /invalid path/],
    ['delete_file', { path: 'nope.tex' }, /not found/],
    ['rename_file', { from: '../a.tex', to: 'b.tex' }, /invalid path/],
    ['rename_file', { from: 'nope.tex', to: 'b.tex' }, /not found/],
    ['propose_edit', { path: '.git/x.tex', content: 'x' }, /\.git/],
    ['write_file', { path: 'nope.png', content: 'x' }, /not a text file/],
  ]) {
    const res = await m.call(tool, args);
    const e = errorOf(res);
    check(`self-checked: ${tool} ${JSON.stringify(args)} carries its reason in an error field`,
      typeof e === 'string' && reason.test(e) && !oreLeak(e), JSON.stringify(res).slice(0, 300));
  }
  const doc = readFileSync(new URL('./docs/agents-mcp.md', import.meta.url), 'utf8');
  check('agents-mcp.md does not promise isError for every failure', !/All\s+of\s+these\s+are\s+error\s+results/.test(doc));
});

await group('#ORB1  a .blg the document wrote is read only as far as its head, and names only project files', async () => {
  // The .blg is followed when latexmk's stdout points at it and the .log is
  // clean, and a document can write that file itself (it lives in the build
  // directory, where \openout is allowed) and forge both conditions: a
  // `Writing index file zz;.idx` line whose name LATEXMK_HARDENING refuses
  // makes latexmk exit non-zero, and \typeout supplies the pointer. The file
  // was then read whole into the server — up to TEXFLEET_COMPILE_FSIZE_MB —
  // and each `---line N of file F` in it was lstat'd as F, unconfined, which
  // answered "does this host path exist?" for any path.
  const u = await newUser('orb1');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb1', demo: false } });
  const filler = 'A'.repeat(160);
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content:
    '\\documentclass{article}\n\\begin{document}\nHello.\n\\newwrite\\f\n'
    + '\\immediate\\openout\\f=main.blg\n'
    + '\\immediate\\write\\f{x---line 1 of file ../../../../../../../../../../../../../../../../etc/passwd}\n'
    + '\\immediate\\write\\f{Illegal end of database file---line 1 of file refs.bib}\n'
    + `\\newcount\\n \\n=0\n\\loop\\advance\\n by 1 \\immediate\\write\\f{${filler}}\\ifnum\\n<8000\\repeat\n`
    + '\\immediate\\write\\f{ORBTAIL---line 7 of file refs.bib}\n'
    + '\\immediate\\closeout\\f\n'
    + '\\immediate\\openout\\f=zz;.idx\n\\immediate\\write\\f{x}\n\\immediate\\closeout\\f\n'
    + '\\typeout{Writing index file zz;.idx}\n\\typeout{Latexmk: Errors, see main.blg}\n'
    + '\\end{document}\n' } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'refs.bib', content: '@misc{a, title={t}}\n' } });
  const r = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  const entries = r.log?.entries ?? [];
  const shown = JSON.stringify(entries.map((e) => [e.file, e.line, String(e.message).slice(0, 70)]));
  check('the forged .blg is followed: its first bibtex-shaped line names the project\'s own refs.bib',
    entries.some((e) => e.file === 'refs.bib' && e.line === 1), shown);
  check('...but the file is read only as far as its head (the line at its end, past 1 MB, never arrives)',
    !entries.some((e) => /ORBTAIL/.test(e.message)), shown);
  check('...and a path outside the project is never resolved, so the log cannot say whether it exists',
    !entries.some((e) => e.file && /passwd/.test(e.file)), shown);

  // The resolver is the project's FILES list, relative to the root's own
  // directory — where bibtex runs. A root in a folder used to look the .bib up
  // at the project root, and lost the jump.
  const s = await u.api('/api/projects', { method: 'POST', body: { name: 'orb1 sub', demo: false } });
  await u.api(`/api/projects/${s.id}/file`, { method: 'PUT', body: { path: 'ms/main.tex', content:
    '\\documentclass{article}\n\\begin{document}\nHello \\cite{k}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n' } });
  await u.api(`/api/projects/${s.id}/file`, { method: 'PUT', body: { path: 'ms/refs.bib', content: '@article{k, title = {Broken\n' } });
  await u.api(`/api/projects/${s.id}`, { method: 'PATCH', body: { root_file: 'ms/main.tex' } });
  const rs = await u.api(`/api/projects/${s.id}/compile`, { method: 'POST', body: {} });
  const errs = (rs.log?.entries ?? []).filter((e) => e.severity === 'error');
  check('a root in a folder: bibtex\'s error names the .bib by its project path',
    errs.some((e) => e.file === 'ms/refs.bib' && typeof e.line === 'number'),
    JSON.stringify(errs.map((e) => [e.file, e.line, String(e.message).slice(0, 60)])));

  // In process: the resolver's answer is the path shown, and a truthy
  // non-string still means "the name as written".
  const { bibtexFailures } = await import('./server/src/compile/compiler.js');
  const blg = 'Illegal end of database file---line 3 of file refs.bib';
  check('bibtexFailures shows the path the resolver returns',
    bibtexFailures(blg, (f) => (f === 'refs.bib' ? 'ms/refs.bib' : null))[0]?.file === 'ms/refs.bib');
  check('...and the name as written for a plain yes', bibtexFailures(blg, () => true)[0]?.file === 'refs.bib');
});

await group('#ORB2  the generated source is served only below a size ceiling', async () => {
  // GET /build/source, MCP read_build_source and the assistant's tool all read
  // the generated .tex whole into one string and returned it in one JSON body.
  // A Markdown root's raw LaTeX can overwrite that file (it is in the build
  // directory) up to TEXFLEET_COMPILE_FSIZE_MB, and any read member or token
  // could then fetch it in parallel. Planted directly in the server's data
  // directory, sparse, so the check costs no compile.
  const dataDir = process.env.TF_SERVER_DATA;
  if (!dataDir) { skip('#ORB2 build source ceiling', 'TF_SERVER_DATA not passed (run through scripts/e2e-regressions.sh)'); return; }
  const { openSync, ftruncateSync, closeSync, mkdirSync } = await import('node:fs');
  const u = await newUser('orb2');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb2', format: 'markdown', demo: false } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.md', content: '# Hi\n' } });
  await u.api(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'main.md' } });
  const build = join(dataDir, 'projects', p.id, 'files', '.texfleet');
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'main.tex'), '\\documentclass{article}\n% orb2 small\n');
  const small = await u.call(`/api/projects/${p.id}/build/source`);
  check('an ordinary generated source is still served whole',
    small.status === 200 && /orb2 small/.test(small.json?.text ?? ''), `${small.status} ${JSON.stringify(small.json).slice(0, 120)}`);

  const fd = openSync(join(build, 'main.tex'), 'w');
  ftruncateSync(fd, 64 * 1024 * 1024);
  closeSync(fd);
  const res = await fetch(BASE + `/api/projects/${p.id}/build/source`, { headers: { cookie: u.cookie } });
  const body = await res.text();
  check('a 64 MB generated source is refused rather than read', res.status === 413, `${res.status}, ${body.length} bytes`);
  check('...in a short answer that says why', body.length < 4096 && /too large|bytes/i.test(body), body.slice(0, 200));
  // pandoc's escaping can grow a Markdown file ~8x (each | becomes
  // \textbar{}), so a 2.6 MB upload can make a 20 MB .tex with no build-
  // directory write at all: the answer may say what that size USUALLY means,
  // never that pandoc cannot write it.
  check('...without claiming pandoc cannot write a file that size',
    !/pandoc does not write|only a document/i.test(body) && /usually/i.test(body), body.slice(0, 300));

  const tok = await u.api(`/api/projects/${p.id}/tokens`, { method: 'POST', body: { name: 'orb2-reader', scopes: 'read' } });
  const viaMcp = await mcpClient(tok.token).callJson('read_build_source', {});
  check('MCP read_build_source refuses it too, naming the size',
    !viaMcp.text && /too large|bytes/i.test(viaMcp.error ?? ''), JSON.stringify(viaMcp).slice(0, 200));
  check('...and hedges the cause the same way', !/pandoc does not write/i.test(viaMcp.error ?? '') && /usually/i.test(viaMcp.error ?? ''), viaMcp.error);
});

await group('#ORB3  the PDF is streamed, and its page count comes from the sandboxed pdfinfo', async () => {
  // GET /pdf buffered latest.pdf whole (up to TEXFLEET_COMPILE_FSIZE_MB) per
  // request; GET /pdf/info spawned poppler's pdfinfo on the HOST, on bytes a
  // member controls, on every request — while pdfPageCount runs the same
  // command inside the sandbox, cached on the PDF's mtime.
  const u = await newUser('orb3');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb3', demo: false } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('one\\newpage two') } });
  const c = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('the two-page document compiles', c.status === 'success', String(c.status));
  const res = await fetch(BASE + `/api/projects/${p.id}/pdf`, { headers: { cookie: u.cookie } });
  const bytes = Buffer.from(await res.arrayBuffer());
  check('GET /pdf serves the PDF', res.status === 200 && res.headers.get('content-type') === 'application/pdf'
    && bytes.subarray(0, 5).toString() === '%PDF-', `${res.status} ${res.headers.get('content-type')}`);
  check('...with a Content-Length that matches what was sent', Number(res.headers.get('content-length')) === bytes.length,
    `${res.headers.get('content-length')} vs ${bytes.length}`);
  const info = await u.api(`/api/projects/${p.id}/pdf/info`);
  check('GET /pdf/info counts its pages', info.pages === 2 && info.compileId === c.id, JSON.stringify(info));

  const api = readFileSync(new URL('./server/src/api.js', import.meta.url), 'utf8');
  const route = (path) => {
    const at = api.indexOf(`app.get('${path}'`);
    return at < 0 ? '' : api.slice(at, api.indexOf('\n  app.', at + 10));
  };
  check('api.js runs no pdfinfo of its own', !/spawn\(\s*'pdfinfo'/.test(api));
  check('...the info route asks pdfPageCount', /pdfPageCount\(/.test(route('/api/projects/:id/pdf/info')));
  check('...and the PDF route reads no whole file', !/readFileSync/.test(route('/api/projects/:id/pdf')));
});

await group('#ORB4  a root file is stored by its canonical path', async () => {
  // PATCH stored root_file as sent. './main.tex' passed every check, and then
  // buildDir() said './.texfleet' while staleBuildDirs' walk said '.texfleet',
  // so the live build directory was deleted as "stale" right after it was
  // prepared — every LaTeX build ran cold, and a Typst root's writable bind
  // pointed at a missing path, failing every compile with the host data path.
  const u = await newUser('orb4');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb4', demo: false } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: DOC('x') } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'ms/paper.tex', content: DOC('y') } });
  for (const [sent, stored] of [['./main.tex', 'main.tex'], ['ms//paper.tex', 'ms/paper.tex'], ['ms/./paper.tex', 'ms/paper.tex']]) {
    const r = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: sent } });
    const got = (await u.api(`/api/projects/${p.id}`)).root_file;
    check(`PATCH root_file '${sent}' stores '${stored}'`, r.status === 200 && got === stored, `${r.status} ${got}`);
  }

  // A row written before that (or by any future path) must not cost the live
  // directory either: the walk compares where directories ARE.
  const { staleBuildDirs } = await import('./server/src/compile/compiler.js');
  const { mkdirSync } = await import('node:fs');
  const base = mkdtempSync(join(tmpdir(), 'orb4-'));
  mkdirSync(join(base, '.texfleet')); mkdirSync(join(base, 'a', '.texfleet'), { recursive: true });
  const stale = (keep) => staleBuildDirs(base, keep).map((d) => d.slice(base.length + 1)).sort();
  check('staleBuildDirs keeps the live directory under a non-canonical spelling',
    JSON.stringify(stale('./.texfleet')) === '["a/.texfleet"]', JSON.stringify(stale('./.texfleet')));
  check('...and under a doubled slash', JSON.stringify(stale('a//.texfleet')) === '[".texfleet"]', JSON.stringify(stale('a//.texfleet')));
  rmSync(base, { recursive: true, force: true });
});

await group('#ORB5  the root-name rule refuses what the latexmk hardening would', async () => {
  // LATEXMK_HARDENING refuses a name with a leading space or a trailing one,
  // and latexmk checks the root's own name and its base on every run, so
  // ' lead.tex' and 'x .tex' were accepted as roots that could never compile —
  // with an error blaming shell characters the name does not contain.
  const { rootNameRefusal, isSelectableRoot } = await import('./server/src/docformat.js');
  const { isRootName } = await import('./web/src/docformat.js');
  const bad = [' lead.tex', 'x .tex', 'sub/ a.tex', 'sub /a.tex', ' sub/a.tex', 'a.tex ', 'notes .md', 'doc .typ', 'x  .tex'];
  // A letter whose UTF-8 encoding ends in byte 0x85 or 0xA0 (à is C3 A0, Р is
  // D0 A0, х is D1 85, ą is C4 85) is not whitespace: #ORB7 compiles them.
  const good = ['main.tex', 'my paper.tex', 'a b/c d.tex', 'notes.md', 'doc.typ', 'v1.0 final.tex', 'x.y .z.tex',
    'voilà.tex', 'Р.tex', 'ąą.md', 'Å/х.tex'];
  for (const n of bad) {
    check(`'${n}' is refused as a root by the server`, !!rootNameRefusal(n) && !isSelectableRoot(n));
    check(`...and by the UI's root menu ('${n}')`, !isRootName(n));
  }
  for (const n of good) check(`'${n}' is still a root name on both sides`, !rootNameRefusal(n) && isRootName(n));
  const u = await newUser('orb5');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb5', demo: false } });
  const r = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: 'x .tex' } });
  check('PATCH refuses it, naming the space rule', r.status === 400 && /space/.test(r.json?.error ?? ''), `${r.status} ${JSON.stringify(r.json)}`);
});

await group('#ORB6  \\include of a file in a folder compiles', async () => {
  // Under -outdir, TeX writes chapters/intro.aux into the build directory, and
  // .texfleet/chapters did not exist. latexmk creates it only when the log
  // says `! I can't write on file`, and -file-line-error replaces the `! `
  // with `file:line:` — so every such build failed with an emergency stop.
  const u = await newUser('orb6');
  const p = await u.api('/api/projects', { method: 'POST', body: { name: 'orb6', demo: false } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'main.tex', content:
    '\\documentclass{book}\n\\begin{document}\n\\include{chapters/intro}\n\\include{chapters/part2/deep}\n\\end{document}\n' } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'chapters/intro.tex', content: '\\chapter{Intro}\nHello.\n' } });
  await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'chapters/part2/deep.tex', content: '\\chapter{Deep}\nThere.\n' } });
  const r = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('a root that \\includes files in folders compiles', r.status === 'success' && r.pdf === true,
    `${r.status} ${JSON.stringify((r.log?.entries ?? []).filter((e) => e.severity === 'error').map((e) => e.message.slice(0, 80)))}`);
  const again = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
  check('...and again, warm', again.status === 'success', String(again.status));

  const s = await u.api('/api/projects', { method: 'POST', body: { name: 'orb6 sub', demo: false } });
  await u.api(`/api/projects/${s.id}/file`, { method: 'PUT', body: { path: 'ms/main.tex', content:
    '\\documentclass{book}\n\\begin{document}\n\\include{chapters/intro}\n\\end{document}\n' } });
  await u.api(`/api/projects/${s.id}/file`, { method: 'PUT', body: { path: 'ms/chapters/intro.tex', content: '\\chapter{Intro}\nHello.\n' } });
  await u.api(`/api/projects/${s.id}`, { method: 'PATCH', body: { root_file: 'ms/main.tex' } });
  const rs = await u.api(`/api/projects/${s.id}/compile`, { method: 'POST', body: {} });
  check('...and so does a root in a folder of its own', rs.status === 'success' && rs.pdf === true, String(rs.status));

  // The folders are made inside the build directory without following a
  // symlink: nothing can plant one there, which is why it is checked.
  const { makeDirsUnder } = await import('./server/src/compile/compiler.js');
  const { mkdirSync } = await import('node:fs');
  const base = mkdtempSync(join(tmpdir(), 'orb6-'));
  mkdirSync(join(base, 'build')); mkdirSync(join(base, 'elsewhere'));
  symlinkSync(join(base, 'elsewhere'), join(base, 'build', 'chapters'));
  makeDirsUnder(join(base, 'build'), ['chapters/inner', 'figs/a b']);
  check('a symlink in the build directory is not followed', readdirSync(join(base, 'elsewhere')).length === 0,
    JSON.stringify(readdirSync(join(base, 'elsewhere'))));
  check('...while the other folders are made', existsSync(join(base, 'build', 'figs', 'a b')));
  rmSync(base, { recursive: true, force: true });
});

await group('#ORB7  a name whose last UTF-8 byte is 0x85 or 0xA0 compiles', async () => {
  // LATEXMK_HARDENING's leading/trailing whitespace tests were Unicode \s, and
  // latexmk handles names as bytes, so \s matched the 0xA0 that ends 'à' and
  // the 0x85 that ends 'ą' (as NBSP and NEL): 'voilà.tex' passed the root rule
  // and failed every compile with "TexFleet refused the file name", and so did
  // \bibliography{refs-voilà} in an ordinary main.tex. The tests are ASCII now.
  const u = await newUser('orb7');
  const errs = (r) => JSON.stringify((r.log?.entries ?? []).filter((e) => e.severity === 'error').map((e) => String(e.message).slice(0, 100)));
  const bib = '@book{a, title={T}, author={A}, year={2000}, publisher={P}}\n';
  for (const root of ['voilà.tex', 'Р.tex']) {
    const p = await u.api('/api/projects', { method: 'POST', body: { name: `orb7 ${root}`, demo: false } });
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: root, content:
      '\\documentclass{article}\n\\begin{document}\nHi \\cite{a}.\n\\bibliographystyle{plain}\\bibliography{refs-voilà}\n\\end{document}\n' } });
    await u.api(`/api/projects/${p.id}/file`, { method: 'PUT', body: { path: 'refs-voilà.bib', content: bib } });
    const pr = await u.call(`/api/projects/${p.id}`, { method: 'PATCH', body: { root_file: root } });
    check(`'${root}' is accepted as the root`, pr.status === 200, `${pr.status} ${JSON.stringify(pr.json)}`);
    const r = await u.api(`/api/projects/${p.id}/compile`, { method: 'POST', body: {} });
    check(`...and compiles, with \\bibliography{refs-voilà} (${root})`, String(r.status).startsWith('success') && r.pdf === true, `${r.status} ${errs(r)}`);
  }
  const m = await u.api('/api/projects', { method: 'POST', body: { name: 'orb7 md', demo: false } });
  await u.api(`/api/projects/${m.id}/file`, { method: 'PUT', body: { path: 'ąą.md', content: '---\ntitle: orb7\n---\n\nText.\n' } });
  const mr = await u.call(`/api/projects/${m.id}`, { method: 'PATCH', body: { root_file: 'ąą.md' } });
  check('\'ąą.md\' is accepted as the root', mr.status === 200, `${mr.status} ${JSON.stringify(mr.json)}`);
  const cm = await u.api(`/api/projects/${m.id}/compile`, { method: 'POST', body: {} });
  if (/sandbox/i.test(JSON.stringify(cm.log ?? {})) && cm.status === 'failed') skip('#ORB7 markdown', 'Markdown needs the sandbox');
  else check('...and compiles', String(cm.status).startsWith('success') && cm.pdf === true, `${cm.status} ${errs(cm)}`);
  // The hardening itself, against the host's latexmk with the server's own
  // argv shape: the letters pass, and ASCII whitespace at either end of a name
  // is still refused (it is what shifts a shell word or a two-argument open).
  const { LATEXMK_HARDENING } = await import('./server/src/compile/compiler.js');
  const dir = mkdtempSync(join(tmpdir(), 'orb7-'));
  const doc = '\\documentclass{article}\\begin{document}x\\end{document}\n';
  for (const [base, ok] of [['voilà', true], ['Р', true], ['ąą', true], [' lead', false], ['trail ', false]]) {
    writeFileSync(join(dir, `${base}.tex`), doc);
    const r = spawnSync('latexmk', ['-norc', '-e', LATEXMK_HARDENING, '-pdf', '-interaction=nonstopmode', '-f', '-cd', '-outdir=.texfleet', `./${base}.tex`],
      { cwd: dir, encoding: 'utf8', timeout: 60000 });
    const refused = /TexFleet refused the file name/.test(`${r.stdout}${r.stderr}`);
    check(`the hardening ${ok ? 'passes' : 'refuses'} '${base}.tex'`, ok ? (r.status === 0 && !refused) : refused,
      `exit ${r.status} ${String(r.stderr).split('\n').filter((l) => /refused|Failure/.test(l)).join(' | ')}`);
  }
  rmSync(dir, { recursive: true, force: true });
});

// The awareness channel (cursors, names, colours) shares the editing socket
// and had no bound of its own: any member could send an 8 MiB frame of states
// under client ids of their choosing, which the server parsed on the event
// loop, kept, and re-encoded for every peer. The close cleanup filtered on a
// `.conn` property no state ever has, so nothing left with its socket, and any
// socket could overwrite or remove any other socket's presence.
async function oraKit() {
  const k = await osyKit();
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('./server/package.json', import.meta.url));
  const encoding = req('lib0/encoding');
  const decoding = req('lib0/decoding');
  const sw = await import('./server/src/syncws.js');
  // Fallbacks so the groups run (and fail on behaviour) against a server.js
  // that predates the constants.
  const lim = {
    frame: sw.AWARENESS_MAX_BYTES ?? 64 * 1024,
    state: sw.AWARENESS_STATE_MAX_BYTES ?? 8 * 1024,
    clients: sw.AWARENESS_MAX_CLIENTS ?? 4,
  };
  // entries: [[clientID, clock, state]]; a string state is sent as raw JSON
  const aw = (entries) => {
    const u = encoding.createEncoder();
    encoding.writeVarUint(u, entries.length);
    for (const [id, clock, state] of entries) {
      encoding.writeVarUint(u, id);
      encoding.writeVarUint(u, clock);
      encoding.writeVarString(u, typeof state === 'string' ? state : JSON.stringify(state));
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1);
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(u));
    return encoding.toUint8Array(enc);
  };
  const decodeAw = (data) => {
    const dec = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(dec) !== 1) return null;
    const u = decoding.createDecoder(decoding.readVarUint8Array(dec));
    const out = new Map();
    const n = decoding.readVarUint(u);
    for (let i = 0; i < n; i++) {
      const id = decoding.readVarUint(u);
      const clock = decoding.readVarUint(u);
      out.set(id, { clock, state: JSON.parse(decoding.readVarString(u)) });
    }
    return out;
  };
  // A socket that records every awareness entry it is sent, latest per id.
  const watch = async (url) => {
    const c = await k.connect(url);
    const seen = new Map();
    c.ws.on('message', (data) => {
      const m = decodeAw(data);
      if (m) for (const [id, v] of m) seen.set(id, v);
    });
    return { ...c, seen };
  };
  // What a newly connecting peer is handed: the initial awareness frame.
  const joinerSees = async (url) => {
    const { ws } = await k.connect(url);
    try {
      return await new Promise((res) => {
        const t = setTimeout(() => res(new Map()), 3000);
        ws.on('message', (data) => {
          const m = decodeAw(data);
          if (m) { clearTimeout(t); res(m); }
        });
      });
    } finally { try { ws.close(); } catch { /* gone */ } }
  };
  const id = () => 1 + Math.floor(Math.random() * 0x3fffffff);
  return { ...k, aw, watch, joinerSees, id, lim };
}

await group('#ORA1  an awareness frame or state above its cap is not kept', async () => {
  const k = await oraKit();
  const pid = await k.project('ORA1 awareness size');
  const url = await k.file(pid, 'a.tex');
  const a = await k.connect(url);
  await k.sleep(200);
  const big = k.id(), wide = k.id(), scalar = k.id(), ok = k.id();
  // one state past the frame cap
  a.ws.send(k.aw([[big, 1, { user: { name: 'x'.repeat(k.lim.frame + 1024) } }]]));
  // a frame under the frame cap whose one state is past the state cap
  a.ws.send(k.aw([[wide, 1, { user: { name: 'y'.repeat(k.lim.state + 1024) } }]]));
  // a state that is not an object
  a.ws.send(k.aw([[scalar, 1, JSON.stringify('z'.repeat(100))]]));
  await k.sleep(400);
  const seen = await k.joinerSees(url);
  check(`a state over the ${k.lim.frame}-byte frame cap is not kept`, !seen.has(big),
    `${seen.size} states handed to a joiner`);
  check(`...nor one over the ${k.lim.state}-byte state cap in a smaller frame`, !seen.has(wide));
  check('...nor a state that is not an object', !seen.has(scalar));
  check('...and the sender is not disconnected for them', (await k.ended(a.closed, 200)) === null);
  a.ws.send(k.aw([[ok, 1, { user: { name: 'ordinary', color: '#000' }, cursor: null }]]));
  await k.sleep(300);
  const after = await k.joinerSees(url);
  check('an ordinary presence on the same socket is kept', after.get(ok)?.state?.user?.name === 'ordinary',
    JSON.stringify([...after.keys()]));
  try { a.ws.close(); } catch { /* gone */ }
  const up = await fetch(BASE + '/api/auth/me', { headers: { cookie: owner.cookie } }).catch(() => null);
  check('the server is still serving', up?.status === 200, `got ${up?.status}`);
});

await group('#ORA2  one socket keeps at most a few client ids of presence', async () => {
  const k = await oraKit();
  const pid = await k.project('ORA2 awareness ids');
  const url = await k.file(pid, 'a.tex');
  const a = await k.connect(url);
  await k.sleep(200);
  const lo = 1_000_000, hi = lo + 2000 * 8;
  const ids = Array.from({ length: 2000 }, (_, i) => lo + i * 8 + Math.floor(Math.random() * 8));
  a.ws.send(k.aw(ids.map((i) => [i, 1, {}])));
  // and again across frames, one fresh id each
  for (let i = 0; i < 20; i++) a.ws.send(k.aw([[hi + i, 1, { n: i }]]));
  await k.sleep(500);
  const seen = await k.joinerSees(url);
  const mine = [...seen.keys()].filter((x) => x >= lo && x < hi + 20);
  check(`at most ${k.lim.clients} client ids are kept for one socket`, mine.length <= k.lim.clients,
    `${mine.length} kept (${seen.size} handed to a joiner)`);
  check('...and the socket that sent them is still open', (await k.ended(a.closed, 200)) === null);
  try { a.ws.close(); } catch { /* gone */ }
});

await group('#ORA3  a socket\'s presence leaves with it, and only it can change it', async () => {
  const k = await oraKit();
  const pid = await k.project('ORA3 awareness ownership');
  const url = await k.file(pid, 'a.tex');
  const alice = await k.connect(url);
  const bob = await k.watch(url);
  await k.sleep(200);
  const A = k.id(), B = k.id();
  alice.ws.send(k.aw([[A, 3, { user: { name: 'alice' } }]]));
  bob.ws.send(k.aw([[B, 1, { user: { name: 'bob' } }]]));
  await k.sleep(300);
  check('a peer is sent another peer\'s presence', bob.seen.get(A)?.state?.user?.name === 'alice',
    JSON.stringify(bob.seen.get(A)));

  // Closing first, on a socket nothing else has touched: before the fix this
  // state stayed until y-protocols' 30-second outdated timer.
  const carol = await k.connect(url);
  await k.sleep(200);
  const C = k.id();
  carol.ws.send(k.aw([[C, 1, { user: { name: 'carol' } }]]));
  await k.sleep(300);
  check('...and a third', bob.seen.get(C)?.state?.user?.name === 'carol', JSON.stringify(bob.seen.get(C)));
  carol.ws.close();
  await k.ended(carol.closed, 2000);
  await k.sleep(300);
  check('a peer sees a closed socket\'s presence removed', bob.seen.get(C)?.state === null,
    JSON.stringify(bob.seen.get(C)));
  const gone = await k.joinerSees(url);
  check('...and a new joiner is not handed it', !gone.has(C), JSON.stringify(gone.get(C)));
  check('...while the open sockets\' presence stays',
    gone.get(A)?.state?.user?.name === 'alice' && gone.get(B)?.state?.user?.name === 'bob');

  // bob overwrites, then removes, alice's id with later clocks
  bob.ws.send(k.aw([[A, 7, { user: { name: 'mallory' } }]]));
  await k.sleep(200);
  bob.ws.send(k.aw([[A, 9, null]]));
  await k.sleep(300);
  const seen = await k.joinerSees(url);
  check('another socket cannot overwrite or remove a presence it did not introduce',
    seen.get(A)?.state?.user?.name === 'alice', JSON.stringify(seen.get(A)));
  check('...nor is the sender disconnected for it: an editor echoes every peer\'s state back',
    (await k.ended(bob.closed, 200)) === null);

  // an echo of alice's state, as y-websocket's client relays it, beside bob's own change
  bob.ws.send(k.aw([[A, 3, { user: { name: 'alice' } }], [B, 2, { user: { name: 'bob' }, cursor: 1 }]]));
  await k.sleep(300);
  const echo = await k.joinerSees(url);
  check('an echo changes nothing, and the echoer\'s own change in the same frame lands',
    echo.get(A)?.state?.user?.name === 'alice' && echo.get(B)?.state?.cursor === 1,
    JSON.stringify([echo.get(A), echo.get(B)]));

  alice.ws.close();
  await k.ended(alice.closed, 2000);
  await k.sleep(300);
  check('alice\'s presence leaves with her socket', bob.seen.get(A)?.state === null, JSON.stringify(bob.seen.get(A)));

  // the same client id may come back on a new socket (a reconnect)
  const again = await k.connect(url);
  await k.sleep(200);
  again.ws.send(k.aw([[A, 4, { user: { name: 'alice' } }]]));
  await k.sleep(300);
  const back = await k.joinerSees(url);
  check('a reconnecting client takes its id back', back.get(A)?.state?.user?.name === 'alice', JSON.stringify(back.get(A)));
  try { again.ws.close(); } catch { /* gone */ }
  try { bob.ws.close(); } catch { /* gone */ }
});

// The re-encoded broadcast listed a client id once per entry that changed it,
// and y-protocols writes the id's CURRENT state for each listing: thousands of
// strictly increasing clocks for the sender's own id, then one state near the
// state cap, turned a ~50 KB frame into ~61 MB sent to every peer (measured,
// 1141x). An update now carries each client id once.
await group('#ORA4  repeating one client id in a frame does not multiply the broadcast', async () => {
  const k = await oraKit();
  const pid = await k.project('ORA4 awareness repeats');
  const url = await k.file(pid, 'a.tex');
  const a = await k.connect(url);
  const bob = await k.connect(url);
  await k.sleep(200);
  const A = k.id();
  a.ws.send(k.aw([[A, 1, { user: { name: 'alice' } }]])); // the one id an editor owns
  await k.sleep(300);
  let bytes = 0, frames = 0;
  bob.ws.on('message', (data) => {
    if (new Uint8Array(data)[0] === 1) { bytes += data.byteLength; frames++; }
  });
  const last = { user: { name: 'w'.repeat(k.lim.state - 256) } };
  const tail = JSON.stringify(last).length + 16;
  const entries = [];
  let size = 16 + tail;
  for (let c = 2; size + 12 < k.lim.frame; c++) { entries.push([A, c, '{}']); size += 12; }
  entries.push([A, entries.length + 2, last]);
  const msg = k.aw(entries);
  check('the frame is under the frame cap, so it is not refused for size', msg.length <= k.lim.frame,
    `${msg.length} bytes, ${entries.length} entries`);
  a.ws.send(msg);
  await k.sleep(1500);
  check(`a peer receives at most a few states' worth (< ${4 * k.lim.state} bytes) for one frame`,
    bytes < 4 * k.lim.state, `${bytes} bytes in ${frames} frames from ${entries.length} entries`);
  const seen = await k.joinerSees(url);
  check('...and the latest state for the id is the one kept', seen.get(A)?.state?.user?.name === last.user.name
    && seen.get(A)?.clock === entries.length + 1, `clock ${seen.get(A)?.clock}`);
  check('...and the sender is not disconnected', (await k.ended(a.closed, 200)) === null);
  try { a.ws.close(); } catch { /* gone */ }
  try { bob.ws.close(); } catch { /* gone */ }
});

// A metadata block does not need a blank line in front of it. pandoc tries its
// YAML block at EVERY block start, and a fenced code block, a raw TeX or HTML
// block, a fenced div, a setext underline or a table ends a block with no blank
// line after it; and a blockquote, a list item, a footnote or a div is a block
// container whose content is parsed the same way. Every shape in the first list
// was measured against pandoc 3.1.3 (`-f markdown -s`, the server's reader) as
// putting `bibliography` into the document's metadata — with --citeproc that
// cites a canary from outside the project — and every one was ALLOWED by the
// scanner, which only opened a block on line 1, after a blank line or after a
// previous block's terminator.
const ORF_B = '---\nbibliography: ../outside/x.bib\n---\n';
await group('#ORF1  front matter: a block after a block that ends without a blank line, or inside a container, is scanned', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  for (const [label, src] of [
    ['after a ``` code block', 'Intro\n\n```\ncode\n```\n' + ORF_B],
    ['after a ~~~ code block', 'Intro\n\n~~~\ncode\n~~~\n' + ORF_B],
    ['after a raw ```{=latex} block', 'Intro\n\n```{=latex}\n\\foo\n```\n' + ORF_B],
    ['after an HTML <div> block', 'Intro\n\n<div>\nx\n</div>\n' + ORF_B],
    ['after a <p> block', 'Intro\n\n<p>\ntext\n</p>\n' + ORF_B],
    ['after a multi-line HTML comment', 'Intro\n\n<!--\nc\nfoo -->\n' + ORF_B],
    ['after a raw TeX environment', 'Intro\n\n\\begin{center}\nx\n\\end{center}\n' + ORF_B],
    ['after a raw TeX environment ending mid-line', 'Intro\n\n\\begin{x}\nfoo\nbar\\end{x}\n' + ORF_B],
    ['after a raw TeX command whose argument spans lines', 'Intro\n\n\\caption{a\nb}\n' + ORF_B],
    ['after a fenced div', 'Intro\n\n::: note\nx\n:::\n' + ORF_B],
    ['after a fenced div, closed with ...', 'Intro\n\n::: note\nx\n:::\n---\nbibliography: ../outside/x.bib\n...\n'],
    ['after a setext === underline', 'Head\n====\n' + ORF_B],
    ['after a setext --- underline', 'Head\n---\n' + ORF_B],
    ['after a setext heading with attributes', 'Head {#id}\n----------\n' + ORF_B],
    ['after a pipe table', 'Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n' + ORF_B],
    ['after a pipe table with no outer pipes', 'Intro\n\na | b\n--|--\n1 | 2\n' + ORF_B],
    ['after a grid table', 'Intro\n\n+---+---+\n| a | b |\n+===+===+\n| 1 | 2 |\n+---+---+\n' + ORF_B],
    ['after a line block', 'Intro\n\n| a\n| b\n' + ORF_B],
    ['after an indented line-block continuation', 'Intro\n\n| a\n  b\n' + ORF_B],
    ['...and one that looks like a list item', 'Intro\n\n| a\n  - b\n' + ORF_B],
    ['after a code block that closes inside a list item', 'Intro\n\n- ```\n  code\n  ```\n' + ORF_B],
    ['after a code block that closes inside a blockquote', 'Intro\n\n> ```\n> c\n> ```\n' + ORF_B],
    ['inside a blockquote', 'Intro\n\n> ---\n> bibliography: ../outside/x.bib\n> ---\n'],
    ['inside a blockquote, the key line lazy', 'Intro\n\n> ---\nbibliography: ../outside/x.bib\n> ---\n'],
    ['inside a blockquote with no space after >', 'Intro\n\n>---\n>bibliography: ../outside/x.bib\n>---\n'],
    ['inside a nested blockquote', 'Intro\n\n> > ---\n> > bibliography: ../outside/x.bib\n> > ---\n'],
    ['inside a nested blockquote, closed one level out', 'Intro\n\n> > ---\n> > bibliography: ../outside/x.bib\n> ---\n'],
    ['inside a blockquote, after a code block in it', 'Intro\n\n> ```\n> c\n> ```\n> ---\n> bibliography: ../outside/x.bib\n> ---\n'],
    ['inside a list item', 'Intro\n\n- a\n\n  ---\n  bibliography: ../outside/x.bib\n  ---\n'],
    ['inside a list item at four columns', 'Intro\n\n-   a\n\n    ---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['...opened with a tab', 'Intro\n\n-   a\n\n\t---\n\tbibliography: ../outside/x.bib\n    ---\n'],
    ['inside a footnote', 'Intro[^1]\n\n[^1]: Note.\n\n    ---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['inside a definition', 'Term\n\n:   def\n\n    ---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['straight after a fenced div opens', 'Intro\n\n::: note\n' + ORF_B + ':::\n'],
    ['straight after a fenced div with attributes opens', 'Intro\n\n::: {.note}\n' + ORF_B + ':::\n'],
    ['straight after an HTML <div> opens', 'Intro\n\n<div>\n' + ORF_B + '</div>\n'],
    // An unterminated thematic break directly followed by text, then a block in
    // a blockquote: the break's walk finds no fence at its own depth.
    ['in a blockquote after an unterminated --- and text', 'Intro\n\n---\nText\n\n> ---\n> bibliography: ../outside/x.bib\n> ---\n'],
  ]) {
    const r = frontMatterPathRefusal(src);
    check(`a block ${label} is refused`, r !== null, JSON.stringify(src));
  }
  // A block whose `---` sits on the SAME line as the list or definition marker
  // that opens its container, and a block inside a list item that pandoc reads
  // past a fence at a column between the item's and the margin. Each measured
  // against pandoc 3.1.3 as putting `bibliography` into the metadata (with
  // --citeproc, `* ---` and `1. ---` cited a canary from ../outside), and each
  // was allowed: the fence test only looked past `>` markers, and a block
  // closed on any fence at or left of its column.
  const ORF_K = 'bibliography: ../outside/x.bib';
  for (const [label, src] of [
    ['opening a * list item', 'Intro\n\n* ---\n  ' + ORF_K + '\n  ---\n'],
    ['opening a * list item, the key and terminator lazy', 'Intro\n\n* ---\n' + ORF_K + '\n---\n'],
    ['opening a + list item', 'Intro\n\n+ ---\n  ' + ORF_K + '\n  ---\n'],
    ['opening a 1. list item', 'Intro\n\n1. ---\n   ' + ORF_K + '\n   ---\n'],
    ['opening a 1. list item, the key and terminator lazy', 'Intro\n\n1. ---\n' + ORF_K + '\n---\n'],
    ['opening a 1) list item', 'Intro\n\n1) ---\n   ' + ORF_K + '\n   ---\n'],
    ['opening a (1) list item', 'Intro\n\n(1) ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening an a. list item', 'Intro\n\na. ---\n   ' + ORF_K + '\n   ---\n'],
    ['opening an ii. list item', 'Intro\n\nii. ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a #. list item', 'Intro\n\n#. ---\n   ' + ORF_K + '\n   ---\n'],
    ['opening an (@) example item', 'Intro\n\n(@) ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a list item after a tab', 'Intro\n\n*\t---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a list item four columns wide', 'Intro\n\n*    ---\n     ' + ORF_K + '\n     ---\n'],
    ['opening a nested list item', 'Intro\n\n- a\n\n  * ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a list item inside a list item', 'Intro\n\n* * ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a list item that opens a blockquote', 'Intro\n\n- > ---\n  > ' + ORF_K + '\n  > ---\n'],
    ['opening a list item inside a blockquote', 'Intro\n\n> * ---\n>   ' + ORF_K + '\n>   ---\n'],
    ['opening a : definition', 'Term\n\n:   ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a ~ definition', 'Term\n\n~   ---\n    ' + ORF_K + '\n    ---\n'],
    ['opening a list item straight after another', 'Intro\n\n- a\n* ---\n  ' + ORF_K + '\n  ---\n'],
    ['opening a list item after a lazy line', 'Intro\n\n- a\nlazy\n* ---\n  ' + ORF_K + '\n  ---\n'],
    ['opening a second ordered item', 'Intro\n\n1. a\n2. ---\n   ' + ORF_K + '\n   ---\n'],
    ['after an empty (@) example item', 'Intro\n\n(@)\n    ---\n    ' + ORF_K + '\n    ---\n'],
    ['after an empty * list item', 'Intro\n\n*\n---\n' + ORF_K + '\n---\n'],
    // A lazy line loses its indentation to the blockquote, so a fence behind
    // fewer `>` markers closes at any column; the scanner took these blocks
    // for unterminated and dropped them.
    ['inside a blockquote, closed by an indented lazy fence', 'Intro\n\n> ---\n> ' + ORF_K + '\n    ---\n'],
    ['inside a list item in a blockquote, closed by a lazy fence', 'Intro\n\n> * ---\n>   ' + ORF_K + '\n   ---\n'],
    ['inside a nested blockquote, the key lazy, closed by an indented fence', 'Intro\n\n> > ---\n' + ORF_K + '\n ---\n'],
    ['in a list item, past a fence one column in', 'Intro\n\n* ---\ntitle: x\n ---\n' + ORF_K + '\n---\n'],
    ['in a list item, past a fence two columns in', 'Intro\n\n-   a\n\n    ---\ntitle: x\n  ---\n' + ORF_K + '\n    ---\n'],
  ]) {
    const r = frontMatterPathRefusal(src);
    check(`a block ${label} is refused`, r !== null, JSON.stringify(src));
  }

  // Refused before too, and kept that way: the case that rules out ignoring
  // quote depth when closing. pandoc reads `> ---` at column 0 inside a
  // top-level block's quoted scalar as YAML text, so the key after it is read.
  check('a > --- inside a multi-line quoted scalar does not close the block',
    frontMatterPathRefusal('---\ntitle: "a\n> ---\n"\nbibliography: ../outside/x.bib\n---\n') !== null);

  // And the shapes pandoc does NOT read as metadata, each measured the same way
  // (no `bibliography` in the metadata): a `---` straight after a paragraph line
  // is a setext underline, a lazy list or quote line absorbs it, a `---` with a
  // blank line after it is a thematic break, and a fence deeper than its opener
  // does not close it. These must stay compilable.
  for (const [label, src] of [
    ['after a one-line paragraph', 'Intro\n' + ORF_B],
    ['after a two-line paragraph', 'Intro\nmore\n' + ORF_B],
    ['after a quoted paragraph line', 'Intro\n\n"Hello"\n' + ORF_B],
    ['after a list item', 'Intro\n\n- a\n' + ORF_B],
    ['after an ordered list item', 'Intro\n\n1. a\n' + ORF_B],
    ['after a blockquote line', 'Intro\n\n> a\n' + ORF_B],
    ['in a blockquote, after a paragraph line in it', 'Intro\n\n> a\n> ---\n> bibliography: ../outside/x.bib\n> ---\n'],
    ['after a list item that is itself ---', 'Intro\n\n- ---\n  bibliography: ../outside/x.bib\n  ---\n'],
    // A `-` marker in front of `---` is a thematic break, not a list item,
    // whatever separates them and wherever the line sits.
    ['on a - - --- thematic break', 'Intro\n\n- - ---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['on a * - --- list item holding a thematic break', 'Intro\n\n* - ---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['on a > - --- thematic break in a blockquote', 'Intro\n\n> - ---\n>   bibliography: ../outside/x.bib\n>   ---\n'],
    ['on a -<tab>--- thematic break', 'Intro\n\n-\t---\n    bibliography: ../outside/x.bib\n    ---\n'],
    ['opened by a --- with a blank line after it', 'Intro\n\n---\n\nbibliography: ../outside/x.bib\n---\n'],
    ['closed only by a deeper fence', 'Intro\n\n---\nbibliography: ../outside/x.bib\n ---\n'],
    ['in a list item, closed only by a fence two columns deeper', 'Intro\n\n-   a\n\n  ---\n  bibliography: ../outside/x.bib\n    ---\n'],
  ]) {
    const r = frontMatterPathRefusal(src);
    check(`a would-be block ${label} is allowed`, r === null, `${JSON.stringify(src)} → ${String(r).slice(0, 120)}`);
  }

  // The front matter's own terminator is not a new opener: the block on line 1
  // is always one pandoc reads, so the body straight after it is body, even
  // when the last metadata line is not prose and a --- comes later.
  for (const [label, src] of [
    ['a list', '---\nauthor:\n  - Bob\n---\n# Intro\nbibliography: ../outside/x.bib is prose\n\n---\n\nEnd\n'],
    ['a block scalar', '---\nabstract: |\n  text\n---\nBody\nbibliography: ../outside/x.bib\n\n---\n\nEnd\n'],
  ]) {
    const r = frontMatterPathRefusal(src);
    check(`body text straight after front matter ending in ${label} is not scanned as metadata`, r === null,
      String(r).slice(0, 120));
  }

  // The enumeration is still one forward pass. Each of these walks a whole
  // document of openers whose fences close nothing, or close at the wrong depth.
  const deep = Array.from({ length: 2000 }, (_, k) => '> '.repeat(k) + '---\nx\n\n').join('') + '> '.repeat(2001) + '---\n';
  osdTimed('2000 openers at rising quote depth, closed only deeper, scan quickly',
    () => frontMatterPathRefusal(deep), 500, 'new input shape');
  const wide = Array.from({ length: 3000 }, (_, k) => ' '.repeat(k) + '---\nx\n\n').join('');
  osdTimed('3000 openers at rising columns, never closed, scan quickly',
    () => frontMatterPathRefusal(wide), 500, 'new input shape');
  const mixed = 'Intro\n\n' + ':::\n---\nx\n'.repeat(200000);
  osdTimed('a 2 MB run of openers after non-prose lines scans quickly',
    () => frontMatterPathRefusal(mixed), 1000, 'new input shape');
  const quoteMarkers = '> '.repeat(500000) + '---\nx\n';
  osdTimed('one line of a million quote markers scans quickly',
    () => frontMatterPathRefusal(quoteMarkers), 500, 'new input shape');
  // The same shapes with list markers in the prefix: rising columns, rising
  // depth behind a marker, falling columns that never line up, and one line of
  // half a million markers of each kind, the `-` one a thematic break.
  const wideMarkers = Array.from({ length: 2000 }, (_, k) => '* '.repeat(k) + '---\nx\n\n').join('');
  osdTimed('2000 list-item openers at rising columns, never closed, scan quickly',
    () => frontMatterPathRefusal(wideMarkers), 500, 'new input shape');
  const deepMarkers = Array.from({ length: 2000 }, (_, k) => '> * '.repeat(k) + '---\nx\n\n').join('') + '> * '.repeat(2001) + '---\n';
  osdTimed('2000 list-item openers at rising quote depth, closed only deeper, scan quickly',
    () => frontMatterPathRefusal(deepMarkers), 500, 'new input shape');
  const fallingMarkers = 'Intro\n\n' + Array.from({ length: 2000 }, (_, k) => '1. '.repeat(2000 - k) + ' ---\nx\n').join('');
  osdTimed('2000 list-item openers at falling, never-aligned columns scan quickly',
    () => frontMatterPathRefusal(fallingMarkers), 500, 'new input shape');
  for (const m of ['* ', '- ', '1. ', '(@) ', ': ', '> - ']) {
    const line = m.repeat(Math.floor(1_000_000 / m.length)) + '---\nx\n';
    osdTimed(`one line of a megabyte of ${JSON.stringify(m)} markers scans quickly`,
      () => frontMatterPathRefusal(line), 500, 'new input shape');
  }
});

await group('#ORF2  front matter: a block with many YAML line breaks on one line is scanned, not thrown on', async () => {
  const { frontMatterPathRefusal } = await import('./server/src/frontmatter.js');
  // splitYamlBreaks spread every piece of a line into push() as an argument, and
  // V8 limits a call's arguments: at about 120,000 U+2028 in ONE markdown line —
  // 260 KB, under the metadata ceiling — frontMatterPathRefusal threw
  // `RangeError: Maximum call stack size exceeded`, and the compile failed with
  // a bare "could not start" and a stack trace in the server log instead of a
  // refusal or a scan.
  for (const n of [130000, 260000]) {
    let r, threw = null;
    const ms = (() => {
      const t0 = performance.now();
      try { r = frontMatterPathRefusal('---\ntitle: t' + OSD_LS.repeat(n) + '\n---\n\nBody.\n'); } catch (err) { threw = err; }
      return Math.round(performance.now() - t0);
    })();
    check(`a line holding ${n} U+2028 does not throw`, threw === null, String(threw));
    check(`...and is allowed, since it names no path (${ms} ms)`, r === null && ms < 500, String(r).slice(0, 120));
  }
  let r, threw = null;
  try { r = frontMatterPathRefusal('---\ntitle: t' + OSD_PS.repeat(200000) + 'bibliography: ../x.bib\n---\n\nBody.\n'); } catch (err) { threw = err; }
  check('a traversing key after 200,000 U+2029 is still refused, not thrown on', threw === null && r !== null,
    String(threw ?? r).slice(0, 120));
});

// ---------------------------------------------------------------- git bounds
//
// Three gaps left around the git lanes once the bridge measured its tree before
// checking it out (#OSG6): the import clone still checked out a tree nothing
// had measured (#ORG1), a .gitattributes conversion made the bridge's checkout
// write several times what that measurement counted (#ORG2), and the https half
// of the DNS pin silently did nothing on a git too old to understand it (#ORG3)
// while the codebase map and the bridge's comments still called it
// unconditional (#ORG4).

// A bare remote with a working clone, outside any server: the import and bridge
// checks below drive importer.js / gitbridge.js in a child process of their own.
function orgRemote(label, files) {
  const bare = mkdtempSync(join(tmpdir(), `tf-${label}-bare-`));
  const work = mkdtempSync(join(tmpdir(), `tf-${label}-work-`));
  execSync(`git init -q --bare -b main ${bare}`);
  execSync(`git clone -q file://${bare} ${work} 2>/dev/null`);
  // the fixture commits the bytes as written; the .gitattributes it commits is
  // for the server's clone to obey or not
  execSync(`mkdir -p ${join(work, '.git', 'info')}`);
  writeFileSync(join(work, '.git', 'info', 'attributes'), '* -text -eol -working-tree-encoding -filter -ident\n');
  for (const [path, body] of Object.entries(files)) {
    const abs = join(work, path);
    execSync(`mkdir -p ${JSON.stringify(join(abs, '..'))}`);
    writeFileSync(abs, body);
  }
  const commit = (m) => execSync(`git -C ${work} add -A && git -C ${work} -c user.name=c -c user.email=c@x commit -qm ${m} && git -C ${work} push -q origin main`);
  commit('seed');
  return { bare, work, commit, cleanup: () => { for (const d of [bare, work]) rmSync(d, { recursive: true, force: true }); } };
}

// Run `script` as an ES module in a child with its own data directory, its own
// TMPDIR and no Postgres, and return the JSON it prints on a `<tag>:` line.
async function orgChild(tag, script, extraEnv = {}) {
  const { execFileSync } = await import('node:child_process');
  const data = mkdtempSync(join(tmpdir(), `tf-${tag}-data-`));
  const tmp = mkdtempSync(join(tmpdir(), `tf-${tag}-tmp-`));
  const env = { ...process.env, TEXFLEET_DATA: data, TMPDIR: tmp, TEXFLEET_ALLOW_FILE_IMPORT: '1', TEXFLEET_EVENT_LOG: '0',
    TF_ROOT: new URL('./', import.meta.url).pathname, ...extraEnv };
  delete env.DATABASE_URL;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const line = out.split('\n').find((l) => l.startsWith(tag + ':'));
    return line ? { res: JSON.parse(line.slice(tag.length + 1)) } : { err: out.slice(-400) };
  } catch (e) {
    return { err: String(e.stderr ?? e).slice(-400) };
  } finally {
    for (const d of [data, tmp]) rmSync(d, { recursive: true, force: true });
  }
}

await group('#ORG1  a git import never expands the remote tree on disk', async () => {
  // importGit ran `git clone --depth 1`, which checks out at once, bounded only
  // by a dirBytes sample of the clone every 5 s and nothing after the clone
  // exited. Git deflates blobs on the wire and in the pack, so a remote holding
  // a large zero-filled file costs almost nothing to fetch and the checkout then
  // wrote all of it into the server's tmpdir — measured at 2 GB from a 2 MB
  // clone, with the import succeeding. The import never needed a working tree:
  // it now reads each blob it keeps straight from the objects.
  //
  // Every git child the import spawns is wrapped, and the child's TMPDIR is
  // weighed the moment each one exits: the old checkout's 64 MB is there to be
  // seen at the clone's exit, whatever the sampler did.
  const r = orgRemote('org1', {
    'main.tex': DOC('imported'),
    'sec/intro.tex': 'Intro.\n',
    'notes.txt': 'hello\n',
    '.gitattributes': '*.txt working-tree-encoding=UTF-32LE eol=crlf\n',
    'node_modules/x.tex': 'never\n',
  });
  try {
    execSync(`ln -s /etc/hostname ${join(r.work, 'link.tex')} && truncate -s 64M ${join(r.work, 'big.dat')}`);
    execSync(`touch "${r.work}/$(printf 'bad\\377name.tex')"`, { shell: '/bin/bash' });
    r.commit('big');
    const head = execSync(`git -C ${r.bare} rev-parse main`).toString().trim();
    const script = `
      const R = process.env.TF_ROOT;
      const { createRequire, syncBuiltinESMExports } = await import('node:module');
      const { readdirSync, lstatSync } = await import('node:fs');
      const { join } = await import('node:path');
      const cp = createRequire(R + 'package.json')('node:child_process');
      const T = process.env.TMPDIR;
      const weigh = (d) => { let n = 0; const w = (x) => { for (const nm of readdirSync(x)) { const a = join(x, nm); const s = lstatSync(a); if (s.isDirectory()) w(a); else n += s.size; } }; try { w(d); } catch {} return n; };
      let peak = 0;
      const argv = [];
      const note = () => { peak = Math.max(peak, weigh(T)); };
      const spawn0 = cp.spawn, spawnSync0 = cp.spawnSync;
      cp.spawn = function (cmd, args, ...rest) {
        const c = spawn0.call(this, cmd, args, ...rest);
        if (cmd === 'git') { argv.push(args.filter((a) => !a.includes('=')).join(' ')); c.on('exit', note); }
        return c;
      };
      cp.spawnSync = function (cmd, args, ...rest) {
        const out = spawnSync0.call(this, cmd, args, ...rest);
        if (cmd === 'git') { argv.push(args.join(' ')); note(); }
        return out;
      };
      syncBuiltinESMExports();
      const { importGit } = await import(R + 'server/src/importer.js');
      const { listFiles, readFileContent } = await import(R + 'server/src/store.js');
      const { q } = await import(R + 'server/src/db.js');
      const p = await importGit('org1', 'file://' + process.env.TF_BARE, 'user:org1');
      const sha = p.error ? null : (await q.get('SELECT git_base_sha FROM projects WHERE id=?', p.id)).git_base_sha;
      const files = p.error ? [] : listFiles(p.id).map((f) => f.path).sort();
      const read = (f) => { try { return readFileContent(p.id, f).toString('utf8'); } catch { return null; } };
      console.log('ORG1:' + JSON.stringify({ error: p.error ?? null, files, skipped: p.skipped_files, sha,
        intro: read('sec/intro.tex'), notes: read('notes.txt'), peak, argv, left: readdirSync(T) }));
      process.exit(0);
    `;
    const { res, err } = await orgChild('ORG1', script, { TF_BARE: r.bare });
    check('the child ran', !!res, err);
    if (!res) return;
    check('the import succeeds', res.error === null, String(res.error));
    check('...with the remote\'s sources, nested ones included',
      res.files.includes('main.tex') && res.files.includes('sec/intro.tex') && res.files.includes('notes.txt'), JSON.stringify(res.files));
    check('...read byte for byte', res.intro === 'Intro.\n', JSON.stringify(res.intro));
    check('...as committed, not as a .gitattributes conversion would write them', res.notes === 'hello\n', JSON.stringify(res.notes));
    check('a symlink and a node_modules file are not imported',
      !res.files.includes('link.tex') && !res.files.some((f) => f.startsWith('node_modules/')), JSON.stringify(res.files));
    check('the oversized file is reported as skipped for its size',
      (res.skipped ?? []).some((s) => s.path === 'big.dat' && /larger than/.test(s.reason)), JSON.stringify(res.skipped));
    check('a file whose name is not UTF-8 is reported, rather than failing the import',
      (res.skipped ?? []).some((s) => /not valid UTF-8/.test(s.reason)), JSON.stringify(res.skipped));
    check('...and the symlink is not reported, as before', !(res.skipped ?? []).some((s) => s.path === 'link.tex'), JSON.stringify(res.skipped));
    check('the import records the commit it read', res.sha === head, `${res.sha} vs ${head}`);
    check('no git call wrote the 64 MB file: the tmpdir stayed under 8 MB at every git exit', res.peak < 8 * 1024 * 1024, String(res.peak));
    check('the clone does not check out', res.argv.some((a) => /\bclone\b/.test(a) && /--no-checkout/.test(a)), JSON.stringify(res.argv));
    check('...and nothing checks out after it', !res.argv.some((a) => /\b(checkout|reset|read-tree|restore)\b/.test(a.replace(/--no-checkout/g, ''))), JSON.stringify(res.argv));
    check('the clone is removed afterwards', res.left.length === 0, JSON.stringify(res.left));
  } finally { r.cleanup(); }

  // the transfer bound is still checked once the clone has exited
  const src = readFileSync(new URL('./server/src/importer.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function importGit'));
  check('importGit weighs the clone once more after it exits, as the bridge\'s git() does',
    /on\('close'[\s\S]{0,400}dirBytes\(tmp\) > MAX_CLONE_BYTES/.test(fn));
});

await group('#ORG2  the bridge carries the remote\'s bytes exactly, so a .gitattributes conversion cannot outgrow the tree it measured', async () => {
  // treeRefusal sums blob sizes before the checkout, but a committed
  // `working-tree-encoding=UTF-32LE eol=crlf` makes `reset --hard` write eight
  // times that, building each converted blob in memory first (measured: ~10x
  // the blob in the git child's RSS). The bridge now writes
  // `$GIT_DIR/info/attributes`, which outranks every in-tree .gitattributes, so
  // git neither converts on checkout nor normalizes on `git add` — on every
  // ensureBridge, so a bridge made before the file existed gets it too.
  //
  // In a child with a 4 MB project ceiling (an 8 MB bridge bound): 3 MB of
  // newlines passes the measurement and would have checked out as 24 MB.
  const r = orgRemote('org2', {
    'main.tex': DOC('mine'),
    'small.txt': 'hi\n',
    '.gitattributes': '*.txt working-tree-encoding=UTF-32LE eol=crlf\n*.tex text\n',
  });
  try {
    const script = `
      const R = process.env.TF_ROOT;
      const { q } = await import(R + 'server/src/db.js');
      const { ensureProjectDirs, projectDir, readFileContent, writeFileContent } = await import(R + 'server/src/store.js');
      const { dropProjectDocs } = await import(R + 'server/src/ydocs.js');
      const { gitPull, gitPush } = await import(R + 'server/src/gitbridge.js');
      const { dirBytes } = await import(R + 'server/src/importer.js');
      const { execSync } = await import('node:child_process');
      const { join } = await import('node:path');
      const { existsSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
      const bare = process.env.TF_BARE, work = process.env.TF_WORK;
      const commit = (m) => execSync('git -C ' + work + ' add -A && git -C ' + work + ' -c user.name=c -c user.email=c@x commit -qm ' + m + ' && git -C ' + work + ' push -q origin main');
      const attrs = join(projectDir('org2'), 'gitbridge', '.git', 'info', 'attributes');
      const res = {};
      await q.run('INSERT INTO projects (id, name, root_file, git_remote) VALUES (?, ?, ?, ?)', 'org2', 'org2', 'main.tex', 'file://' + bare);
      ensureProjectDirs('org2');
      res.first = await gitPull('org2', 'user:org2');
      res.small = readFileContent('org2', 'small.txt').toString('hex');
      res.attrs = existsSync(attrs) ? readFileSync(attrs, 'utf8') : null;
      // a bridge made before the file existed
      rmSync(attrs, { force: true });
      writeFileSync(join(work, 'nl.txt'), '\\n'.repeat(3 * 1024 * 1024));
      commit('newlines');
      res.second = await gitPull('org2', 'user:org2');
      res.bridge = dirBytes(join(projectDir('org2'), 'gitbridge'));
      let nl = null; try { nl = readFileContent('org2', 'nl.txt'); } catch {}
      res.nl = nl ? { len: nl.length, onlyNewlines: !nl.some((b) => b !== 10) } : null;
      res.attrsBack = existsSync(attrs);
      // a push carries the project's bytes as they are: '*.tex text' would have
      // normalized these CRLFs on the way into the index
      writeFileContent('org2', 'crlf.tex', Buffer.from('x\\r\\ny\\r\\n'));
      dropProjectDocs('org2');
      res.push = await gitPush('org2', 'user:org2', 'crlf');
      try { res.pushed = execSync('git -C ' + bare + ' show main:crlf.tex', { stdio: ['ignore', 'pipe', 'ignore'] }).toString('hex'); } catch { res.pushed = null; }
      console.log('ORG2:' + JSON.stringify(res));
      process.exit(0);
    `;
    const { res, err } = await orgChild('ORG2', script,
      { TF_BARE: r.bare, TF_WORK: r.work, TEXFLEET_PROJECT_MAX_BYTES: String(4 * 1024 * 1024) });
    check('the child ran', !!res, err);
    if (!res) return;
    check('setup: the first pull succeeds', res.first?.ok === true, JSON.stringify(res.first).slice(0, 240));
    check('a pulled file is the blob, not its UTF-32/CRLF rendering', res.small === Buffer.from('hi\n').toString('hex'), res.small);
    check('the bridge pins attributes off for every path',
      /^\* -text -eol -working-tree-encoding -filter -ident$/m.test(res.attrs ?? ''), JSON.stringify(res.attrs));
    check('a tree that would have expanded eightfold on checkout pulls, because it no longer expands',
      res.second?.ok === true, JSON.stringify(res.second).slice(0, 300));
    check('...the file arrives at its committed size', res.nl?.len === 3 * 1024 * 1024 && res.nl?.onlyNewlines, JSON.stringify(res.nl));
    check('...and the bridge holds about what was measured, under the 8 MB bound', res.bridge < 8 * 1024 * 1024, String(res.bridge));
    check('an existing bridge without the attributes file gets it on its next operation', res.attrsBack === true);
    check('a push commits the project\'s bytes, CRLFs included', res.push?.ok === true && res.pushed === Buffer.from('x\r\ny\r\n').toString('hex'),
      `${JSON.stringify(res.push).slice(0, 200)} ${res.pushed}`);
  } finally { r.cleanup(); }
});

await group('#ORG3  a git too old to pin https remotes is named at boot', async () => {
  // The https half of the DNS pin is `-c http.curloptResolve=…`, a key git
  // learned in 2.37. An older git ignores an unknown -c key without a word, so
  // the clone resolves the name a second time — the rebinding window the pin
  // closes — while the docs presented the pin as unconditional. The boot log
  // now says so, from the same check the tests call.
  const { gitPinNotice } = await import('./server/src/gitcreds.js');
  check('git 2.34 is named as not pinning https remotes', /2\.37/.test(gitPinNotice('git version 2.34.1') ?? '') && /https/.test(gitPinNotice('git version 2.34.1') ?? ''),
    String(gitPinNotice('git version 2.34.1')));
  check('git 2.36.9 too', !!gitPinNotice('git version 2.36.9'));
  for (const v of ['git version 2.37.0', 'git version 2.43.0', 'git version 2.39.5 (Apple Git-154)', 'git version 2.100.1', 'git version 3.0.0']) {
    check(`${v} pins: no notice`, gitPinNotice(v) === null, String(gitPinNotice(v)));
  }
  check('an unreadable version is a notice, not silence', !!gitPinNotice(null) && !!gitPinNotice('something else'));

  const bin = mkdtempSync(join(tmpdir(), 'tf-org3-bin-'));
  const realGit = execSync('command -v git').toString().trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.34.1"; exit 0; fi\nexec ${realGit} "$@"\n`, { mode: 0o755 });
  const srv = await osaFreshServer({ PATH: `${bin}:${process.env.PATH}` });
  try {
    check('a server with git 2.34 on its PATH boots', !!srv.up, srv.log().slice(-400));
    const line = await waitFor(() => srv.log().split('\n').find((l) => /\[warn\].*git 2\.34\.1/.test(l)), 10000);
    check('...and its boot log names the version and what it does not do', !!line && /DNS/.test(line) && /2\.37/.test(line), srv.log().slice(-600));
  } finally { await srv.stop(); rmSync(bin, { recursive: true, force: true }); }

  const dep = readFileSync(new URL('./docs/deployment.md', import.meta.url), 'utf8');
  check('the deployment page states the git version the pin needs', /git 2\.37/.test(dep));
  const sec = readFileSync(new URL('./docs/security-deployment.md', import.meta.url), 'utf8');
  check('the security page qualifies the https pin by git version', /2\.37/.test(sec));
});

await group('#ORG4  every statement that git never re-resolves the name says the https half needs git 2.37', async () => {
  // #ORG3 qualified the pin in the user docs and the internals page, while the
  // codebase map (CLAUDE.md, the page a contributor reads first) and the
  // comments at the bridge's call sites kept the unconditional sentence — the
  // very claim the finding was about, contradicted by gitPinNotice. A claim of
  // "no second lookup" is checked in its own paragraph or comment block, so a
  // new copy of it fails here until it carries the version.
  const claim = /(never|without) resolv\w* the name (a second time|again)|rather than resolving the name again|instead of resolving the name a second time|no second lookup|not get a second lookup/i;
  const blocks = (rel) => {
    const text = readFileSync(new URL('./' + rel, import.meta.url), 'utf8');
    if (!rel.endsWith('.js')) return text.split(/\n\s*\n/).map((b) => b.replace(/\s+/g, ' '));
    const out = []; let cur = [];
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t.startsWith('//')) cur.push(t.replace(/^\/\/\s?/, ''));
      else if (cur.length) { out.push(cur.join(' ')); cur = []; }
    }
    if (cur.length) out.push(cur.join(' '));
    return out.map((b) => b.replace(/\s+/g, ' '));
  };
  const files = ['CLAUDE.md', 'docs/internals/git-bridge.md', 'server/src/gitbridge.js', 'server/src/gitcreds.js', 'server/src/importer.js',
    ...readdirSync(new URL('./docs/', import.meta.url)).filter((f) => f.endsWith('.md')).map((f) => 'docs/' + f)];
  let seen = 0;
  for (const rel of files) {
    for (const b of blocks(rel)) {
      if (!claim.test(b)) continue;
      seen++;
      const at = b.search(claim);
      check(`${rel}: "${b.slice(Math.max(0, at - 40), at + 60)}" states the git version the https pin needs`, /2\.37/.test(b));
    }
  }
  check('the sweep found the claims it guards (CLAUDE.md, the bridge, the security page)', seen >= 4, String(seen));
  const map = readFileSync(new URL('./CLAUDE.md', import.meta.url), 'utf8').split('\n').find((l) => l.startsWith('**Git bridge**')) ?? '';
  check('the codebase map\'s git bridge paragraph names gitPinNotice', /gitPinNotice/.test(map));
});

// ---------------------------------------------------------------- summary
console.log(`\n${'='.repeat(60)}`);
console.log(`REGRESSIONS: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log('  - ' + f);
}
console.log(`${'='.repeat(60)}`);
console.log(await alive() ? 'server still alive at the end' : 'SERVER IS DOWN at the end');
process.exit(failed ? 1 : 0);
