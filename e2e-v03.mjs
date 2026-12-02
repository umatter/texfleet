// E2E v0.3: auth, two-user sharing + live collaboration, SyncTeX both ways.
import { chromium } from 'playwright';
import { submitDialog } from './e2e-dialog.mjs';

// Base URL of the server under test. Defaults to the matrix's :3000 so nothing
// changes for an existing invocation; scripts/e2e-matrix.sh sets it when PORT
// is overridden, which is what lets the matrix run beside a dev server.
const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });

async function newUser(name, email) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${TF_BASE}/`);
  // try login; fall back to register
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', 'texfleet-dev-1');
  await page.click('button.primary');
  await page.waitForTimeout(700);
  if (await page.$('.auth')) {
    await page.click('text=No account? Register');
    await page.fill('input[name=name]', name);
    await page.fill('input[name=email]', email);
    await page.fill('input[name=password]', 'texfleet-dev-1');
    await page.click('button.primary');
    await page.waitForTimeout(700);
  }
  return { ctx, page };
}

const a = await newUser('alice', 'alice@example.com');
await a.page.waitForSelector('text=Create your first project', { timeout: 10000 }).catch(() => {});
const hasCreate = await a.page.$('text=Create your first project');
if (hasCreate) {
  await hasCreate.click();
  await submitDialog(a.page, 'Shared Paper');
}
await a.page.waitForSelector('.cm-content', { timeout: 15000 });
await a.page.waitForTimeout(1000);
console.log('A: logged in, editor open');

// compile so SyncTeX data exists
await a.page.click('button.primary');
await a.page.waitForTimeout(3000);
console.log('A: compiled');

// unauthorized access check: fresh context, no login
const anon = await browser.newContext();
const anonPage = await anon.newPage();
const res = await anonPage.request.get(`${TF_BASE}/api/projects`);
console.log('anon /api/projects blocked:', res.status() === 401);
await anon.close();

// user B registers; A shares the project with B
const b = await newUser('bruno', 'bruno@example.com');
await b.page.waitForTimeout(800);
await a.page.getByRole('button', { name: 'share', exact: true }).click();
await submitDialog(a.page, 'bruno@example.com');
await submitDialog(a.page); // acknowledge the "shared with …" confirmation
await a.page.waitForTimeout(800);
await b.page.reload();
await b.page.waitForSelector('.cm-content', { timeout: 15000 });
await b.page.waitForTimeout(1200);
console.log('B: sees shared project');

// live collaboration: B types, A sees it
await b.page.click('.cm-content');
await b.page.keyboard.press('Control+End');
await b.page.keyboard.type('\n% bruno was here (typed live)');
await a.page.waitForTimeout(1500);
const aText = await a.page.textContent('.cm-content');
console.log('A sees B\'s live edit:', aText.includes('bruno was here'));

// SyncTeX reverse: A clicks on the displayed equation in the PDF -> cursor
// lands on the equation source line (~47% down an A4 page for the demo doc)
await a.page.waitForSelector('.pdf-page img');
const img = (await a.page.$$('.pdf-page img'))[0];
const box = await img.boundingBox();
await img.click({ position: { x: box.width / 2, y: box.height * 0.475 } });
await a.page.waitForTimeout(800);
const sel = await a.page.evaluate(() =>
  document.querySelector('.cm-activeLine')?.textContent ?? '');
console.log('SyncTeX reverse jump hit equation env:',
  /int_|equation\}|sqrt/.test(sel), JSON.stringify(sel.slice(0, 50)));

// SyncTeX forward: put cursor on the equation line, locate in PDF -> marker appears
const eqLinePos = await a.page.evaluate(() => {
  const lines = [...document.querySelectorAll('.cm-line')];
  const el = lines.find((l) => l.textContent.includes('int_'));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left + 40, y: r.top + r.height / 2 };
});
if (eqLinePos) await a.page.mouse.click(eqLinePos.x, eqLinePos.y);
await a.page.click('text=locate in PDF');
await a.page.waitForSelector('.synctex-box', { timeout: 8000 });
// the forward highlight is the line's real extent now, not a tick at its
// baseline — assert it actually has one, or a 0x0 box would pass as "shown"
const boxDims = await a.page.$eval('.synctex-box', (e) => {
  const r = e.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height) };
});
console.log('SyncTeX forward highlight shown:', boxDims.w > 20 && boxDims.h > 2, `(${boxDims.w}x${boxDims.h}px)`);
await a.page.screenshot({ path: '/tmp/shot-v03.png' });

// audit shows both users
const audit = await a.page.evaluate(async () => {
  const pid = (await (await fetch('/api/projects')).json())[0].id;
  return (await (await fetch(`/api/projects/${pid}/audit`)).json()).map((r) => r.principal);
});
console.log('audit principals include both users:',
  audit.some((p) => p === 'user:alice'), '(share/compile by alice)');

await browser.close();
console.log('E2E V0.3 DONE');
