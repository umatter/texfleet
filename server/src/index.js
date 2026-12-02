import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { registerAuth, userFromSession, isMember } from './auth.js';
import { existsSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerApi, abortAssistantRuns } from './api.js';
import { BUILD, BUILD_SOURCE } from './version.js';
import { registerMcp } from './mcp.js';
import { attachSyncServer } from './syncws.js';
import { flushAllDocs } from './ydocs.js';
import { inFlightCompiles } from './compile/compiler.js';
import { closeDb, q } from './db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
// Loopback by default: this is a single-user editor whose import/clone paths
// read the host filesystem, so exposing it to the LAN has to be a deliberate act.
const HOST = process.env.HOST || '127.0.0.1';
const loopback = (h) => h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h);

// Behind a TLS-terminating proxy the client IP is in X-Forwarded-For; without
// trustProxy every rate limit below would key on the proxy's address and one
// bucket would be shared by every user. Off by default: trusting the header
// from the open internet lets a client pick its own bucket.
// `true` trusts the WHOLE chain, which makes req.ip the LEFTMOST X-Forwarded-For
// entry — a value the client writes, because both canonical proxy configs
// (nginx's $proxy_add_x_forwarded_for, Caddy's default) APPEND to the header
// rather than replacing it. Controlling the proxy is not the same as the header
// being trustworthy. Every per-IP limit then keys on an attacker-chosen bucket,
// and auth.js's loopback-only first-account gate reads a spoofable address.
// A hop COUNT is what the documented single-proxy topology actually wants: 1
// means "trust one hop nearest this process", so req.ip is the address that
// proxy observed. A CIDR or address list is passed through for anything else.
const TRUST_PROXY = (() => {
  const v = process.env.TEXFLEET_TRUST_PROXY;
  if (!v) return false;
  if (/^\d+$/.test(v)) return Number(v);   // '1' = one proxy in front
  return v;                                // e.g. '10.0.0.0/8' or a comma list
})();
const app = Fastify({ logger: { level: 'warn' }, trustProxy: TRUST_PROXY });

// Cross-origin: none, unless the operator lists origins. The UI is served from
// this process, so browser requests are same-origin and need no CORS at all;
// MCP clients are not browsers. The old `origin: true` reflected ANY Origin
// with credentials, which handed a cookie-bearing API to every site on the web.
const ORIGINS = (process.env.TEXFLEET_ORIGIN ?? '').split(',').map((o) => o.trim()).filter(Boolean);
await app.register(cors, { origin: ORIGINS.length ? ORIGINS : false, credentials: true });

// Security headers. The CSP is written out in full rather than from helmet's
// defaults because the defaults include upgrade-insecure-requests, which would
// break every plain-http localhost session by upgrading its own asset loads.
await app.register(helmet, {
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      // CodeMirror injects <style> elements and React sets style attributes,
      // so styles need inline; scripts do not
      'style-src': ["'self'", "'unsafe-inline'"],
      // the UI's fonts ship in web/public/fonts; no font host but this one
      'font-src': ["'self'", 'data:'],
      'img-src': ["'self'", 'data:', 'blob:'],
      // the y-websocket sync socket; 'self' covers same-host ws in current
      // browsers, the explicit schemes cover the rest
      'connect-src': ["'self'", 'ws:', 'wss:'],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'"],
      'frame-ancestors': ["'none'"],
    },
  },
  // Off since the UI loaded Google Fonts, which COEP would have blocked. The
  // fonts are same-origin now, so turning it on is possible, but it has not
  // been measured against every page and download the app serves.
  crossOriginEmbedderPolicy: false,
  // HSTS only makes sense once there is TLS to insist on; over plain http a
  // browser ignores it anyway, but do not advertise a policy we do not run
  strictTransportSecurity: process.env.TEXFLEET_SECURE_COOKIES === '1',
});

// Rate limiting is opt-in per route (global: false); the auth and import
// routes declare their own budgets in `config.rateLimit`. Compile has its own
// per-principal quota inside compileProject, so REST, MCP and the assistant
// share one budget instead of three.
await app.register(rateLimit, { global: false });
await app.register(cookie);
const { default: multipart } = await import('@fastify/multipart');
await app.register(multipart, { limits: { fileSize: 40 * 1024 * 1024, files: 1 } });

