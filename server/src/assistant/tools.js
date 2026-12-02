// The assistant's tool belt — the same internal operations the MCP surface
// exposes (spec principle 1: one API for all actors).
import { openSync, fstatSync, readSync, closeSync, constants as fsc } from 'node:fs';
import { agentWriteRefusal } from '../api.js';
import { join } from 'node:path';
import { listFiles, isTextPath, filesDir, isRealDirChain, NOT_UTF8 } from '../store.js';
import { setTextContent, getTextContentChecked } from '../ydocs.js';
import { compileProject, lastCompile, renderPdfPage } from '../compile/compiler.js';
import { opQuota, SYNCTEX_QUOTA } from '../importquota.js';
import { getProject } from '../api.js';
import { audit } from '../db.js';
import { proposeEdit } from '../proposals.js';
import { gitPush, gitPull, gitStatus } from '../gitbridge.js';
import { synctexView } from '../compile/synctex.js';
import { createThread, replyThread, listThreads, commentMeter } from '../comments.js';
import { compiledRoot, buildDir, hasGeneratedSource, hasSourceMap } from '../docformat.js';
import { MAX_FILE } from '../importer.js';

// The generated .tex a Markdown root compiles from — the ONE resolver behind
// both this tool's read_build_source and the REST route
// (GET /api/projects/:id/build/source in api.js). It owns the mechanics
// (the format gate, compiledRoot + filesDir, the lstat guard, the read, and
// the lastCompile-based distinction between "never compiled" and "compile
// failed before producing it") and hands back a machine-readable `code`
// rather than a message: a route talking to a browser and a tool talking to
// an agent (pointing it at read_file / get_compile_log) need different
// sentences for the same fact, and baking one caller's wording into the
// shared function would leave the other quietly wrong.
//
// Read-only, and read from disk — there is no Y.Doc for a reserved path, and
// getTextContent would be the wrong source anyway.
//
// Bounded, and the bound is checked on the open descriptor BEFORE anything is
// read (#ORB2). The file sits in the build directory, so a Markdown root's raw
// LaTeX can overwrite it (`\immediate\openout\f=main.tex` and a loop) up to
// TEXFLEET_COMPILE_FSIZE_MB — measured at 200 MB, served as one 200 MB JSON
// body to any read member or read-scoped token, in parallel, each request one
// string plus its JSON copy in the process that serves every editor. The
// ceiling is twice the largest file an upload may write (MAX_FILE), which
// leaves pandoc room for its preamble and escaping on an ordinary paper — not
// on every one: escaping can grow Markdown ~8x (| becomes \textbar{}), so the
// refusal says what the size USUALLY means, never that pandoc cannot write it
// (#ORB2). Past it the answer is `too-large` with both numbers.
export async function resolveBuildSource(project) {
  // hasGeneratedSource, not `!== 'markdown'`. The negation gave the same
  // answer for Typst by accident and said the wrong thing about why: a Typst
  // root has no generated source because typst compiles the author's own file
  // in one pass, not because it is "not Markdown". The discriminator below is
  // named for the fact, so both callers' sentences stay true of both formats.
  if (!hasGeneratedSource(project)) return { ok: false, code: 'no-generated-source' };
  const rel = compiledRoot(project);
  const abs = join(filesDir(project.id), rel);
  let fd;
  try {
    // O_NOFOLLOW on the open, and the type taken from the descriptor: this
    // path is addressed by raw join, not safePath, so nothing here has already
    // refused a symlink, and one planted at this path would otherwise be
    // followed in the SERVER process, outside bwrap — handing a host file to a
    // read-scoped agent. A build output is always a regular file; anything
    // else is not ours. Checking the descriptor rather than an lstat before
    // the read leaves no window between the check and the bytes. O_NONBLOCK
    // so that a FIFO, which an lstat used to refuse before the open, cannot
    // hold the open — and the event loop — until something writes to it.
    //
    // The leaf alone is not enough: an open follows every INTERMEDIATE
    // component, so a symlinked `.texfleet` directory still served
    // `<host dir>/paper.tex`. Every component of the build directory is
    // checked first.
    if (!isRealDirChain(filesDir(project.id), buildDir(project))) throw new Error('not a real build directory');
    fd = openSync(abs, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    const limit = 2 * MAX_FILE;
    if (st.size > limit) return { ok: false, code: 'too-large', path: rel, bytes: st.size, limit };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (!n) break;
      got += n;
    }
    return { ok: true, path: rel, text: buf.subarray(0, got).toString('utf8') };
  } catch {
    // A `failed` status here is specifically a stage-1 (pandoc) failure, or
    // earlier: a latexmk (stage 2) failure leaves the generated .tex in place
    // from the successful stage 1, so that case is served by the try branch
    // above and never reaches here.
    const compile = await lastCompile(project.id);
    return { ok: false, code: compile?.status === 'failed' ? 'compile-failed' : 'no-compile' };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to do */ }
  }
}

