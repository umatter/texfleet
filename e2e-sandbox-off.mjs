// CI-only check for the one security-relevant line the regression suite
// cannot reach: compiler.js's `sandboxRefusal({ format: fmt })` call site,
// which is what actually enforces "a Markdown or a Typst root requires
// bubblewrap" at runtime. e2e-regressions.mjs's #MD12 drives
// sandboxDecision/sandboxRefusal as pure functions plus the sandbox-AVAILABLE
// branch on its one server (bwrap is always present there) — a refactor that
// dropped the `format` argument, passed the wrong one, or computed it after
// the refusal check instead of before, would ship green through that suite.
// This script needs a SECOND server, started with TEXFLEET_SANDBOX=0, to
// exercise the refusing branch through the real module rather than a
// pure-function matrix. See docs/internals/markdown-and-typst.md for the
// design this enforces.
//
// Two formats refuse here, under one rule and for different reasons — which is
// why both are checked rather than one standing in for the other. pandoc
// dereferences `bibliography:`, `csl:` and `citation-abbreviations:` as
// filesystem paths outside kpathsea; typst confines a document to its --root
// only LEXICALLY and follows a symlink straight out of it, and fetches
// `@preview` packages over the network into $HOME (the project) while it is at
// it. A scanner cannot close either class; the mount namespace can, so neither
// format gets the loopback degradation LaTeX keeps.
//
// Self-provisioning and order-independent, the way e2e-regressions.mjs is:
// registers its own user, builds its own Markdown, Typst and LaTeX projects
// over REST. Not part of the matrix or the regression suite — it needs a
// server booted with a DIFFERENT TEXFLEET_SANDBOX value than either of those
// use, so scripts/e2e-sandbox-off.sh boots its own throwaway server, the same
// shape as scripts/e2e-regressions.sh.
//
// TF_URL overrides the base URL (default http://localhost:3999).
import { randomBytes } from 'node:crypto';

const BASE = process.env.TF_URL ?? 'http://localhost:3999';
const uniq = randomBytes(4).toString('hex');

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

async function raw(path, opts, cookie) {
  const r = await fetch(BASE + path, {
    method: opts?.method ?? 'GET',
    headers: {
      ...(opts?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
  return { status: r.status, ok: r.ok, json, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0] };
}

const reg = await raw('/api/auth/register', {
  method: 'POST',
  body: { email: `sandboxoff-${uniq}@example.com`, name: `sandboxoff-${uniq}`, password: 'texfleet-dev-1' },
});
if (!reg.ok || !reg.cookie) {
  console.error(`setup: registration failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1');
  process.exit(2);
}
const cookie = reg.cookie;
const api = (path, opts) => raw(path, opts, cookie);

console.log(`### Markdown and Typst roots are refused, and a LaTeX root is unaffected, under TEXFLEET_SANDBOX=0`);

// Markdown project: the demo content is enough to exercise the refusal — the
// compile never reaches pandoc at all, it is turned away before stage 1.
const md = await api('/api/projects', { method: 'POST', body: { name: `sandboxoff-md-${uniq}`, format: 'markdown' } });
check('markdown project created', md.ok, `${md.status} ${JSON.stringify(md.json)}`);
const mdCompile = await api(`/api/projects/${md.json.id}/compile`, { method: 'POST', body: {} });
const mdLog = JSON.stringify(mdCompile.json?.log ?? '');
check('a Markdown compile is refused (status: failed)', mdCompile.json?.status === 'failed', mdCompile.json?.status);
check('a Markdown compile reports no PDF (pdf: false)', mdCompile.json?.pdf === false, String(mdCompile.json?.pdf));
check('the refusal names TEXFLEET_SANDBOX=0 as the cause, not a missing pandoc/bwrap',
  /TEXFLEET_SANDBOX=0 turns the compile sandbox off/.test(mdLog), mdLog.slice(0, 300));
check('the refusal is attributed to a Markdown root requiring the sandbox',
  /a Markdown root requires it/.test(mdLog), mdLog.slice(0, 300));

// Typst project: the same rule, reached through a different arm of
// sandboxDecision. Nothing below needs a typst binary — the refusal is decided
// before compiler.js ever resolves typstBin() — so this asserts the same thing
// on a machine with typst installed and on one without, which is what makes it
// a check about the GATE rather than about the toolchain.
//
// That is also why the first two checks are the load-bearing ones rather than
// ceremony around the message. CI installs the pinned typst binary before this
// step runs (and so does any dev machine following CLAUDE.md), so a refusal
// that stopped firing — `format` dropped, or a .typ root falling through to
// the LaTeX arm, which under TEXFLEET_SANDBOX=0 does not refuse at all —
// would NOT surface as "typst not found". Measured: the exact argv typstArgs()
// builds compiles this same seeded demo to a 21 KB PDF in a plain shell. So it
// would surface as a compile that SUCCEEDED, with no namespace around it: the
// network reachable for `@preview`, and a symlink inside the project followed
// out of it. Green, and exactly the failure this file exists to make
// impossible.
const typ = await api('/api/projects', { method: 'POST', body: { name: `sandboxoff-typ-${uniq}`, format: 'typst' } });
check('Typst project created', typ.ok, `${typ.status} ${JSON.stringify(typ.json)}`);
const typCompile = await api(`/api/projects/${typ.json.id}/compile`, { method: 'POST', body: {} });
const typLog = JSON.stringify(typCompile.json?.log ?? '');
check('a Typst compile is refused (status: failed)', typCompile.json?.status === 'failed', typCompile.json?.status);
check('a Typst compile reports no PDF (pdf: false)', typCompile.json?.pdf === false, String(typCompile.json?.pdf));
check('the refusal names TEXFLEET_SANDBOX=0 as the cause, not a missing typst/bwrap',
  /TEXFLEET_SANDBOX=0 turns the compile sandbox off/.test(typLog), typLog.slice(0, 300));
// The Typst arm's own wording, not Markdown's: a .typ root routed into the
// Markdown branch would refuse for a reason that is not this format's, and
// would read to an operator as pandoc's problem.
check('the refusal is attributed to a Typst root requiring the sandbox',
  /a Typst root requires it/.test(typLog), typLog.slice(0, 300));

// LaTeX project on the SAME server: proves the two refusals above are specific
// to their formats rather than the server being broken (e.g. bwrap actually
// missing, or the port/route wired to the wrong handler).
const tex = await api('/api/projects', { method: 'POST', body: { name: `sandboxoff-tex-${uniq}` } });
check('LaTeX project created', tex.ok, `${tex.status} ${JSON.stringify(tex.json)}`);
const texCompile = await api(`/api/projects/${tex.json.id}/compile`, { method: 'POST', body: {} });
check('a LaTeX compile on the same server still succeeds', texCompile.json?.status?.startsWith('success'),
  `${texCompile.json?.status} ${JSON.stringify(texCompile.json?.log?.entries?.slice(0, 3))}`);
check('a LaTeX compile still reports a PDF (pdf: true)', texCompile.json?.pdf === true, String(texCompile.json?.pdf));

console.log('\n============================================================');
console.log(`SANDBOX-OFF CHECK: ${passed} passed, ${failed} failed`);
console.log('============================================================');
process.exit(failed ? 1 : 0);
