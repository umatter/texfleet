// E2E v0.5: propose-scoped agent submits a multi-hunk change-set over MCP;
// human reviews in the UI, rejects one hunk, applies; file state verified.
import { chromium } from 'playwright';

// Base URL of the server under test. Defaults to the matrix's :3000 so nothing
// changes for an existing invocation; scripts/e2e-matrix.sh sets it when PORT
// is overridden, which is what lets the matrix run beside a dev server.
const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';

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

// reset main.tex to a known base
const base = `\\documentclass{article}
\\usepackage{amsmath}
\\title{Welcome to TexFleet}
\\author{Alice \\and claude-assistant}
\\begin{document}
\\maketitle
\\section{Humans and agents, one editor}
Edit on the left, compile on the right.
\\begin{equation}
  \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}
\\end{equation}
\\section{The proposal workflow}
Agents with the propose scope cannot write directly.
Their edits accumulate into a change-set that a human
reviews hunk by hunk before anything lands in the source.
Each hunk can be accepted or rejected independently,
and every decision is attributed in the audit log.
Conflicting hunks are detected and reported, never forced.
\\end{document}
`;
await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: base } });

// mint a propose-only token (no write scope)
const tok = await api(`/api/projects/${project.id}/tokens`, {
  method: 'POST', body: { name: 'claude-proposer', scopes: 'read,propose,compile' },
});
const mcp = async (name, args, id) => {
  const r = await fetch(`${TF_BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tok.token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  const data = t.split('\n').find((l) => l.startsWith('data: '));
  return JSON.parse(data.slice(6));
};

// confirm write_file is NOT available to a propose-only token
const listR = await fetch(`${TF_BASE}/mcp`, {
  method: 'POST',
  headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
});
const tools = await listR.text();
console.log('write_file hidden for propose scope:', !tools.includes('"write_file"'),
  '· propose_edit offered:', tools.includes('"propose_edit"'));

// agent proposes: (hunk A) tighten the abstract line, (hunk B) add an acknowledgements section
const proposed = base
  .replace('Edit on the left, compile on the right.',
    'Edit on the left, compile on the right --- and let agents\npropose changes you approve hunk by hunk.')
  .replace('\\end{document}',
    '\\section{Acknowledgements}\nDrafted with TexFleet agents.\n\\end{document}');
const res = await mcp('propose_edit',
  { path: 'main.tex', content: proposed, title: 'Tighten intro + acknowledgements' }, 2);
console.log('proposal opened:', JSON.parse(res.result.content[0].text).proposal_id);

// human reviews in the browser
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
await page.goto(`${TF_BASE}/`);
await page.fill('input[name=email]', 'alice@example.com');
await page.fill('input[name=password]', 'texfleet-dev-1');
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
await page.selectOption('select', { label: 'Shared Paper' });
await page.waitForTimeout(1500);
await page.click('.tab:has-text("PROPOSALS")');
await page.waitForSelector('.prop-row', { timeout: 8000 });
await page.click('.prop-row .open-btn');
await page.waitForSelector('.hunk', { timeout: 8000 });
const hunkCount = await page.$$eval('.hunk', (els) => els.length);
console.log('hunks shown in review:', hunkCount);
await page.screenshot({ path: '/tmp/shot-review.png' });

// reject the LAST hunk (acknowledgements), accept the rest
const toggles = await page.$$('.hunk-toggle');
await toggles[toggles.length - 1].click();
await page.click('button.primary:has-text("Apply")');
await page.waitForSelector('.hunk-state', { timeout: 8000 });
await page.waitForTimeout(600);
await page.screenshot({ path: '/tmp/shot-review-done.png' });

const after = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
console.log('accepted hunk applied:', after.includes('hunk by hunk'));
console.log('rejected hunk NOT applied:', !after.includes('Acknowledgements'));

// live propagation: the open editor shows the applied change without reload
const editorText = await page.textContent('.cm-content');
console.log('applied change visible live in editor:', editorText.includes('hunk by hunk'));

const props = await api(`/api/projects/${project.id}/proposals`);
console.log('proposal status:', props[0].status);
const auditRows = await api(`/api/projects/${project.id}/audit`);
console.log('audit has propose_edit + resolve:',
  auditRows.some((r) => r.action === 'propose_edit' && r.principal === 'agent:claude-proposer'),
  auditRows.some((r) => r.action === 'resolve_proposal' && r.principal === 'user:alice'));

await browser.close();
console.log('E2E PROPOSALS DONE');
