// Proposals: agent (or future human) edits land as a reviewable change-set
// instead of direct writes. Hunks are computed against the base captured when
// the proposal opened; accepted hunks are applied to the CURRENT text with
// context search, so concurrent edits don't silently clobber (spec §4.2).
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { structuredPatch } from 'diff';
import { q, audit } from './db.js';
import { listFiles, isTextPath, safePath, NOT_UTF8 } from './store.js';
import { getTextContentChecked, setTextContent, flushProject } from './ydocs.js';
import { takeSnapshot } from './history.js';
import { hunkThreads } from './comments.js';


// ---- concurrency ----

// In-process async mutex. The read-modify-write sequences below (SELECT the
// open proposal then INSERT; check status then apply) are check-then-act races
// otherwise, and `q.run` reports no affected-row count, so a DB-level
// compare-and-swap isn't available. TexFleet runs as a single Fastify process
// by design, so serializing per key in memory is enough — and this is the
// honest limit: a second process would not see these locks.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);              // run whatever the predecessor did
  const tail = run.then(() => {}, () => {});  // chain never rejects
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

// Close whatever this principal still has open, used when their credential is
// revoked. Without it a revoked agent's proposal stays open AND its name is
// freed — per-project token names are unique only over live rows — so the next
// token minted under that name inherits the slot: the same base, the same
// accumulated files, and the same reviewer comment threads and accept/reject
// decisions, which a single resolve then applies as one change-set mixing two
// agents' content. Matching is by key with the same legacy fallback as above.
//
// Auditing is the CALLER's job, the same split history.js's restoreSnapshot
// makes: this function knows the proposal's author and not the actor, and both
// call sites are a human revoking someone else's credential (member removal,
// token revocation). Writing a row here from `author` put the agent's own
// principal on the close, so the log read as the agent closing its proposal at
// the instant it was revoked, followed by the human's row saying the same
// thing. The returned ids are what the caller audits under its own principal.
// "Is this proposal this proposer's?", in one place. `author_key` is the stable
// identity (`token:<id>`, the assistant's constant, `git:origin`); `author` is
// the display principal, and matching on it is ONLY the fallback for rows
// written before the column existed — which are stamped with the key the first
// time they are found. Two byte-identical copies of this clause were already
// live, and `listProposals` needed a third; a read filter that drifts from the
// write lookup would show an agent a proposal it cannot extend, or hide one it
// can. Always bound as (authorKey, author), in that order.
const BY_AUTHOR = '(author_key = ? OR (author_key IS NULL AND author = ?))';

export async function closeOpenProposals(projectId, authorKey, author, reason) {
  const rows = await q.all(
    `SELECT id FROM proposals WHERE project_id=? AND status='open' AND ${BY_AUTHOR}`,
    projectId, authorKey, author);
  for (const r of rows) {
    await q.run("UPDATE proposals SET status='rejected', resolved_at=datetime('now') WHERE id=?", r.id);
  }
  return rows.map((r) => r.id);
}

// ---- authoring ----

// A proposal is one JSON blob per project+author, read-modify-written on every
// call, and nothing bounded it. See listProposals below for what that cost.
const PROPOSAL_MAX_BYTES = Number(process.env.TEXFLEET_PROPOSAL_MAX_BYTES ?? 8 * 1024 * 1024);
const PROPOSAL_MAX_FILES = Number(process.env.TEXFLEET_PROPOSAL_MAX_FILES ?? 200);

// One open proposal per (project, author); propose_edit extends it.
//
// `authorKey` is the STABLE identity of the proposer and is what the slot is
// keyed on; `author` stays the display principal the reviewer reads. They were
// one string, which made a display name an authorization key — two accounts may
// share a display name, and any member could mint a token named `assistant`, so
// distinct principals shared one proposal slot and either could extend, and the
// reviewer resolve, the other's change-set under a single version hash.
// Callers pass `token:<token id>` (MCP), the assistant's constant, or
// GIT_AUTHOR; each already had that id to hand for its rate-limit bucket.
//
// A caller that passes no key falls back to matching by `author`, which is also
// how rows written before the column are found — otherwise an agent with an
// open proposal would silently open a second one on the release that adds it.
// A legacy row found that way is stamped with the key on the spot.

// `null` when this path is proposable, or the refusal object when the file's
// bytes do not survive a UTF-8 round trip. One definition, used at both ends of
// authoring, so the two cannot answer differently.
function undecodableRefusal(projectId, path) {
  let cur = null;
  try { cur = getTextContentChecked(projectId, path); } catch { return null; } // new file
  if (!cur.lossy) return null;
  return {
    error: `${NOT_UTF8} — ${path} cannot be proposed against`,
    path,
    recovery: 'write_file with UTF-8 content over this path replaces it and makes it proposable again',
  };
}

