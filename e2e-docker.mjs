// Does the PACKAGED image actually work? Driven by scripts/docker-smoke.sh,
// which builds the image, starts a container and runs this against it twice:
// once with the three --security-opt relaxations bubblewrap needs, and once
// WITHOUT them as a negative control.
//
// The Markdown compile is the check that carries the weight. A Markdown root
// is refused outright unless bubblewrap is genuinely in use — no loopback
// degradation, not even under TEXFLEET_SANDBOX=0 (see compile/sandbox.js) —
// so "the Markdown project produced a PDF" is a statement about the sandbox
// that no amount of reading the Dockerfile can give you. A LaTeX compile
// beside it proves the container is healthy rather than broken in some way
// that happens to look like a sandbox problem, and the negative control
// proves the failure is LOUD: an image whose security options were forgotten
// must refuse, not quietly compile unsandboxed. A Typst root is refused under
// that same rule, so the Typst leg below carries the statement a second time,
// independently.
//
// The rest of the checks are about the packaging proper: does the image carry
// the whole toolchain rather than just latexmk? pandoc runs (there is a
// generated .tex to serve), poppler runs (a page rasterizes), typst runs (a
// .typ project produces a PDF).
//
// Typst is the toolchain where "the image carries it" is the least safe thing
// to assume, because it is the only one that is not an apt package: it is
// COPIED in from a build stage, per-architecture. docker-smoke.sh asks the
// blunt version of the question before any container starts (`typst --version`
// in the image, as the image's own uid, matched against
// scripts/install-typst.sh); the leg below asks what that does not answer —
// whether the binary is reachable from INSIDE the compile sandbox, which is a
// separate question because sandbox.js binds a fixed list of host paths and a
// binary outside them is simply not in the namespace — and whether what it
// produces is a PDF poppler can rasterize.
//
//   TF_URL             base URL (default http://127.0.0.1:3997)
//   TF_EMAIL/TF_PASSWORD  an account the shell script already registered
//   TF_EXPECT_SANDBOX  '1' (default) sandbox must work; '0' compiles must be refused
const BASE = process.env.TF_URL ?? 'http://127.0.0.1:3997';
const EMAIL = process.env.TF_EMAIL;
const PASSWORD = process.env.TF_PASSWORD;
const EXPECT_SANDBOX = (process.env.TF_EXPECT_SANDBOX ?? '1') === '1';

if (!EMAIL || !PASSWORD) {
  console.error('TF_EMAIL and TF_PASSWORD must be set (scripts/docker-smoke.sh does this)');
  process.exit(2);
}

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
  const ct = r.headers.get('content-type') ?? '';
  // The PDF and page-image routes return bytes; asking for .json() there would
  // throw and be reported as a route failure rather than as what it is.
  if (!ct.includes('json')) {
    const buf = Buffer.from(await r.arrayBuffer());
    return { status: r.status, ok: r.ok, bytes: buf, json: null, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0], ct };
  }
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text }; }
  return { status: r.status, ok: r.ok, json, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0], ct };
}

console.log(`### packaged image at ${BASE} — sandbox ${EXPECT_SANDBOX ? 'expected to WORK' : 'expected to be MISSING'}`);

// ---------------------------------------------------------------- liveness
const health = await raw('/healthz');
check('/healthz answers ok', health.ok && health.json?.ok === true, `${health.status} ${JSON.stringify(health.json)}`);