// Liveness, deliberately outside /api so the auth preHandler leaves it open,
// and deliberately NOT touching the database. This process is a single event
// loop serving every editor, every compile and every MCP call, so "is the loop
// still answering?" is the question a supervisor actually needs, and it is the
// realistic failure mode. A probe that ran a query would also be an
// unauthenticated path into a `max: 1` Postgres pool, which is exactly the kind
// of amplifier the security review spent its time closing. It reports nothing
// about the instance beyond being alive: no version, no counts, no config.
app.get('/healthz', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
  async () => ({ ok: true }));

// One answer for every unexpected failure. Fastify's default error body is
// `err.message`, so any throw a handler did not catch went to the client
// verbatim: a sqlite driver's "cannot be bound to SQLite parameter 3", node's
// TypeError text, an fs error naming the absolute data directory. A 5xx now
// says only that it failed, with the request id the log line carries; the
// detail goes to the log. A 4xx keeps its message: those are raised on
// purpose — by Fastify for a malformed body or an oversized upload, by the
// rate limiter, or by a handler that set `statusCode` itself — and say what
// the caller did wrong.
app.setErrorHandler((err, req, reply) => {
  const status = Number(err?.statusCode ?? err?.status);
  if (status >= 400 && status < 500) return reply.send(err);
  req.log.error({ err, method: req.method, url: req.raw.url }, 'request failed');
  return reply.code(status >= 500 && status < 600 ? status : 500)
    .send({ error: 'internal server error', request_id: req.id });
});

registerAuth(app);
registerApi(app);
registerMcp(app);

// serve the built web app if present
const webDist = join(__dirname, '..', '..', 'web', 'dist');
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist, prefix: '/' });
  app.setNotFoundHandler((req, reply) => {
    // Decoded the way the router decodes, so `/%61pi/nope` is a JSON 404 like
    // `/api/nope` rather than the app shell, and normalized, so `//api/…` and
    // `/x/../api/…` are too. Only the answer's shape rides on this:
    // authorization never looks at the raw URL (see auth.js). The shell is a
    // page, so only GET and HEAD can get it — a PUT or DELETE that matched no
    // route answered 200 with index.html, which reads as success to a client
    // and to #OSA1 (it only showed once web/dist was built).
    // Decoded until stable, because a double-encoded `/%2561pi/…` decodes to
    // `/%61pi/…` once and would otherwise still look like a page.
    let path = (req.raw.url ?? '').split('?')[0];
    for (let i = 0; i < 4; i++) {
      let next = path;
      try { next = decodeURIComponent(path); } catch { break; /* malformed escape: keep what we have */ }
      if (next === path) break;
      path = next;
    }
    path = posix.normalize(path);
    const api = /^\/+(api|mcp)/i.test(path);
    if (api || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.sendFile('index.html');
  });
}

// Assigned by the listen block below and read by shutdown() further down.
// Declared HERE rather than beside shutdown(): `let` is not initialised until
// its declaration is evaluated, and the assignment runs first — declaring it
// later made every boot die with "Cannot access 'syncServer' before
// initialization" from inside the startup try/catch.
let syncServer = null;

