// MCP surface (streamable HTTP, stateless). Every tool call is authenticated
// by a project-scoped bearer token and lands in the audit log as the agent.
import { renameProjectFile } from './rename.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { gitPush, gitPull, gitStatus } from './gitbridge.js';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { q, audit } from './db.js';
import { listFiles, isTextPath, readFileContent, deleteFile, pathKind, safePath, NOT_UTF8, toolErrorMessage } from './store.js';
import { setTextContent, getTextContentChecked, dropDoc, flushProject } from './ydocs.js';
import { compileProject, lastCompile, latestPdfPath, renderPdfPage } from './compile/compiler.js';
import { takeSnapshot, listSnapshots, diffSnapshots, restoreSnapshot } from './history.js';
import { proposeEdit, listProposals, proposalDetail, proposalOwnership } from './proposals.js';
import { createThread, replyThread, resolveThread, listThreads, commentOnHunk, commentMeter, COMMENT_MAX_CHARS } from './comments.js';
import { hashToken, getProject } from './api.js';
import { opQuota, SYNCTEX_QUOTA } from './importquota.js';
import { synctexView } from './compile/synctex.js';
import { buildSourceFor, syncTexMissMessage } from './assistant/tools.js';
import { hasSourceMap } from './docformat.js';
import { tokenExpired, agentWriteRefusal } from './api.js';
import { event } from './events.js';

async function authenticate(req) {
  const auth = req.headers['authorization'] ?? '';
  const m = /^Bearer (.+)$/.exec(auth);
  // No credential, no query: the 401 for a missing or malformed header is free,
  // and must stay ahead of the SELECT so an unauthenticated flood cannot spend
  // the database's single pg connection.
  if (!m) return null;
  const row = await q.get('SELECT * FROM tokens WHERE token_hash=?', hashToken(m[1]));
  if (!row) return null;
  // Deactivating an account SUSPENDS the tokens it minted rather than deleting
  // them: the flag is reversible and deleting is not, and an admin who
  // deactivates the wrong account (the user list identifies people by an
  // 8-character id) would otherwise destroy every agent that person ever minted
  // — in every project, including ones the admin cannot see. Re-enabling the
  // account restores them. A token whose minter predates `created_by` has no
  // attributable minter and is unaffected, which is the same "report, never
  // guess" rule the rest of this column follows.
  // Expired, suspended and revoked are three different things and answer
  // differently, because an operator has to be able to tell them apart: a
  // revoked token is gone and needs a new one, a suspended token comes back
  // when an administrator re-enables its minter, and an expired token is
  // rotated in place — same row, same name, same proposal slot.
  if (tokenExpired(row)) return { expired: true, at: row.expires_at };
  if (row.created_by) {
    const minter = await q.get('SELECT disabled FROM users WHERE id=?', row.created_by);
    if (minter?.disabled) return { suspended: true };
  }
  await q.run("UPDATE tokens SET last_used_at=datetime('now') WHERE id=?", row.id);
  return { id: row.id, name: row.name, projectId: row.project_id, scopes: new Set(row.scopes.split(',')) };
}

function text(s) {
  return { content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) }] };
}

// Per-token, not per-principal: two agents sharing a token NAME would otherwise
// share one bucket — the same split compileProject makes for exactly this reason.
// Every one of these drives a credentialed network round trip against someone
// else's server, holds the per-project bridge lock while it runs, and can be
// called in a loop by a model that has decided to keep trying.
const GIT_QUOTA = Number(process.env.TEXFLEET_GIT_QUOTA ?? 60);

const MCP_LIMIT = { rateLimit: { max: Number(process.env.TEXFLEET_MCP_RATE ?? 600), timeWindow: '1 minute' } };

// Two tools amplify far beyond their request size, so they get a budget of their
// own on top of the per-IP ceiling — keyed on the TOKEN, like the compile and
// git ones, because two agents sharing a token NAME would otherwise share a
// bucket. `snapshot` writes the full text of every file in the project into the
// database, which is why the identical REST route is metered at exactly 60;
// `search_project` reads and scans every text file in the project per call.
//
// `snapshot` is not the only tool that takes one: delete_file, rename_file and
// restore_snapshot each take a full-project snapshot first, and every snapshot
// prunes the oldest past TEXFLEET_SNAPSHOT_KEEP. Unmetered, a write-scoped
// token renaming a file back and forth could push every earlier snapshot out
// of history in seconds — the revert path itself, gone. So all four draw on
// this one bucket, charged only when a snapshot is about to be taken.
const SNAPSHOT_QUOTA = Number(process.env.TEXFLEET_SNAPSHOT_QUOTA ?? 60);
const SEARCH_QUOTA = Number(process.env.TEXFLEET_SEARCH_QUOTA ?? 300);
// Smaller than search's, because a manifest is heavier than a search: it reads
// every byte INCLUDING binaries, where search skips them. A sync loop needs one
// call per reconciliation, not one per file, so 120 is generous for the use.
const MANIFEST_QUOTA = Number(process.env.TEXFLEET_MANIFEST_QUOTA ?? 120);
const PROPOSE_QUOTA = Number(process.env.TEXFLEET_PROPOSE_QUOTA ?? 120);