export async function proposeEdit(projectId, author, path, content, title, authorKey = null) {
  if (!isTextPath(path)) return { error: 'only text files can be proposed' };
  // isTextPath alone was not enough: it only looks at the EXTENSION, so
  // `.git/notes.tex` and `-x.tex` both passed. The path is not written until a
  // human accepts the hunk, and by then resolveProposal is mid-apply — the throw
  // landed there, 500-ing the reviewer's accept and wedging the whole proposal
  // so its legitimate hunks could never land. Refuse at authoring time, where
  // the answer is a message to the agent that proposed it.
  try { safePath(projectId, path); }
  catch (err) { return { error: String(err.message ?? err) }; }
  // The base a reviewer's diff is computed against must be a FAITHFUL reading of
  // the file. This module was the one text reader still on the unchecked
  // getTextContent, and it is also a WRITER: for a file whose bytes do not
  // survive a UTF-8 round trip (a latin-1 .bib, a .csv in some other encoding)
  // the base was captured as U+FFFD, the reviewer was shown a diff of mangled
  // text, and their accept wrote it back through setTextContent — which CLEARS
  // the lossy mark, so nothing downstream ever noticed. Measured: byte 0xfc
  // became ef bf bd on an accept of an UNRELATED hunk, and per the git-bridge
  // rules that file then conflicts on every pull for ever.
  //
  // Refusing rather than mangling makes every surface agree: MCP and the
  // assistant already refuse `read_file` on such a path, so no agent can
  // legitimately have read it in order to propose an edit, and the git bridge
  // HOLDS such a file rather than proposing it.
  //
  // BEFORE the lock, beside safePath, and deliberately not down at the base
  // capture: the row is INSERTed before that point, so refusing there left an
  // empty open proposal holding this agent's one slot — a refusal with a
  // success's side effect, which is the shape this file has spent several
  // rounds removing. No flushProject is needed for the answer to be current:
  // an open doc carries the mark getDoc set, and a closed one is decided from
  // the buffer read getTextContentChecked was going to do anyway.
  const lossyRefusal = undecodableRefusal(projectId, path);
  if (lossyRefusal) return lossyRefusal;
  // serialized + re-read inside the lock: concurrent calls would otherwise both
  // miss the open proposal and open a second one for the same author.
  // The lock key must be the LOOKUP key, or two calls that resolve to the same
  // slot could serialize on different locks and both open one.
  return withLock(`propose:${projectId}:${authorKey ?? author}`, async () => {
    let row = await q.get(
      `SELECT * FROM proposals WHERE project_id=? AND status='open' AND ${BY_AUTHOR}`,
      projectId, authorKey, author);
    if (row && authorKey && !row.author_key) {
      await q.run('UPDATE proposals SET author_key=? WHERE id=?', authorKey, row.id);
      row.author_key = authorKey;
    }
    if (!row) {
      const id = nanoid(10);
      await q.run('INSERT INTO proposals (id, project_id, author, author_key, title, base_json, proposed_json) VALUES (?, ?, ?, ?, ?, ?, ?)', id, projectId, author, authorKey, title ?? `Proposal by ${author}`, '{}', '{}');
      row = await q.get('SELECT * FROM proposals WHERE id=?', id);
      audit(author, projectId, 'open_proposal', id);
    }
    const base = JSON.parse(row.base_json);
    const proposed = JSON.parse(row.proposed_json);
    if (!(path in base)) {
      flushProject(projectId);
      let cur = null;
      try { cur = getTextContentChecked(projectId, path); } catch { /* new file */ }
      // Re-checked inside the lock, after the flush, for the sliver of time
      // between the refusal above and here. Unreachable in practice, and cheap:
      // the read has already happened either way.
      if (cur?.lossy) return undecodableRefusal(projectId, path) ?? { error: NOT_UTF8, path };
      base[path] = cur?.text ?? '';
    }
    proposed[path] = content;
    const proposedJson = JSON.stringify(proposed);
    // Capped at authoring time, where safePath is already refused above, so the
    // answer is a message to the agent rather than a database nobody can trim.
    // There was NO cap before this: the ~1 MiB an agent could send per call is
    // Fastify's untouched default bodyLimit on POST /mcp, not a policy, and 192
    // ordinary propose_edit calls from one token built a 180,760,323-byte open
    // row in about thirteen minutes. Checked against the size the blob would
    // BECOME, or many small calls walk straight past it.
    if (proposedJson.length > PROPOSAL_MAX_BYTES) {
      return { error: `this proposal would reach ${proposedJson.length} bytes, over the ${PROPOSAL_MAX_BYTES}-byte limit (TEXFLEET_PROPOSAL_MAX_BYTES) — resolve it, or propose fewer files at a time` };
    }
    if (Object.keys(proposed).length > PROPOSAL_MAX_FILES) {
      return { error: `this proposal would cover ${Object.keys(proposed).length} files, over the limit of ${PROPOSAL_MAX_FILES} (TEXFLEET_PROPOSAL_MAX_FILES)` };
    }
    // files_json is written in the SAME statement as proposed_json here — but
    // this is no longer the only place proposed_json is written. resolveHunks
    // is a second writer (accepting or rejecting a hunk rewrites a path's
    // VALUE), and does not touch files_json. That is deliberately safe rather
    // than an oversight: files_json is the proposal's FILE LIST, and only
    // proposeEdit can change that set — adding a path here is the one thing
    // that happens by ADDING a key, and resolveHunks never adds or removes
    // one. A path stays present in proposed even once every one of its hunks
    // is settled (rejected ones fold to match base; accepted ones fold base
    // to match them), so the two truly cannot drift apart on the question
    // files_json actually answers — "which paths does this proposal cover" —
    // even though a second function now writes the blob files_json is a
    // cache of.
    //
    // `status='open'` in the WHERE is the guard the SELECT at the top of this
    // lock cannot give: the row it found could have been closed since, by a
    // resolve or by closeOpenProposals (revocation), neither of which held this
    // lock until now. Without the predicate the UPDATE succeeded anyway and this
    // call returned {proposal_id, files} — so the agent was told its edit was
    // recorded while the content sat in a CLOSED row nobody will ever review,
    // and proposalDetail then rendered a diff that disagrees with
    // resolution_json. q.run reports no affected-row count on either backend, so
    // the miss is detected by re-reading the status rather than assumed: nothing
    // ever moves a proposal back to 'open' (only the INSERT above writes that,
    // under a fresh id), so seeing 'open' here does mean this UPDATE landed.
    await q.run("UPDATE proposals SET base_json=?, proposed_json=?, files_json=?, title=COALESCE(?, title) WHERE id=? AND status='open'",
      JSON.stringify(base), proposedJson, JSON.stringify(Object.keys(proposed)), title ?? null, row.id);
    const after = await q.get('SELECT status FROM proposals WHERE id=?', row.id);
    if (after?.status !== 'open') {
      return { error: `proposal ${row.id} was ${after?.status ?? 'removed'} while this edit was being recorded, so the edit was NOT saved — send it again and it will open a new proposal` };
    }
    audit(author, projectId, 'propose_edit', `${row.id} ${path}`);
    return { proposal_id: row.id, path, files: Object.keys(proposed).length };
  });
}

// ---- reading ----

// The panel polls this every 8 seconds per open tab, and it used to `SELECT *`
// and JSON.parse every row's proposed_json purely to produce a list of
// filenames. On the maintainer's own database that meant parsing a 171.8 MB
// string on the single event loop, per poll.
//
// A narrow SELECT is a large improvement and NOT free, which is worth knowing
// before someone measures it and is disappointed: created_at is both selected
// and ordered by, and it sits immediately after proposed_json in the row, so
// SQLite still walks the overflow chain to reach it — 77.56 ms at a 172 MB blob
// against 0.01 ms for a column stored before it. The residue is bounded by the
// authoring cap in proposeEdit rather than by a table rebuild.
const LIST_COLUMNS = 'id, author, title, status, created_at, resolved_at, files_json';
// `mine` narrows the answer to one proposer: `{authorKey, author}`, or null for
// everything. Only the MCP surface passes it, and only for a token that holds
// `propose` without `read` — see the tools in mcp.js for why that is the line.
// Filtering here rather than at the call site keeps the identity rule with the
// data, and keeps a caller from listing rows it will then have to drop.
export async function listProposals(projectId, status = null, mine = null) {
  const where = ['project_id=?'];
  const args = [projectId];
  if (status) { where.push('status=?'); args.push(status); }
  if (mine) { where.push(BY_AUTHOR); args.push(mine.authorKey, mine.author); }
  const rows = await q.all(
    `SELECT ${LIST_COLUMNS} FROM proposals WHERE ${where.join(' AND ')} ORDER BY created_at DESC`, ...args);
  const out = [];
  for (const r of rows) {
    let files;
    if (r.files_json) files = JSON.parse(r.files_json);
    else {
      // Backfilled LAZILY, one row at a time, in a request. Doing it in db.js's
      // boot block would block startup for seconds per pathological row; leaving
      // it as a permanent fallback would keep exactly the rows that matter on
      // the slow path forever.
      const full = await q.get('SELECT proposed_json FROM proposals WHERE id=?', r.id);
      files = Object.keys(JSON.parse(full?.proposed_json ?? '{}'));
      await q.run('UPDATE proposals SET files_json=? WHERE id=?', JSON.stringify(files), r.id);
    }
    out.push({
      id: r.id, author: r.author, title: r.title, status: r.status,
      created_at: r.created_at, resolved_at: r.resolved_at, files,
    });
  }
  return out;
}

