// Comment threads anchored to source lines — one system for humans and
// agents (spec §4.2: "comment threads anchored to source ranges, readable/
// writable via API").
//
// Anchoring: each thread stores the line number at creation plus the QUOTED
// line text. On read, the current line is re-resolved by searching for the
// quote nearest the stored position. Quote search (rather than Yjs relative
// positions) is deliberate: agents often rewrite whole files through
// write_file/propose_edit, which replaces the CRDT content wholesale and
// would collapse relative positions; a text anchor survives that.
import { nanoid } from 'nanoid';
import { q, audit } from './db.js';
import { getTextContent, getTextContentChecked } from './ydocs.js';
import { isTextPath, safePath } from './store.js';
import { opQuota, COMMENT_QUOTA } from './importquota.js';

// Bounds on what comments may hold. Every comment is a row no route deletes,
// and the COMMENTS panel reloads every thread with every message on each
// 8-second poll, so a writer in a loop — an agent, or a member's assistant run
// — could make the panel and the database unusable. The limits live here, in
// the functions both surfaces call, so REST, MCP and the assistant cannot
// disagree about them. Each refusal is { status, error } and is decided BEFORE
// the comment budget is charged, so a refused comment costs nothing.
//
// A comment body: generous for a review remark, far under a manuscript.
export const COMMENT_MAX_CHARS = 20_000;
// The stored quote of the anchor line. A one-line file can hold megabytes on
// that line, and the quote was stored and returned in full on every thread
// and every poll. Only its start is kept; resolveLine matches a quote of
// exactly this length as a PREFIX, so the anchor still follows the line.
export const QUOTE_MAX_CHARS = 2_000;
// OPEN threads per project. Resolving one makes room, so reaching the cap is
// never permanent — which it would be for a cap on all threads, with no delete
// route. That is right for people, but it bounds nothing an agent token does:
// the token can resolve its own threads, so add-then-resolve in a loop grew
// rows for ever at the comment budget. See the per-agent total below.
export const OPEN_THREADS_MAX = 2_000;
// Messages in one thread; a new thread is the way on.
export const THREAD_MESSAGES_MAX = 500;
// What one agent TOKEN (`agent:<name>` over MCP) may have written in one
// project, in total, whatever the status of the threads: messages, and
// characters across their bodies. Counted on the stored author, so it survives
// resolving, which is the point — and it is reached for good under that name.
// The remedy is a member's: a token under another name starts at zero, which a
// stolen or injected token cannot do for itself. Token names are unique among
// a project's live tokens (tokenNameRefusal), so the author is the token.
// Callers opt in with `authorCap: true`; MCP is the one that does. People are
// members, and the assistant's author is the shared `agent:assistant`, where a
// total reached once would silence every member's assistant in the project.
export const AGENT_COMMENTS_MAX = 2_000;
export const AGENT_COMMENT_CHARS_MAX = Number(process.env.TEXFLEET_AGENT_COMMENT_CHARS ?? 2_000_000);

const refuse = (status, error, extra = {}) => ({ status, error, ...extra });

