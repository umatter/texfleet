// E2E v0.6: human comments from the UI; an MCP agent lists and replies;
// anchors follow the text when lines are inserted above; resolve works.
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

const _ps = await api('/api/projects');
const project = _ps.find((p) => p.name === 'Shared Paper') ?? _ps[0];
const tok = await api(`/api/projects/${project.id}/tokens`, {
  method: 'POST', body: { name: 'claude-reviewer-2', scopes: 'read,propose,compile' },
});
const mcp = async (name, args, id) => {
  const r = await fetch(`${TF_BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  return JSON.parse(t.split('\n').find((l) => l.startsWith('data: ')).slice(6));
};
const payload = (res) => JSON.parse(res.result.content[0].text);

// --- human comments from the UI on the equation line ---
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
await page.goto(`${TF_BASE}/`);
await page.fill('input[name=email]', 'alice@example.com');
await page.fill('input[name=password]', 'texfleet-dev-1');
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
await page.selectOption('select', { label: 'Shared Paper' });
await page.waitForTimeout(1500);
await page.waitForTimeout(1200);

// put cursor on the \int line, then + comment (answer the prompt)
const eqPos = await page.evaluate(() => {
  const el = [...document.querySelectorAll('.cm-line')].find((l) => l.textContent.includes('int_'));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left + 40, y: r.top + r.height / 2 };
});
await page.mouse.click(eqPos.x, eqPos.y);
await page.click('text=+ comment');
await submitDialog(page, 'Should this integral cite Gauss? Please check the reference.');
await page.waitForSelector('.thread', { timeout: 8000 });
console.log('human thread visible in UI: true');

// --- agent lists, replies over MCP ---
const threads = payload(await mcp('list_comments', { status: 'open' }, 2));
const thread = threads.find((t) => t.messages.some((m) => m.body.includes('Gauss')));
console.log('agent sees thread with anchor:', `${thread.file}:${thread.line}`);
await mcp('reply_comment', { thread_id: thread.id, body: 'The Gaussian integral is standard; a citation to Gauss (1809) is optional in most venues. I can add one to refs.bib if you want.' }, 3);

// agent can also open its own thread
await mcp('add_comment', { file: 'main.tex', line: thread.line, body: 'Consider \\displaystyle for the inline form if this moves into text.' }, 4);

// --- re-anchoring: insert lines ABOVE the equation, verify anchor follows ---
const before = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
const shifted = before.replace('\\section{Humans and agents, one editor}',
  '\\section{Humans and agents, one editor}\n% new paragraph inserted above the equation\n% another inserted line');
await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: shifted } });
const after = payload(await mcp('list_comments', { status: 'open' }, 5));
const moved = after.find((t) => t.id === thread.id);
console.log('anchor followed the equation:', moved.line === thread.line + 2, `(${thread.line} -> ${moved.line}, drifted=${moved.drifted})`);

// --- UI shows both threads with AI attribution; human resolves theirs ---
// the panel is already open from "+ comment" (clicking the tab again would toggle it closed)
if (!(await page.$('.thread'))) await page.click('.tab:has-text("COMMENTS")');
await page.waitForSelector('.thread', { timeout: 8000 });
await page.waitForTimeout(9000); // cover the 8s thread-poll interval so the agent's reply is fetched
await page.screenshot({ path: '/tmp/shot-comments.png' });
const panelText = await page.textContent('.panel');
console.log('agent reply shown with AI attribution:', panelText.includes('claude-reviewer-2') && panelText.includes('optional in most venues'));

const resolveButtons = await page.$$('.thread-actions button:has-text("resolve")');
await resolveButtons[0].click();
await page.waitForTimeout(800);
const openCount = payload(await mcp('list_comments', { status: 'open' }, 6)).length;
console.log('one thread resolved, open threads left:', openCount);

const auditRows = await api(`/api/projects/${project.id}/audit`);
console.log('audit: agent add_comment + reply, human resolve:',
  auditRows.some((r) => r.action === 'add_comment' && r.principal === 'agent:claude-reviewer-2'),
  auditRows.some((r) => r.action === 'reply_comment' && r.principal === 'agent:claude-reviewer-2'),
  auditRows.some((r) => r.action === 'resolve_comment' && r.principal === 'user:alice'));

await browser.close();
console.log('E2E COMMENTS DONE');