// Hunk ids are MINTED ONCE and persisted (proposals.hunks_json), then re-matched
// to the freshly recomputed diff on every read. Nothing derived from the hunk
// itself is stable enough: a positional index shifts when the agent adds an
// earlier edit, and a content hash changes the moment the agent revises or
// extends that same hunk — either way the reviewer's thread
// (comment_threads.hunk_id) and any in-flight accept/reject decision silently
// reattach to a different hunk or fall off entirely.
// The stored anchor is the hunk's BASE line range. base_json used to be
// captured once per path when the proposal opened and never move again while
// it stayed open, and a reworked hunk still overlapped its old range on that
// promise alone. resolveHunks broke it on purpose: base_json now advances,
// per path, every time a hunk on that path is accepted, and an accept that
// adds or removes lines shifts every LATER hunk's coordinates by that same
// amount. Left alone, an anchor stored against the pre-fold base either
// overlaps nothing on the next read (a fresh id, orphaning the reviewer's
// thread) or drifts onto a NEIGHBOUR's range instead (stealing its id, moving
// the thread onto the wrong hunk) — so resolveHunks re-bases every anchor on
// a folded path by the fold's own delta in the same call that writes the new
// base_json (see shiftAnchors). The coordinate system moves; the anchors move
// with it, and a reworked hunk (propose_edit revising a still-open hunk, the
// scenario the paragraph above is about) still overlaps its old range exactly
// as before.
// An anchor that matches nothing on a read is deliberately kept rather than
// dropped (see below: dropping one orphans a reviewer's thread for good), so
// they only ever accumulate. The "one anchor per base LINE per path, because
// two anchors cannot claim the same base range" ceiling below was measured
// for AGENT REVISION churn alone (propose_edit reworking a pending hunk, base
// untouched) — 20,000 rounds on a 500-line base: 34 anchors to 396, 21.8 KB —
// and that measurement still holds for that scenario. Incremental RESOLUTION
// is a second, so-far-unmeasured source of the same kind of churn (each fold
// can orphan the anchor it just settled), so treat the number above as a
// floor, not the whole picture, until it is re-measured with resolves in the
// mix. A cap would have to choose which anchors to discard, which is the
// orphaning bug wearing a different hat, so there is still deliberately no
// knob.
// The `<path>#<suffix>` shape and the '#'-free suffix stay load-bearing:
// callers recover the file with hunk_id.slice(0, hunk_id.lastIndexOf('#')).
function mintHunkId(path, hunk, used) {
  const hash = createHash('sha256').update(hunk.lines.join('\n')).digest('hex').slice(0, 8);
  // two identical hunks in one file share a hash; disambiguate in document order
  let id = `${path}#${hash}`;
  for (let n = 2; used.has(id); n++) id = `${path}#${hash}-${n}`;
  return id;
}

// A fingerprint of the proposal's CONTENT, handed out with every read and
// required back on resolve.
//
// Hunk ids are deliberately stable across a content revision — they are
// re-matched by base-range overlap so a reviewer's comment thread survives the
// agent reworking that hunk (see mintHunkId). That same stability carried the
// reviewer's ACCEPT: the reviewer read one diff, and resolveProposal re-derived
// the hunks from whatever `proposed_json` held by the time they clicked, under
// the same ids. An agent that called propose_edit again in that window — human
// review latency, seconds to minutes — had content the reviewer never saw
// applied by the reviewer's own decision. The two locks do not exclude each
// other: proposeEdit holds `propose:<project>:<author>`, resolve holds
// `resolve:<proposalId>`.
//
// This is the mitigation for prompt-injected imported content (every import sets
// proposals_default=1), so "the diff can change after it is read" defeats the
// containment rather than merely surprising a reviewer.
//
// Hashes BOTH blobs, not proposed_json alone. resolveHunks moves the two
// independently — accept advances base_json and reject shrinks proposed_json —
// and an accept-only round leaves proposed_json's TEXT byte-identical (it
// reconstructs the same destination content from a base that moved underneath
// it). A version keyed on proposed_json alone would not change after such a
// round, so a second reviewer's stale accept — read before the first
// reviewer's accept landed — would sail through the check this exists to be.
export function proposalVersion(baseJson, proposedJson) {
  // The separator is a NUL, written as the escape `\0` rather than as a raw
  // byte in the source: it is the one character neither JSON blob can contain,
  // so the two cannot be concatenated ambiguously — but a literal NUL in a
  // source file makes `grep` classify the whole file as binary and report
  // NOTHING for it, which cost a reviewer of this branch six false negatives
  // before the cause was found. Same string, same hash, greppable file.
  return createHash('sha256').update(String(baseJson ?? '')).update('\0').update(String(proposedJson ?? '')).digest('hex').slice(0, 16);
}

// Base range of a hunk; zero-length (pure insertion) still needs width to overlap.
function baseRange(h) {
  return { start: h.oldStart, end: h.oldStart + Math.max(h.oldLines, 1) };
}

// Whose proposal is this, WITHOUT building the detail — proposalDetail parses
// both JSON blobs and recomputes the whole diff, which is precisely the work a
// caller about to be refused must not pay for. Three answers, because the audit
// row and the reply want different ones: a member reading the log is better
// served by "an agent asked for someone else's proposal" than by "not found",
// while the agent gets "not found" either way, since confirming that an id
// exists is itself the disclosure being refused.
export async function proposalOwnership(projectId, proposalId, mine) {
  const own = await q.get(
    `SELECT 1 AS hit FROM proposals WHERE id=? AND project_id=? AND ${BY_AUTHOR}`,
    proposalId, projectId, mine.authorKey, mine.author);
  if (own) return 'mine';
  const any = await q.get('SELECT 1 AS hit FROM proposals WHERE id=? AND project_id=?', proposalId, projectId);
  return any ? 'other' : 'missing';
}