// An agent needs the generated file for the same reason a human does: every
// stage-2 error names it, at a line number that has no Markdown counterpart,
// so without it "fix my build" has nothing to read. Shapes resolveBuildSource's
// discriminator into the agent-appropriate wording — the system prompt sends
// an agent here after a failed compile, so naming that case means the tool
// does not answer with advice to repeat the compile that just failed.
export async function buildSourceFor(projectId) {
  const project = await getProject(projectId);
  if (!project) return { error: 'unknown project' };
  const res = await resolveBuildSource(project);
  if (res.ok) return { path: res.path, text: res.text };
  switch (res.code) {
    case 'no-generated-source':
      return { error: 'this project has no generated source — its root file is compiled directly, so read_file on the root is what you want' };
    case 'too-large':
      return { error: `the generated source is ${res.bytes} bytes, too large to read (the ceiling is ${res.limit}) — that is twice the upload limit, and a generated source that size usually means something in the document wrote into the build directory` };
    case 'compile-failed':
      return { error: 'no generated source — the last compile failed before producing it; check get_compile_log for why, fix the Markdown, and compile again' };
    default:
      return { error: 'no generated source yet — compile first' };
  }
}

// The refusal locate_in_pdf (here and in mcp.js) returns when it cannot
// answer. Three different facts, and telling them apart is the whole value of
// the message:
//
//   - Typst emits no SyncTeX and has no equivalent, so the question has no
//     answer for this project AT ALL — at any line, however recently it
//     compiled. The LaTeX sentence's advice ("compile first") is an
//     instruction to repeat a compile that cannot change the outcome, which
//     is how an agent spends its turn budget on a wall it will not get past.
//   - A Markdown project's most common miss is neither LaTeX cause: SyncTeX
//     indexes the GENERATED .tex, so a `.md` line never resolves no matter how
//     recently it compiled. Named only where it applies, since it is flatly
//     wrong on a project with no generated file at all.
//   - Otherwise it is a real LaTeX miss: not compiled, or a line that produces
//     no output.
export function syncTexMissMessage(project) {
  if (!hasSourceMap(project)) {
    return 'this project has no source map — Typst emits no SyncTeX, so no source line can be located in the PDF at all; if you need to see the page, render it with get_pdf_page_image';
  }
  const base = 'no SyncTeX mapping for that line — compile first, and note that lines producing no output (comments, preamble) have no page';
  if (!hasGeneratedSource(project)) return base;
  return `${base}, or you passed a line in the .md: SyncTeX indexes the GENERATED .tex (read_build_source)`;
}

