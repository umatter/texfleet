// E2E: break the build, click "Fix my build", verify the mock assistant loop
// repairs it through the real harness (snapshot, tools, audit, live editor).
//
// Requires the server to be running with TEXFLEET_ASSISTANT=mock — this suite
// asserts the mock provider's literal output, so it fails against a real model
// (which the server now selects on its own from ANTHROPIC_API_KEY or
// OPENROUTER_API_KEY). e2e-assistant-live.mjs is the real-model counterpart.
import { chromium } from 'playwright';

// Base URL of the server under test. Defaults to the matrix's :3000 so nothing
// changes for an existing invocation; scripts/e2e-matrix.sh sets it when PORT
// is overridden, which is what lets the matrix run beside a dev server.
const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';

// authenticate as alice; carry the session cookie on every call
const loginRes = await fetch(`${TF_BASE}/api/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'alice@example.com', password: 'texfleet-dev-1' }),
});
const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
const api = async (path, opts = {}) => {
  const r = await fetch(`${TF_BASE}` + path, {
    headers: { 'content-type': 'application/json', cookie },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return r.json();
};

const _ps = await api('/api/projects');
const project = _ps.find((p) => p.name === 'Shared Paper') ?? _ps[0];
console.log('project:', project.name);

// break the document
const broken = `\\documentclass{article}
\\usepackage{amsmath}
\\title{Welcome to TexFleet}
\\author{Alice \\and claude-assistant}
\\begin{document}
\\maketitle
\\section{Humans and agents, one editor}
Edit on the left, compile on the right. \\oops
\\begin{equation}
  \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi} \\anotherbadmacro
\\end{equation}
\\end{document}
`;
await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: broken } });
const c1 = await api(`/api/projects/${project.id}/compile`, { method: 'POST', body: {} });
console.log('broken compile:', c1.status, '-', c1.log.counts.error, 'errors');

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
await page.goto(`${TF_BASE}/`);
await page.fill('input[name=email]', 'alice@example.com');
await page.fill('input[name=password]', 'texfleet-dev-1');
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
await page.waitForTimeout(1200);

// The UI opens the NEWEST project (App.jsx picks projects[0]), but this suite
// broke main.tex in `project` — "Shared Paper", the OLDEST. Run in the matrix,
// where e2e-v08 has since imported newer projects, "fix my build" therefore ran
// against a document that was never broken: the assistant truthfully reported a
// clean build, the editor truthfully had no \oops in it, and the three checks
// below reported on the untouched project and printed false. Nothing asserts in
// this file, so the suite exited 0 either way. Select the project explicitly.
await page.selectOption('select', project.id);
await page.waitForTimeout(1500);
await page.waitForSelector('.cm-content', { timeout: 15000 });

await page.click('button.fixbuild');
// wait for the loop to finish (busy marker disappears from tab label)
await page.waitForFunction(
  () => !document.querySelector('button.fixbuild')?.disabled,
  { timeout: 90000 }
);
await page.waitForTimeout(800);
await page.screenshot({ path: '/tmp/shot-assistant.png' });

const chatText = await page.textContent('.chat-log');
console.log('assistant reported clean:', /Build is clean/.test(chatText));

const c2 = await api(`/api/projects/${project.id}/compile/latest`);
console.log('final compile status:', c2.status, '-', c2.log?.counts?.error ?? JSON.parse(c2.log_json).counts.error, 'errors');

const editor = await page.textContent('.cm-content');
console.log('bad macro gone from live editor:', !editor.includes('\\oops'));

const audit = await api(`/api/projects/${project.id}/audit`);
const attributed = audit.some((r) => r.principal === 'agent:assistant');
const snapshotted = (await api(`/api/projects/${project.id}/snapshots`)).some((s) => s.label === 'assistant-run');
console.log('assistant attributed in audit:', attributed);
console.log('assistant-run snapshot exists:', snapshotted);

// These are ASSERTIONS, not notes. Printing `false` and exiting 0 is how this
// suite reported, for who knows how long, that the assistant had run against the
// wrong project entirely — a green matrix that tested nothing. The other suites
// in the matrix still only print; e2e-regressions.mjs is the one that gates.
const failures = [
  [/Build is clean/.test(chatText), 'assistant did not report a clean build'],
  [(c2.log?.counts?.error ?? JSON.parse(c2.log_json).counts.error) === 0, 'final compile still has errors'],
  [!editor.includes('\\oops'), 'the bad macro is still in the live editor'],
  [attributed, 'the run is not attributed to agent:assistant in the audit log'],
  [snapshotted, 'no assistant-run snapshot was taken'],
].filter(([ok]) => !ok).map(([, why]) => why);
if (failures.length) {
  console.error('E2E ASSISTANT FAILED:\n  - ' + failures.join('\n  - '));
  await browser.close();
  process.exit(1);
}

await browser.close();
console.log('E2E ASSISTANT DONE');