// ---------------------------------------------------------------- the account
// Registered by the shell script through `docker exec`, which is the only way
// in: a request through the published port comes from the Docker bridge, not
// loopback, so the first-account gate refuses it. Logging in here proves that
// path produced a usable account, not just a zero exit status.
const login = await raw('/api/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } });
check('the account created inside the container can log in', login.ok && !!login.cookie,
  `${login.status} ${JSON.stringify(login.json)}`);
if (!login.cookie) {
  console.log(`\nSMOKE: ${passed} passed, ${failed} failed — cannot continue without a session`);
  process.exit(1);
}
const cookie = login.cookie;
const api = (path, opts) => raw(path, opts, cookie);

const stamp = Date.now().toString(36);

// ---------------------------------------------------------------- LaTeX
const tex = await api('/api/projects', { method: 'POST', body: { name: `smoke-tex-${stamp}` } });
check('LaTeX project created', tex.ok, `${tex.status} ${JSON.stringify(tex.json)}`);
const texCompile = await api(`/api/projects/${tex.json.id}/compile`, { method: 'POST', body: {} });
const texLog = JSON.stringify(texCompile.json?.log ?? '');

if (EXPECT_SANDBOX) {
  check('a LaTeX compile succeeds', texCompile.json?.status?.startsWith('success'),
    `${texCompile.json?.status} ${texLog.slice(0, 400)}`);
  check('a LaTeX compile produces a PDF', texCompile.json?.pdf === true, String(texCompile.json?.pdf));

  // poppler-utils. A missing pdftoppm is invisible until someone opens the PDF
  // pane, and the image is a separate apt package from TeX Live.
  const page = await api(`/api/projects/${tex.json.id}/pdf/page/1`);
  const png = page.bytes?.subarray(0, 4).toString('hex');
  check('page 1 rasterizes (pdftoppm present)', page.ok && (png === '89504e47' || page.bytes?.length > 1000),
    `${page.status} ${page.ct} ${page.bytes?.length ?? 0} bytes`);
} else {
  // TEXFLEET_SANDBOX=1 is baked into the image, so a container missing the
  // security options must refuse rather than compile on the host filesystem.
  check('a LaTeX compile is REFUSED without the sandbox', texCompile.json?.status === 'failed',
    `${texCompile.json?.status} ${texLog.slice(0, 400)}`);
  // Not merely "it failed": it must be TexFleet's own refusal, naming the real
  // cause. Before sandboxAvailable() probed the actual capability rather than
  // `bwrap --version`, this container printed `compile sandbox: bubblewrap` at
  // boot and then failed compiles with an empty log — an operator had nothing
  // to go on at all.
  check('the refusal says bwrap cannot create a namespace, not that it is missing',
    /cannot create a namespace/.test(texLog), texLog.slice(0, 400));
  check('the refusal names the security options that fix it',
    /security-opt/.test(texLog), texLog.slice(0, 400));
  check('no PDF is reported', texCompile.json?.pdf === false, String(texCompile.json?.pdf));
}

// ---------------------------------------------------------------- Markdown
// The strongest single statement available about the sandbox: this compile is
// refused whenever bubblewrap is not actually in use.
const md = await api('/api/projects', { method: 'POST', body: { name: `smoke-md-${stamp}`, format: 'markdown' } });
check('Markdown project created', md.ok, `${md.status} ${JSON.stringify(md.json)}`);
const mdCompile = await api(`/api/projects/${md.json.id}/compile`, { method: 'POST', body: {} });
const mdLog = JSON.stringify(mdCompile.json?.log ?? '');

if (EXPECT_SANDBOX) {
  check('a Markdown compile succeeds (so bubblewrap is genuinely in use)',
    mdCompile.json?.status?.startsWith('success'), `${mdCompile.json?.status} ${mdLog.slice(0, 400)}`);
  check('a Markdown compile produces a PDF', mdCompile.json?.pdf === true, String(mdCompile.json?.pdf));

  // pandoc ran: there is a generated .tex to serve. lmodern lives or dies
  // here too — pandoc's default template loads it unguarded, and it is only a
  // Recommends of texlive-latex-recommended.
  const src = await api(`/api/projects/${md.json.id}/build/source`);
  const generated = src.json?.text ?? '';
  check('the generated .tex is served (pandoc ran)', src.ok && /documentclass/.test(generated),
    `${src.status} ${generated.slice(0, 120)}`);
} else {
  check('a Markdown compile is REFUSED without the sandbox', mdCompile.json?.status === 'failed',
    `${mdCompile.json?.status} ${mdLog.slice(0, 400)}`);
  check('the refusal explains a Markdown root requires the sandbox',
    /Markdown root requires/.test(mdLog), mdLog.slice(0, 400));
}

// ---------------------------------------------------------------- Typst
// The one toolchain in this image that apt did not install. It is a single
// static binary copied from a build stage at /usr/local/bin/typst, which is
// under one of the roots sandbox.js already binds read-only — so a compile
// succeeding here is also the statement that the shipped layout needs none of
// compile/typst.js's extra-bind escape hatch.
const typ = await api('/api/projects', { method: 'POST', body: { name: `smoke-typ-${stamp}`, format: 'typst' } });
check('Typst project created', typ.ok, `${typ.status} ${JSON.stringify(typ.json)}`);
const typCompile = await api(`/api/projects/${typ.json.id}/compile`, { method: 'POST', body: {} });
const typLog = JSON.stringify(typCompile.json?.log ?? '');

if (EXPECT_SANDBOX) {
  // Everything a wrong COPY leaves behind reads as this failing: a stage that
  // produced nothing, or an amd64 binary in an arm64 image (whose exec error
  // says nothing about architecture). The demo project is deliberately enough
  // to exercise it — it uses New Computer Modern, one of the four families the
  // binary embeds, so a PDF here is also the statement that typst needs
  // neither TeX Live nor a system font package in this image.
  check('a Typst compile succeeds (the copied-in binary runs inside the sandbox)',
    typCompile.json?.status?.startsWith('success'), `${typCompile.json?.status} ${typLog.slice(0, 400)}`);
  check('a Typst compile produces a PDF', typCompile.json?.pdf === true, String(typCompile.json?.pdf));

  // poppler again, on a PDF no TeX engine wrote. pdftoppm is the same binary
  // either way, but "the image can show the user their document" is a claim
  // about a producer/consumer pair, and typst's output is the pair this file
  // had no coverage of.
  const typPage = await api(`/api/projects/${typ.json.id}/pdf/page/1`);
  const typPng = typPage.bytes?.subarray(0, 4).toString('hex');
  check('page 1 of the Typst PDF rasterizes (poppler reads typst output too)',
    typPage.ok && (typPng === '89504e47' || typPage.bytes?.length > 1000),
    `${typPage.status} ${typPage.ct} ${typPage.bytes?.length ?? 0} bytes`);
} else {
  // Honest about what this half is worth: the refusal is decided in
  // sandboxRefusal() before compiler.js resolves typstBin(), so these two pass
  // in an image carrying no typst at all. They pin the GATE — that a .typ root
  // reaches the Typst arm of sandboxDecision in the packaged image, and refuses
  // there rather than degrading — and say nothing about the binary. Every
  // packaging claim about typst is in the branch above and in
  // docker-smoke.sh's pre-flight.
  check('a Typst compile is REFUSED without the sandbox', typCompile.json?.status === 'failed',
    `${typCompile.json?.status} ${typLog.slice(0, 400)}`);
  check('the refusal explains a Typst root requires the sandbox',
    /Typst root requires/.test(typLog), typLog.slice(0, 400));
}

console.log('\n============================================================');
console.log(`DOCKER SMOKE (${EXPECT_SANDBOX ? 'sandboxed' : 'negative control'}): ${passed} passed, ${failed} failed`);
console.log('============================================================');
process.exit(failed ? 1 : 0);