export const TOOL_DEFS = [
  { name: 'list_files', description: 'List all files in the project', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'read_file', description: 'Read a text file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Replace the full content of a text file. The edit appears live in open editors and is revertible.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'propose_edit', description: 'Propose the full new content of a text file as a reviewable change-set instead of writing it directly. Use ONLY when the user asked to review before anything lands ("propose", "suggest", "let me approve"). For a direct instruction like "fix my build" or "split this paragraph", use write_file — the user wants the change made. Never call both for one change: that applies the edit AND leaves a phantom review in the queue.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, title: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'add_comment', description: 'Open a comment thread anchored to a line — use for review remarks the author should see without changing the source', input_schema: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer', minimum: 1 }, body: { type: 'string' } }, required: ['file', 'line', 'body'] } },
  { name: 'reply_comment', description: 'Reply in an existing comment thread', input_schema: { type: 'object', properties: { thread_id: { type: 'string' }, body: { type: 'string' } }, required: ['thread_id', 'body'] } },
  { name: 'list_comments', description: 'List comment threads (with current anchor lines and messages)', input_schema: { type: 'object', properties: { file: { type: 'string' }, status: { type: 'string', enum: ['open', 'resolved'] } }, additionalProperties: false } },
  { name: 'search_project', description: 'Search all text files for a string; returns file/line matches. Covers the project\'s code and build files (Makefile, .R, .py, …) as well as its prose (.tex, or .md / .typ for a Markdown or Typst project)', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'compile', description: 'Compile the project; returns status and structured errors (file, line, message)', input_schema: { type: 'object', properties: { draft: { type: 'boolean' } }, additionalProperties: false } },
  { name: 'get_compile_log', description: 'Full structured log of the last compile', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'read_build_source', description: 'Read the LaTeX that pandoc generated from this project\'s Markdown root. Compile errors for a Markdown project name THIS file and its line numbers, which do not correspond to the Markdown — read it to understand an error, then fix the Markdown source, never this file (it is regenerated on every compile).', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'locate_in_pdf', description: 'Which PDF page does a source line land on? (SyncTeX). Call this before get_pdf_page_image instead of guessing page numbers — on a long document, guessing wastes many page renders.', input_schema: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer', minimum: 1 } }, required: ['file', 'line'] } },
  { name: 'get_pdf_page_image', description: 'Render a page of the latest PDF as an image to visually verify the result. Use locate_in_pdf first to find the page your edit is on.', input_schema: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } }, additionalProperties: false } },
  // The git bridge. The assistant has no scope system — its authority is the
  // calling member's project membership — so the containment here is not a
  // scope but the shape of the tools: there is no `force`, so a push that would
  // overwrite work on the remote is refused and stays refused, and a pull is
  // refused outright on a project that routes agent changes through proposals.
  { name: 'git_status', description: 'Where this project stands against its git remote: the remote, the branch, the last synced commit, and anything a previous pull could not reconcile. Set check_remote to ask the remote whether it has moved — a network round trip, so do it once before a push, not routinely.', input_schema: { type: 'object', properties: { check_remote: { type: 'boolean' } }, additionalProperties: false } },
  { name: 'git_pull', description: 'Bring the remote\'s changes into this project. Files only the remote changed land directly; files changed on BOTH sides become a proposal for a human to review rather than overwriting anything.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'git_push', description: 'Publish this project\'s current files to its git remote as one commit. If files changed on the remote since this project last synced, the push is REFUSED and names them — pull first. You cannot override that refusal; a project member can. Refused outright on a project that routes agent changes through proposals.', input_schema: { type: 'object', properties: { message: { type: 'string' } }, additionalProperties: false } },
];

// The embedded assistant's stable proposal key. It is a constant rather than
// `token:<id>` because the assistant is not a token — which is the whole point:
// its principal string `agent:assistant` was reachable by anyone who minted a
// token with that name, and a token now keys on its own id, so the two can no
// longer land in one proposal slot. Deliberately instance-wide, matching the
// existing principal: two people's assistant runs share a slot exactly as they
// did before, and nothing here changes that.
const ASSISTANT_KEY = 'assistant';