// The first QUOTE_MAX_CHARS of a line, never ending in half a surrogate pair:
// a lone surrogate does not survive the trip into the database as itself, and
// the prefix would then never match its own line again.
function cutQuote(text) {
  const head = text.slice(0, QUOTE_MAX_CHARS);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

// The shared budget, keyed by the caller (`token:<id>` on MCP, `user:<id>` on
// REST and the assistant). Callers hand it in as `meter`, and the functions
// below call it last, after every other check has passed.
export function commentMeter(key) {
  const budget = opQuota('comment', key, COMMENT_QUOTA);
  return budget.ok ? null : refuse(429, 'comment quota reached — try again shortly', { retry_after: budget.retry_after });
}

function bodyRefusal(body) {
  if (typeof body !== 'string' || !body.trim()) return refuse(400, 'body required: a non-empty string');
  if (body.length > COMMENT_MAX_CHARS) {
    return refuse(413, `a comment is at most ${COMMENT_MAX_CHARS} characters (this one is ${body.length}) — split it, or put the long part in a file`);
  }
  return null;
}

async function openThreadsRefusal(projectId) {
  const n = Number((await q.get("SELECT COUNT(*) AS n FROM comment_threads WHERE project_id=? AND status='open'", projectId)).n);
  return n >= OPEN_THREADS_MAX
    ? refuse(409, `this project has ${n} open comment threads, the most it keeps open — resolve some first`)
    : null;
}

async function messagesRefusal(threadId) {
  const n = Number((await q.get('SELECT COUNT(*) AS n FROM comments WHERE thread_id=?', threadId)).n);
  return n >= THREAD_MESSAGES_MAX
    ? refuse(409, `this thread has ${n} messages, the most one thread keeps — open a new thread`)
    : null;
}

// `incoming` is the body about to be written, so the total is checked with it
// included: a character total that only refused once already passed would let
// the last comment overshoot it by up to COMMENT_MAX_CHARS.
async function authorTotalRefusal(projectId, principal, incoming) {
  const row = await q.get(
    'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(c.body)), 0) AS chars FROM comments c JOIN comment_threads t ON t.id = c.thread_id WHERE c.author=? AND t.project_id=?',
    principal, projectId);
  const n = Number(row.n);
  const chars = Number(row.chars);
  if (n >= AGENT_COMMENTS_MAX || chars + incoming.length > AGENT_COMMENT_CHARS_MAX) {
    return refuse(409, `${principal} has written ${n} comments (${chars} characters) in this project, resolved ones included — the most one agent token may (${AGENT_COMMENTS_MAX} comments, ${AGENT_COMMENT_CHARS_MAX} characters). A project member can mint a token under another name.`);
  }
  return null;
}

// Find where the quoted line lives NOW, preferring matches near the stored line.
// Takes the already-split file (null when unreadable) so a caller with many
// threads on one file reads and splits it once, not once per thread.
function resolveLine(lines, storedLine, quote) {
  if (!lines) return { line: storedLine, drifted: false, missing: true };
  const target = quote.trim();
  if (target === '') return { line: Math.min(storedLine, lines.length), drifted: false };
  // A quote cut at QUOTE_MAX_CHARS is the start of its line, not all of it
  // (one short of it when the cut fell inside a surrogate pair — see cutQuote).
  const cut = quote.length >= QUOTE_MAX_CHARS - 1;
  const matches = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    if (cut ? t.startsWith(target) : t === target) matches.push(i + 1);
  });
  if (!matches.length) return { line: Math.min(storedLine, lines.length), drifted: false, missing: true };
  const best = matches.reduce((a, b) =>
    Math.abs(a - storedLine) <= Math.abs(b - storedLine) ? a : b);
  return { line: best, drifted: best !== storedLine };
}

// A thread may cover a SELECTED RANGE, not just a line. The anchor deliberately
// stays (line, quote-of-that-whole-line): that is what resolveLine re-finds when
// the text moves, and a partial selection would never match a whole line. The
// range itself rides along as end_line + excerpt — display and editor
// highlighting, never anchoring — so drift tracking keeps working unchanged.
//
// The file must be a TEXT path: the anchor is a line of text, and quoting
// "line 1" of a PNG decoded the binary and stored the result as the quote.
// `meter` is the caller's commentMeter, charged after every other check.
// `authorCap` holds the principal to the per-agent total (AGENT_COMMENTS_MAX).
export async function createThread(projectId, principal, file, line, body, { endLine = null, excerpt = null, meter = null, authorCap = false } = {}) {
  const bad = bodyRefusal(body);
  if (bad) return bad;
  if (typeof file !== 'string' || !file) return refuse(400, 'file required');
  try { safePath(projectId, file); }
  catch (err) { return refuse(400, String(err.message ?? err)); }
  if (!isTextPath(file)) return refuse(400, `not a text file: ${file} — a comment anchors to a line of text`);
  if (!Number.isInteger(line) || line < 1) return refuse(400, 'line must be a whole number, 1 or more');
  const full = await openThreadsRefusal(projectId)
    ?? (authorCap ? await authorTotalRefusal(projectId, principal, body) : null);
  if (full) return full;
  const spent = meter?.();
  if (spent) return spent;
  let quote = '';
  try {
    const lines = getTextContent(projectId, file).split('\n');
    quote = cutQuote(lines[Math.max(0, Math.min(line - 1, lines.length - 1))] ?? '');
  } catch { /* file may not exist yet */ }
  excerpt = typeof excerpt === 'string' ? cutQuote(excerpt) : null;
  const end = Number.isFinite(endLine) && endLine > line ? endLine : null;
  const tid = nanoid(10);
  await q.run('INSERT INTO comment_threads (id, project_id, file, line, quote, end_line, excerpt) VALUES (?, ?, ?, ?, ?, ?, ?)',
    tid, projectId, file, line, quote, end, excerpt || null);
  await q.run('INSERT INTO comments (id, thread_id, author, body) VALUES (?, ?, ?, ?)', nanoid(10), tid, principal, body);
  audit(principal, projectId, 'add_comment', `${tid} ${file}:${line}${end ? '-' + end : ''}`);
  return { thread_id: tid, file, line, end_line: end, quote, excerpt: excerpt || null };
}