function buildServer(agent) {
  const server = new McpServer({ name: 'texfleet', version: '0.1.0' });
  const principal = `agent:${agent.name}`;
  // One guard around EVERY tool. The SDK answers a handler's throw with the
  // error's message verbatim, and node's fs messages name the absolute path
  // under TEXFLEET_DATA: read_file on a missing name told a read-only token
  // `ENOENT: … open '/var/lib/texfleet/projects/<id>/files/nope.tex'`, and
  // write_file beneath a file did the same with EEXIST — while REST and the
  // assistant, calling the same store and ydocs functions, answered in words.
  // A try/catch per tool is how those two were missed, so the guard is
  // installed on the instance instead: every registration below, and any added
  // later, goes through it without having to remember. The original is logged;
  // the agent gets toolErrorMessage's words, or a fixed sentence for anything
  // that was not written for it (store.js). #ORE1, #ORE2.
  for (const method of ['tool', 'registerTool']) {
    const register = server[method].bind(server);
    server[method] = (name, ...rest) => {
      const handler = rest.pop();
      return register(name, ...rest, async (...args) => {
        try { return await handler(...args); }
        catch (err) {
          console.error(`[mcp] ${name} failed on ${agent.projectId}:`, err?.stack ?? err);
          return { ...text({ error: toolErrorMessage(err) }), isError: true };
        }
      });
    };
  }
  // The proposal slot is keyed on the TOKEN, not on the display principal:
  // token names are chosen by whoever mints them and are not identities.
  const authorKey = `token:${agent.id}`;
  const pid = agent.projectId;
  const can = (s) => agent.scopes.has(s);
  const snapshotBudget = () => {
    const budget = opQuota('snapshot', `token:${agent.id}`, SNAPSHOT_QUOTA);
    return budget.ok ? null : { error: 'snapshot quota reached — this tool takes a snapshot first; try again shortly', retry_after: budget.retry_after };
  };

  if (can('read')) {
    // Every tool that DISCLOSES project content writes an audit row. read_file
    // did and these did not, so the log read as though an agent that had
    // enumerated the project, searched it, pulled the compile log and diffed its
    // history had read nothing at all. Attribution for every agent-visible
    // action is the product's stated invariant, and disclosure is an action.
    server.tool('list_files', 'List all files in the project — the prose (.tex, or .md for a Markdown project), and the code that builds it (Makefile, R, Python, …). Each entry has `text: true` when it is readable and writable as text.', {}, async () => {
      const files = listFiles(pid);
      audit(principal, pid, 'list_files', `${files.length} files`);
      return text(files);
    });

    server.tool('read_file', 'Read a text file from the project. Code and build files count: reading the script behind a table is often the only way to know what the paper actually did.',
      { path: z.string() },
      async ({ path }) => {
        audit(principal, pid, 'read_file', path);
        // A file whose bytes do not survive a UTF-8 round trip decodes to
        // U+FFFD wherever they were. Handing that string over looks like the
        // file and is not: the ordinary next step is read, edit, write_file,
        // which commits the replacement characters permanently — the same
        // corruption ydocs.js stopped in the editor, arriving through the
        // surface that is supposed to be safe. Refused, as a binary already is,
        // and the recovery is to replace the file with a UTF-8 version.
        const { text: content, lossy } = getTextContentChecked(pid, path);
        if (lossy) return text({ error: NOT_UTF8, path, recovery: 'write_file with UTF-8 content over this path replaces it and makes it readable and editable again' });
        return text(content);
      });

    server.tool('project_manifest',
      'Every file in the project with a sha256 of its bytes — one call, enough to work out exactly what differs from a local copy without reading each file. Hash the same way on your side (sha256 of the raw bytes) and compare. Use this before syncing rather than reading files one by one.',
      {},
      async () => {
        // Metered like search_project, and for the same reason: it reads every
        // byte in the project. Heavier, in fact — search skips binaries and this
        // hashes them — so it gets the smaller of the two budgets.
        const budget = opQuota('manifest', `token:${agent.id}`, MANIFEST_QUOTA);
        if (!budget.ok) return text({ error: 'manifest quota reached — try again shortly', retry_after: budget.retry_after });
        // The sync barrier every compile and snapshot takes, for the same
        // reason. This tool hashes readFileContent — the DISK mirror — while
        // read_file, write_file and search_project work on the live Y.Doc, and
        // ydocs.js mirrors to disk on a 400 ms debounce. The documented
        // reconcile loop is write_file then project_manifest, so inside that
        // window the manifest reported sha256 of the PREVIOUS bytes: the agent
        // sees a mismatch it just fixed and either rewrites, or overwrites its
        // local copy from a stale read.
        flushProject(pid);
        const files = listFiles(pid).map((f) => {
          // listFiles, not projectFiles: the display view, which hides a .pdf
          // whose .tex sibling exists and skips names TeX wrote that cannot be
          // addressed. Those are build products — a sync should neither pull
          // them down into a working copy nor propose deleting them here, since
          // the next compile writes them again.
          let sha256 = null;
          try { sha256 = createHash('sha256').update(readFileContent(pid, f.path)).digest('hex'); }
          catch { /* a file that vanished between listing and hashing */ }
          return { path: f.path, bytes: f.size ?? null, text: !!f.text, sha256 };
        });
        audit(principal, pid, 'project_manifest', `${files.length} file(s)`);
        return text({ files, count: files.length });
      });

    server.tool('search_project', 'Search project text files for a string; returns matches with file, line number, and line text',
      { query: z.string() },
      async ({ query }) => {
        const budget = opQuota('search', `token:${agent.id}`, SEARCH_QUOTA);
        if (!budget.ok) return text({ error: 'search quota reached — try again shortly', retry_after: budget.retry_after });
        const hits = [];
        for (const f of listFiles(pid)) {
          if (!f.text) continue;
          // Searching a lossy file still finds it — the undecodable bytes are a
          // few characters in an otherwise readable .bib, and dropping the file
          // silently would hide it from the one tool that could locate it. But
          // the matched line is the U+FFFD rendering, not the file, so every hit
          // from it says so; read_file on that path then refuses outright.
          const { text: content, lossy } = getTextContentChecked(pid, f.path);
          content.split('\n').forEach((lineText, i) => {
            if (lineText.toLowerCase().includes(query.toLowerCase()))
              hits.push({ file: f.path, line: i + 1, text: lineText.trim(), ...(lossy ? { lossy: true } : {}) });
          });
        }
        audit(principal, pid, 'search_project', `${query.slice(0, 80)} (${hits.length} hits)`);
        return text(hits.slice(0, 100));
      });
  }

  if (can('write')) {
    server.tool('write_file', 'Write full content of a text file. The edit merges live into any open editors, attributed to this agent, and is revertible via snapshots. NOTE: if the project has proposals-by-default enabled, the write is routed into your open proposal for human review instead of landing directly — the result tells you when that happened.',
      { path: z.string(), content: z.string() },
      async ({ path, content }) => {
        if (!isTextPath(path)) return text({ error: `not a text file: ${path} (binary assets are uploaded, not written)` });
        if ((await getProject(pid))?.proposals_default) {
          const res = await proposeEdit(pid, principal, path, content, null, authorKey);
          // Only a SUCCESS awaits review. proposeEdit answers {error} for a
          // refused path, the byte cap, the file cap, and — since the
          // status='open' guard — for the slot having been closed underneath
          // the call, which says in so many words that the edit was NOT saved.
          // Spreading the note across that told the agent its edit was recorded
          // and would be reviewed: the precise failure that guard exists to end,
          // reworded rather than closed.
          if (res.error) return text(res);
          return text({ ...res, routed_to_proposal: true, note: 'proposals-by-default is on: this edit awaits human review in the proposal' });
        }
        // The project ceiling, on the surface CLAUDE.md already claimed enforced
        // it. Measured before this: a 50 KB agent write landed on a project
        // whose 60 KB ceiling was already half spent. Checked only on the
        // branch that writes a FILE — a proposal has its own, smaller budget
        // (TEXFLEET_PROPOSAL_MAX_BYTES) and never touches the project tree.
        const tooBig = agentWriteRefusal(pid, path, content);
        if (tooBig) return text({ error: tooBig });
        setTextContent(pid, path, content, principal);
        return text({ ok: true, path });
      });

    server.tool('delete_file',
      'Delete a file from the project. Snapshots first, so it stays revertible from History. Destructive and not routed through proposals — ask the person you are working for before calling it.',
      { path: z.string() },
      async ({ path }) => {
        // Refused rather than routed on a proposals-by-default project. That
        // flag is the containment for imported content, and a proposal can
        // carry neither a binary nor a deletion — so silently "routing" a
        // delete would drop it on the floor while reporting success.
        if ((await getProject(pid))?.proposals_default) {
          return text({ error: 'this project routes agent changes through proposals, and a proposal cannot carry a deletion — a project member can delete the file in the browser' });
        }
        // Validate before the snapshot, so a refused path costs nothing —
        // the same order as the REST route this mirrors.
        try { safePath(pid, path); }
        catch (err) { return text({ error: String(err.message ?? err) }); }
        // Same two answers as the REST route, and for a sharper reason here: an
        // agent works from a listing it fetched some time ago, so it is the
        // caller MORE likely to name a path that has since gone. Letting the
        // EISDIR throw out of the tool also handed the agent node's message,
        // which names the server's absolute data directory.
        const kind = pathKind(pid, path);
        if (kind === 'dir') return text({ error: 'not a file: a directory cannot be deleted' });
        if (kind === null) return text({ error: `not found: ${path}` });
        const spent = snapshotBudget();
        if (spent) return text(spent);
        await takeSnapshot(pid, principal, 'pre-delete');
        deleteFile(pid, path);
        dropDoc(pid, path);   // else the cached Y.Doc flushes the file straight back
        audit(principal, pid, 'delete_file', path);
        return text({ ok: true, path });
      });

    server.tool('rename_file',
      'Rename a file, or move it to another folder (the new path may name directories that do not exist yet). Snapshots first, so it stays revertible from History. Comment threads follow the file, and renaming the root file repoints the project at the new name. Refused while an open proposal touches the file, and when the new path already exists. It does NOT rewrite references to the old name (\\input, \\includegraphics, \\bibliography) — use search_project and fix those yourself.',
      { from: z.string(), to: z.string() },
      async ({ from, to }) => {
        // Refused rather than routed, for delete_file's reason: a proposal
        // carries text for a path and cannot carry a rename.
        if ((await getProject(pid))?.proposals_default) {
          return text({ error: 'this project routes agent changes through proposals, and a proposal cannot carry a rename — a project member can rename the file in the browser' });
        }
        const res = await renameProjectFile(pid, from, to, principal, { beforeSnapshot: snapshotBudget });
        if (res.error) return text({ error: res.error, ...(res.retry_after ? { retry_after: res.retry_after } : {}) });
        return text(res);
      });

    server.tool('snapshot', 'Take a named snapshot of the project (do this before a multi-file edit run so it can be reverted as one unit)',
      { label: z.string().optional() },
      async ({ label }) => {
        const spent = snapshotBudget();
        if (spent) return text(spent);
        return text(await takeSnapshot(pid, principal, label ?? null));
      });

    server.tool('restore_snapshot', 'Revert all text files to a snapshot. NOTE: if the project has proposals-by-default enabled, the restore is routed into your open proposal for human review instead of landing directly — a restore can wipe human edits made since the snapshot, so it is reviewed like any other edit.',
      { snapshot_id: z.string() },
      async ({ snapshot_id }) => {
        if ((await getProject(pid))?.proposals_default) {
          // same routing write_file takes: each restored file becomes a proposed edit
          const files = [];
          const failed = [];
          let proposalId = null;
          // title stays null (as write_file's routing does): a non-null title
          // would COALESCE over the title of the agent's existing open proposal
          const res = await restoreSnapshot(pid, snapshot_id, principal, async (_pid, path, content) => {
            const res = await proposeEdit(pid, principal, path, content, null, authorKey);
            // Dropped silently before: a file the cap or a closed slot refused
            // vanished from the result, and the note below then said the whole
            // restore awaits review. Report what did not make it — and when
            // NOTHING did, say so instead of promising a review of nothing.
            if (res.error) { failed.push({ path, error: res.error }); return; }
            proposalId = res.proposal_id;
            files.push(path);
            // nothing is overwritten, so nothing to snapshot; binaries stay out
            // because a proposal is a TEXT review — routing them here would let
            // an agent write bytes no reviewer ever saw
          }, { snapshotFirst: false, binaries: false });
          if (!res) return text({ error: 'snapshot not found' });
          // Nothing proposed and nothing reverted: return before the audit row,
          // so the log and the reply agree rather than recording an attempt in
          // the past tense the caller is being told did not happen.
          if (!files.length && failed.length) {
            return text({ error: `nothing was proposed and nothing was reverted — ${failed[0].error}`, failed });
          }
          // audited as a proposal, NOT as a restore — no content was reverted
          audit(principal, pid, 'propose_restore', `${snapshot_id} -> ${proposalId ?? '(no files)'}`);
          // `skipped` is what binaries:false left behind — the snapshot's binary
          // blobs, and (since a text file whose bytes are not valid UTF-8 is
          // stored as one) files an agent would otherwise never hear about at
          // all. history.js was made to name them; discarding the object here
          // and answering with the generic sentence below was the same silent
          // omission one layer up.
          return text({ routed_to_proposal: true, proposal_id: proposalId, files,
            ...(failed.length ? { failed } : {}),
            ...(res.skipped?.length ? { skipped: res.skipped } : {}),
            note: `proposals-by-default is on: nothing was reverted yet — this restore awaits human review in the proposal. Text files only: a proposal reviews text, so ${res.skipped?.length ? `these were NOT included and are still at their current contents: ${res.skipped.join(', ')}` : 'binary assets in the snapshot are not part of it'} — ask a project member to restore those from History.` });
        }
        const res = await restoreSnapshot(pid, snapshot_id, principal, setTextContent, { beforeSnapshot: snapshotBudget });
        if (!res) return text({ ok: false, error: 'snapshot not found' });
        if (res.error) return text(res);
        audit(principal, pid, 'restore_snapshot',
          `${snapshot_id}: ${res.restored} restored${res.skipped ? `, ${res.skipped.length} skipped` : ''}`);
        return text(res);
      });
  }

  if (can('read')) {
    server.tool('list_comments', 'List comment threads on this project with their messages; each thread carries the CURRENT line its quote resolves to (anchors follow the text as it moves). Filter with file and/or status.',
      { file: z.string().optional(), status: z.enum(['open', 'resolved']).optional() },
      async ({ file, status }) => {
        // A thread carries its quoted line and every message on it, so this is
        // disclosure of project content — the rule the read block above states.
        const threads = await listThreads(pid, { file: file ?? null, status: status ?? null });
        audit(principal, pid, 'list_comments', `${file ?? 'all files'} (${threads.length} threads)`);
        return text(threads);
      });
  }

  // One per-token budget for every comment this token writes (add, reply and
  // comment_on_hunk), charged in comments.js after the size, file and cap
  // checks pass. Each comment is a row nothing deletes, and the panel reloads
  // all of them on every poll — the shape propose_edit's budget exists for.
  // A budget is a rate, though, and resolve_comment frees the open-thread cap,
  // so every writer here also passes `authorCap`: the token's TOTAL in the
  // project, resolved threads included (AGENT_COMMENTS_MAX in comments.js).
  const commentBudget = () => commentMeter(`token:${agent.id}`);
  // A refusal's HTTP status means nothing to an agent; the rest is the answer.
  const refusal = ({ status: _status, ...rest }) => text(rest);

  if (can('propose') || can('write')) {
    server.tool('add_comment', `Open a comment thread anchored to a line of a text file — use for review remarks that should NOT change the source. At most ${COMMENT_MAX_CHARS} characters.`,
      { file: z.string(), line: z.number().int().min(1), body: z.string() },
      async ({ file, line, body }) => {
        const res = await createThread(pid, principal, file, line, body, { meter: commentBudget, authorCap: true });
        if (res.error) return refusal(res);
        // The stored quote is the anchor line's text. A token holding neither
        // `read` nor `propose` has no other way to see the manuscript, and
        // echoing the quote back let it read the file one comment per line.
        // The thread keeps the quote — that is what anchors it — the caller
        // just is not shown it.
        if (!can('read') && !can('propose')) {
          const { quote: _q, excerpt: _e, ...blind } = res;
          return text(blind);
        }
        return text(res);
      });

    server.tool('reply_comment', 'Reply in an existing comment thread',
      { thread_id: z.string(), body: z.string() },
      async ({ thread_id, body }) => {
        const res = await replyThread(pid, thread_id, principal, body, { meter: commentBudget, authorCap: true });
        return res.error ? refusal(res) : text(res);
      });

    server.tool('resolve_comment', 'Mark a comment thread resolved (do this only when the concern is actually addressed)',
      { thread_id: z.string() },
      async ({ thread_id }) => text(await resolveThread(pid, thread_id, principal)));
  }

  if (can('propose')) {
    server.tool('propose_edit',
      'Propose the full new content of a text file WITHOUT writing it. Edits accumulate into your open proposal as a reviewable change-set; a human accepts or rejects each hunk. Use this instead of write_file when you have propose scope, or whenever the change should be reviewed before landing.',
      { path: z.string(), content: z.string(), title: z.string().optional().describe('proposal title, set on first call') },
      async ({ path, content, title }) => {
        // propose_edit read-modify-writes the whole proposal blob on every call
        // and was the one amplifying tool with no budget at all — snapshot has
        // 60, search 300, git 60. Measured: 192 ordinary calls from one token
        // built a 180,760,323-byte open row in about thirteen minutes.
        const budget = opQuota('propose', `token:${agent.id}`, PROPOSE_QUOTA);
        if (!budget.ok) return text({ error: 'propose quota reached — try again shortly', retry_after: budget.retry_after });
        const res = await proposeEdit(pid, principal, path, content, title ?? null, authorKey);
        return text(res);
      });

    server.tool('comment_on_hunk', 'Comment on one hunk of a proposal — the conversation the human reviewer sees under that hunk. Use it to explain a change or answer reviewer feedback.',
      { proposal_id: z.string(), hunk_id: z.string().describe('hunk id copied verbatim from get_proposal'), body: z.string() },
      async ({ proposal_id, hunk_id, body }) => {
        const detail = await proposalDetail(pid, proposal_id);
        const hunk = detail?.files.flatMap((f) => f.hunks).find((h) => h.id === hunk_id);
        if (!hunk) return text({ error: 'unknown proposal or hunk_id' });
        const file = hunk_id.slice(0, hunk_id.lastIndexOf('#'));
        const res = await commentOnHunk(pid, principal, proposal_id, hunk_id, body,
          { file, line: hunk.oldStart, quote: `hunk @ L${hunk.oldStart}`, meter: commentBudget, authorCap: true });
        return res.error ? refusal(res) : text(res);
      });
  }

  // `read` OR `propose`, the precedent get_compile_log already sets above.
  // This WIDENS the gate: both tools sat under `propose` alone, so the scope
  // that exists for reading the manuscript could not see the reviewer feedback
  // on a proposal against it. `propose` stays on the list because a propose-only
  // agent must keep reading the feedback on its own change-set — get_proposal's
  // description tells it to — and adding `read` costs nothing an agent did not
  // already have, since `read` grants read_file over the same text.
  //
  // The audit rows are the part that was missing rather than merely narrow.
  // proposalDetail returns each hunk's before/after lines with two lines of
  // context, which is disclosure of project content, and neither tool wrote a
  // row — against the rule stated at the top of the read block above.
  //
  // Which proposals a token may READ follows from why it holds the scope.
  // `read` grants read_file over the whole manuscript, so hunk text is not
  // additional disclosure and such a token sees every proposal — a reviewer
  // agent needs exactly that, `git:origin` conflict proposals included.
  // `propose` alone grants no way to see project content at all, and the
  // workflow it exists for is "offer an edit, then read the feedback on it",
  // so it is narrowed to the proposals it authored. Before this it was handed
  // every other agent's change-set: two agents on one project could read each
  // other's work in full, and any of them could read what a git pull had held
  // back for review.
  const mine = can('read') ? null : { authorKey, author: principal };
  if (can('read') || can('propose')) {
    server.tool('list_proposals', 'List proposals on this project (id, author, title, status, files). A token holding only the propose scope sees the proposals it authored.',
      {}, async () => {
        const rows = await listProposals(pid, null, mine);
        audit(principal, pid, 'list_proposals', `${rows.length} proposal(s)${mine ? ' (own only)' : ''}`);
        return text(rows);
      });

    server.tool('get_proposal', 'Read one proposal with its per-file hunks, each hunk\'s comment thread (reviewer feedback lives here — check it and answer with comment_on_hunk), and, if resolved, the per-hunk outcome',
      { proposal_id: z.string() },
      async ({ proposal_id }) => {
        // Ownership is settled before the detail is built, so a refused read
        // never pays for the diff it is not going to be shown.
        const owned = mine ? await proposalOwnership(pid, proposal_id, mine) : 'mine';
        if (owned !== 'mine') {
          // The log says which it was; the agent is told the same thing either
          // way, because confirming the id exists is the disclosure.
          audit(principal, pid, 'get_proposal', `${proposal_id} (${owned === 'other' ? 'not this agent\'s' : 'not found'})`);
          return text({ error: 'not found' });
        }
        const detail = await proposalDetail(pid, proposal_id);
        // Audited whether or not it was found: an id that does not exist is
        // still a read that was attempted against this project.
        audit(principal, pid, 'get_proposal', detail ? proposal_id : `${proposal_id} (not found)`);
        return text(detail ?? { error: 'not found' });
      });
  }

  if (can('compile')) {
    server.tool('compile', 'Compile the project to PDF; returns status and structured errors/warnings (file, line, message)',
      { draft: z.boolean().optional().describe('single-pass draft compile, faster') },
      async ({ draft }) => {
        const project = await getProject(pid);
        const res = await compileProject(project, principal, { draft: !!draft, identity: `token:${agent.id}` });
        return text({ id: res.id, status: res.status, duration_ms: res.durationMs, counts: res.log.counts, errors: res.log.entries.filter(e => e.severity === 'error') });
      });
  }

  // compile scope alone is enough: the compile result already hands back that
  // run's structured errors, so hiding its log would be theatre, not security.
  if (can('read') || can('compile')) {
    server.tool('get_compile_log', 'Get the structured log of the most recent compile (all severities). For a Markdown project the entries name the generated .tex, not the .md — read_build_source is that file. For a LaTeX or Typst project they name the source file you wrote.',
      {}, async () => {
        const c = await lastCompile(pid);
        audit(principal, pid, 'get_compile_log', c?.id ?? 'none');
        return text(c ? { id: c.id, status: c.status, log: c.log } : { status: 'none' });
      });

  }

  // `read` alone, NOT `read || compile`. It sat in the block above beside
  // get_compile_log, whose read-OR-compile gate is the one documented exception
  // — and its own comment concedes what it returns: "the manuscript's full text
  // … the same disclosure read_file makes". A token minted with scopes=compile,
  // the scope an operator hands a build agent precisely because it should not
  // read the manuscript, read the whole document through it.
  if (can('read')) {
    server.tool('read_build_source', 'Read the LaTeX that pandoc generated from this project\'s Markdown root. Compile errors for a Markdown project name THIS file and its line numbers, which do not correspond to the Markdown — read it to understand an error, then fix the Markdown source, never this file (it is regenerated on every compile). Only a Markdown root has one: a LaTeX or Typst project is compiled directly and this returns an error.',
      {}, async () => {
        // It hands back the manuscript's full text, generated or not: the same
        // disclosure read_file makes, so the same attribution it makes.
        const res = await buildSourceFor(pid);
        audit(principal, pid, 'read_build_source', res.path ?? res.error ?? '');
        return text(res);
      });
  }

  if (can('read')) {
    server.tool('get_pdf_info', 'Check whether a compiled PDF exists', {}, async () => {
      const p = latestPdfPath(pid);
      audit(principal, pid, 'get_pdf_info', p ? 'pdf present' : 'no pdf');
      // stat, not a read: the answer is a length, and reading the whole PDF
      // (up to TEXFLEET_COMPILE_FSIZE_MB) to measure it held a copy per call.
      return text(p ? { exists: true, bytes: statSync(p).size } : { exists: false });
    });

    server.tool('locate_in_pdf', 'Which PDF page does a source line land on? (SyncTeX). Call this before get_pdf_page_image rather than guessing page numbers — on a long document, guessing wastes many page renders. For a Markdown root, `file` and `line` are coordinates in the GENERATED .tex (read_build_source), not in the .md. A Typst project has no source map at all and this always refuses — render pages with get_pdf_page_image instead.',
      { file: z.string(), line: z.number().int().min(1) },
      async ({ file, line }) => {
        const project = await getProject(pid);
        // Gated BEFORE the lookup, not after. Repointing a project's root from
        // paper.tex to paper.typ is supported and leaves the LaTeX build's
        // .synctex.gz on disk, so synctexView would answer with confident
        // coordinates derived from a document that is no longer being built.
        // A refusal naming the reason beats a plausible wrong page number.
        if (!hasSourceMap(project)) {
          audit(principal, pid, 'locate_in_pdf', `${file}:${line} (no source map)`);
          return text({ error: syncTexMissMessage(project) });
        }
        // The REST twin's budget, on the token: each lookup is a synctex child.
        const budget = opQuota('synctex', `token:${agent.id}`, SYNCTEX_QUOTA);
        if (!budget.ok) return text({ error: 'synctex quota reached — try again shortly', retry_after: budget.retry_after });
        const loc = await synctexView(project, file, line);
        audit(principal, pid, 'locate_in_pdf', `${file}:${line} -> ${loc ? `page ${loc.page}` : 'no match'}`);
        return text(loc ?? { error: syncTexMissMessage(project) });
      });

    server.tool('get_pdf_page_image', 'Render one page of the latest compiled PDF as a PNG image — use this to visually verify your work. Use locate_in_pdf first to find the page your edit is on.',
      { page: z.number().int().min(1).default(1) },
      async ({ page }) => {
        // The REST route's checks and its budget, keyed on the token: this
        // reached the same poppler child with only the per-IP ceiling over it,
        // and a page past the end — never cached, because pdftoppm produced
        // nothing — spawned a fresh one on every call.
        const res = await renderPdfPage(pid, page, `token:${agent.id}`);
        audit(principal, pid, 'get_pdf_page_image', `page ${page}${res.error ? ` (${res.status})` : ''}`);
        if (res.error) {
          return text({ error: res.error, ...(res.retry_after ? { retry_after: res.retry_after } : {}), ...(res.pages ? { pages: res.pages } : {}) });
        }
        return { content: [{ type: 'image', data: readFileSync(res.path).toString('base64'), mimeType: 'image/png' }] };
      });

    server.tool('list_snapshots', 'List project snapshots (history)', {}, async () => {
      audit(principal, pid, 'list_snapshots', '');
      return text(await listSnapshots(pid));
    });

    server.tool('get_history_diff', 'Unified diff between a snapshot and another snapshot or the current state',
      { from: z.string(), to: z.string().default('current') },
      async ({ from, to }) => {
        const d = await diffSnapshots(pid, from, to);
        audit(principal, pid, 'get_history_diff', `${from} -> ${to}`);
        return text(d === null ? { error: 'snapshot not found' } : d || '(no changes)');
      });
  }

  // ---- the git bridge ----
  //
  // Its own scope, not folded into read/write: pushing is the one agent action
  // whose effect leaves this instance, and it has to be grantable and revocable
  // on its own. `can()` has no implication logic, so each tool names every scope
  // it needs — a `git`-only token must not become a write primitive that walks
  // around the `write` scope, and must not publish a manuscript it was never
  // allowed to read.
  if (can('git')) {
    server.tool('git_status', 'Where this project stands against its git remote: the remote URL, the branch, the last commit it synced with, and any paths a previous pull could not reconcile. Pass check_remote to ask the remote whether it has moved — that costs a network round trip, so do it once before a push rather than routinely.',
      { check_remote: z.boolean().default(false) },
      async ({ check_remote }) => {
        // metered on the TOKEN, not the principal — two agents sharing a name
        // would otherwise share one bucket (the split compileProject already makes).
        // Only the fetching form costs anything outside this process.
        if (check_remote) {
          const budget = opQuota('git', agent.id, GIT_QUOTA);
          if (!budget.ok) return text({ error: 'git quota reached — try again shortly', retry_after: budget.retry_after });
        }
        const res = await gitStatus(pid, { fetch: !!check_remote });
        audit(principal, pid, 'git_status', check_remote ? 'checked remote' : '');
        return text(res);
      });

    if (can('write')) {
      server.tool('git_pull', 'Bring the remote\'s changes into this project. Files only the remote changed land directly; files changed on BOTH sides are not applied — they become a proposal for a human to review. Refused outright on a project that routes agent changes through proposals, because merging someone else\'s commits into a manuscript is a review decision.',
        {},
        async () => {
          const budget = opQuota('git', agent.id, GIT_QUOTA);
        if (!budget.ok) return text({ error: 'git quota reached — try again shortly', retry_after: budget.retry_after });
        const res = await gitPull(pid, principal, { agent: true });
          audit(principal, pid, 'git_pull_tool', res.error ? `refused: ${res.error}` : `${res.commit}`);
          return text(res);
        });
    }

    if (can('read')) {
      // read as well as git: a push publishes the project's full text to the
      // configured remote, and a token that may not read the manuscript must not
      // be able to publish it. The refusal payload names paths, too.
      server.tool('git_push', 'Publish this project\'s current files to its git remote as one commit. If files changed on the remote since this project last synced, the push is REFUSED and names them — pull first. There is deliberately no way for an agent to override that refusal; ask a project member. Refused outright on a project that routes agent changes through proposals.',
        { message: z.string().optional() },
        async ({ message }) => {
          const budget = opQuota('git', agent.id, GIT_QUOTA);
          if (!budget.ok) return text({ error: 'git quota reached — try again shortly', retry_after: budget.retry_after });
          const res = await gitPush(pid, principal, message ?? null, { agent: true });
          // the refusal MESSAGE, not a count that reads as "refused: 0" for
          // every failure that is not an overwrite (no remote, auth, a bad branch)
          audit(principal, pid, 'git_push_tool',
            res.error ? `refused: ${res.overwrites?.length ? `${res.overwrites.length} overwrite(s)` : res.error.slice(0, 120)}` : `${res.commit ?? 'no-op'}`);
          return text(res);
        });
    }
  }

  return server;
}

