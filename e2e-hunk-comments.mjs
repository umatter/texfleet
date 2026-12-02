// E2E v0.7: reviewer comments on a hunk in the UI; the proposing agent reads
// the feedback via get_proposal and answers via comment_on_hunk; the reply
// appears under the hunk; then normal partial-accept resolution.
import { chromium } from 'playwright';
import { submitDialog } from './e2e-dialog.mjs';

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

const [project] = await api('/api/projects');
const tok = await api(`/api/projects/${project.id}/tokens`, {
  method: 'POST', body: { name: 'claude-proposer-2', scopes: 'read,propose,compile' },
});
const mcp = async (name, args, id) => {
  const r = await fetch(`${TF_BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  return JSON.parse(JSON.parse(t.split('\n').find((l) => l.startsWith('data: ')).slice(6)).result.content[0].text);
};

// agent proposes a change to the abstract line
const current = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
const proposed = current.replace('Edit on the left, compile on the right',
  'Write on the left, verify the typeset page on the right');
const { proposal_id } = await mcp('propose_edit',
  { path: 'main.tex', content: proposed, title: 'Rephrase the opening line' }, 2);
console.log('proposal:', proposal_id);

// reviewer opens it and comments on the first hunk in the UI
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
await page.goto(`${TF_BASE}/`);
await page.fill('input[name=email]', 'alice@example.com');
await page.fill('input[name=password]', 'texfleet-dev-1');
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
await page.click('.tab:has-text("PROPOSALS")');
await page.waitForSelector('.prop-row', { timeout: 8000 });
// open the OPEN proposal (first row is newest)
await page.click('.prop-row:has-text("OPEN") .open-btn');
await page.waitForSelector('.hunk', { timeout: 8000 });
await page.click('.hunk-comment-btn');
await submitDialog(page, 'Why "verify" instead of "compile"? Our users know the word compile.');
await page.waitForSelector('.hunk-comments .msg', { timeout: 8000 });
console.log('reviewer comment shown under hunk: true');

// agent reads the feedback and answers on the same hunk
const detail = await mcp('get_proposal', { proposal_id }, 3);
const hunk = detail.files[0].hunks.find((h) => h.comments);
console.log('agent sees reviewer feedback:', hunk.comments.messages[0].body.includes('know the word compile'));
await mcp('comment_on_hunk', {
  proposal_id, hunk_id: hunk.id,
  body: '"Verify" stresses looking at the OUTPUT (page image), which is the agent loop\'s point — but happy to keep "compile" if you prefer the familiar term.',
}, 4);

// reviewer reloads the review and sees the agent's answer
await page.click('text=close ×');
await page.click('.prop-row:has-text("OPEN") .open-btn');
await page.waitForSelector('.hunk-comments .msg', { timeout: 8000 });
const convo = await page.textContent('.hunk-comments');
console.log('agent answer visible under hunk:', convo.includes('happy to keep'));
await page.screenshot({ path: '/tmp/shot-hunk-comments.png' });

// conversation also listed in 08 COMMENTS with a PROPOSAL chip
await page.click('text=close ×');
await page.click('.tab:has-text("COMMENTS")');
await page.waitForTimeout(800);
const hasChip = !!(await page.$('.prop-chip'));
console.log('hunk thread listed in comments panel with PROPOSAL chip:', hasChip);

// finish the normal flow: accept the hunk
await page.click('.prop-chip');
await page.waitForSelector('.hunk', { timeout: 8000 });
await page.click('button.primary:has-text("Apply")');
await page.waitForSelector('.hunk-state', { timeout: 8000 });
const after = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
console.log('accepted after discussion, change landed:', after.includes('Write on the left'));

await browser.close();
console.log('E2E HUNK COMMENTS DONE');