// One conversation per hunk: the first comment creates the thread, later
// comments (from anyone — reviewer or proposing agent) append to it.
export async function commentOnHunk(projectId, principal, proposalId, hunkId, body, { file = '', line = 0, quote = '', meter = null, authorCap = false } = {}) {
  const bad = bodyRefusal(body);
  if (bad) return bad;
  let t = await q.get('SELECT * FROM comment_threads WHERE project_id=? AND proposal_id=? AND hunk_id=?', projectId, proposalId, hunkId);
  const full = (t ? await messagesRefusal(t.id) : await openThreadsRefusal(projectId))
    ?? (authorCap ? await authorTotalRefusal(projectId, principal, body) : null);
  if (full) return full;
  const spent = meter?.();
  if (spent) return spent;
  if (!t) {
    const tid = nanoid(10);
    await q.run('INSERT INTO comment_threads (id, project_id, file, line, quote, proposal_id, hunk_id) VALUES (?, ?, ?, ?, ?, ?, ?)', tid, projectId, file, line, quote, proposalId, hunkId);
    t = { id: tid };
  }
  await q.run('INSERT INTO comments (id, thread_id, author, body) VALUES (?, ?, ?, ?)', nanoid(10), t.id, principal, body);
  audit(principal, projectId, 'comment_on_hunk', `${proposalId} ${hunkId}`);
  return { thread_id: t.id, proposal_id: proposalId, hunk_id: hunkId };
}

// All messages for a set of threads in ONE query — the per-thread query this
// replaces made thread listing N+1, and the UI polls it every 8s. rowid is
// implicit in sqlite and an explicit identity column on the pg side (db.js),
// so the tiebreak sorts the same on both backends.
async function messagesByThread(threadIds) {
  const byThread = new Map();
  if (!threadIds.length) return byThread;   // an empty IN () is a syntax error
  // Chunked, because the placeholder list is one `?` per thread and both
  // backends cap bound parameters — node:sqlite at 32_766, postgres at 65_535.
  // Nothing deletes threads (no delete route), and only OPEN ones are capped
  // per project (an agent token's total aside), so a project that accumulated enough of them broke `GET /api/projects/:id/comments` and
  // MCP list_comments PERMANENTLY, with no way back through the API. 400 keeps
  // it far under either limit and costs a handful of queries on a project big
  // enough to notice.
  const rows = [];
  for (let i = 0; i < threadIds.length; i += 400) {
    const batch = threadIds.slice(i, i + 400);
    const holes = batch.map(() => '?').join(', ');
    rows.push(...await q.all(
      `SELECT thread_id, author, body, created_at FROM comments WHERE thread_id IN (${holes}) ORDER BY created_at, rowid`,
      ...batch));
  }
  for (const r of rows) {
    const list = byThread.get(r.thread_id);
    const msg = { author: r.author, body: r.body, created_at: r.created_at };
    if (list) list.push(msg); else byThread.set(r.thread_id, [msg]);
  }
  return byThread;
}

// Threads for one proposal, keyed by hunk id (used by proposalDetail).
export async function hunkThreads(projectId, proposalId) {
  const rows = await q.all('SELECT * FROM comment_threads WHERE project_id=? AND proposal_id=?', projectId, proposalId);
  const msgs = await messagesByThread(rows.map((r) => r.id));
  const byHunk = {};
  for (const r of rows) {
    byHunk[r.hunk_id] = {
      thread_id: r.id, status: r.status,
      messages: msgs.get(r.id) ?? [],
    };
  }
  return byHunk;
}