export function registerMcp(app) {
  // A per-IP ceiling, because this route declared NONE. Rate limiting in this
  // server is opt-in (index.js), so an unauthenticated POST was parsed and
  // reached authenticate() — a SELECT on a `max: 1` pg pool — at any rate, for
  // the price of a 401. It is also the one route with no session cookie to key
  // on, and a keyGenerator runs at onRequest, before credentials are parsed, so
  // the outer limit cannot be per-token: it is per-IP, sized generously because
  // an agent is legitimately chatty inside one session.
  app.post('/mcp', { config: MCP_LIMIT }, async (req, reply) => {
    const agent = await authenticate(req);
    // A suspended token answers differently from an unknown one on purpose: the
    // generic 401 is what a malformed paste gets, so an agent dying mid-run
    // against a deactivated minter would be indistinguishable from a typo, and
    // its operator has no way to see that the fix is an administrator's.
    if (agent?.suspended) {
      event('token_suspended', { ip: req.ip });
      return reply.code(403).send({ error: 'this token is suspended: the account that minted it has been deactivated — ask an administrator' });
    }
    if (agent?.expired) {
      event('token_expired', { ip: req.ip, expired_at: agent.at });
      return reply.code(403).send({ error: `this token expired at ${agent.at} UTC — a project member can rotate it in place, which keeps its name and its open proposals` });
    }
    if (!agent) return reply.code(401).send({ error: 'missing or invalid bearer token' });
    const server = buildServer(agent);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
    reply.raw.on('close', () => { transport.close(); server.close(); });
  });
  // GET/DELETE not needed in stateless mode
  app.get('/mcp', (_req, reply) => reply.code(405).send({ error: 'stateless server: POST only' }));
}