// Every row an assistant run causes is written under the constant
// `agent:assistant`, which is deliberate and pinned by tests — so the only
// place the CALLER can be recorded is the detail. git_push already did this
// (`via`), for the reason its comment gives; the rest of the rows this module
// writes now do too. It does not reach the rows written further down —
// setTextContent, compileProject, takeSnapshot and proposeEdit audit from
// `principal` alone — so with two members running the assistant on one project
// at once, those remain ambiguous. See runAssistant's note on the brackets.

// `identity` meters the acting USER; `principal` is what the audit log records.
// The assistant's principal is the constant 'agent:assistant', so metering on
// it put every user of the instance in one compile bucket — see compiler.js.
const by = (identity, detail) => (identity ? `${identity}: ${detail}` : detail);

// Whose budget a metered tool spends. `identity` is `user:<id>`, the key the
// member's own REST routes use, so a member cannot double a budget by asking
// the assistant to do what the browser is refused. A run always carries one;
// the principal is only a fallback for a caller that passes none.
const meterKey = (identity, principal) => identity ?? principal;

export async function runTool(projectId, principal, name, input, identity = null) {
  switch (name) {
    case 'list_files':
      return { json: listFiles(projectId) };
    case 'read_file': {
      audit(principal, projectId, 'read_file', by(identity, input.path));
      // Refused rather than served mangled, for the reason mcp.js's read_file
      // states: the U+FFFD decoding of a latin-1 file looks like the file, and
      // the next step in this loop is write_file, which would make it the file.
      const { text: content, lossy } = getTextContentChecked(projectId, input.path);
      if (lossy) return { json: { error: NOT_UTF8, path: input.path, recovery: 'write_file with UTF-8 content over this path replaces it and makes it readable and editable again' } };
      return { json: { path: input.path, content } };
    }
    case 'write_file': {
      if (!isTextPath(input.path)) return { json: { error: 'only text files are writable' } };
      if ((await getProject(projectId))?.proposals_default) {
        const res = await proposeEdit(projectId, principal, input.path, input.content, null, ASSISTANT_KEY);
        // Only a SUCCESS awaits review — the same correction mcp.js's write_file
        // routing needed. proposeEdit answers {error} for a refused path, the
        // byte and file caps, and for the proposal having been closed underneath
        // the call, and that last one says the edit was NOT saved; the note
        // spread over it told the assistant the opposite.
        if (res.error) return { json: res };
        return { json: { ...res, routed_to_proposal: true, note: 'proposals-by-default is on: the edit awaits human review' } };
      }
      // The assistant is a sixth surface that accepts new content, and it was
      // as uncapped as the MCP one. Its authority is the caller's membership,
      // so the same ceiling applies for the same reason.
      const tooBig = agentWriteRefusal(projectId, input.path, input.content);
      if (tooBig) return { json: { error: tooBig } };
      setTextContent(projectId, input.path, input.content, principal);
      return { json: { ok: true, path: input.path } };
    }
    case 'git_status':
      audit(principal, projectId, 'git_status', by(identity, input.check_remote ? 'checked remote' : ''));
      return { json: await gitStatus(projectId, { fetch: !!input.check_remote }) };
    case 'git_pull': {
      const res = await gitPull(projectId, principal, { agent: true });
      audit(principal, projectId, 'git_pull_tool', by(identity, res.error ? `refused: ${res.error}` : String(res.commit)));
      return { json: res };
    }
    case 'git_push': {
      // `via` puts the MEMBER whose run caused this into the audit detail. The
      // principal is the constant 'agent:assistant', so without it the log says
      // a push happened on this project and not who asked for it — and a push
      // is the one action here whose effect leaves the instance.
      // `agent: true` is the proposals-by-default refusal, as for git_pull.
      const res = await gitPush(projectId, principal, input.message ?? null, { agent: true, via: identity ?? null });
      // the refusal MESSAGE: "refused: 0" was the audit row for every failure
      // that was not an overwrite (no remote, auth, a bad branch)
      audit(principal, projectId, 'git_push_tool', by(identity,
        res.error ? `refused: ${res.overwrites?.length ? `${res.overwrites.length} overwrite(s)` : res.error.slice(0, 120)}` : String(res.commit ?? 'no-op')));
      return { json: res };
    }
    case 'propose_edit':
      return { json: await proposeEdit(projectId, principal, input.path, input.content, input.title ?? null, ASSISTANT_KEY) };
    // The member's comment budget, shared with the REST routes; charged only
    // once the comment has passed the size and file checks (comments.js).
    case 'add_comment': {
      const meter = () => commentMeter(meterKey(identity, principal));
      return { json: await createThread(projectId, principal, input.file, Number(input.line), input.body, { meter }) };
    }
    case 'reply_comment': {
      const meter = () => commentMeter(meterKey(identity, principal));
      return { json: await replyThread(projectId, input.thread_id, principal, input.body, { meter }) };
    }
    case 'list_comments':
      return { json: await listThreads(projectId, { file: input.file ?? null, status: input.status ?? null }) };
    case 'search_project': {
      const hits = [];
      for (const f of listFiles(projectId)) {
        if (!f.text) continue;
        // Same split as mcp.js's search_project: a lossy file stays findable,
        // but each hit from it is marked, because the line is the U+FFFD
        // rendering rather than the file's bytes.
        const { text: content, lossy } = getTextContentChecked(projectId, f.path);
        content.split('\n').forEach((t, i) => {
          if (t.toLowerCase().includes(input.query.toLowerCase())) hits.push({ file: f.path, line: i + 1, text: t.trim(), ...(lossy ? { lossy: true } : {}) });
        });
      }
      return { json: hits.slice(0, 50) };
    }
    case 'compile': {
      const res = await compileProject(await getProject(projectId), principal, { draft: !!input.draft, identity });
      return {
        json: {
          status: res.status, duration_ms: res.durationMs, counts: res.log.counts,
          errors: res.log.entries.filter((e) => e.severity === 'error'),
        },
      };
    }
    case 'get_compile_log': {
      const c = await lastCompile(projectId);
      return { json: c ? { status: c.status, log: c.log } : { status: 'none' } };
    }
    case 'read_build_source': {
      // It hands back the manuscript's full text, generated or not: the same
      // disclosure read_file makes, so the same attribution it makes.
      const res = await buildSourceFor(projectId);
      audit(principal, projectId, 'read_build_source', by(identity, res.path ?? res.error ?? ''));
      return { json: res };
    }
    case 'locate_in_pdf': {
      const project = await getProject(projectId);
      // Refused before the lookup, not after it misses. synctexView reads
      // `<outputBase>.synctex.gz`, and for a Typst project that file is either
      // absent — an answerless lookup dressed up as a miss — or, once a root
      // has been repointed from .tex to .typ, a STALE one the LaTeX toolchain
      // left behind, which answers with confident coordinates into a PDF that
      // no longer exists.
      if (!hasSourceMap(project)) return { json: { error: syncTexMissMessage(project) } };
      // The member's own REST synctex budget: each lookup is a synctex child.
      const budget = opQuota('synctex', meterKey(identity, principal), SYNCTEX_QUOTA);
      if (!budget.ok) return { json: { error: 'synctex quota reached — try again shortly', retry_after: budget.retry_after } };
      const loc = await synctexView(project, input.file, Number(input.line));
      return { json: loc ?? { error: syncTexMissMessage(project) } };
    }
    case 'get_pdf_page_image': {
      // The member's own REST render budget, and the same checks: input.page
      // is model output, so a fraction, a string or a page past the end is
      // refused here rather than handed to pdftoppm.
      const res = await renderPdfPage(projectId, Number(input.page ?? 1), meterKey(identity, principal));
      if (res.error) return { json: { error: res.error, ...(res.retry_after ? { retry_after: res.retry_after } : {}), ...(res.pages ? { pages: res.pages } : {}) } };
      return { image: readFileSync(res.path).toString('base64') };
    }
    default:
      return { json: { error: `unknown tool ${name}` } };
  }
}