export async function replyThread(projectId, threadId, principal, body, { meter = null, authorCap = false } = {}) {
  const bad = bodyRefusal(body);
  if (bad) return bad;
  const t = await q.get('SELECT * FROM comment_threads WHERE id=? AND project_id=?', threadId, projectId);
  if (!t) return refuse(404, 'thread not found');
  const full = await messagesRefusal(threadId)
    ?? (authorCap ? await authorTotalRefusal(projectId, principal, body) : null);
  if (full) return full;
  const spent = meter?.();
  if (spent) return spent;
  await q.run('INSERT INTO comments (id, thread_id, author, body) VALUES (?, ?, ?, ?)', nanoid(10), threadId, principal, body);
  audit(principal, projectId, 'reply_comment', threadId);
  return { ok: true, thread_id: threadId };
}

export async function resolveThread(projectId, threadId, principal) {
  const t = await q.get('SELECT * FROM comment_threads WHERE id=? AND project_id=?', threadId, projectId);
  if (!t) return { error: 'thread not found' };
  await q.run("UPDATE comment_threads SET status='resolved', resolved_at=datetime('now'), resolved_by=? WHERE id=?", principal, threadId);
  audit(principal, projectId, 'resolve_comment', threadId);
  return { ok: true, thread_id: threadId, status: 'resolved' };
}

export async function listThreads(projectId, { file = null, status = null } = {}) {
  let rows = await q.all('SELECT * FROM comment_threads WHERE project_id=? ORDER BY created_at DESC', projectId);
  if (file) rows = rows.filter((r) => r.file === file);
  if (status) rows = rows.filter((r) => r.status === status);
  const msgsByThread = await messagesByThread(rows.map((r) => r.id));
  // read+split each file at most once per call, however many threads sit on it.
  // Checked rather than raw, for what the reader is SHOWN rather than for
  // safety: a comment is the one text surface that never writes back, so unlike
  // every other reader this one has nothing to corrupt. What it did have is a
  // quote — stored at creation, and rendered verbatim by the COMMENTS panel —
  // which on a file whose bytes are not valid UTF-8 is a line of replacement
  // characters presented as if it were the file. The quote is kept, because it
  // still ANCHORS: both sides decode the same way, so it re-finds itself, and
  // these files change only by whole-file replacement (upload, git pull,
  // restore), which is exactly the case a quote survives and a bare line number
  // does not. Only the display is wrong, so only the display is flagged.
  const fileLines = new Map();
  const fileLossy = new Map();
  const linesOf = (f) => {
    if (!fileLines.has(f)) {
      let lines = null;
      let lossy = false;
      try {
        const cur = getTextContentChecked(projectId, f);
        lines = cur.text.split('\n');
        lossy = cur.lossy;
      } catch { /* file gone */ }
      fileLines.set(f, lines);
      fileLossy.set(f, lossy);
    }
    return fileLines.get(f);
  };
  return rows.map((r) => {
    // hunk threads keep their stored location; line threads re-anchor by quote
    const anchor = r.hunk_id ? { line: r.line } : resolveLine(linesOf(r.file), r.line, r.quote);
    // linesOf is what populates fileLossy, so it has to have been called first —
    // and for a hunk thread it has not, which is correct: those quote the
    // proposal's own diff, not the file.
    const lossy = !r.hunk_id && !!fileLossy.get(r.file);
    const msgs = msgsByThread.get(r.id) ?? [];
    return {
      id: r.id, file: r.file, status: r.status,
      line: anchor.line, drifted: !!anchor.drifted, quote_missing: !!anchor.missing,
      // end_line is stored relative to the ORIGINAL line, so shift it by however
      // far the anchor drifted rather than letting the range go stale
      end_line: r.end_line ? r.end_line + (anchor.line - r.line) : null,
      excerpt: r.excerpt ?? null,
      quote: r.quote, created_at: r.created_at,
      // The panel shows this instead of the quote: the stored one is a faithful
      // record of an unfaithful decoding, and rendering it claims the file says
      // something it does not.
      ...(lossy ? { lossy: true } : {}),
      resolved_by: r.resolved_by,
      proposal_id: r.proposal_id ?? null, hunk_id: r.hunk_id ?? null,
      messages: msgs,
    };
  });
}
