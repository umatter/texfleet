// REST API — the same internal operations the web UI and MCP share.
import { renameProjectFile } from './rename.js';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync, openSync, fstatSync, closeSync, createReadStream } from 'node:fs';
import { nanoid } from 'nanoid';
import { q, audit } from './db.js';
import { redactSecrets } from './redact.js';
import { event } from './events.js';
import { BUILD, BUILD_SOURCE } from './version.js';
import {
  ensureProjectDirs, listFiles, readFileContent, writeFileContent,
  deleteFile, isTextPath, safePath, cancelPendingTouch, projectDir, projectBytes, projectOverBudget, NOT_UTF8,
  pathKind, fileErrorMessage, canonicalPath,
} from './store.js';
import { isSelectableRoot, rootNameRefusal, docFormat, hasSourceMap } from './docformat.js';
import { setTextContent, getTextContentChecked, dropDoc, dropProjectDocs } from './ydocs.js';
import { compileProject, lastCompile, getCompile, latestPdfPath, renderPdfPage, pdfPageCount } from './compile/compiler.js';
import { takeSnapshot, listSnapshots, diffSnapshots, restoreSnapshot } from './history.js';
import { runAssistant } from './assistant/loop.js';
import { listCommands, matchCommand, expandCommand } from './assistant/commands.js';
import { resolveBuildSource } from './assistant/tools.js';
import { addMember, isMember, isOwner, memberProjects, projectMembers, findUserByEmail, isUntouched,
  removeMember, countOwners, isAdmin, listUsers, getUser, setAdmin, countAdmins, createPasswordReset,
  setUserDisabled, soleOwnerProjects, setMemberRole, destroyUserSessions, userFromSession } from './auth.js';
import { synctexEdit, synctexView } from './compile/synctex.js';
import { listProposals, proposalDetail, resolveProposal, resolveHunks, closeOpenProposals, proposeEdit } from './proposals.js';
import { createThread, replyThread, resolveThread, listThreads, commentOnHunk, commentMeter } from './comments.js';
import { importZip, importGit, gitUrlRefusal, gitHostRefusal, MAX_FILE } from './importer.js';
export const PROJECT_MAX_BYTES = Number(process.env.TEXFLEET_PROJECT_MAX_BYTES ?? 500 * 1024 * 1024);

// The refusal an AGENT surface gets, in the shape its caller expects. Exported
// so mcp.js and the assistant use the same rule as PUT /file rather than a
// third and fourth spelling of it — the whole reason this was lifted.
export function agentWriteRefusal(projectId, path, content) {
  const refusal = projectOverBudget(projectId, path, Buffer.byteLength(content, 'utf8'), PROJECT_MAX_BYTES);
  if (refusal) event('project_limit', { project_id: projectId, path, surface: 'agent' });
  return refusal;
}
import { setCredential, clearCredential, describeCredential } from './gitcreds.js';
import { setGitRemote, setGitBranch } from './gitremote.js';
import { gitPush, gitPull, gitStatus, noteConflictReviewed, GIT_AUTHOR } from './gitbridge.js';
import { importQuota, opQuota, RESOLVE_QUOTA, SUGGEST_QUOTA, SYNCTEX_QUOTA } from './importquota.js';
import { OVERLEAF_ID, LINK_SHARE_ID, overleafGitUrl, overleafHint, decodeOverleafCreatedAt, toSqlTimestamp } from './overleaf.js';

const who = (req) => `user:${req.user?.name ?? 'anonymous'}`;

// Principals that are not tokens and must not be impersonable by one. The
// embedded assistant answers to `agent:assistant` and the git bridge to
// `git:origin`; minting is a MEMBER-level action that never validated the name
// at all, so a token called `assistant` produced audit rows, compile rows and
// proposals indistinguishable from the assistant's own — measured, not
// hypothetical. `git` is here because a token named `origin` is a lie of the
// same kind even though its prefix differs.
const RESERVED_TOKEN_NAMES = new Set(['assistant', 'origin', 'texfleet', 'system', 'anonymous']);

const ASSISTANT_MAX_MS = Number(process.env.TEXFLEET_ASSISTANT_MAX_MS ?? 900_000);

// How long a NEWLY minted agent token lives. 0 means "no expiry", which is what
// every token written before the column has and keeps — an upgrade must not
// kill a running agent. A default lifetime only became defensible once rotation
// existed: without it, expiry means minting a replacement, and the name is
// refused while the old row or an open proposal in that agent's name holds it,
// so a scheduled expiry turned into "review someone's half-finished change-set,
// revoke, mint, reconfigure the client". Rotation re-issues the secret onto the
// SAME row, so the name, the `token:<id>` quota bucket and the proposal slot
// all survive and none of that applies.
const TOKEN_DAYS = Number(process.env.TEXFLEET_TOKEN_DAYS ?? 90);