// Startup must stay fatal: a server that never bound (port in use, bad
// DATABASE_URL) must not look like a clean run to whatever launched it.
try {
  // A compile whose process died mid-build leaves its row 'running' forever:
  // nothing ever swept them, so the panel showed a build in progress that no
  // longer exists and served an earlier build's PDF beside it.
  //
  // Age-gated at five minutes rather than sweeping every running row, and the
  // gate is the point: COMPILE_TIMEOUT_MS is 90 s, so no live compile anywhere
  // can be older than that. A bare `WHERE status='running'` would be wrong the
  // moment two processes share one database — a blue/green deploy, or this
  // compose file restarted while the old container is still draining — because
  // each would fail the other's live builds.
  //
  // The cutoff is computed in JS and BOUND, never written as SQL date
  // arithmetic. db.js's pg translate() rewrites only the literal
  // datetime('now'), so the two-argument datetime('now', '-5 minutes') reached
  // Postgres verbatim and threw — inside the bare catch below, so every pg
  // deployment swallowed the error on every boot and kept its crash-orphaned
  // rows 'running' forever, which is precisely what this sweep exists to clear.
  // The stamp is the 'YYYY-MM-DD HH:MM:SS' UTC shape db.js writes on both
  // backends, so the string comparison against started_at is well-ordered.
  try {
    const cutoff = new Date(Date.now() - 5 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    await q.run(
      "UPDATE compiles SET status='abandoned', finished_at=datetime('now') "
      + "WHERE status IN ('running','queued') AND started_at < ?", cutoff);
  } catch { /* a sweep that cannot run must not stop the server booting */ }

  await app.listen({ port: PORT, host: HOST });
  syncServer = attachSyncServer(app.server, '/sync/', async (req, projectId) => {
    const sid = /(?:^|;\s*)tf_sess=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const user = await userFromSession(sid);
    return !!user && (await isMember(projectId, user.id));
  });
} catch (err) {
  console.error('[fatal] startup failed:', err?.stack ?? err);
  process.exit(1);
}
console.log(`texfleet build ${BUILD} (${BUILD_SOURCE})`);
console.log(`texfleet server on http://${HOST}:${PORT} (REST /api, MCP /mcp, sync /sync/)`);
if (!loopback(HOST)) {
  console.warn(`[warn] bound to ${HOST}: reachable from the network — keep registration closed (leave TEXFLEET_OPEN_REGISTRATION unset) and put TLS in front of it (TEXFLEET_SECURE_COOKIES=1)`);
}
{
  const { sandboxAvailable, sandboxDecision, sandboxReason, sandboxLoopback } = await import('./compile/sandbox.js');
  const mode = process.env.TEXFLEET_SANDBOX ?? 'auto';
  const available = sandboxAvailable();
  const why = sandboxReason();
  // Not loopback(HOST): that tests the bind address alone, while the rule the
  // compiler applies also treats a declared proxy as reachable. Restating it
  // here made the line say "loopback-only server" about an instance whose next
  // LaTeX compile is refused.
  const lb = sandboxLoopback();
  // What this line says a compile will DO is ASKED of the same function the
  // compiler asks, never restated here. A hand-written ternary chain drifted
  // once already: it reported "LaTeX compiles run unsandboxed on this
  // loopback-only server" for TEXFLEET_SANDBOX=1 with no bwrap, where LaTeX is
  // in fact refused — that arm tested only the bind, never the mode.
  const refused = (format) =>
    sandboxDecision({ mode, available, loopback: lb, format, host: HOST, cause: why ?? 'not-installed' }) !== null;
  const tex = refused('latex');
  const md = refused('markdown');
  const typ = refused('typst');
  // Five reachable states: sandboxed; and four unsandboxed ones, which differ
  // in WHY the sandbox is absent. The effect clause is derived, the cause is
  // not — the cause is the only thing this scope knows that the decision
  // function does not care about.
  // "bwrap not installed" was this line's only story for an absent sandbox, and
  // it was the wrong one in a container: bwrap IS installed there and simply
  // cannot unshare, so the line read as a package problem and sent operators
  // to apt instead of to their run flags.
  const absent = why === 'cannot-unshare' ? 'bwrap cannot create a namespace' : 'bwrap not installed';
  const cause = available ? 'bubblewrap'
    : mode === '0' ? 'OFF (TEXFLEET_SANDBOX=0)'
    : mode === '1' ? `NONE — ${absent}, TEXFLEET_SANDBOX=1`
    : lb ? `NONE — ${absent}, loopback-only server`
    : `NONE — ${absent}, network-reachable server`;
  // Every format that is refused is NAMED. Listing only Markdown was true when
  // there were two formats and became a quiet lie at three: a .typ root is
  // refused under exactly the conditions a .md root is, and an operator reading
  // this line would have had no reason to think so.
  const alsoRefused = [md && 'Markdown', typ && 'Typst'].filter(Boolean);
  const effect = available ? ''
    : tex ? '; all compiles are REFUSED'
    : `; LaTeX compiles run unsandboxed${alsoRefused.length ? `, ${alsoRefused.join(' and ')} roots are REFUSED` : ''}`;
  console.log(`compile sandbox: ${cause}${effect}`);
}
{
  // Silent only when git pins https remotes; see gitPinNotice.
  const { gitPinNotice, gitVersionText } = await import('./gitcreds.js');
  const notice = gitPinNotice(gitVersionText());
  if (notice) console.warn(`[warn] ${notice}`);
}

// ---------------------------------------------------------------- shutdown
//
// Without this, a SIGTERM killed the process where it stood. ydocs.js mirrors
// the CRDT to disk on a 400 ms debounce, so every deploy, every `systemctl
// restart` and every container replacement silently dropped up to that much of
// each connected editor's typing, and cut any running latexmk off mid-build.
//
// The order is the whole design:
//   1. stop accepting, so nothing new arrives while we tear down
//   2. flush every Y.Doc -- synchronous, fast, and the only step that is
//      protecting unsaved user work, so it happens before anything that can
//      block or time out
//   3. give in-flight compiles a bounded window to land their result
//   4. close the database last, since step 3 still writes to it
//
// Bounded, because a compile may legitimately run to COMPILE_TIMEOUT_MS (90 s)
// and a deploy should not wait that long; a build abandoned here leaves its row
// 'running', which is a cosmetic loss, where a lost keystroke is not.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;          // a second SIGTERM must not race the first
  shuttingDown = true;
  console.log(`[shutdown] ${signal}: draining`);
  const deadline = setTimeout(() => {
    console.error('[shutdown] took too long — exiting anyway');
    process.exit(1);
  }, Number(process.env.TEXFLEET_SHUTDOWN_MS ?? 20_000));
  deadline.unref?.();
  try {
    // 1. FLUSH FIRST, before anything that can block.
    //
    // This used to run after app.close(), which was wrong in exactly the case
    // the handler exists for: Fastify's close() waits for open connections to
    // drain, and a connected editor's sync WebSocket never drains on its own.
    // Measured — with one editor attached, shutdown sat on app.close() for the
    // full 20 s deadline and exited via process.exit(1) having flushed nothing.
    // Nothing after a blocking step is guaranteed to run, so the step that
    // protects unsaved work goes first and is synchronous.
    const first = flushAllDocs();
    console.log(`[shutdown] flushed ${first.flushed} open document(s)${first.failed ? `, ${first.failed} failed` : ''}`);

    // 2. Now drop those sockets, so app.close() has something it can finish.
    // 1012 is "service restart"; y-websocket clients reconnect on their own and
    // their replica is already safely on disk from step 1.
    if (syncServer) {
      for (const c of syncServer.clients) { try { c.close(1012, 'server restarting'); } catch { /* already gone */ } }
      await new Promise((r) => setTimeout(r, 200));   // let the close frame go out
      for (const c of syncServer.clients) { try { c.terminate(); } catch { /* already gone */ } }
      try { syncServer.close(); } catch { /* already closed */ }
    }

    // 2b. Stop the assistant runs, BEFORE app.close() rather than after.
    // A hijacked SSE response keeps app.close() from resolving until the run
    // ends, and a run is minutes — measured, app.close() during one did not
    // resolve until 70 s after the run finished. With a 20 s shutdown deadline
    // the hard exit then fires first, so the SECOND flushAllDocs() below — the
    // one that catches whatever an assistant wrote after step 1 — and closeDb()
    // never run at all. Signalling the runs gives app.close() something it can
    // finish; each run stops at its next step and writes its own audit row.
    const stopped = abortAssistantRuns();
    if (stopped) console.log(`[shutdown] signalled ${stopped} assistant run(s) to stop`);

    // 3. stop accepting
    try { await app.close(); } catch (err) { console.error('[shutdown] server close:', err.message); }

    // 4. let in-flight compiles land their result — they still write to the db
    await inFlightCompiles();

    // 5. anything a compile or a late request wrote between 1 and 4
    const second = flushAllDocs();
    if (second.flushed) console.log(`[shutdown] flushed ${second.flushed} more`);

    // 6. the database last
    await closeDb();
  } catch (err) {
    console.error('[shutdown] failed:', err?.stack ?? err);
  }
  clearTimeout(deadline);
  console.log('[shutdown] done');
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { shutdown(sig); });

// Deliberate last-resort net, armed only once we are actually serving: this
// process hosts every live Yjs session, so dying on one stray throw drops all
// connected editors and loses unflushed doc state. Staying up beats a clean
// exit here — but the exit code still has to say something went wrong, and the
// net must never cover the boot sequence above. Not an excuse to skip handling
// errors where they happen — anything logged below is a bug to fix at its source.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException:', err?.stack ?? err);
  process.exitCode = 1;
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandledRejection:', reason?.stack ?? reason);
  process.exitCode = 1;
});