export async function proposalDetail(projectId, proposalId) {
  const r = await q.get('SELECT * FROM proposals WHERE id=? AND project_id=?', proposalId, projectId);
  if (!r) return null;
  const base = JSON.parse(r.base_json);
  const proposed = JSON.parse(r.proposed_json);
  const threads = await hunkThreads(projectId, proposalId);
  let anchors = {};
  try { anchors = r.hunks_json ? JSON.parse(r.hunks_json) : {}; } catch { /* corrupt: re-mint */ }
  // Anchors that match nothing on THIS read are kept, not dropped. `nextAnchors`
  // used to hold only what was matched or minted here and was written back
  // unconditionally, so when an agent's revision merged hunks A and B into one,
  // the loser's id vanished from hunks_json — and with it any chance of finding
  // it again. The comment_threads rows keyed on that hunk_id survive but stop
  // surfacing (the `threads[id]` lookup below), and if the agent later splits
  // the hunk again a FRESH id is minted, because the old one is no longer in
  // `used`, so the reviewer's thread is orphaned for good. Retaining the anchor
  // costs bytes in one column and lets a later read re-adopt it by overlap, the
  // same way any other anchor is matched.
  const nextAnchors = { ...anchors };
  const files = [];
  for (const path of Object.keys(proposed).sort()) {
    const patch = structuredPatch(path, path, base[path] ?? '', proposed[path], '', '', { context: 2 });
    const known = Object.entries(anchors).filter(([, a]) => a.path === path);
    const taken = new Set();
    files.push({
      path,
      hunks: patch.hunks.map((h, i) => {
        const { start, end } = baseRange(h);
        // most-overlapping unused anchor wins; hunks are walked in document order
        let id = null, bestOverlap = 0;
        for (const [known_id, a] of known) {
          if (taken.has(known_id)) continue;
          const overlap = Math.min(end, a.end) - Math.max(start, a.start);
          if (overlap > bestOverlap) { bestOverlap = overlap; id = known_id; }
        }
        if (id) taken.add(id);
        else id = mintHunkId(path, h, new Set([...Object.keys(anchors), ...Object.keys(nextAnchors)]));
        nextAnchors[id] = { path, start, end };
        return {
          id,
          oldStart: h.oldStart, oldLines: h.oldLines,
          newStart: h.newStart, newLines: h.newLines,
          lines: h.lines,
          // {thread_id, status, messages}; threads written before content ids
          // existed hold the legacy positional key, so fall back to it
          comments: threads[id] ?? threads[`${path}#${i}`] ?? null,
        };
      }),
    });
  }
  const serialized = JSON.stringify(nextAnchors);
  if (serialized !== r.hunks_json) {
    await q.run('UPDATE proposals SET hunks_json=? WHERE id=?', serialized, r.id);
  }
  return {
    id: r.id, author: r.author, title: r.title, status: r.status,
    // The stable identity of the proposer, beside the display principal a
    // reviewer reads. Exposed because the browser needs to know which open
    // change-set is the READER'S OWN before seeding suggest mode's fork from
    // it, and `author` cannot answer that: two accounts may share a display
    // name, which is the whole hole `author_key` exists to close. Seeding on
    // the display name put a namesake's suggestions into your draft, and the
    // next save filed their text under your name. No new disclosure — it is
    // `user:<id>` for a person, and any member can already list the project's
    // members with their ids.
    author_key: r.author_key ?? null,
    version: proposalVersion(r.base_json, r.proposed_json),
    created_at: r.created_at, resolved_at: r.resolved_at,
    resolution: r.resolution_json ? JSON.parse(r.resolution_json) : null,
    files,
  };
}

// ---- applying ----

// Apply one hunk to current text by locating its old block (context+removals),
// searching near the expected position first. Returns new text or null.
function applyHunk(text, hunk) {
  const oldBlock = hunk.lines.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => l.slice(1));
  const newBlock = hunk.lines.filter((l) => l[0] === ' ' || l[0] === '+').map((l) => l.slice(1));
  const lines = text.split('\n');

  if (oldBlock.length === 0) {
    // pure insertion into empty/new context
    const at = Math.min(hunk.newStart - 1, lines.length);
    lines.splice(at, 0, ...newBlock);
    return lines.join('\n');
  }

  const matchesAt = (pos) => oldBlock.every((l, i) => lines[pos + i] === l);
  const expected = hunk.oldStart - 1;
  let found = -1;
  // Bounded. The search used to widen to the whole file with no uniqueness
  // check, so once the text at `expected` had moved, a hunk whose context is
  // short and generic (a blank line and a brace) could match somewhere far from
  // where the reviewer saw it and be applied there, reported as 'applied'. A
  // window is what "near the expected position" actually meant; beyond it the
  // honest answer is a conflict the reviewer resolves, not a guess.
  const MAX_DRIFT = 500;
  for (let radius = 0; radius <= Math.min(MAX_DRIFT, Math.max(lines.length, 1)); radius++) {
    for (const pos of radius === 0 ? [expected] : [expected - radius, expected + radius]) {
      if (pos >= 0 && pos + oldBlock.length <= lines.length && matchesAt(pos)) { found = pos; break; }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  lines.splice(found, oldBlock.length, ...newBlock);
  return lines.join('\n');
}

// Whether `diff`'s own "\ No newline at end of file" marker(s) on a hunk say
// the OLD side, the NEW side, or both, lack a trailing newline. The marker is
// its own array element immediately after the content line it comments on —
// a context (' ') line means both sides share that ending; a '-' line means
// only the OLD text lacked one; a '+' line means only the NEW text does; and
// `diff` emits it twice, once per side, when both lack one but the content
// itself also changed. At most one hunk in a file's hunk list can ever carry
// this (only the hunk covering the file's very last line can), which is what
// makes `applyToBase` below able to decide the WHOLE result's trailing
// newline in one pass rather than tracking it through every splice.
function noNewlineSides(lines) {
  let old = false, next = false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i][0] !== '\\') continue;
    const prev = lines[i - 1][0];
    if (prev === ' ') { old = true; next = true; }
    else if (prev === '-') old = true;
    else if (prev === '+') next = true;
  }
  return { old, next };
}

// Apply a SUBSET of a proposal's hunks to the base text they were computed
// against, bottom-up. Exact, with no context search — unlike applyHunk, which
// searches because the LIVE document may have drifted. These hunks came out of
// structuredPatch(base, proposed), so oldStart is right by construction; a
// mismatch means base has been rewritten underneath the proposal, and the
// honest answer there is to refuse rather than to guess.
//
// This is what makes an incremental resolve possible without storing per-hunk
// state. Hunks are recomputed on every read as the diff between base and
// proposed, so a hunk disappears from that diff as soon as one of its two
// sides moves past it: accepting moves base, rejecting drops it from the
// rebuilt proposed. Everything undecided is untouched and stays live.
//
// The trailing newline is handled as an explicit, separate step rather than
// riding along inside `text.split('\n')`/`.join('\n')`. It has to be: a
// "\ No newline at end of file" marker is filtered out of `want`/`repl` below
// exactly like applyHunk filters it, so a hunk whose ONLY content is a
// newline transition (base ends with one, proposed doesn't, same last-line
// text either side) is a complete textual no-op through the splice loop —
// invisible whether it is accepted, rejected, or simply carried along as
// still-undecided. That is precisely how an undecided hunk vanished from the
// recomputed diff: included in the "kept" list for proposed', it changed
// nothing, so proposed' silently collapsed onto base' and the hunk read as
// settled. `noNewlineSides` finds whichever hunk (at most one) covers the
// tail and decides the result's ending from ITS OWN marker before any
// splicing happens, so the marker survives being folded, reversed, or simply
// carried through untouched.
function applyToBase(baseText, hunks) {
  const ordered = [...hunks].sort((a, b) => b.oldStart - a.oldStart);
  let trailingNL = baseText.endsWith('\n');
  for (const h of ordered) {
    const { old, next } = noNewlineSides(h.lines);
    if (old || next) trailingNL = !next;
  }
  const stripped = stripTrailingNewline(baseText);
  const lines = stripped.split('\n');
  for (const h of ordered) {
    const want = h.lines.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => l.slice(1));
    const at = h.oldStart - 1;
    for (let i = 0; i < want.length; i++) if (lines[at + i] !== want[i]) return null;
    const repl = h.lines.filter((l) => l[0] === ' ' || l[0] === '+').map((l) => l.slice(1));
    lines.splice(at, want.length, ...repl);
  }
  return lines.join('\n') + (trailingNL ? '\n' : '');
}