// The 'YYYY-MM-DD HH:MM:SS' UTC shape db.js writes on both backends, computed
// in JS. Deliberately not SQL date arithmetic: the pg adapter's translate()
// rewrites only the literal datetime('now'), so anything cleverer would work on
// sqlite and be a syntax error on Postgres — and CI's sqlite leg would pass.
// Returns the stamp, or null for "no expiry". Throws on a value that is neither:
// 0 means never ON PURPOSE and a negative or unparseable one is a caller bug,
// and silently reading it as "never" would turn that bug into an immortal
// credential — the opposite of what asking for a lifetime meant.
function expiryStamp(days) {
  // Number() alone was never the check this comment claims. Number(null),
  // Number(''), Number(false) and Number([]) are all 0, and 0 means "never
  // expires" ON PURPOSE — so a client that serialised an empty form field
  // minted an immortal credential on an instance whose default is 90 days, and
  // the audit row recorded it as "(no expiry)" with nothing to say it was not
  // asked for. A numeric STRING is still accepted, because a JSON body may
  // legitimately carry "1"; everything else is the caller bug this refuses.
  const numeric = typeof days === 'number'
    || (typeof days === 'string' && days.trim() !== '' && Number.isFinite(Number(days)));
  const d = numeric ? Number(days) : NaN;
  if (!Number.isFinite(d) || d < 0) {
    const err = new Error('days must be a number of days, or 0 for a token that never expires');
    err.badRequest = true;
    throw err;
  }
  if (d === 0) return null;
  // Fractional days are accepted deliberately: they are what makes expiry
  // testable over the API without reaching into the database.
  return new Date(Date.now() + d * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
}

// Shared with mcp.js so "expired" means one thing on both surfaces.
export function tokenExpired(row, now = Date.now()) {
  if (!row?.expires_at) return false;
  const ms = Date.parse(String(row.expires_at).replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) && now > ms;
}

// The assistant runs currently in flight, keyed by the user who started them.
// It does two jobs: it refuses a second concurrent run per user, and it is what
// `abortAssistantRuns()` signals during shutdown — a hijacked SSE response keeps
// `app.close()` from resolving until the run ends, and an assistant run is
// minutes, so without this every restart during one spends the whole
// TEXFLEET_SHUTDOWN_MS deadline and then exits through the hard `process.exit`,
// skipping the second Y.Doc flush and the database close.
const liveRuns = new Map();

export function abortAssistantRuns() {
  const n = liveRuns.size;
  for (const ac of liveRuns.values()) { try { ac.abort('the server is restarting'); } catch { /* already gone */ } }
  return n;
}

// What a token may not be called, and why each rule exists. Returns a message
// or null. Deliberately a refusal at MINT time rather than a uniqueness
// constraint: every index in db.js runs on every boot, so a UNIQUE INDEX over a
// table that already holds duplicates would abort the boot on an upgrade — and
// nothing has ever stopped duplicate token names, the UI even suggesting one
// fixed default for every mint.
async function tokenNameRefusal(projectId, raw) {
  const name = String(raw ?? '').trim();
  if (!name) return 'a token needs a name — it is what the audit log will attribute its actions to';
  if (name.length > 64) return 'token name is too long (64 characters maximum)';
  // The commit author on the project's real remote is built from the principal,
  // so a name carrying an ident or a newline reaches someone else's repository.
  if (/[<>\r\n]/.test(name)) return 'a token name cannot contain < > or a line break';
  // `user:`/`agent:`/`git:` is the namespace itself. A name that carries one
  // produces a principal like `agent:user:Ana`, which reads as a different
  // namespace wherever a prefix is parsed or displayed.
  if (/^(user|agent|git):/i.test(name)) return 'a token name cannot start with user:, agent: or git: — those name the principal namespaces';
  const folded = name.toLowerCase();
  if (RESERVED_TOKEN_NAMES.has(folded)) return `"${name}" is reserved: it is how this instance names something that is not an agent token`;
  const clash = await q.get('SELECT 1 FROM tokens WHERE project_id=? AND lower(name)=?', projectId, folded);
  if (clash) return `this project already has an agent called "${name}" — two agents sharing a name share an audit trail`;
  // Across namespaces as well as within one: the git commit author is the only
  // attribution that leaves the instance, and a token named after a colleague
  // is the same impersonation with a person as the target.
  const person = await q.get('SELECT 1 FROM users WHERE lower(name)=?', folded);
  if (person) return `"${name}" is the display name of a person on this instance — pick a name that reads as an agent`;
  // A revoked token frees its name while its proposal stays open, so the next
  // token under that name would inherit the slot: same base, same hunks, same
  // reviewer decisions, resolved as one change-set mixing two agents' content.
  const open = await q.get("SELECT 1 FROM proposals WHERE project_id=? AND status='open' AND lower(author)=?", projectId, `agent:${folded}`);
  if (open) return `an open proposal is still attributed to "${name}" — resolve it before reusing the name`;
  return null;
}

// the only scopes MCP enforces; anything else is a typo, not a capability
export const TOKEN_SCOPES = ['read', 'write', 'compile', 'propose', 'git'];

export function hashToken(t) {
  return createHash('sha256').update(t).digest('hex');
}

export async function getProject(id) {
  const p = await q.get('SELECT * FROM projects WHERE id=?', id);
  return p ? { ...p, untouched: isUntouched(p) } : p;
}

// The welcome templates are signed by the user who creates the project. A
// display name is whatever that person typed at registration, so it reaches
// three languages in which a backslash, a brace, a quote, a hash or a newline
// is code: each template gets the name escaped for its own syntax, and the
// regression #OSS1 compiles all three with a name built to break out of each.
//
// pdflatex (the demo uses its default OT1 encoding; pandoc's template uses
// T1) has glyphs for ASCII and most accented Latin letters and errors on
// anything else, and a new user's FIRST compile failing on their own name is
// the worst possible welcome. So LaTeX and Markdown take the name only when
// every character is ASCII or one of the Latin letters below, and otherwise
// say "Your Name"; Typst takes any Unicode (a glyph its fonts lack is a
// warning, not an error). The excluded letters are the ones measured to fail
// in OT1 inside U+00C0..U+017E.
const DEMO_AUTHOR_PLACEHOLDER = 'Your Name';
const OT1_MISSING = new Set([...'ÐÞðþĄąĐđĘęĦħĮįĸĿŀŉŊŋŦŧŲų']);
function demoAuthor(name) {
  // Control and format characters (a newline among them) and runs of
  // whitespace become one space; a name is one line in every template, and
  // a byline, so it is capped at 120 characters.
  const flat = String(name ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return Array.from(flat).slice(0, 120).join('').trim() || DEMO_AUTHOR_PLACEHOLDER;
}
function latexSafeAuthor(name) {
  const n = demoAuthor(name);
  const ok = Array.from(n).every((c) => /[\x20-\x7E]/.test(c)
    || (c >= '\u00C0' && c <= '\u017E' && !OT1_MISSING.has(c)));
  return ok ? n : DEMO_AUTHOR_PLACEHOLDER;
}
const TEX_ESCAPES = {
  '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '#': '\\#',
  '_': '\\_', '%': '\\%', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}',
  '<': '\\textless{}', '>': '\\textgreater{}', '|': '\\textbar{}',
};
const texAuthor = (name) => latexSafeAuthor(name).replace(/[\\{}$&#_%^~<>|]/g, (c) => TEX_ESCAPES[c]);
// Markdown: pandoc parses a metadata VALUE as Markdown, raw TeX included, so
// every ASCII punctuation character is backslash-escaped first (pandoc lets
// any of them be); the result is then a YAML double-quoted scalar, which only
// needs its own backslash and quote escaped.
const mdAuthor = (name) => {
  const md = latexSafeAuthor(name).replace(/[!-/:-@[-`{-~]/g, '\\$&');
  return `"${md.replace(/[\\"]/g, '\\$&')}"`;
};
// Typst: one string literal, bound once with #let and used by name in markup,
// so nothing in it is ever parsed as markup or code.
const typAuthor = (name) => `"${demoAuthor(name).replace(/[\\"]/g, '\\$&')}"`;

const DEMO_MAIN = (author) => `\\documentclass{article}
\\usepackage{amsmath}
\\usepackage{booktabs}
\\title{Welcome to TexFleet}
\\author{${texAuthor(author)} \\and claude-assistant}
\\begin{document}
\\maketitle
\\section{Humans and agents, one editor}
Edit on the left, compile on the right. Agents connect over MCP and
edit this same document --- live, attributed, revertible.
\\begin{equation}
  \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}
\\end{equation}
\\end{document}
`;

// The Markdown counterpart. `date:` is pinned deliberately: pandoc's output is
// byte-stable only if it is, and an unpinned date rewrites the generated .tex
// on every run, which forces latexmk into a full rebuild each compile instead
// of a warm no-op.
const DEMO_MAIN_MD = (author) => `---
title: Welcome to TexFleet
author: ${mdAuthor(author)}
date: 2026-01-01
---

# Humans and agents, one editor

Edit on the left, compile on the right. Agents connect over MCP and
edit this same document --- live, attributed, revertible.

This file is Markdown; TexFleet runs it through pandoc and then the same
LaTeX engine a \`.tex\` project uses, so the PDF is typeset the same way.

$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$$
`;

// The Typst counterpart. Everything above the title block is a `#set` rule,
// which is where a Typst document keeps what a LaTeX preamble keeps — there is
// no \documentclass to inherit defaults from, so a demo that omits them
// silently shows the reader typst's bare defaults rather than a paper.
// `New Computer Modern` is one of the four families the typst binary embeds,
// so this compiles with no fonts installed; naming a family typst does not
// have is a WARNING, not an error, so it would still produce a PDF — in the
// wrong face, with the only trace in a log nobody reads.
//
// Verified clean (exit 0, no warnings) on typst 0.15.1. The `<sec:intro>` and
// `<eq:gauss>` labels are load-bearing rather than decorative: an `@ref` to a
// label that does not exist is a hard ERROR in Typst (measured), as is an
// `@ref` to a heading or equation with no numbering — so a demo that
// cross-references anything must also set the numbering, and this one shows
// both halves of that.
const DEMO_MAIN_TYP = (author) => `#let author = ${typAuthor(author)}
#set document(title: "Welcome to TexFleet", author: author)
#set page(paper: "a4", margin: 1in)
#set text(font: "New Computer Modern", size: 11pt)
#set heading(numbering: "1.")
#set math.equation(numbering: "(1)")

#align(center)[
  #text(size: 17pt)[*Welcome to TexFleet*] \\
  #author #h(2em) claude-assistant
]

= Humans and agents, one editor <sec:intro>

Edit on the left, compile on the right. Agents connect over MCP and
edit this same document --- live, attributed, revertible.

This file is Typst, so TexFleet compiles it in one pass: an error names
this file, at a line you can go to.

$ integral_(-oo)^(oo) e^(-x^2) dif x = sqrt(pi) $ <eq:gauss>

@eq:gauss is numbered by the rule set at the top of this file, and
@sec:intro points back at the heading above it.
`;

// What a `format` on POST /api/projects means, in the only terms the rest of
// the server understands: a root FILE NAME. docFormat derives the format back
// out of that name's extension and nothing stores it (docformat.js), so
// choosing the name here is the whole of "create a Typst project" — there is
// no second field to keep in step and none to fall out of step.
//
// An unrecognised value falls through to LaTeX rather than failing the
// creation: a client that predates a format must still be able to make a
// project.
const FORMAT_SEEDS = {
  latex: { root: 'main.tex', demo: DEMO_MAIN },
  markdown: { root: 'main.md', demo: DEMO_MAIN_MD },
  typst: { root: 'main.typ', demo: DEMO_MAIN_TYP },
};

// The ONE project-name rule, for POST and PATCH alike. Returns { name } or
// { error }. It used to live on PATCH only, so creation inserted whatever
// arrived: untrimmed, uncapped, control characters and all — and a non-string
// value reached node:sqlite as "Provided value cannot be bound", or violated
// NOT NULL, giving a 500 where every sibling route answers 400.
//
// Trimmed and length-capped rather than free text: the name is drawn in the
// masthead <select>, in the project finder and in the delete confirmation, and
// a 4 KB name (or one carrying a newline) breaks all three. Control characters
// go for the same reason they do in a git credential — they survive into an
// audit row nobody can read back.
function projectName(raw) {
  if (typeof raw !== 'string') return { error: 'a project name must be a string' };
  const name = raw.trim();
  if (!name) return { error: 'a project name cannot be empty' };
  if (name.length > 120) return { error: 'a project name may be at most 120 characters' };
  if (/[\x00-\x1f\x7f]/.test(name)) return { error: 'a project name cannot contain control characters' };
  return { name };
}

// Imports unzip archives or clone over the network — the two most expensive
// things a logged-in user can ask for. The real per-user budget lives in
// importQuota() below, which keys on req.user rather than the session cookie.
// This limiter is the coarse pre-auth guard in front of it; the binding
// constraint is still importQuota.
//
// Keyed on the client ADDRESS, which is @fastify/rate-limit's own default, so
// there is no keyGenerator here at all. There used to be one, reading the raw
// `tf_sess` cookie: a keyGenerator runs at onRequest, before anything has
// authenticated that cookie, so varying it minted a fresh bucket per request —
// while every one of those requests still cost the `SELECT ... FROM sessions`
// in userFromSession on the `max: 1` pg pool. That is the same amplifier /mcp
// carries MCP_LIMIT for, and it sat on every import route.
//
// The ceiling is DERIVED from the per-principal budget rather than written as a
// number, because TEXFLEET_IMPORT_QUOTA is tunable and a hardcoded 300 would
// quietly become the binding constraint on an instance that raised the quota to
// 400. Five times the per-principal budget: this is the coarse pre-auth guard,
// importQuota is the real one, and that ordering has to survive the knob.
//
// What the address actually is, on the documented production topology (a TLS
// proxy in front, TEXFLEET_TRUST_PROXY unset): the PROXY's address. So this is
// an instance-wide ceiling per import route, not a per-user one — it is a flood
// stop, and importQuota is what bounds any individual caller. @fastify/rate-
// limit gives each route with its own config object its own store, so the three
// import routes each get this budget rather than sharing one.
const IMPORT_LIMIT = {
  rateLimit: { max: Number(process.env.TEXFLEET_IMPORT_QUOTA ?? 60) * 5, timeWindow: '10 minutes' },
};

// In-process async mutex, mirroring proposals.js's withLock: the Overleaf
// route's idempotency SELECT and the project row it may go on to INSERT are a
// check-then-act race, so two requests for the same (user, overleaf id)
// landing together — most plausibly a doubled click — would both pass the
// SELECT and each clone their own copy. A unique index on imported_from can't
// fix this instead: two DIFFERENT users migrating the same shared Overleaf
// project must each get their own copy, and a global unique constraint would
// make the second one fail. Process-local only, the same honest limit as
// proposals.js — a second server process would not see this lock — but
// TexFleet runs as one Fastify process by design.
const overleafLocks = new Map();
function withOverleafLock(key, fn) {
  const prev = overleafLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);              // run whatever the predecessor did
  const tail = run.then(() => {}, () => {});  // chain never rejects
  overleafLocks.set(key, tail);
  tail.then(() => { if (overleafLocks.get(key) === tail) overleafLocks.delete(key); });
  return run;
}

export function registerApi(app) {
  // ---- projects (membership-scoped) ----
  app.get('/api/projects', async (req) => memberProjects(req.user.id));

  // Nothing metered project CREATION. The Overleaf migration makes its projects
  // through importer.js under the import budget, not this route.
  //
  // 200, not 60: the regression suite creates 82 projects for one user inside a
  // couple of minutes, which is a fair signal for what an automated but entirely
  // legitimate caller does. This exists to stop unbounded creation, not to put a
  // ceiling on a busy afternoon, so it is set where nothing normal reaches it.
  const PROJECT_QUOTA = Number(process.env.TEXFLEET_PROJECT_QUOTA ?? 200);
  app.post('/api/projects', async (req, reply) => {
    const budget = opQuota('project', `user:${req.user.id}`, PROJECT_QUOTA);
    if (!budget.ok) return reply.code(429).send({ error: 'project-creation quota reached — try again shortly', retry_after: budget.retry_after });
    const { demo = true, format } = req.body ?? {};
    // The same rule PATCH applies, from the same function — creation used to
    // insert `name` straight through, so the two routes disagreed about what a
    // project may be called and a non-string one was a 500.
    const named = projectName(req.body?.name === undefined ? 'Untitled' : req.body.name);
    if (named.error) return reply.code(400).send({ error: named.error });
    const name = named.name;
    // hasOwn, not a bare lookup: `format` comes straight off the request body,
    // and FORMAT_SEEDS['__proto__'] / ['constructor'] / ['toString'] are all
    // TRUTHY inherited values whose `.root` is undefined — which would insert a
    // project with a NULL root_file that nothing can compile, rename or repoint.
    const seed = (Object.hasOwn(FORMAT_SEEDS, format) && FORMAT_SEEDS[format]) || FORMAT_SEEDS.latex;
    const id = nanoid(8);
    const rootFile = seed.root;
    await q.run('INSERT INTO projects (id, name, root_file) VALUES (?, ?, ?)', id, name, rootFile);
    ensureProjectDirs(id);
    if (demo) writeFileContent(id, rootFile, Buffer.from(seed.demo(req.user.name)));
    await addMember(id, req.user.id, 'owner');
    // Derived from the root file we just wrote, never echoed from `format`.
    // That keeps the label true for a value this table does not know (it lands
    // on LaTeX and the audit row says so), and keeps request text — which is
    // whatever the client sent — out of the audit log.
    audit(who(req), id, 'create_project', `${name} (${docFormat({ root_file: rootFile })})`);
    return getProject(id);
  });

  // ---- instance administration ----
  //
  // Gated in the handler, not the preHandler: that one only knows about login
  // and per-project membership, and these are neither. There is exactly one
  // capability here — help someone who cannot log in — plus the bookkeeping to
  // keep it from becoming a way to lock everyone out.
  const requireAdmin = async (req, reply) => {
    if (!(await isAdmin(req.user.id))) {
      reply.code(403).send({ error: 'administrator only' });
      return false;
    }
    return true;
  };

  // The list an admin decides from. `disabled` and `sole_owner_of` are here
  // because the disable route refuses on exactly those grounds: an admin who
  // cannot see them can only discover the refusal by hitting it.
  app.get('/api/admin/users', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const users = await listUsers();
    return Promise.all(users.map(async (u) => ({
      ...u, sole_owner_of: (await soleOwnerProjects(u.id)).map((p) => p.name),
    })));
  });

  app.post('/api/admin/users/:id/reset', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const res = await createPasswordReset(req.params.id, who(req));
    if (res.error) return reply.code(404).send(res);
    // Shown once, like an agent token: hand it to the person out of band.
    return res;
  });

  app.post('/api/admin/users/:id/admin', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const target = await getUser(req.params.id);
    if (!target) return reply.code(404).send({ error: 'no such user' });
    const grant = !!req.body?.admin;
    // Never leave the instance unadministered — the same rule that stops the
    // last owner of a project removing themselves. Counted EXCLUDING the
    // target: countAdmins filters on disabled=0, so a deactivated admin was
    // never in the count and `<= 1` refused demoting them while an enabled
    // admin stood right there.
    if (!grant && target.is_admin && (await countAdmins(target.id)) < 1) {
      return reply.code(400).send({ error: 'this is the only administrator — promote someone else first' });
    }
    await setAdmin(target.id, grant);
    audit(who(req), null, grant ? 'grant_admin' : 'revoke_admin', target.email);
    return { ok: true, id: target.id, is_admin: grant };
  });

  // Deactivation. The account keeps everything it authored — attribution is the
  // point of the audit log, and there is no user delete for the same reason —
  // and loses the ability to act: login refused, every session dropped, and
  // every token it minted suspended for as long as the flag stands.
  app.post('/api/admin/users/:id/disable', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const target = await getUser(req.params.id);
    if (!target) return reply.code(404).send({ error: 'no such user' });
    const disable = req.body?.disabled === undefined ? true : !!req.body.disabled;
    if (disable) {
      // Excluding the TARGET, and testing for zero, is the same shape the three
      // sibling guards use — and it is not tidiness. countAdmins() already
      // filters disabled=0, so an already-deactivated target is out of the
      // count before it is asked: the un-excluded `<= 1` therefore counted the
      // remaining enabled administrators alone and refused a no-op whenever
      // exactly one of them was left, which on a single-admin instance is
      // always. Asked this way the question is the one that matters — "with
      // this account deactivated, is any enabled administrator left?"
      if (target.is_admin && (await countAdmins(target.id)) < 1) {
        return reply.code(400).send({ error: 'this is the only administrator — promote someone else first' });
      }
      // The precondition that keeps deactivation from creating the exact
      // stranding this step exists to remove. Ownership is per project and an
      // instance administrator is deliberately NOT a member of every project —
      // the membership preHandler 403s them before any handler runs — so an
      // admin cannot repair this afterwards through the API at all. Refusing in
      // front of it, and naming the projects, is what makes the order
      // enforceable rather than advice. The escape hatch when the owner is
      // already gone is on the host: `texfleet-admin.mjs owner`.
      const stranded = await soleOwnerProjects(target.id);
      if (stranded.length) {
        return reply.code(400).send({
          error: `${target.name} is the only active owner of ${stranded.length} project(s) — make someone else an owner there first, or nobody will be able to administer them`,
          projects: stranded.map((p) => ({ id: p.id, name: p.name })),
        });
      }
    }
    await setUserDisabled(target.id, disable);
    // Cleanup, not the mechanism: userFromSession refuses a disabled account on
    // every read, which is what closes the window where POST /api/auth/password
    // re-mints a cookie for whoever still holds a valid one.
    if (disable) await destroyUserSessions(target.id);
    audit(who(req), null, disable ? 'disable_user' : 'enable_user', target.email);
    const suspended = await q.all(
      `SELECT t.id, t.name, p.name AS project FROM tokens t JOIN projects p ON p.id = t.project_id
        WHERE t.created_by=?`, target.id);
    return {
      ok: true, id: target.id, disabled: disable,
      // Named rather than counted: these are agents that will start failing (or
      // resume) as a direct result, in projects the admin may not be able to see.
      tokens_suspended: disable ? suspended : [],
      tokens_restored: disable ? [] : suspended,
    };
  });

  // ---- import (zip upload / git clone) ----
  app.post('/api/import/zip', { config: IMPORT_LIMIT }, async (req, reply) => {
    // Keyed on req.user.id, not who(req): who(req) is `user:${name}`, and
    // under open registration a second account can pick a display name equal
    // to someone else's — a bare string comparison would then share their
    // budget. Every import route must key the same way, or the budget stops
    // being the one shared thing CLAUDE.md documents.
    const budget = importQuota(req.user.id);
    if (!budget.ok) return reply.code(429).send({ error: 'import quota reached — try again shortly', retry_after: budget.retry_after });
    let name = 'Imported project';
    let zipBuf = null;
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') zipBuf = await part.toBuffer();
        else if (part.fieldname === 'name' && part.value) name = part.value;
      }
    } catch (err) {
      // @fastify/multipart throws several distinct error classes out of this
      // loop -- a dropped connection mid-upload (FST_MP_PREMATURE_CLOSE), a
      // non-multipart content-type, a __proto__-named field (an actual attack
      // attempt) -- and only FST_REQ_FILE_TOO_LARGE means the upload really
      // was oversize. Map on the code rather than assuming every failure here
      // is a size problem; that would bury the attack signal under a false
      // "too large" and mislead everyone else too.
      if (err.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: 'upload too large (limit 40 MB)' });
      }
      return reply.code(400).send({ error: redactSecrets(err.message) });
    }
    if (!zipBuf) return reply.code(400).send({ error: 'zip file required' });
    let project;
    try {
      project = await importZip(name, zipBuf, who(req));
    } catch (err) {
      return reply.code(400).send({ error: 'could not read zip: ' + fileErrorMessage(err) });
    }
    await addMember(project.id, req.user.id, 'owner');
    return project;
  });

  app.post('/api/import/git', { config: IMPORT_LIMIT }, async (req, reply) => {
    const budget = importQuota(req.user.id); // keyed on id, not who(req) — see /api/import/zip
    if (!budget.ok) return reply.code(429).send({ error: 'import quota reached — try again shortly', retry_after: budget.retry_after });
    const { url, name, token, username, ssh_key } = req.body ?? {};
    if (!url) return reply.code(400).send({ error: 'url required' });
    // Same guard the Overleaf route has (server/src/overleaf route below): a
    // NUL byte (or other C0/DEL control byte) in the token crashes
    // child_process.spawn with a TypeError that quotes the offending env
    // value VERBATIM — gitcreds.js feeds it straight into TF_GIT_TOKEN.
    // redactSecrets never sees that string because it is thrown, not
    // returned, so refuse it here, before it can reach spawn through importGit.
    if (typeof token === 'string' && /[\x00-\x1f\x7f]/.test(token)) {
      return reply.code(400).send({ error: 'the git token contains control characters and cannot be used' });
    }
    // defence in depth: importGit refuses too, but the scheme is a security
    // boundary and must not depend on one callee getting it right
    const refusal = gitUrlRefusal(url) ?? await gitHostRefusal(url);
    if (refusal) return reply.code(400).send({ error: refusal });
    const cred = ssh_key ? { kind: 'ssh', secret: ssh_key } : token ? { kind: 'token', username, secret: token } : null;
    let project;
    try {
      project = await importGit(name || url.split('/').pop().replace(/\.git$/, ''), url, who(req), cred);
    } catch (err) {
      // Belt-and-braces for the same hazard as the control-byte check above: a
      // throw here would otherwise reach Fastify's default handler, which logs
      // it and echoes err.message to the client unredacted. fileErrorMessage
      // because createProjectFromEntries rethrows fs errors that name the path.
      return reply.code(400).send({ error: redactSecrets(fileErrorMessage(err)) });
    }
    // { error } only, not the whole `project` object: importGit now also
    // returns a `stderr` field (full git stderr) for the Overleaf route's
    // benefit, and sending `project` here would leak it — including the
    // server's own /tmp/tf-git-* path — into this route's response, which is
    // meant to stay additive rather than change shape.
    if (project.error) return reply.code(400).send({ error: project.error });
    await addMember(project.id, req.user.id, 'owner');
    // Point the project back at what it was cloned from, the way the Overleaf
    // lane does below. Without this a git import produced a project with the
    // credential stored and no remote to use it against, so both push and pull
    // answered "no git remote configured" — while importGit's own comment says
    // the credential is stored "so the bridge can push back with the same
    // identity" and the import dialog promises "push and pull work too". The
    // credential SURVIVES this call: setCredential (importer.js) and
    // setGitRemote both derive the origin with credentialOrigin() from the same
    // url string, so its `issuedFor !== after` test compares a value with
    // itself — including the null both sides produce for a file:// url.
    //
    // It also removes a trap that only existed because the remote was missing.
    // PUT /git/credential binds a credential to the remote the project points
    // at NOW, so on a remote-less project it recorded origin:null, and the
    // user's next act — setting the remote — read that as unplaceable and
    // cleared it. Measured: paste token then set remote destroyed the token;
    // set remote then paste token worked. With the remote already set, the
    // order that loses it does not arise.
    //
    // 200-with-a-warning rather than 4xx, for the reason the Overleaf lane
    // gives: setGitRemote re-runs gitHostRefusal, a LIVE DNS lookup, now a
    // whole clone after this route's own gate passed. The project, its files,
    // its owner and the credential all exist by here, so a transient resolver
    // failure must not tell the client the import failed.
    let warning = project.warning ?? null;
    try {
      const rem = await setGitRemote(project, url, who(req));
      if (rem?.error) {
        const msg = 'imported, but the remote could not be recorded: ' + rem.error;
        warning = warning ? `${warning}; ${msg}` : msg;
      }
    } catch (err) {
      const msg = 'imported, but the remote could not be recorded: ' + redactSecrets(err.message ?? String(err));
      warning = warning ? `${warning}; ${msg}` : msg;
    }
    // Re-read: `project` is importGit's return value and still carries
    // git_remote:null, which the UI reads to label its button "set remote"
    // rather than "change remote". Spread over it rather than returning the
    // fresh row alone, so this response keeps the extra fields the import
    // added (root_file_candidates, skipped) — but NOT `stderr`, which only
    // exists on importGit's failure object and is returned above.
    return { ...project, ...(await getProject(project.id)), ...(warning ? { warning } : {}) };
  });

  // One Overleaf project per call. The client loops sequentially over the
  // user's list: Overleaf rate-limits per client IP, and a server firing
  // thirty clones at once is exactly the shape their documentation warns
  // about. Sequential also makes partial failure legible — a row at a time.
  app.post('/api/import/overleaf', { config: IMPORT_LIMIT }, async (req, reply) => {
    const { overleaf_id, name, token } = req.body ?? {};
    if (typeof overleaf_id !== 'string' || !OVERLEAF_ID.test(overleaf_id)) {
      return reply.code(400).send({
        error: LINK_SHARE_ID.test(String(overleaf_id ?? ''))
          ? 'that is a link-sharing id — open the project in Overleaf and use the 24-character id from its address bar'
          : 'an Overleaf project id is 24 hexadecimal characters, taken from the project URL',
      });
    }
    // Serialize per (user, overleaf id): the idempotency SELECT below and the
    // project row importGit may go on to create are a check-then-act race, so
    // a doubled click would otherwise pass the SELECT twice before either
    // INSERT lands, cloning the same Overleaf project into two copies.
    return withOverleafLock(`${req.user.id}:${overleaf_id}`, async () => {
      // Idempotency BEFORE the URL gate, so a re-run costs no DNS lookup. Keyed
      // on imported_from, which only import routes write — git_remote is
      // member-writable, so a collaborator could point a project at someone's
      // Overleaf id and induce a green "already migrated" that silently omits
      // the real project. Scoped to projects this caller OWNS, so the lookup is
      // never an oracle for whether a stranger has migrated a given id.
      const provenance = `overleaf:${overleaf_id}`;
      const existing = await q.get(
        `SELECT p.* FROM projects p JOIN project_members m ON m.project_id = p.id
         WHERE m.user_id=? AND m.role=? AND p.imported_from=?`, req.user.id, 'owner', provenance);
      if (existing) {
        return { skipped: true, reason: 'already in TexFleet — not refreshed', project: existing };
      }
      // Charged AFTER the idempotency check, not before it: docs/overleaf.md
      // tells users to press Migrate again for a project that skipped, and a
      // pure re-press hitting `existing` above must not spend a slot — on a
      // 30-project account, two re-presses used to exhaust the whole 60/10min
      // budget on requests that clone nothing. Still charged before anything
      // actually expensive (token validation is cheap; the clone below is not).
      const budget = importQuota(req.user.id); // keyed on id, not who(req) — see /api/import/zip
      if (!budget.ok) {
        return reply.code(429).send({ error: 'import quota reached — try again shortly', retry_after: budget.retry_after });
      }
      if (typeof token !== 'string' || !token.trim()) {
        return reply.code(400).send({ error: 'an Overleaf git token is required (Overleaf → Account Settings → Git integration)' });
      }
      // A NUL byte (or any other C0/DEL control byte) in the token crashes
      // child_process.spawn with a TypeError whose message quotes the
      // offending env value VERBATIM — gitcreds.js feeds the token straight
      // into the TF_GIT_TOKEN env var for the clone. redactSecrets never sees
      // that string because it is thrown, not returned, so refuse it here,
      // before it can reach spawn through importGit.
      if (/[\x00-\x1f\x7f]/.test(token)) {
        return reply.code(400).send({ error: 'the Overleaf token contains control characters and cannot be used' });
      }
      let url;
      try { url = overleafGitUrl(overleaf_id); }
      catch (err) { return reply.code(400).send({ error: err.message }); }
      // defence in depth: the URL is built from a validated id and an
      // operator-set base, but every entry point gates its own remote
      const refusal = gitUrlRefusal(url) ?? await gitHostRefusal(url);
      if (refusal) return reply.code(400).send({ error: refusal });

      // Strip C0/DEL, and also bidi overrides/isolates and zero-width/format
      // characters (U+200B–U+200F, U+202E, U+2066–U+2069, U+FEFF): this name
      // is rendered in a list of thirty projects a user scans to find their
      // own, so an RTL override is a spoofing vector there, not just a
      // rendering nuisance. redactSecrets on the result covers a token pasted
      // into the adjacent Name field by mistake, so it doesn't persist in a
      // member-readable column.
      const clean = redactSecrets(
        String(name ?? '').replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202E\u2066-\u2069\uFEFF]/g, '').trim().slice(0, 200)
      ) || `Overleaf ${overleaf_id.slice(0, 8)}`;
      // username 'git' is what Overleaf's bridge requires; persistCredential is
      // false because an olp_ token is account-wide and 1-year, and storing it
      // on every migrated project multiplies one secret into N copies
      let project;
      try {
        project = await importGit(clean, url, who(req),
          { kind: 'token', username: 'git', secret: token.trim() }, { persistCredential: false });
      } catch (err) {
        // Belt-and-braces for the same hazard as the control-byte check above
        // (a throw here would otherwise reach Fastify's default handler,
        // which logs it and echoes err.message to the client unredacted).
        // fileErrorMessage: an fs error rethrown by the import names the path.
        return reply.code(400).send({ error: redactSecrets(fileErrorMessage(err)) });
      }
      if (project.error) {
        // project.error is importGit's COOKED one-liner (one of two fixed
        // strings, or git's stderr reduced to its last line) — none of those
        // shapes ever match overleafHint's patterns, so this always returned
        // null and the 429 backoff below never engaged. project.stderr is the
        // redacted RAW stderr importGit now threads through for exactly this.
        const hint = overleafHint(project.stderr ?? project.error);
        if (hint?.rateLimited) return reply.code(429).send({ error: hint.message, retry_after: 60 });
        return reply.code(400).send({ error: redactSecrets(project.error), hint: hint?.message ?? null });
      }
      await addMember(project.id, req.user.id, 'owner');
      // Written immediately after membership, before setGitRemote: a throw or
      // a process restart between here and setGitRemote must still leave
      // imported_from set, or the idempotency check above never fires and a
      // retry silently clones a second copy of the same Overleaf project.
      await q.run('UPDATE projects SET imported_from=? WHERE id=?', provenance, project.id);
      // importer.js's createProjectFromEntries already reset updated_at to
      // NULL (see there) — right for a zip or plain git import, wrong for an
      // Overleaf migration, which has a real source timestamp: the project's
      // creation moment on Overleaf, decoded from the id itself
      // (overleaf.js's decodeOverleafCreatedAt). Falls back to leaving it NULL (already the case) if the id
      // doesn't decode to a plausible date. cancelPendingTouch is defensive —
      // nothing between createProjectFromEntries returning and here writes a
      // file — but costs nothing and keeps this immune to that changing later.
      cancelPendingTouch(project.id);
      const decodedUpdatedAt = toSqlTimestamp(decodeOverleafCreatedAt(overleaf_id));
      if (decodedUpdatedAt) await q.run('UPDATE projects SET updated_at=? WHERE id=?', decodedUpdatedAt, project.id);

      // setGitRemote's own gate (gitHostRefusal) does a live DNS lookup that
      // can now run up to 120s after the route's own gate passed — a
      // transient resolver failure must not surface as a 200 that falsely
      // claims "the remote is recorded", especially since imported_from is
      // already set and every retry from here on hits the skip above.
      let warning = null;
      try {
        const rem = await setGitRemote(project, url, who(req));
        if (rem?.error) warning = 'imported, but the Overleaf remote could not be recorded: ' + rem.error;
      } catch (err) {
        warning = 'imported, but the Overleaf remote could not be recorded: ' + redactSecrets(err.message ?? String(err));
      }

      // The one promise CI cannot verify against real Overleaf, so verify it
      // structurally instead: a regression that silently starts persisting the
      // token would leak an account-wide credential onto every migrated project.
      const cred = await describeCredential(project.id);
      if (cred.credential) {
        await clearCredential(project.id, who(req));
        return reply.code(500).send({ error: 'internal: the Overleaf token was stored and has been cleared — please report this' });
      }
      const fresh = await getProject(project.id);
      return warning
        ? { ...project, ...fresh, warning }
        : {
          ...project,
          ...fresh,
          note: 'The Overleaf remote is recorded, but no credential is stored — pulling from Overleaf later will ask for a token again.',
        };
    });
  });

  app.get('/api/projects/:id/members', async (req) => projectMembers(req.params.id));

  app.post('/api/projects/:id/share', async (req, reply) => {
    if (!(await isOwner(req.params.id, req.user.id))) {
      return reply.code(403).send({ error: 'only an owner can share this project' });
    }
    // Distinguishing "no user with that email" from success is what the owner
    // needs to see, and it is also an account-existence oracle for any logged-in
    // user. The answer cannot be removed without making sharing guesswork, so
    // bound the rate instead: enumerating a list is a volume activity, inviting
    // collaborators is not.
    const budget = opQuota('share', `user:${req.user.id}`, 30);
    if (!budget.ok) {
      return reply.code(429).send({ error: 'too many share attempts — try again shortly', retry_after: budget.retry_after });
    }
    const target = await findUserByEmail(req.body?.email ?? '');
    if (!target) return reply.code(404).send({ error: 'no user with that email' });
    await addMember(req.params.id, target.id, 'editor');
    audit(who(req), req.params.id, 'share', target.email);
    return { ok: true, user: target };
  });

  // Access could be granted and never taken back: no route removed a member,
  // changed a role, or deleted a project — the only DELETE FROM project_members
  // in the server is importer.js's rollback for a failed import. Combined with
  // sessions that never expired, a collaborator added once was permanent, on a
  // project that could not be deleted. That is the natural response to several
  // other findings (a member can repoint the git remote, spend the compile
  // budget, and force-add accounts through /share), so it has to exist.
  // What losing access to a project actually has to cover. Removing the member
  // is one row; the credentials and slots they leave behind are the rest, and a
  // measurement showed the gap plainly: a removed member's own REST access
  // became 403 immediately while the agent token they had minted kept reading
  // the manuscript and writing new files over MCP, indefinitely.
  //
  // Deletion, not suspension, here — the person is gone from this project, and
  // unlike deactivation there is nothing to re-enable. Deactivation suspends
  // instead, for the reversibility reason mcp.js's authenticate() gives.
  async function revokeForDepartingMember(projectId, userId, byPrincipal, reason) {
    const theirs = await q.all('SELECT id, name FROM tokens WHERE project_id=? AND created_by=?', projectId, userId);
    for (const t of theirs) {
      await q.run('DELETE FROM tokens WHERE id=?', t.id);
      audit(byPrincipal, projectId, 'revoke_token', `${t.name} (${reason})`);
      // The credential and the slot are two different things: a revoked token's
      // open proposal stays open and its name becomes free again.
      const closed = await closeOpenProposals(projectId, `token:${t.id}`, `agent:${t.name}`, reason);
      for (const id of closed) audit(byPrincipal, projectId, 'close_proposal', `${id} (${reason})`);
    }
    // Everything still standing on this project that the removal did NOT touch.
    // created_by records the MINTER, not the holder — the ordinary setup is an
    // owner minting a token and handing it over — so a token minted by someone
    // else is the identical hole, and the honest answer is to name them all
    // rather than to imply the project is now clean.
    const remaining = await q.all(
      `SELECT t.id, t.name, t.last_used_at, u.name AS minted_by
         FROM tokens t LEFT JOIN users u ON u.id = t.created_by WHERE t.project_id=?`, projectId);
    const proj = await getProject(projectId);
    const cred = await describeCredential(projectId);
    return {
      tokens_revoked: theirs.map((t) => t.name),
      // The git credential is per-PROJECT, not per-member, and any member may
      // store one or repoint the remote; removal changes neither. Reported, not
      // silently cleared, because clearing someone else's credential would
      // break every remaining member's push.
      still_authorized: {
        tokens: remaining.map((t) => ({ id: t.id, name: t.name, minted_by: t.minted_by ?? null, last_used_at: t.last_used_at })),
        git_remote: proj?.git_remote ?? null,
        git_credential: cred ?? null,
      },
    };
  }

  app.delete('/api/projects/:id/members/:uid', async (req, reply) => {
    if (!(await isOwner(req.params.id, req.user.id))) {
      return reply.code(403).send({ error: 'only an owner can remove a member' });
    }
    if (!(await isMember(req.params.id, req.params.uid))) {
      return reply.code(404).send({ error: 'not a member of this project' });
    }
    // Never strand a project with no owner: it could then never be shared,
    // have a member removed, or be deleted by anyone, ever. Counted EXCLUDING
    // the target, because countOwners filters on disabled=0 and so never
    // counted a deactivated owner — removing one was refused as "the only
    // owner" by the enabled owner doing the removing.
    if (await isOwner(req.params.id, req.params.uid) && (await countOwners(req.params.id, req.params.uid)) < 1) {
      return reply.code(400).send({ error: 'this is the only owner — make someone else an owner first' });
    }
    await removeMember(req.params.id, req.params.uid);
    audit(who(req), req.params.id, 'remove_member', req.params.uid);
    const revoked = await revokeForDepartingMember(req.params.id, req.params.uid, who(req), 'member removed');
    return { ok: true, ...revoked };
  });

  // Changing a member's role — which in practice means transferring ownership,
  // because until now there was no way to have a second owner at all: `share`
  // hardcodes 'editor' and addMember is DO NOTHING on conflict. A project's
  // creator was therefore its owner permanently, and a project whose owner left
  // could never again be shared, have a member removed, or be deleted.
  app.patch('/api/projects/:id/members/:uid', async (req, reply) => {
    if (!(await isOwner(req.params.id, req.user.id))) {
      return reply.code(403).send({ error: 'only an owner can change a member\'s role' });
    }
    const role = String(req.body?.role ?? '');
    if (!['owner', 'editor'].includes(role)) {
      return reply.code(400).send({ error: "role must be 'owner' or 'editor'" });
    }
    if (!(await isMember(req.params.id, req.params.uid))) {
      return reply.code(404).send({ error: 'not a member of this project' });
    }
    // Same invariant as removeMember, and countOwners counts only owners who can
    // actually log in — so this cannot leave the project to a deactivated owner.
    // Excluding the target for the reason removeMember gives above.
    if (role === 'editor' && await isOwner(req.params.id, req.params.uid) && (await countOwners(req.params.id, req.params.uid)) < 1) {
      return reply.code(400).send({ error: 'this is the only owner — make someone else an owner first' });
    }
    await setMemberRole(req.params.id, req.params.uid, role);
    audit(who(req), req.params.id, 'set_member_role', `${req.params.uid} -> ${role}`);
    return { ok: true, role };
  });

  app.delete('/api/projects/:id', async (req, reply) => {
    if (!(await isOwner(req.params.id, req.user.id))) {
      return reply.code(403).send({ error: 'only an owner can delete this project' });
    }
    const id = req.params.id;
    // Children first: every table that references projects(id), or the row
    // delete fails the foreign key on the postgres side.
    for (const sql of [
      'DELETE FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE project_id=?)',
      'DELETE FROM comment_threads WHERE project_id=?',
      'DELETE FROM proposals WHERE project_id=?',
      'DELETE FROM snapshot_binaries WHERE project_id=?',
      'DELETE FROM snapshots WHERE project_id=?',
      'DELETE FROM compiles WHERE project_id=?',
      'DELETE FROM tokens WHERE project_id=?',
      'DELETE FROM git_credentials WHERE project_id=?',
      'DELETE FROM project_members WHERE project_id=?',
      'DELETE FROM projects WHERE id=?',
    ]) await q.run(sql, id);
    // Drop the open Y.Docs before the files, or a debounced flush recreates them.
    dropProjectDocs(id);
    rmSync(projectDir(id), { recursive: true, force: true });
    // The audit row deliberately outlives the project: project_id has no foreign
    // key, and "who deleted what" is exactly what an audit log is for.
    audit(who(req), id, 'delete_project', '');
    return { ok: true };
  });

  app.get('/api/projects/:id', async (req, reply) => {
    const p = await getProject(req.params.id);
    return p ?? reply.code(404).send({ error: 'not found' });
  });

  app.patch('/api/projects/:id', async (req, reply) => {
    const p = await getProject(req.params.id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    if ('name' in (req.body ?? {})) {
      // Any member may rename, like every other field of this route. Delete is
      // owner-only because it cannot be undone; a rename is reversible, lands
      // in the audit log with both spellings, and a collaborator who can
      // already repoint git_remote is not held back by the label on the tab.
      // The rule itself is projectName(), shared with POST /api/projects.
      const named = projectName(req.body.name);
      if (named.error) return reply.code(400).send({ error: named.error });
      const name = named.name;
      if (name !== p.name) {
        await q.run('UPDATE projects SET name=? WHERE id=?', name, p.id);
        // Both spellings: "renamed" with only the new name leaves an audit log
        // in which a project's history cannot be followed across the rename.
        audit(who(req), p.id, 'rename_project', `${p.name} -> ${name}`);
      }
    }
    if ('proposals_default' in (req.body ?? {})) {
      await q.run('UPDATE projects SET proposals_default=? WHERE id=?', req.body.proposals_default ? 1 : 0, p.id);
      audit(who(req), p.id, 'set_proposals_default', String(!!req.body.proposals_default));
    }
    if (req.body?.root_file) {
      // Three separate hazards. The compiler chdirs into this path's directory,
      // so a traversing root_file would run the build outside the project
      // entirely, and absolute paths are rejected rather than silently made
      // relative. latexmk reads any argv element starting with '-' as an
      // option, so a root_file of `-pdflatex=<shell command> #.tex` is code
      // execution. And the extension decides which TOOLCHAIN runs: .tex goes
      // straight to latexmk, .md goes through pandoc first, .typ goes to typst
      // and never touches TeX at all (docformat.js).
      // safePath refuses traversal, reserved components and option-like names
      // alike; the explicit tests below keep the refusal true even if that
      // predicate ever narrows.
      const rf = String(req.body.root_file);
      // safePath first, and its own message wins. It refuses several distinct
      // things — traversal, a reserved component (`.git`, `.latexmkrc`,
      // `.texfleet`), a symlinked parent, a leading '-' — and says which. The
      // generic sentence below covers only the extension and the leading '-',
      // so answering `.texfleet/gen.tex` with "…and no part of it may start
      // with '-'" named a rule the path does not break and left the real one
      // (that directory is reserved for the build) unsaid.
      let refusal = null;
      try { safePath(p.id, rf); } catch (err) { refusal = fileErrorMessage(err); }
      // The character rule next, with its own sentence: a backtick in a root's
      // name is shell injection on the next compile (docformat.js), and the
      // generic sentence below would blame an extension the name does not have.
      if (!refusal) refusal = rootNameRefusal(rf);
      // isSelectableRoot still has to run: it is the authority on the EXTENSION
      // and on absolute paths, neither of which safePath judges (it strips a
      // leading '/' rather than refusing it).
      if (!refusal && !isSelectableRoot(rf)) {
        // .rmd/.qmd are the one refusal worth explaining: they look like they
        // should work, they are editable here, and the reason they are not
        // compilable is a deliberate product decision rather than an oversight.
        const knit = /\.(rmd|qmd)$/i.test(rf)
          ? ' R Markdown and Quarto roots need knitr, and TexFleet never runs project code — knit to .md first.'
          : '';
        // ".tex or .md path" is one contiguous fragment on purpose:
        // e2e-regressions #M12 pins it (`/\.tex or \.md path/`) as the proof
        // that a wrong EXTENSION still gets the extension refusal rather than
        // safePath's. Typst is named in an aside so the sentence can grow a
        // fourth format without that pin having to move.
        refusal = `root_file must be a project-relative .tex or .md path — or .typ, for a Typst project — and no part of it may start with "-".${knit}`;
      }
      if (refusal) return reply.code(400).send({ error: refusal });
      // Stored by its CANONICAL path, as rename and import already store it.
      // './main.tex' and 'ms//paper.tex' pass every check above, and the row
      // was written as sent — after which buildDir() said './.texfleet' while
      // the compile's stale-directory walk said '.texfleet', so the live build
      // directory was deleted as stale on every compile (cold LaTeX builds,
      // and a Typst root that never compiled again; #ORB4). Every consumer of
      // root_file derives paths from it by string, so one spelling per file is
      // the invariant, and this was the one writer that broke it.
      const root = canonicalPath(p.id, rf);
      // A human choosing the root, here, is the thing that resolves an
      // import-time guess — clear root_file_candidates so the UI stops
      // nagging about a root the user just confirmed or corrected themselves.
      await q.run('UPDATE projects SET root_file=?, root_file_candidates=NULL WHERE id=?', root, p.id);
      // docFormat, not a two-way test: the label records which TOOLCHAIN this
      // row now selects, and a boolean spelling called a .typ root 'latex' —
      // an audit trail that says the opposite of what the next compile will do.
      audit(who(req), p.id, 'set_root_file', `${root} (${docFormat({ root_file: root })})`);
    }
    if ('git_branch' in (req.body ?? {})) {
      const r = await setGitBranch(p, req.body.git_branch, who(req));
      if (r.error) return reply.code(400).send(r);
    }
    if ('git_remote' in (req.body ?? {})) {
      const r = await setGitRemote(p, req.body.git_remote, who(req));
      if (r.error) return reply.code(400).send({ error: r.error });
      if (r.credential_cleared) {
        return { ...(await getProject(p.id)), credential_cleared: true, note: r.note };
      }
    }
    return getProject(p.id);
  });

  // ---- git bridge ----
  // `force` is what turns the overwrite refusal into a decision. It is a request
  // BODY field, not a scope or a role: any member can push (there is no
  // owner-only gate on this route), so the guard is informed consent, not
  // authority. Agents never reach it — neither MCP nor the assistant exposes it.
  app.post('/api/projects/:id/git/push', async (req) =>
    gitPush(req.params.id, who(req), req.body?.message, { force: !!req.body?.force }));

  app.post('/api/projects/:id/git/pull', async (req) => gitPull(req.params.id, who(req)));

  // `?fetch=1` asks the remote whether it has moved. That costs a credentialed
  // network round trip and holds the bridge lock against push and pull, so it is
  // opt-in: the panel reads the cheap form on open and fetches only when asked.
  app.get('/api/projects/:id/git/status', async (req) =>
    gitStatus(req.params.id, { fetch: req.query?.fetch === '1' || req.query?.fetch === 'true' }));

  // ---- per-project git credential (the secret is write-only) ----
  app.get('/api/projects/:id/git/credential', async (req) => describeCredential(req.params.id));
  app.put('/api/projects/:id/git/credential', async (req, reply) => {
    const { kind, username, secret } = req.body ?? {};
    // Bind it to the remote this project currently points at, so repointing
    // elsewhere later clears it (gitremote.js). NULL remote => NULL origin,
    // which that comparison treats as unplaceable and clears on the first move.
    const proj = await getProject(req.params.id);
    const res = await setCredential(req.params.id, who(req), { kind, username, secret }, proj?.git_remote ?? null);
    return res.error ? reply.code(400).send(res) : res;
  });
  app.delete('/api/projects/:id/git/credential', async (req) => clearCredential(req.params.id, who(req)));

  // ---- files ----
  app.get('/api/projects/:id/files', (req) => listFiles(req.params.id));

  app.get('/api/projects/:id/file', (req, reply) => {
    const { path } = req.query;
    try {
      if (isTextPath(path)) {
        // Annotated rather than refused, because this is the surface the
        // browser reads such a file through: the sync socket refuses its room
        // (4415), so without a readable answer here a latin-1 .bib cannot be
        // looked at anywhere in the app, and the user is being asked to replace
        // a file they cannot see. `content` is the UTF-8 decoding, U+FFFD and
        // all — legible, but not the file's bytes — so it is labelled as such
        // and must never be written back. The agent surfaces (MCP and the
        // assistant's read_file) refuse instead: there the caller is a
        // read-modify-write loop that would bake the replacement characters in.
        const { text, lossy } = getTextContentChecked(req.params.id, path);
        return lossy
          ? { path, text: true, content: text, lossy: true, note: NOT_UTF8 }
          : { path, text: true, content: text };
      }
      // read FIRST, then set the type: setting octet-stream up front meant the
      // 404 below tried to serialize a JSON object as a binary body, and a
      // missing asset answered 500 instead of 404
      const buf = readFileContent(req.params.id, path);
      reply.type('application/octet-stream');
      return buf;
    } catch {
      return reply.code(404).send({ error: 'not found' });
    }
  });

  // bodyLimit, because Fastify's default is 1 MiB and this route is now how the
  // FILES rail uploads a figure: a 900 KB PDF became FST_ERR_CTP_BODY_TOO_LARGE
  // before the handler ever ran. Sized from MAX_FILE (the importer's per-file
  // cap, so a zip and an upload agree on what this instance will hold) plus the
  // 4/3 base64 inflation and room for the JSON envelope around it. The handler
  // still checks the DECODED length, so the refusal a user actually meets names
  // the file size rather than a transport error code.
  const FILE_BODY_LIMIT = Math.ceil(MAX_FILE * 4 / 3) + 64 * 1024;
  app.put('/api/projects/:id/file', { bodyLimit: FILE_BODY_LIMIT }, (req, reply) => {
    const { path, content } = req.body ?? {};
    if (typeof path !== 'string' || !path) return reply.code(400).send({ error: 'path required' });
    // `content` is type-checked for the same reason `path` is, and it was not.
    // The text branch handed the raw value straight to setTextContent, whose
    // transaction deletes the whole document and then inserts it — and
    // Y.Text.insert accepts a non-string without complaint while inserting
    // nothing (measured on yjs 13.6.32: 123, true, ['a'] and {a:1} each leave
    // the doc EMPTY after the delete; null and undefined throw). So
    // {content: 0} answered 200, wrote a `write_file` audit row and emptied the
    // file — and a PUT takes no pre-write snapshot, so the only way back was
    // whatever the last pre-compile snapshot held. The base64 branch's
    // String(content ?? '') is the same class of bug with a different ending.
    // An EMPTY string stays legal: an empty file is a supported case here.
    if (typeof content !== 'string') return reply.code(400).send({ error: 'content must be a string' });
    // `encoding: 'base64'` applies to BOTH branches. Before it, base64 was the
    // undeclared convention for a binary path and text arrived as text, so an
    // uploader had to know which paths store.js calls text — reimplementing
    // isTextPath in the browser, where it would drift from the one predicate
    // that decides it. Declaring the encoding instead lets a client send every
    // file the same way and leaves that decision here, with the predicate.
    const b64 = req.body?.encoding === 'base64';
    // GROW-ONLY. A cap checked on every write would refuse the edit that SHRINKS
    // an over-budget project, leaving it uneditable with no way out from inside
    // the app — the same shape as the `-brick.tex` snapshot bug this codebase
    // already carries scars from. So a write that reduces (or does not increase)
    // the total is always allowed, however far over the line the project is.
    //
    // Only the two surfaces that accept NEW content from a caller are metered.
    // A restore, a git pull and a proposal apply re-instate content that was
    // already accounted for, and refusing those would make a project unrecoverable.
    // store.js's projectOverBudget, not a local copy: this rule used to live
    // here and only here, which is how the agent surface came to be documented
    // as enforcing it while enforcing nothing.
    const overBudget = (incoming) => projectOverBudget(req.params.id, path, incoming, PROJECT_MAX_BYTES);
    // safePath (inside setTextContent/writeFileContent) is the authority on
    // what may be addressed — traversal, reserved components (`.git`,
    // `.latexmkrc`/`latexmkrc`, `.texfleet`), symlinked parents. Answer 400
    // with its reason rather than letting the throw surface as an opaque 500.
    try {
      if (isTextPath(path)) {
        const text = b64 ? Buffer.from(String(content ?? ''), 'base64').toString('utf8') : content;
        const size = Buffer.byteLength(String(text ?? ''));
        if (size > MAX_FILE) return reply.code(413).send({ error: `larger than ${MAX_FILE} bytes` });
        const refusal = overBudget(size);
        if (refusal) return reply.code(413).send({ error: refusal });
        setTextContent(req.params.id, path, text, who(req));
      } else {
        const buf = Buffer.from(String(content ?? ''), 'base64');
        if (buf.length > MAX_FILE) return reply.code(413).send({ error: `larger than ${MAX_FILE} bytes` });
        const refusal = overBudget(buf.length);
        if (refusal) return reply.code(413).send({ error: refusal });
        writeFileContent(req.params.id, path, buf);
        audit(who(req), req.params.id, 'write_file', path); // setTextContent audits the text branch itself
      }
    } catch (err) {
      // safePath's refusal verbatim; node's fs error in words, without the
      // absolute path it carries (store.js, fileErrorMessage).
      return reply.code(400).send({ error: fileErrorMessage(err) });
    }
    return { ok: true };
  });

  app.delete('/api/projects/:id/file', async (req, reply) => {
    const path = req.query.path;
    if (typeof path !== 'string' || !path) return reply.code(400).send({ error: 'path required' });
    // validate before the snapshot, so a refused path costs nothing
    try { safePath(req.params.id, path); }
    catch (err) { return reply.code(400).send({ error: fileErrorMessage(err) }); }
    // Both of these must precede the snapshot, or a refused delete costs the
    // project a full-project snapshot it did not ask for. A directory is a 400
    // rather than a recursive delete: there is no folder primitive anywhere in
    // this API, and inventing one here would delete a tree behind a route whose
    // audit row records a single path.
    const kind = pathKind(req.params.id, path);
    if (kind === 'dir') return reply.code(400).send({ error: 'not a file: a directory cannot be deleted' });
    if (kind === null) return reply.code(404).send({ error: 'not found' });
    await takeSnapshot(req.params.id, who(req), 'pre-delete'); // deletes stay revertible
    deleteFile(req.params.id, path);
    dropDoc(req.params.id, path); // else the cached Y.Doc flushes the file straight back
    audit(who(req), req.params.id, 'delete_file', path);
    return { ok: true };
  });

  // Rename or move one file. All of it — checks, pre-rename snapshot, the move,
  // doc eviction, comment threads and root_file following, the audit row — is
  // rename.js, shared with MCP's rename_file so the two cannot drift.
  app.post('/api/projects/:id/file/rename', async (req, reply) => {
    const res = await renameProjectFile(req.params.id, req.body?.from, req.body?.to, who(req));
    if (res.error) return reply.code(res.status).send({ error: res.error });
    return res;
  });

  // ---- compile ----
  app.post('/api/projects/:id/compile', async (req, reply) => {
    const p = await getProject(req.params.id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    // the pre-compile snapshot is taken inside compileProject, so every compile
    // path (REST, MCP tool, assistant) snapshots identically
    const res = await compileProject(p, who(req), { draft: !!req.body?.draft, identity: `user:${req.user.id}` });
    if (res.status === 'rate_limited') reply.code(429);
    return res;
  });

  app.get('/api/projects/:id/compile/latest', async (req) => (await lastCompile(req.params.id)) ?? { status: 'none' });
  // addressed by compile id, so the URL-based membership hook cannot see the
  // project: resolve it here. 404 on non-member too, so ids aren't probeable.
  app.get('/api/compiles/:cid', async (req, reply) => {
    const c = await getCompile(req.params.cid);
    if (!c || !(await isMember(c.project_id, req.user.id))) return reply.code(404).send({ error: 'not found' });
    return c;
  });

  // Streamed, never buffered. latest.pdf is whatever the build made, up to
  // TEXFLEET_COMPILE_FSIZE_MB, and reading it whole held a copy per request
  // in the process that serves every editor (#ORB3). The descriptor is opened
  // first and the length taken from IT, so the header and the bytes describe
  // the same file: a compile landing mid-download renames a new latest.pdf
  // into place (runCompile), which leaves this open inode as it was.
  app.get('/api/projects/:id/pdf', (req, reply) => {
    const p = latestPdfPath(req.params.id);
    if (!p) return reply.code(404).send({ error: 'no pdf yet' });
    let fd;
    try { fd = openSync(p, 'r'); } catch { return reply.code(404).send({ error: 'no pdf yet' }); }
    const { size } = fstatSync(fd);
    if (size === 0) { closeSync(fd); reply.type('application/pdf'); return Buffer.alloc(0); }
    reply.type('application/pdf').header('content-length', size);
    return reply.send(createReadStream(p, { fd, start: 0, end: size - 1 }));
  });

  app.get('/api/projects/:id/pdf/page/:n', async (req, reply) => {
    // Renders are cached on the PDF's mtime, but each DISTINCT page is a poppler
    // child, so a caller walking page numbers spawned without bound. Generous
    // enough that reading a long paper never notices.
    //
    // Charged per RENDER, not per request. It was charged on every request, and
    // the viewer asked for every page after every compile: a 100-page paper
    // spent the whole budget in six compiles and then showed nothing but broken
    // images for up to ten minutes. A page already rastered for this PDF is a
    // file read, which is not what this budget exists to bound.
    //
    // All of that — and refusing a page number that is not one, or that lies
    // past the end — is renderPdfPage, shared with MCP and the assistant. The
    // digits-only test is this route's own: Number() reads "1e3" and " 2 " too.
    const n = /^[0-9]{1,9}$/.test(req.params.n) ? Number(req.params.n) : NaN;
    const res = await renderPdfPage(req.params.id, n, `user:${req.user.id}`);
    if (res.error) {
      return reply.code(res.status).send({ error: res.error,
        ...(res.retry_after ? { retry_after: res.retry_after } : {}), ...(res.pages ? { pages: res.pages } : {}) });
    }
    reply.type('image/png');
    return readFileSync(res.path);
  });

  // ---- pdf info + synctex ----
  app.get('/api/projects/:id/pdf/info', async (req, reply) => {
    const budget = opQuota('pdfinfo', `user:${req.user.id}`, 600);
    if (!budget.ok) {
      return reply.code(429).send({ error: 'pdf-info quota reached — try again shortly', retry_after: budget.retry_after });
    }
    if (!latestPdfPath(req.params.id)) return reply.code(404).send({ error: 'no pdf yet' });
    // pdfPageCount, the one pdfinfo: inside the sandbox, because poppler is
    // parsing bytes a member controls, and cached on the PDF's mtime. This
    // route ran its own pdfinfo on the HOST, with no namespace and a fresh
    // child per request, beside a sandboxed twin whose comment said why it
    // must not (#ORB3). A PDF poppler cannot read still answers 1 page, as
    // it always did.
    const pages = (await pdfPageCount(req.params.id)) ?? 1;
    const compile = await lastCompile(req.params.id);
    return { pages, compileId: compile?.id ?? null };
  });

  // The generated .tex a Markdown root is compiled from, read-only. Markdown
  // is the only format that HAS one — LaTeX and Typst both compile the file
  // the author is looking at — which is what hasGeneratedSource says and what
  // resolveBuildSource gates on.
  //
  // This exists because compile errors and SyncTeX both name that file: it is
  // the coordinate system the build actually has, and there is no honest
  // mapping back to Markdown line numbers (pandoc emits no source map, the
  // offset is not constant, and matching text back into the .md was measured
  // producing confidently WRONG lines). Serving it means an error is a place
  // the author can go to, rather than a dead end.
  //
  // Read from DISK, never through getTextContent: that would return a cached
  // Y.Doc's text in preference to the bytes latexmk actually compiled. There is
  // no Y.Doc here anyway — .texfleet is reserved — and depending on that
  // absence rather than stating it would be the fragile version.
  //
  // The mechanics (the format gate, path resolution, the lstat guard, the read,
  // the lastCompile-based "never compiled" vs "compile failed" distinction)
  // live once in assistant/tools.js's resolveBuildSource, shared with the
  // read_build_source agent tool. This route only phrases the browser-facing
  // wording for each outcome and adds the `format` field the UI reads.
  app.get('/api/projects/:id/build/source', async (req, reply) => {
    const p = await getProject(req.params.id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    const res = await resolveBuildSource(p);
    if (res.ok) return { path: res.path, text: res.text, format: 'latex' };
    if (res.code === 'too-large') {
      return reply.code(413).send({ error: `the generated source is ${res.bytes} bytes, too large to show (the ceiling is ${res.limit}) — that is twice the upload limit, and a generated source that size usually means something in the document wrote into the build directory` });
    }
    const message = {
      // A LaTeX and a Typst root reach this the same way and for the same
      // reason — the root file IS the source — so they get the same sentence.
      'no-generated-source': 'this project has no generated source — its root file is compiled directly',
      'compile-failed': 'no generated source — the last compile failed before producing it; check the compile log for why, fix the Markdown, and compile again',
      'no-compile': 'no generated source yet — compile first',
    }[res.code] ?? 'no generated source yet — compile first';
    return reply.code(404).send({ error: message });
  });

  // Typst emits no SyncTeX and has no equivalent (upstream has none planned),
  // so BOTH directions of the mapping are unanswerable for it — unanswerable,
  // not merely empty. Said once, in the shape both routes already use for a
  // miss (404 + {error}), so the UI's existing miss handling covers it: the
  // alternative was synctex.js reading a .synctex.gz that typst never wrote,
  // or — worse, after a root was repointed from .tex to .typ — a STALE one
  // left by the previous toolchain, which answers with confident coordinates
  // into a PDF that no longer exists.
  const NO_SOURCE_MAP = 'this project has no SyncTeX data — Typst emits no source map, so the PDF and the source cannot be mapped to each other';

  // PDF click (page + point coords, origin top-left) -> source location
  // ONE bucket across both directions, keyed on the user: the UI fires these on
  // every text selection and every click in the PDF, which makes them the
  // highest-frequency child processes in the product. Sized like pdfinfo's.
  const synctexBudget = (req, reply) => {
    const budget = opQuota('synctex', `user:${req.user.id}`, SYNCTEX_QUOTA);
    if (budget.ok) return true;
    reply.code(429).send({ error: 'synctex quota reached — try again shortly', retry_after: budget.retry_after });
    return false;
  };

  app.get('/api/projects/:id/synctex/edit', async (req, reply) => {
    if (!synctexBudget(req, reply)) return;
    const p = await getProject(req.params.id);
    if (!hasSourceMap(p)) return reply.code(404).send({ error: NO_SOURCE_MAP });
    const { page, x, y } = req.query;
    const loc = await synctexEdit(p, Number(page), Number(x), Number(y));
    return loc ?? reply.code(404).send({ error: 'no synctex mapping here' });
  });

  // source location -> PDF page + point coords
  app.get('/api/projects/:id/synctex/view', async (req, reply) => {
    if (!synctexBudget(req, reply)) return;
    const p = await getProject(req.params.id);
    if (!hasSourceMap(p)) return reply.code(404).send({ error: NO_SOURCE_MAP });
    const { file, line } = req.query;
    const loc = await synctexView(p, file, Number(line));
    return loc ?? reply.code(404).send({ error: 'no synctex mapping for that line' });
  });

  // ---- history ----
  app.get('/api/projects/:id/snapshots', async (req) => listSnapshots(req.params.id));
  app.post('/api/projects/:id/snapshots', async (req, reply) => {
    // One small POST writes the full text of every file in the project into the
    // database, and nothing prunes snapshots. Metered on the user id, not the
    // display name (see compiler.js), so it cannot be shared or multiplied.
    const budget = opQuota('snapshot', `user:${req.user.id}`, 60);
    if (!budget.ok) {
      return reply.code(429).send({ error: 'snapshot quota reached — try again shortly', retry_after: budget.retry_after });
    }
    // Typed before it reaches SQL: an object label used to surface as a 500
    // naming the database driver ("cannot be bound to SQLite parameter 3").
    const label = req.body?.label ?? null;
    if (label !== null && typeof label !== 'string') {
      return reply.code(400).send({ error: 'label must be a string' });
    }
    return takeSnapshot(req.params.id, who(req), label);
  });
  // Snapshot ids are typed before they reach SQL, for the label's reason above.
  // A missing `from` or a missing `snapshot` bound `undefined` and a repeated
  // query key or a JSON array bound an array, and the driver threw on both: a
  // client error answered 500 with an error-level log line per call. An object
  // was worse than a throw — node:sqlite reads `{}` as a bag of NAMED
  // parameters, so the request chose how the statement was bound.
  const snapshotId = (v) => typeof v === 'string' && v !== '';
  app.get('/api/projects/:id/diff', async (req, reply) => {
    const { from, to = 'current' } = req.query;
    if (!snapshotId(from)) return reply.code(400).send({ error: 'from must be a snapshot id' });
    if (!snapshotId(to)) return reply.code(400).send({ error: 'to must be a snapshot id or "current"' });
    const d = await diffSnapshots(req.params.id, from, to);
    return d === null ? { error: 'snapshot not found' } : { diff: d };
  });
  app.post('/api/projects/:id/restore', async (req, reply) => {
    if (!snapshotId(req.body?.snapshot)) return reply.code(400).send({ error: 'snapshot must be a snapshot id' });
    const res = await restoreSnapshot(req.params.id, req.body.snapshot, who(req), setTextContent);
    if (!res) return reply.code(404).send({ ok: false, error: 'snapshot not found' });
    // res carries `skipped` when a path could not be written back — surfaced, not
    // swallowed, so "reverted" never means "wrote nothing and said ok"
    audit(who(req), req.params.id, 'restore_snapshot',
      `${req.body.snapshot}: ${res.restored} restored${res.skipped ? `, ${res.skipped.length} skipped` : ''}`);
    return res;
  });

  // ---- proposals ----
  // `status` is bound into SQL, so it is typed first, for the snapshot ids'
  // reason above: `?status=a&status=b` handed the driver an array and answered
  // 500. An empty string still means "no filter". #ORE4.
  app.get('/api/projects/:id/proposals', async (req, reply) => {
    const { status } = req.query;
    if (status !== undefined && typeof status !== 'string') return reply.code(400).send({ error: 'status must be a single value' });
    return listProposals(req.params.id, status || null);
  });

  app.get('/api/projects/:id/proposals/:pid', async (req, reply) =>
    (await proposalDetail(req.params.id, req.params.pid)) ?? reply.code(404).send({ error: 'not found' }));

  app.post('/api/projects/:id/proposals/:pid/comment', async (req, reply) => {
    const { hunk_id, body } = req.body ?? {};
    const detail = await proposalDetail(req.params.id, req.params.pid);
    if (!detail) return reply.code(404).send({ error: 'proposal not found' });
    const hunk = detail.files.flatMap((f) => f.hunks).find((h) => h.id === hunk_id);
    if (!hunk || !body) return reply.code(400).send({ error: 'valid hunk_id and body required' });
    const file = hunk_id.slice(0, hunk_id.lastIndexOf('#'));
    const res = await commentOnHunk(req.params.id, who(req), req.params.pid, hunk_id, body,
      { file, line: hunk.oldStart, quote: `hunk @ L${hunk.oldStart}`, meter: commentBudget(req) });
    return res.error ? sendRefusal(reply, res) : res;
  });

  // A person's own change-set. The same primitive an agent uses, with the author
  // key in the `user:` namespace beside `token:<id>`, `assistant` and
  // `git:origin`. It must be the ACCOUNT ID: two accounts can share a display
  // name, which is the hole author_key was added to close, and reusing the name
  // here would reopen it.
  //
  // Member-level, like every other write on this project — the existing
  // /api/projects/:id preHandler already does membership, so there is no extra
  // check here. The slot rule is unchanged — one open change-set per person —
  // so a second call extends the first rather than opening another.
  app.put('/api/projects/:id/suggestion', async (req, reply) => {
    const { path, content, title } = req.body ?? {};
    if (typeof path !== 'string' || !path) return reply.code(400).send({ error: 'path required' });
    if (typeof content !== 'string') return reply.code(400).send({ error: 'content must be a string' });
    // Suggest mode saves on a debounce, so this is a repeating write rather than
    // a one-off — keyed on the user id, not who(req), for the same reason every
    // other opQuota call site here is (a display name is not a stable bucket).
    const budget = opQuota('suggest', `user:${req.user.id}`, SUGGEST_QUOTA);
    if (!budget.ok) {
      return reply.code(429).send({ error: 'suggestion quota reached — try again shortly', retry_after: budget.retry_after });
    }
    // `title ?? null`, NOT a literal default: proposeEdit's UPDATE is
    // `title=COALESCE(?, title)` (proposals.js), so a non-null title always
    // overwrites. Suggest mode saves on a debounce, so an omitted title is the
    // ORDINARY case on every call after the first — defaulting it here would
    // silently reset the person's chosen title back to the literal on every
    // extend. Passing null through lets COALESCE keep what is already there,
    // exactly as mcp.js's write_file-routing call already does for the same
    // reason ("a non-null title would COALESCE over the title of the agent's
    // existing open proposal"). The FIRST open still gets a usable title with
    // no help from here: proposeEdit's INSERT defaults a null title to
    // `Proposal by ${author}` on its own.
    const res = await proposeEdit(req.params.id, who(req), path, content,
      title ?? null, `user:${req.user.id}`);
    if (res.error) return reply.code(400).send(res);
    // No audit() here: proposeEdit already audits unconditionally on every
    // success — open_proposal on the first call, propose_edit (carrying the
    // proposal id, this route's bare path does not) on every call including
    // that first one. An audit() here would double every row this route ever
    // writes, exactly the unbounded-growth shape this codebase treats as a bug
    // everywhere else audit_log appears. mcp.js's three propose_edit call
    // sites rely on the same internal auditing and add none of their own.
    return res;
  });

  app.post('/api/projects/:id/proposals/:pid/resolve', async (req, reply) => {
    const res = await resolveProposal(req.params.id, req.params.pid, req.body?.decisions ?? {}, who(req),
      req.body?.version ?? null);
    // 409 for a stale read: the client should re-fetch the proposal, which is a
    // different remedy from the 400s that mean the request itself was malformed.
    if (res.error) return reply.code(res.code === 'stale' ? 409 : 400).send(res);
    // A resolved git:origin proposal is the reviewer adjudicating an incoming
    // conflict — and a REJECTED hunk is as deliberate a decision as an accepted
    // one ("my version wins"). Either way the disagreement is settled and must
    // stop blocking the next push; without this, rejecting anything wedged the
    // project with `force` as its only exit.
    if (res.author === GIT_AUTHOR && Array.isArray(res.paths) && res.paths.length) {
      await noteConflictReviewed(req.params.id, res.paths);
    }
    return res;
  });

  // The incremental sibling of /resolve, and the route the inline tracked-change
  // card presses: one hunk decided, the change-set left open for the rest. Same
  // 409-on-stale contract, because the remedy is the same — re-read the diff.
  // The difference is that this one can leave the change-set OPEN, so
  // `remaining` travels back to the client (resolveProposal strips it, having
  // decided every hunk by construction).
  //
  // `alwaysClose` is deliberately NOT exposed: it is resolveProposal's private
  // answer to "I decided every hunk that existed, so close regardless", and a
  // client that could set it would close a change-set over hunks it never
  // looked at.
  //
  // No audit() of its own, for the reason PUT /suggestion above carries at
  // length: resolveHunks already writes a resolve_proposal row unconditionally,
  // naming the proposal, what applied, what conflicted and what is left — every
  // field a row here would carry and two it would not. The sibling /resolve
  // route relies on the same internal auditing and adds none either.
  app.post('/api/projects/:id/proposals/:pid/resolve-hunks', async (req, reply) => {
    // Metered the way POST /snapshots is, keyed on the user id for the same
    // reason (a display name is not a stable bucket), and for a version of the
    // same reason: accepting a hunk takes a pre-write snapshot, which writes
    // the full text of every file in the project into the database. The route
    // had no budget at all, and unlike its /resolve sibling it deliberately
    // leaves the change-set OPEN — so, before resolveHunks learned to do
    // nothing when nothing is decided, the identical request replayed for ever
    // and each replay evicted a retained snapshot. The two fixes are
    // complementary and both are wanted: that one makes a no-op call cost
    // nothing, this one bounds the calls that do cost something.
    const budget = opQuota('resolvehunks', `user:${req.user.id}`, RESOLVE_QUOTA);
    if (!budget.ok) {
      return reply.code(429).send({ error: 'review quota reached — try again shortly', retry_after: budget.retry_after });
    }
    const res = await resolveHunks(req.params.id, req.params.pid, req.body?.decisions ?? {}, who(req),
      req.body?.version ?? null);
    if (res.error) return reply.code(res.code === 'stale' ? 409 : 400).send(res);
    // Same retirement as /resolve, and for the same reason: a `git:origin`
    // proposal is the reviewer adjudicating an incoming conflict, and a path
    // settled here — accepted or rejected — must stop blocking the next push.
    // Deciding one hunk at a time cannot be the way a project gets wedged.
    if (res.author === GIT_AUTHOR && Array.isArray(res.paths) && res.paths.length) {
      await noteConflictReviewed(req.params.id, res.paths);
    }
    return res;
  });

  // ---- comments ----
  // One per-user budget for the three comment-writing routes, the REST twin of
  // the per-token one on MCP; comments.js charges it only after a comment has
  // passed its size, file and cap checks.
  const commentBudget = (req) => () => commentMeter(`user:${req.user.id}`);
  const sendRefusal = (reply, res) => reply.code(res.status ?? 400).send({ error: res.error,
    ...(res.retry_after ? { retry_after: res.retry_after } : {}) });

  app.get('/api/projects/:id/comments', async (req) =>
    listThreads(req.params.id, { file: req.query.file ?? null, status: req.query.status ?? null }));

  app.post('/api/projects/:id/comments', async (req, reply) => {
    const { file, line, body, end_line, excerpt } = req.body ?? {};
    if (!file || !line || !body) return reply.code(400).send({ error: 'file, line, body required' });
    // end_line/excerpt describe a selected RANGE; the anchor stays (line, quote)
    // so the thread still re-finds itself when the text moves — see comments.js
    const res = await createThread(req.params.id, who(req), file, Number(line), body, {
      endLine: end_line == null ? null : Number(end_line),
      excerpt: typeof excerpt === 'string' ? excerpt : null,
      meter: commentBudget(req),
    });
    return res.error ? sendRefusal(reply, res) : res;
  });

  app.post('/api/projects/:id/comments/:tid/reply', async (req, reply) => {
    const res = await replyThread(req.params.id, req.params.tid, who(req), req.body?.body ?? '', { meter: commentBudget(req) });
    return res.error ? sendRefusal(reply, res) : res;
  });

  app.post('/api/projects/:id/comments/:tid/resolve', async (req, reply) => {
    const res = await resolveThread(req.params.id, req.params.tid, who(req));
    return res.error ? reply.code(404).send(res) : res;
  });

  // ---- agent tokens ----
  app.get('/api/projects/:id/tokens', async (req) =>
    q.all(`SELECT t.id, t.name, t.scopes, t.created_at, t.last_used_at, t.expires_at,
                  u.name AS minted_by, u.disabled AS minter_disabled
             FROM tokens t LEFT JOIN users u ON u.id = t.created_by
            WHERE t.project_id=?`, req.params.id)
      // minted_by NULL is "we cannot say", not "nobody" — rows predating
      // tokens.created_by that the boot-time backfill could not attribute.
      .then((rows) => rows.map((t) => ({
        ...t, minted_by: t.minted_by ?? null, suspended: !!t.minter_disabled, expired: tokenExpired(t),
      }))));

  app.post('/api/projects/:id/tokens', async (req, reply) => {
    // `?? {}`: a body-less POST destructured undefined and answered 500 where
    // every sibling route answers 400.
    const { name, scopes = 'read,write,compile' } = req.body ?? {};
    // a typo used to mint a token with meaningless scopes; normalize + reject here
    const wanted = [...new Set(String(scopes).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
    if (!wanted.length || wanted.some((s) => !TOKEN_SCOPES.includes(s))) {
      return reply.code(400).send({ error: `scopes must be a non-empty comma-separated subset of: ${TOKEN_SCOPES.join(', ')}` });
    }
    const refusal = await tokenNameRefusal(req.params.id, name);
    if (refusal) return reply.code(400).send({ error: refusal });
    const clean = String(name).trim();
    const normalized = wanted.join(',');
    // The minter may ask for a different lifetime, including none — a build bot
    // that runs for a week and an agent wired into someone's editor for a year
    // are both legitimate, and an instance-wide number cannot be right for both.
    let expiresAt;
    try { expiresAt = expiryStamp(req.body?.days === undefined ? TOKEN_DAYS : req.body.days); }
    catch (err) { return reply.code(400).send({ error: err.message }); }
    const token = 'tfk_' + randomBytes(24).toString('base64url');
    await q.run('INSERT INTO tokens (id, token_hash, name, project_id, scopes, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      nanoid(8), hashToken(token), clean, req.params.id, normalized, req.user.id, expiresAt);
    audit(who(req), req.params.id, 'mint_token', `${clean} [${normalized}]${expiresAt ? ` until ${expiresAt}` : ' (no expiry)'}`);
    return { token, name: clean, scopes: normalized, expires_at: expiresAt }; // shown once
  });

  // Rotation: a NEW secret on the SAME row. This is what makes expiry humane —
  // the id is unchanged, so the `token:<id>` rate-limit buckets and the
  // `author_key` of any proposal this agent has open both survive, and the name
  // is never re-minted so tokenNameRefusal is never consulted. Any member may
  // rotate, for the same reason any member may mint.
  app.post('/api/tokens/:tid/rotate', async (req, reply) => {
    const t = await q.get('SELECT id, name, project_id, scopes, expires_at FROM tokens WHERE id=?', req.params.tid);
    if (!t || !(await isMember(t.project_id, req.user.id))) return reply.code(404).send({ error: 'not found' });
    let expiresAt;
    // Rotation preserves the row's expiry POLICY, not its stored timestamp —
    // those are different things and mint's formula (`days ?? TOKEN_DAYS`)
    // computes only the second one. A row with NO expiry (t.expires_at is
    // NULL: a legacy row predating the column, or one minted with days: 0)
    // must stay that way through a body-less rotate, or the one button the
    // docs tell you to press when a secret may have leaked would silently
    // convert a permanent credential into a 90-day one. Re-stamping from
    // TOKEN_DAYS is still right for a row that DOES expire — "keep the old
    // expires_at instead" was considered and rejected, because it would leave
    // a token 89 days into a 90-day life rotating into one that expires
    // tomorrow, defeating "rotate when a token is close to expiring", which
    // is the workflow this whole feature exists for. An explicit `days` in
    // the request — 0 included — always wins over both of those, exactly as
    // it does at mint.
    try {
      if (req.body?.days !== undefined) expiresAt = expiryStamp(req.body.days);
      else if (t.expires_at == null) expiresAt = null;
      else expiresAt = expiryStamp(TOKEN_DAYS);
    } catch (err) { return reply.code(400).send({ error: err.message }); }
    const token = 'tfk_' + randomBytes(24).toString('base64url');
    // last_used_at is cleared: it described the OLD secret, and leaving it would
    // make a freshly rotated token look like it had already been used.
    //
    // created_by moves to the rotator, because that column is not provenance —
    // it is who this credential ANSWERS TO. mcp.js's authenticate() suspends a
    // token whose minter is deactivated, and removing a member revokes the
    // tokens they minted. Leaving it on the original minter meant the AGENTS
    // panel offered "rotate" on a suspended row, an active member rotated it,
    // and the new secret was still 403'd against the deactivated minter; and
    // where A minted, B rotated and B now runs it, removing A deleted B's
    // working token and reported it as A's. The audit row below names the
    // rotator either way.
    await q.run('UPDATE tokens SET token_hash=?, expires_at=?, last_used_at=NULL, created_by=? WHERE id=?',
      hashToken(token), expiresAt, req.user.id, t.id);
    audit(who(req), t.project_id, 'rotate_token', `${t.name}${expiresAt ? ` until ${expiresAt}` : ' (no expiry)'}`);
    return { token, name: t.name, scopes: t.scopes, expires_at: expiresAt }; // shown once
  });

  // addressed by token id: same blind spot as /api/compiles/:cid, same fix
  app.delete('/api/tokens/:tid', async (req, reply) => {
    const t = await q.get('SELECT id, name, project_id FROM tokens WHERE id=?', req.params.tid);
    if (!t || !(await isMember(t.project_id, req.user.id))) return reply.code(404).send({ error: 'not found' });
    await q.run('DELETE FROM tokens WHERE id=?', t.id);
    audit(who(req), t.project_id, 'revoke_token', t.name);
    // The same pairing revokeForDepartingMember makes, and for the same reason:
    // the credential and the proposal slot are two different things, and a
    // revoked agent's open proposal would otherwise keep its name reserved
    // forever while the reviewer has no agent left to ask about it.
    const closed = await closeOpenProposals(t.project_id, `token:${t.id}`, `agent:${t.name}`, 'token revoked');
    for (const id of closed) audit(who(req), t.project_id, 'close_proposal', `${id} (token revoked)`);
    return { ok: true, proposals_closed: closed.length };
  });

  // ---- embedded assistant (SSE over POST) ----
  // The command list is static and user-scoped, so it needs no project id — but
  // it lives under /api so the auth preHandler still gates it.
  app.get('/api/commands', async () => listCommands());

  app.post('/api/projects/:id/assistant', async (req, reply) => {
    const p = await getProject(req.params.id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    // An assistant run drives a paid model for up to TEXFLEET_ASSISTANT_MAX_TURNS
    // turns and takes a snapshot each time, and had no limit of any kind — one
    // member could drain the operator's model budget and grow the database at
    // will. Metered on the user id for the same reason the compile quota is.
    const budget = opQuota('assistant', `user:${req.user.id}`, Number(process.env.TEXFLEET_ASSISTANT_QUOTA ?? 30));
    if (!budget.ok) {
      return reply.code(429).send({ error: 'assistant quota reached — try again shortly', retry_after: budget.retry_after });
    }
    const typed = req.body?.message ?? 'Fix my build.';
    // A leading /command is expanded server-side: the model runs the procedure,
    // never the shorthand. An unknown /name expands to null and goes through as
    // ordinary text.
    const cmd = matchCommand(typed);
    // The expansion is format-aware for the same reason loop.js's system prompt
    // is: half of what a command tells the model to do ("read the file the
    // error names", "ignore lines starting with %") is simply wrong for a
    // Markdown root, and wrong again for a Typst one, and the model cannot
    // discover that for itself. Plain text — the "Fix my build" button
    // included — reaches buildSystem() and is already covered; only a typed
    // /command went through unadjusted. docFormat's own string is passed
    // rather than a boolean: a boolean can only ever name two of three
    // formats, and the third silently becomes whichever one it means by false.
    const message = expandCommand(typed, { format: docFormat(p) }) ?? typed;
    // One run per user at a time. Measured: a run survives its client
    // disconnecting, so without this the 30-starts-per-10-minutes quota beside
    // it permits thirty CONCURRENT runs — the per-run ceilings below would then
    // bound the shape of one run and leave the aggregate where it was. It also
    // makes the panel's own busy flag authoritative (that flag is per browser
    // tab) and is what makes the run's bracketing audit rows unambiguous for a
    // single caller.
    if (liveRuns.has(req.user.id)) {
      return reply.code(409).send({ error: 'you already have an assistant run in progress on this instance — stop it or wait for it to finish' });
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let finished = false;
    const emit = (ev) => { if (!finished) res.write(`data: ${JSON.stringify(ev)}\n\n`); };

    const ac = new AbortController();
    // reply.raw, NOT req.raw. Measured on this repo's Fastify: the JSON body
    // parser has already drained the request before the handler runs, so
    // req.raw emits 'close' about 2 ms in — and a listener attached after the
    // handler's first `await` never fires at all. Either way it is useless as a
    // disconnect signal; ServerResponse's 'close' tracks the client, which is
    // what mcp.js already relies on for its own teardown. The `finished` guard
    // matters because this also fires immediately after res.end() on a normal
    // completion.
    res.on('close', () => { if (!finished) ac.abort('the client disconnected'); });
    // A client that gives up between reply.hijack() and here leaves a socket
    // that is already destroyed and will never emit 'close' again, so the
    // listener above would wait for an event that has been and gone.
    if (res.destroyed) ac.abort('the client disconnected');
    // The deadline is enforced HERE as well as inside the loop, because the loop
    // can only check between steps and one model call can outlast the whole
    // budget: the SDK's default is a 10-minute timeout that it then RETRIES.
    const deadline = setTimeout(() => ac.abort(`the ${Math.round(ASSISTANT_MAX_MS / 1000)}s time limit`), ASSISTANT_MAX_MS);
    // SSE is silent for the whole of a tool or a model call, and a git push is
    // several git calls at up to 60 s each with nothing emitted between them.
    // Now that a closed socket STOPS the run, a proxy read timeout would become
    // a run killer — the documented nginx example sets 180 s. A comment frame
    // keeps the stream from ever being idle that long.
    const beat = setInterval(() => { if (!finished) res.write(': ping\n\n'); }, 20_000);
    liveRuns.set(req.user.id, ac);

    // Announce the procedure before the run so the transcript records which one
    // ran — the expanded prompt is never shown, so this is the only trace.
    if (cmd) emit({ type: 'command', name: cmd.name });
    const sid = req.cookies?.tf_sess;
    try {
      await runAssistant({
        projectId: p.id, principal: 'agent:assistant',
        identity: `user:${req.user.id}`, userMessage: message, emit,
        signal: ac.signal,
        // The pair index.js already re-runs on the sync WebSocket every 60 s,
        // for the same reason. It is strictly more than "still enabled": it also
        // catches an expired session and a DESTROYED one, and a password change
        // or a reset redemption destroys every session of that user — whose
        // whole point is that someone else may have had the password. A run
        // holding git_push must not outlive that.
        authorize: async () => {
          const u = await userFromSession(sid);
          return !!u && await isMember(p.id, u.id);
        },
      });
    } catch (err) {
      // What reaches here is mostly the provider's own error ("401 … invalid
      // x-api-key", an overloaded model), which the person needs verbatim and
      // which fileErrorMessage passes through. But the run's pre-run snapshot
      // and its flush run outside the per-tool catch, and an fs error from them
      // named the data directory; fileErrorMessage answers that one in words.
      console.error(`[assistant] run failed on ${p.id}:`, err?.stack ?? err);
      emit({ type: 'error', message: fileErrorMessage(err) });
      emit({ type: 'done' });
    } finally {
      finished = true;
      clearTimeout(deadline);
      clearInterval(beat);
      liveRuns.delete(req.user.id);
    }
    res.end();
  });

  // Which build this is. Authenticated on purpose: `GET /healthz` deliberately
  // answers `{ok:true}` and nothing else because it is open, and a version
  // string on an open endpoint tells a scanner which advisories to try. Anyone
  // logged in may read it — they are already inside, and "which build am I
  // looking at" is the first question when something behaves unexpectedly.
  //
  // No `req.user` check of its own, unlike the session routes: those live under
  // `/api/auth/`, the one prefix the preHandler declares OPEN, so they have to
  // gate themselves. Everything else under `/api/` is already 401'd there, and
  // a second check here would be dead code — which is exactly what mutation
  // testing found when removing it changed nothing.
  app.get('/api/version', async () => ({ build: BUILD, source: BUILD_SOURCE }));

  // ---- audit ----
  // Older activity was unreachable: 200 newest rows, no cursor, and no `id` in
  // the response for a client to page from — so on a project with any history
  // the log simply stopped. The shape stays a bare ARRAY, deliberately: seven
  // e2e suites and the panel read it as one, and an envelope would buy nothing
  // a per-row id does not. Paging is `before=<the last id you saw>`.
  app.get('/api/projects/:id/audit', async (req) => {
    // Parsed before either value reaches SQL, and each failure mode was
    // measured rather than guessed: `before=abc` gets NUMERIC affinity on
    // sqlite where `INTEGER < TEXT` is true for every row — so a malformed
    // cursor silently re-serves the newest page — while Postgres 500s on the
    // same value; `limit=-1` is unbounded on sqlite, walking past any
    // Math.min() ceiling; and binding NULL into `id < ?` matches nothing on
    // both, so the FIRST page would come back empty.
    const n = Number.parseInt(req.query?.limit, 10);
    const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 100;
    const b = Number.parseInt(req.query?.before, 10);
    const rows = Number.isFinite(b)
      ? await q.all('SELECT id, ts, principal, action, detail FROM audit_log WHERE project_id=? AND id<? ORDER BY id DESC LIMIT ?', req.params.id, b, limit)
      : await q.all('SELECT id, ts, principal, action, detail FROM audit_log WHERE project_id=? ORDER BY id DESC LIMIT ?', req.params.id, limit);
    // Number(): audit_log.id is INTEGER on sqlite and BIGINT on Postgres, and
    // node-postgres returns bigint as a STRING. It is the first integer id this
    // API exposes, and a client feeding a string straight back as `before`
    // would work on one backend and not the other.
    return rows.map((r) => ({ ...r, id: Number(r.id) }));
  });
}