// Strip text's OWN trailing newline before splitting, so `lines` indexes
// exactly the way `diff`'s oldStart/newStart do (line N is line N, whether or
// not the file ends with a newline) — the phantom trailing '' that a plain
// `text.split('\n')` leaves for a newline-terminated string is one more place
// this information silently rode along uninspected.
function stripTrailingNewline(text) {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

// Re-base the stored hunk anchors (proposals.hunks_json) by the same delta
// `applyToBase` just folded into `base[path]`. Anchors are stored in base's
// own line-number coordinate system (baseRange, above) — mintHunkId's own
// comment used to say that system was fixed once the proposal opened, which
// this task made false: an incremental accept advances base_json on that
// path, and every hunk further down the file shifts by whatever the folded
// hunk added or removed. Left uncorrected, the next read's overlap-match
// against the recomputed (and now genuinely shifted) hunks either finds
// nothing — minting a fresh id and orphaning the reviewer's thread on that
// hunk — or, worse, drifts far enough to overlap a NEIGHBOUR's range instead,
// silently moving the thread onto the wrong content. Measured: folding an
// 8-line insertion moved the next hunk from base lines {16,21} to {24,29};
// an anchor left at {16,21} overlaps that by -3 (no match at all).
//
// `folded` is the accepted-and-successfully-applied hunks for ONE path (the
// only ones that actually moved base — a reject never touches base_json, so
// it never shifts anything). Only anchors strictly AFTER a folded hunk's own
// start move; the folded hunk's own anchor (if still on record) sits exactly
// AT that start and is left alone — it no longer corresponds to a live hunk
// at all, and stays as an orphan the same way any other unmatched anchor does.
function shiftAnchors(anchors, path, folded) {
  if (!folded.length) return anchors;
  const shifted = {};
  for (const [id, a] of Object.entries(anchors)) {
    if (a.path !== path) { shifted[id] = a; continue; }
    let delta = 0;
    for (const h of folded) if (h.oldStart < a.start) delta += h.newLines - h.oldLines;
    shifted[id] = delta ? { ...a, start: a.start + delta, end: a.end + delta } : a;
  }
  return shifted;
}

// Decide a SUBSET of a change-set's hunks. Anything not named in `decisions`
// is left UNDECIDED and stays in the diff, which is what lets a copy-edit run
// over a week instead of being one atomic submit.
//
// decisions: {hunkId: 'accept'|'reject'}; anything else (including omitted) is
// undecided here — NOT a reject. That is the one thing that differs from
// resolveProposal's contract, and it is why that stays a separate function
// below rather than an optional flag on this one: a caller that keeps sending
// the old "everything omitted means reject" mental model at this function
// would silently reject hunks that were never meant to be decided yet.
// A call that decides NOTHING does nothing: no pre-write snapshot, no rewrite
// of the row, no audit row — see the partition below for why that is a
// security property and not a micro-optimisation. Ids naming no hunk in the
// current diff (and values that are neither 'accept' nor 'reject') come back
// in `unknown`, or as an error when they were the whole request.
//
// `alwaysClose` is private — not part of resolveHunks' documented signature,
// and every existing caller (internal or external) omits it, so its default
// leaves resolveHunks' own, incremental behaviour exactly as documented:
// `status` stays 'open' while anything is still pending. resolveProposal
// passes it, because ITS contract is the opposite one and always has been —
// decide every current hunk in one call and close, whether or not some of
// those decisions turned into a conflict. Before this, a conflicted hunk left
// even a BATCH resolve open forever: the (project, author_key) slot never
// freed, so the agent's next propose_edit silently extended an
// already-reviewed row, and the reviewer's own decision — that the conflict
// stays as the live document's own text — was never recorded.
export async function resolveHunks(projectId, proposalId, decisions, principal, expectedVersion = null, { alwaysClose = false } = {}) {
  // Serialized per proposal: the status check below is a check-then-act, and
  // two concurrent resolves would otherwise both pass it and apply hunks twice.
  // proposalDetail is the re-read of the proposal state inside the lock.
  //
  // Serialized against the AUTHOR as well, which the resolve lock alone cannot
  // do: proposeEdit holds `propose:<project>:<key>` and this held only
  // `resolve:<id>`, so a propose_edit could land anywhere inside this function.
  // Landing after the status UPDATE below, it wrote into a row this call had
  // just closed and returned success to the agent, whose content then sat in a
  // resolved proposal nobody will review; landing between proposalDetail's read
  // and the apply, it replaced proposed_json with content the reviewer never
  // saw, which the reviewer's own decisions were then applied over — the version
  // check protects the reviewer's READ, not the agent's WRITE. Holding the
  // authoring lock leaves only the two safe orderings: a propose that gets in
  // first is part of the diff (and the reviewer's stale version is refused), and
  // one that arrives after finds no open row and opens a NEW proposal, so the
  // agent's write survives either way.
  //
  // The nesting order is always authoring-then-resolve and proposeEdit takes
  // the authoring lock alone, so there is no cycle to deadlock on. The row is
  // read before either lock because author/author_key do not change once
  // stamped; the residual is a row predating author_key whose first propose_edit
  // stamps it — for that one call the two keys can differ, and the
  // `status='open'` predicate in proposeEdit is what still catches it.
  const who = await q.get('SELECT author, author_key FROM proposals WHERE id=? AND project_id=?', proposalId, projectId);
  if (!who) return { error: 'not found' };
  return withLock(`propose:${projectId}:${who.author_key ?? who.author}`, () => withLock(`resolve:${proposalId}`, async () => {
    const detail = await proposalDetail(projectId, proposalId);
    if (!detail) return { error: 'not found' };
    if (detail.status !== 'open') return { error: `proposal already ${detail.status}` };
    // Re-read inside the lock and compare against the version the reviewer
    // actually read. Required, not optional: a decision made against an unknown
    // diff is exactly the case this exists to refuse.
    if (expectedVersion !== detail.version) {
      return {
        error: expectedVersion == null
          ? 'this proposal must be resolved against the version you read: re-open it and apply again'
          : 'the proposal changed after you read it — re-read the diff and apply again',
        code: 'stale',
        version: detail.version,
      };
    }

    // ---- what, if anything, is being decided ----
    //
    // Partitioned BEFORE any work happens, which is the whole of this
    // function's cost discipline. The partition used to live inside the apply
    // loop, underneath an UNCONDITIONAL `takeSnapshot` — and a snapshot writes
    // the full text of every file in the project into the database. A call
    // deciding nothing therefore paid that price and, deciding nothing, left
    // base_json and proposed_json byte-identical, so the version did not move
    // and the IDENTICAL request replayed for ever. Measured: ten
    // empty-decision calls wrote ten snapshots and 2,000,480 bytes with the
    // version unmoved, and at TEXFLEET_SNAPSHOT_KEEP=5 six of them evicted a
    // labelled 'BEFORE-THE-BIG-DELETE' row — a member could throw a project's
    // whole retained revert history away through the review UI's own route,
    // and nothing in the audit log told it apart from ordinary review.
    // `TEXFLEET_RESOLVE_QUOTA` on the route bounds the replay; this bounds the
    // cost of each call to what it actually decides.
    const live = new Set(detail.files.flatMap((f) => f.hunks).map((h) => h.id));
    // Keys naming no hunk in the CURRENT diff, or carrying a value that is
    // neither 'accept' nor 'reject'. Both used to fall through the filters
    // below as silent no-ops indistinguishable from a call that deliberately
    // decided nothing, so a client sending a stale id — or the string
    // 'Accept' — got a 200 saying the change-set was untouched and no hint as
    // to why. They are reported instead: as an error when they are ALL the
    // request had (nothing was decided and the caller believes otherwise), and
    // as `unknown` alongside the outcome when some other hunk was genuinely
    // decided in the same call.
    const unknown = Object.keys(decisions).filter(
      (id) => !live.has(id) || (decisions[id] !== 'accept' && decisions[id] !== 'reject'));

    const planned = [];
    for (const f of detail.files) {
      const accepted = f.hunks.filter((h) => decisions[h.id] === 'accept');
      const rejected = f.hunks.filter((h) => decisions[h.id] === 'reject');
      const undecided = f.hunks.filter((h) => decisions[h.id] !== 'accept' && decisions[h.id] !== 'reject');
      // A path with nothing decided on it this round is left out entirely, so
      // its base, its proposed text and its whole diff stay exactly as they
      // were — the same outcome the loop's old `continue` produced, decided
      // before the snapshot rather than after it.
      if (accepted.length || rejected.length) planned.push({ f, accepted, rejected, undecided });
    }

    if (!planned.length && !alwaysClose) {
      // Nothing is being decided, so nothing may be written: no snapshot, no
      // rewrite of base_json/proposed_json/hunks_json (which was unconditional
      // and is a pure JSON round-trip on such a call), and no audit row saying
      // '0 applied, 0 conflicts' over and over. The reply still describes the
      // change-set, so an empty-decisions call stays the byte-for-byte no-op
      // #TC1b pins rather than becoming an error.
      //
      // `alwaysClose` is excluded deliberately: resolveProposal's contract is
      // "I decided every hunk that existed", and a proposal whose recomputed
      // diff is already empty has none to decide — it must still CLOSE, which
      // is Ruling 7's bug (a batch resolve that leaves the row open holds the
      // (project, author_key) slot for ever). That path falls through below
      // and writes identical JSON, which is the price of one honest close.
      if (unknown.length) {
        return {
          error: 'nothing was decided: no hunk in this change-set matches the ids sent, or the decisions were not "accept" or "reject"',
          unknown,
        };
      }
      // structuredPatch returns no hunks only when the two texts are equal, so
      // a path with an empty hunk list is exactly a SETTLED one — the same
      // answer `nextBase[path] === nextProposed[path]` gives below, reached
      // without re-reading or re-parsing the row.
      return {
        id: proposalId, status: 'open', outcome: {}, author: detail.author,
        paths: detail.files.filter((f) => !f.hunks.length).map((f) => f.path),
        remaining: detail.files.reduce((n, f) => n + f.hunks.length, 0),
      };
    }

    // The pre-write snapshot, taken HERE, above the loop, gated on the round
    // containing at least one ACCEPT.
    //
    // It used to be taken LAZILY, from inside the loop, at the single line
    // about to write to the live document: `if (changed) { await
    // snapshotBeforeWriting(); ... setTextContent(...) }`. That put an `await`
    // between this loop's read of the live document (`getTextContentChecked`,
    // below) and its write back (`setTextContent`) — and that sequence used to
    // be entirely synchronous, one tick, no window. takeSnapshot walks every
    // text file in the project and awaits two INSERTs, so the window scaled
    // with project size, not with the hunk being applied. The two locks held
    // around this whole function (`propose:<project>:<key>` and
    // `resolve:<id>`) exclude another resolve and a propose_edit; they exclude
    // nothing else — not the sync WebSocket, not MCP write_file, not the
    // assistant, not a git pull. Anything any of those did to this path's
    // Y.Doc during that window was silently discarded: `text` was already read
    // before the await, and `setTextContent` replaces the WHOLE document with
    // whatever `text` holds, however stale by the time it finally runs. That
    // fails toward lost keystrokes — the exact class of loss this codebase
    // built its shutdown drain to prevent — and it must not be reachable here
    // either.
    //
    // Gating on "at least one accept PLANNED" is deliberately coarser than
    // "the loop actually wrote something", which is what the lazy version
    // effectively asked. A round whose every planned accept turns out to
    // conflict — a live-text conflict, a path the project no longer has, a
    // path that stopped being valid UTF-8 — now takes a snapshot it would
    // previously have skipped. That is the accepted cost of closing the
    // window: one snapshot for a round that genuinely attempted a write, and
    // the route is metered (TEXFLEET_RESOLVE_QUOTA), so it is bounded. What
    // must not regress: a round that decides nothing returns above, before
    // this line, and never reaches here; a pure-reject round has no entry in
    // `planned` with `accepted.length`, so `planned.some(...)` below is false
    // and it still takes none.
    //
    // One case the cost above does not enumerate, because it is dead under the
    // current locks: a round that aborts mid-loop on a stale re-read has
    // already paid for this snapshot without writing, recording an outcome or
    // auditing. Both proposalDetail's hunks and the later fresh row read happen
    // inside the same held propose/resolve locks, so nothing can rewrite
    // base_json or proposed_json between them and the branch is unreachable —
    // but if a future change ever lets a writer in there, this is the second
    // thing that gets coarser, not just the first. #TC7 pins both of those at zero and now also
    // pins the new "every accept conflicts" case at exactly one.
    //
    // No trailing flushProject after this, unlike the lazy version had.
    // takeSnapshot flushes the project as the very first thing it does
    // (history.js) — true of every version of takeSnapshot back to the first
    // commit that defined it — so a second flush right after it returns has
    // never made the snapshot any fresher than takeSnapshot already made it.
    // It cannot make the reads below any fresher either: getTextContentChecked
    // answers from the live Y.Doc directly whenever a doc is open, never from
    // disk, so disk staleness is invisible to this function. The only thing an
    // extra flush here ever did was push this project's OTHER open files to
    // disk a little sooner than their own 400 ms debounce — a nicety nothing
    // in this function reads, since every consumer that reads a project's
    // files off disk (a compile, a delete, a pull, a restore) takes its own
    // flush at its own call site.
    if (planned.some((p) => p.accepted.length)) {
      await takeSnapshot(projectId, principal, `pre-proposal-${proposalId}`);
    }

    // The row's own base_json/proposed_json, read fresh inside the lock — the
    // text maps applyToBase rewrites. `detail.files[].hunks` (from
    // proposalDetail above) is the diff computed against these same two maps,
    // so a hunk's oldStart always lines up with `base[path]` exactly.
    //
    // hunks_json travels too, and for the same reason: it is read AFTER
    // proposalDetail's own call above, which already re-matched it against
    // THIS base — the anchors this function is about to shift are the
    // freshest ones on record, not whatever the row held before this call.
    const row = await q.get('SELECT base_json, proposed_json, hunks_json FROM proposals WHERE id=?', proposalId);
    const base = JSON.parse(row.base_json);
    const proposed = JSON.parse(row.proposed_json);
    const nextBase = { ...base };
    const nextProposed = { ...proposed };
    let anchors = {};
    try { anchors = row.hunks_json ? JSON.parse(row.hunks_json) : {}; } catch { /* corrupt: proposalDetail re-mints on the next read */ }

    const outcome = {};
    // Paths the apply refused to touch because the file on disk is not valid
    // UTF-8. Reported, never silent: this is the same class as `held` on a git
    // pull, and a reviewer who pressed accept has to be told their decision did
    // not land.
    const undecodable = [];
    let acceptedCount = 0;

    // One project-tree walk for the whole resolve, not one per file: a
    // proposal may touch up to TEXFLEET_PROPOSAL_MAX_FILES (200) paths, and
    // `listFiles` is a synchronous recursive readdirSync/lstatSync walk — 200
    // of those on the single event loop, while holding both the
    // `propose:<project>:<key>` and `resolve:<id>` locks, is the kind of cost
    // this function cannot pay per path. `listFiles` is not async (it returns
    // a plain array), so no `await` either — matching every other call site.
    const onDisk = new Set(listFiles(projectId).map((x) => x.path));

    // Only the paths something was decided on; a path nothing was decided on
    // this round is not in `planned` at all, so base/proposed and its whole
    // diff are left exactly as they were.
    for (const { f, accepted, rejected, undecided } of planned) {
      // A path the project no longer has is a conflict for an ACCEPT, never a
      // create — accepting a stale suggestion must not bring back a file
      // somebody deliberately deleted, since setTextContent would happily
      // create it, having no notion of a file that used to exist. This is
      // deliberately narrower than "any decision on a missing path": a REJECT
      // against the same missing path is perfectly satisfiable — it writes
      // nothing and simply folds the hunk out of `proposed`, the same as it
      // would for any other path — so forcing it to conflict too would mean
      // such a hunk could never be resolved at all (accept conflicts, reject
      // conflicts, the change-set never closes). A file-less path with only
      // rejects decided falls straight through to the pure-reject branch
      // below, which never reads the live document anyway.
      if (accepted.length && !onDisk.has(f.path)) {
        for (const h of accepted) outcome[h.id] = 'conflict';
        for (const h of rejected) outcome[h.id] = 'rejected';
        // Nothing landed (appliedOk is empty in spirit) so base' does not
        // move; proposed' keeps the conflicted accepts and the undecided
        // hunks, and drops only what was actually rejected — the same shape
        // the real apply-and-conflict path below folds with.
        const newBase = applyToBase(base[f.path] ?? '', []);
        const newProposed = applyToBase(base[f.path] ?? '', [...undecided, ...accepted]);
        if (newBase === null || newProposed === null) {
          return { error: 'the base changed underneath this change-set', code: 'stale' };
        }
        nextBase[f.path] = newBase;
        nextProposed[f.path] = newProposed;
        continue;
      }

      if (!accepted.length) {
        // Pure reject(s): nothing to apply to the live document, so no read of
        // it and no lossy check either — a rejected hunk on an undecodable file
        // is still a legitimate decision ("keep what's on disk"). Folding it out
        // of `proposed` is a pure rewrite of the frozen base/proposed text. This
        // also covers a path that no longer exists on disk at all: a reject
        // needs no read of the live document either way, so a deleted file is
        // no different from an undecodable one here.
        for (const h of rejected) outcome[h.id] = 'rejected';
        const newBase = applyToBase(base[f.path] ?? '', []);
        const newProposed = applyToBase(base[f.path] ?? '', undecided);
        if (newBase === null || newProposed === null) {
          return { error: 'the base changed underneath this change-set', code: 'stale' };
        }
        nextBase[f.path] = newBase;
        nextProposed[f.path] = newProposed;
        continue;
      }

      let text = '';
      let lossy = false;
      try { ({ text, lossy } = getTextContentChecked(projectId, f.path)); } catch { text = ''; lossy = false; }
      // proposeEdit refuses to open a proposal against such a file, so this is
      // the case where the file BECAME undecodable afterwards — a git pull
      // writes non-UTF-8 bytes straight to disk with writeFileContent + dropDoc,
      // deliberately bypassing the CRDT, so it is reachable rather than
      // theoretical. Applying here would diff the reviewer's accepted hunk
      // against U+FFFD and write the replacement characters over the file.
      if (lossy) {
        undecodable.push(f.path);
        for (const h of accepted) outcome[h.id] = 'conflict';
        for (const h of rejected) outcome[h.id] = 'rejected';
        // Neither accept nor reject is folded: base/proposed stay untouched for
        // this path, so every one of its hunks — accepted-but-failed and
        // rejected alike — is still there to decide again once the file is
        // writable, per the recovery note below.
        continue;
      }
      // apply bottom-up so earlier hunks' line shifts don't disturb later ones
      const appliedOk = [];
      const conflicted = [];
      let changed = false;
      for (const h of [...accepted].sort((a, b) => b.oldStart - a.oldStart)) {
        const next = applyHunk(text, h);
        if (next === null) {
          outcome[h.id] = 'conflict';
          conflicted.push(h);
        } else {
          text = next;
          outcome[h.id] = 'applied';
          appliedOk.push(h);
          acceptedCount++;
          changed = true;
        }
      }
      for (const h of rejected) outcome[h.id] = 'rejected';
      // A path the store will not write (an older proposal authored before the
      // path rules tightened) must fail as a per-file 'conflict', not as a throw
      // out of the whole resolve — that 500'd the reviewer's accept and left the
      // proposal open forever, so its other files could never land either.
      if (changed) {
        // The first (and only) place this function writes to a document. The
        // snapshot that protects this write was already taken ABOVE the loop
        // (see the comment there), before `text` was read a few lines up — not
        // here, and not lazily on the first write, because that lazy call is
        // exactly the `await` that opened this function's lost-update window.
        // Nothing may await between that read and this write: not in this
        // branch, and not anywhere else in this iteration or an earlier one.
        try {
          // The reviewer (principal) is who AUTHORISED this write and stays
          // the row's principal; detail.author — the proposal's own display
          // principal, fixed at open time — is who SUGGESTED the text being
          // applied. Before this both were folded into one field, so an
          // agent's or a coauthor's accepted edit was audited as the
          // reviewer's own write.
          setTextContent(projectId, f.path, text, principal, { suggestedBy: detail.author });
        } catch {
          for (const h of appliedOk) outcome[h.id] = 'conflict';
          conflicted.push(...appliedOk);
          acceptedCount -= appliedOk.length;
          appliedOk.length = 0;
        }
      }
      // base' folds in only what actually landed on the live document;
      // proposed' keeps everything else that isn't a REJECT — a hunk that
      // failed to apply (a live-text conflict) must NOT be folded into the
      // base, but it must also not vanish from the diff, or the reviewer's
      // accept would silently do nothing and never be asked again.
      const newBase = applyToBase(base[f.path] ?? '', appliedOk);
      const newProposed = applyToBase(base[f.path] ?? '', [...appliedOk, ...undecided, ...conflicted]);
      if (newBase === null || newProposed === null) {
        return { error: 'the base changed underneath this change-set', code: 'stale' };
      }
      nextBase[f.path] = newBase;
      nextProposed[f.path] = newProposed;
      // Only appliedOk moved base — undecided and conflicted hunks left it
      // exactly where it was, so there is nothing for THEM to shift.
      anchors = shiftAnchors(anchors, f.path, appliedOk);
    }

    await q.run('UPDATE proposals SET base_json=?, proposed_json=?, hunks_json=? WHERE id=?',
      JSON.stringify(nextBase), JSON.stringify(nextProposed), JSON.stringify(anchors), proposalId);

    // What's left is whatever still shows up in the diff between the rewritten
    // base and proposed — the same computation proposalDetail does, run here
    // directly rather than paying for another full read-and-anchor-rewrite.
    let remaining = 0;
    for (const path of Object.keys(nextProposed)) {
      remaining += structuredPatch(path, path, nextBase[path] ?? '', nextProposed[path], '', '', { context: 2 }).hunks.length;
    }
    // Closing is two different questions now. `remaining === 0` is
    // resolveHunks' own — nothing is left undecided, and a proposal
    // half-settled across several calls is not that yet, so it stays 'open'
    // and resolved_at/resolution_json stay unset. `alwaysClose` is
    // resolveProposal's: it decided every hunk that existed when it read the
    // proposal, by definition, so it closes regardless of what `remaining`
    // says — exactly what it did before this task, when there was no
    // incremental path and every resolve closed unconditionally. A hunk that
    // came back 'conflict' still keeps base' and proposed' apart for that
    // path (the fold above deliberately did not touch it), so `remaining` can
    // be > 0 on an alwaysClose call; CLOSING is not the same claim as
    // SETTLING, and `paths` below is still the one that says which files
    // actually settled.
    const closing = remaining === 0 || alwaysClose;
    const status = closing ? (acceptedCount > 0 ? 'applied' : 'rejected') : 'open';
    // resolution_json ends up holding only the LAST call's decisions rather
    // than the whole incremental history, because everything an earlier call
    // folded away is, by design, no longer part of the diff proposalDetail
    // would show — there is nothing left to attach an earlier round's outcome
    // to. That is unchanged from before; only WHEN a call closes is new here.
    if (closing) {
      await q.run("UPDATE proposals SET status=?, resolved_at=datetime('now'), resolution_json=? WHERE id=?", status, JSON.stringify(outcome), proposalId);
    }
    audit(principal, projectId, 'resolve_proposal',
      `${proposalId}: ${acceptedCount} applied, ${Object.values(outcome).filter((v) => v === 'conflict').length} conflicts, ${remaining} remaining`
      + (undecodable.length ? `, ${undecodable.length} not valid UTF-8 (${undecodable.join(', ')})` : ''));
    // `author` and `paths` ride along so a caller can tell WHOSE proposal this
    // was and which files it SETTLED. The git bridge is the first such caller:
    // a resolved `git:origin` proposal retires those paths from the list of
    // things a pull could not reconcile, whether the reviewer accepted the
    // remote's version or rejected it in favour of their own.
    //
    // "Settled" now means what it has to mean once a change-set can be decided
    // piecemeal: no hunk left pending for that path, i.e. base' and proposed'
    // agree. That subsumes the old rule ("no hunk came back 'conflict'") —
    // a lingering conflict is exactly a hunk that keeps base' and proposed'
    // apart — while also correctly excluding a path nothing was decided on
    // this round, which the old per-round outcome map could not distinguish
    // from "decided and clean" once decisions stopped covering every hunk.
    const settled = Object.keys(nextProposed).filter((path) => nextBase[path] === nextProposed[path]);
    const res = { id: proposalId, status, outcome, author: detail.author, paths: settled, remaining };
    // Only present when it happened, so a caller cannot read an empty array as
    // reassurance it never checked for. `note` says it in a sentence, because
    // the outcome map alone reads as an ordinary context conflict and the cause
    // here is entirely different.
    if (undecodable.length) {
      res.undecodable = undecodable;
      res.note = `${NOT_UTF8} — the accepted hunks in ${undecodable.join(', ')} were NOT applied`;
    }
    // Same rule, same reason: present only when it happened. Reaching here
    // with any of these means the call DID decide something as well (a call
    // that decided nothing returned above — the one exception being
    // resolveProposal's alwaysClose, which builds its decisions from the live
    // hunks and so can never carry an unrecognised one). They are the part of
    // the request that did nothing: a stale id, or a value that is not
    // 'accept' or 'reject'. Reporting them is what stops them being
    // indistinguishable from hunks the caller chose to leave undecided.
    if (unknown.length) res.unknown = unknown;
    return res;
  }));
}

// Decide EVERY hunk at once and close the change-set: the batch contract the
// review overlay has always had, where anything omitted counts as a reject —
// and unconditionally, the way this function did before resolveHunks existed.
// `alwaysClose: true` is what makes that still true: without it, a proposal
// where every hunk conflicted (a drifted live document, say) would come back
// from resolveHunks with `remaining > 0` — a genuinely still-pending hunk by
// resolveHunks' own, correct rule — and THIS function would then close over
// nothing, leaving the row 'open' forever despite having just decided every
// hunk it had. That silently kept the (project, author_key) slot occupied
// (the next propose_edit extended an already-"reviewed" row instead of
// opening a new one) and dropped the reviewer's own recorded decision.
export async function resolveProposal(projectId, proposalId, decisions, principal, expectedVersion = null) {
  const detail = await proposalDetail(projectId, proposalId);
  if (!detail) return { error: 'not found' };
  const full = {};
  for (const h of detail.files.flatMap((f) => f.hunks)) full[h.id] = decisions[h.id] === 'accept' ? 'accept' : 'reject';
  const res = await resolveHunks(projectId, proposalId, full, principal, expectedVersion, { alwaysClose: true });
  const { remaining, ...rest } = res;
  return rest;
}
