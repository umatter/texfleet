// E2E: the Markdown generated-source view in the browser — the SOURCE zone's
// read-only toggle to the pandoc-generated .tex, error-row and PDF-click
// navigation into it, `locate in PDF` enable/disable, the project-switch
// state leak fix, and re-clicking the same error row. This is the only
// automated coverage the UI side of the Markdown feature has; everything
// else (docformat.js, sandbox.js, compiler.js) is covered over REST/MCP by
// e2e-regressions.mjs's #MD groups.
//
// Self-provisioning and order-independent, the way e2e-regressions.mjs is:
// it registers its own user and builds its own Markdown and LaTeX projects
// over REST, compiling both there before the browser ever opens (the
// generated-source view 404s until a compile exists, and the SyncTeX
// positive control in phase 6 needs the .tex project's `compile` state
// already populated when the browser switches to it). That removes every
// external dependency the original manual script had: a fixed Chromium path
// that did not exist on this machine, MD_ID/TEX_ID env vars naming pre-made
// fixture projects, a pre-registered tester@example.com account, and a
// hardcoded localhost:3000 base URL.
//
// Needs the server started with registration reopened (TEXFLEET_OPEN_
// REGISTRATION=1) — scripts/e2e-matrix.sh already sets this for every suite
// in the matrix. TF_URL overrides the base URL (default the matrix's
// :3000); PW_CHROMIUM overrides the Chromium binary (default /opt/pw-
// browsers/chromium, matching every other browser suite here).
import { chromium } from 'playwright';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const EMAIL = `mdview-${uniq}@example.com`;
const PASSWORD = 'texfleet-dev-1';

const results = [];
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

// ---------------------------------------------------------------- REST setup
// Plain fetch, mirroring e2e-hunk-comments.mjs / e2e-proposals.mjs's inline
// client rather than e2e-regressions.mjs's fuller harness — this suite only
// needs register + create + compile, not the whole assert/skip/mcp toolkit.
async function raw(path, opts, cookie) {
  const r = await fetch(TF_BASE + path, {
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

const reg = await raw('/api/auth/register', { method: 'POST', body: { email: EMAIL, name: `mdview-${uniq}`, password: PASSWORD } });
if (!reg.ok || !reg.cookie) {
  console.error(`setup: registration failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1 for a second/third account to register');
  process.exit(2);
}
const cookie = reg.cookie;
const api = async (path, opts) => raw(path, opts, cookie);
console.log(`setup: registered ${EMAIL}`);

const mdProj = await api('/api/projects', { method: 'POST', body: { name: `MD Test ${uniq}`, format: 'markdown' } });
const texProj = await api('/api/projects', { method: 'POST', body: { name: `TeX Test ${uniq}` } });
if (!mdProj.ok || !texProj.ok) {
  console.error(`setup: project creation failed — md:${mdProj.status} tex:${texProj.status}`);
  process.exit(2);
}
const MD_ID = mdProj.json.id;
const TEX_ID = texProj.json.id;
console.log(`setup: created MD project ${MD_ID} and TeX project ${TEX_ID}`);

const mdCompile = await api(`/api/projects/${MD_ID}/compile`, { method: 'POST', body: {} });
const texCompile = await api(`/api/projects/${TEX_ID}/compile`, { method: 'POST', body: {} });
if (!mdCompile.json?.status?.startsWith('success')) {
  console.error(`setup: Markdown project compile did not succeed — status=${mdCompile.json?.status} log=${JSON.stringify(mdCompile.json?.log?.entries?.slice(0, 3))}`);
  process.exit(2);
}
if (!texCompile.json?.status?.startsWith('success')) {
  console.error(`setup: TeX project compile did not succeed — status=${texCompile.json?.status} log=${JSON.stringify(texCompile.json?.log?.entries?.slice(0, 3))}`);
  process.exit(2);
}
console.log('setup: both projects compiled successfully');

// ---------------------------------------------------------------- browser
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium' });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 950 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));

await page.goto(TF_BASE + '/');
await page.fill('input[name=email]', EMAIL);
await page.fill('input[name=password]', PASSWORD);
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
await page.waitForTimeout(500);
console.log('logged in');

// ---- Switch to the Markdown project ----
await page.selectOption('select[name=project]', MD_ID);
await page.waitForTimeout(700);
await page.waitForSelector('.cm-content', { timeout: 15000 });

// 1. Toggle appears only for a Markdown project
const toggleMd = page.locator('button.zone-act', { hasText: 'generated .tex' });
record('MD project: toggle button visible', await toggleMd.count() === 1);

// locate-in-pdf should be disabled while the .md is showing
const locateBtn = page.locator('button.zone-act', { hasText: 'locate in PDF' });
const disabledOnMd = await locateBtn.getAttribute('disabled');
record('MD project (.md showing): locate in PDF disabled', disabledOnMd !== null, `disabled attr = ${JSON.stringify(disabledOnMd)}`);

// selection on the .md side must not fire /synctex/view (guaranteed-miss traffic).
// This is a negative assertion — pair it with a positive control (phase 6,
// below, on the .tex project) so a 0 here means "the gate works", not "the
// selection never registered".
let synctexCalls = 0;
const netHandler = (req) => { if (req.url().includes('/synctex/view')) synctexCalls++; };
page.on('request', netHandler);
await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+Home');
await page.keyboard.down('Shift');
await page.keyboard.press('End');
await page.keyboard.up('Shift');
await page.waitForTimeout(900); // longer than the 300ms debounce
record('MD project (.md showing): selecting text fires no /synctex/view request', synctexCalls === 0, `calls=${synctexCalls}`);
page.off('request', netHandler);

// 2. Click the toggle -> generated view appears, read-only, cannot be typed into
await toggleMd.click();
await page.waitForTimeout(600);
await page.waitForSelector('.build-source-body .cm-content', { timeout: 10000 });
const genTextBefore = await page.locator('.build-source-body .cm-content').textContent();
record('Generated view: shows LaTeX content', genTextBefore.includes('documentclass'), genTextBefore.slice(0, 60));
record('Generated view: head shows GENERATED path', (await page.locator('.build-source-head').textContent()).includes('.texfleet/main.tex'));

// contenteditable state must be false (EditorView.editable.of(false))
const contentEditableAttr = await page.locator('.build-source-body .cm-content').getAttribute('contenteditable');
record('Generated view: cm-content is not contenteditable', contentEditableAttr === 'false', `contenteditable=${contentEditableAttr}`);

// attempt to type into it; content must not change
await page.locator('.build-source-body .cm-content').click();
await page.keyboard.type('TAMPERED');
await page.waitForTimeout(300);
const genTextAfter = await page.locator('.build-source-body .cm-content').textContent();
record('Generated view: typing does not change content (read-only)', genTextAfter === genTextBefore);

// locate-in-pdf should now be enabled
const disabledOnGenerated = await locateBtn.getAttribute('disabled');
record('MD project (generated showing): locate in PDF enabled', disabledOnGenerated === null, `disabled attr = ${JSON.stringify(disabledOnGenerated)}`);

// toggle back to markdown
const toggleBack = page.locator('button.zone-act', { hasText: 'markdown' });
await toggleBack.click();
await page.waitForTimeout(500);
record('Toggle back to markdown works', await page.locator('.editor-pane .cm-content').isVisible());

// 3. Introduce a compile error naming the generated .tex, then click the
// error row and confirm the SOURCE zone switches to the generated view at
// that line.
await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+End');
await page.keyboard.press('Enter');
await page.keyboard.type('\\badcommandhere{x}');
await page.waitForTimeout(400);

await page.click('button.primary'); // compile button
await page.waitForTimeout(4000);

// open the LOG panel
await page.click('.tab:has-text("LOG")');
await page.waitForTimeout(300);
const errorRow = page.locator('.entry.error').first();
const errorRowText = await errorRow.textContent().catch(() => null);
record('LOG panel shows an error row', !!errorRowText, errorRowText);

await errorRow.click();
await page.waitForTimeout(600);
const switchedToGenerated = await page.locator('.build-source').isVisible();
record('Clicking the error row switches SOURCE zone to the generated view', switchedToGenerated);
if (switchedToGenerated) {
  const activeLineText = await page.locator('.build-source-body .cm-activeLine').textContent().catch(() => '');
  record('Generated view scrolled/selected near the bad command', activeLineText.includes('badcommandhere'), activeLineText);
}

// 3b. Fix-round-1 regression: re-clicking the SAME error row after scrolling
// away must jump again. setGeneratedLine now carries {line, ts}, not a bare
// number, precisely so this re-fires.
await page.locator('.build-source-body').evaluate((el) => { el.scrollTop = 0; });
await page.locator('.build-source-body .cm-content').click();
await page.keyboard.press('Control+Home'); // move the caret/active-line away
await page.waitForTimeout(200);
const activeLineAfterScrollAway = await page.locator('.build-source-body .cm-activeLine').textContent().catch(() => '');
record('(setup) active line moved away from the bad command before re-click', !activeLineAfterScrollAway.includes('badcommandhere'), activeLineAfterScrollAway);

await errorRow.click();
await page.waitForTimeout(400);
const activeLineAfterReclick = await page.locator('.build-source-body .cm-activeLine').textContent().catch(() => '');
record('Re-clicking the SAME error row jumps back to it', activeLineAfterReclick.includes('badcommandhere'), activeLineAfterReclick);

// close back to markdown for the PDF-click test
await page.locator('button.zone-act', { hasText: 'markdown' }).click();
await page.waitForTimeout(400);
// remove the bad line (\badcommandhere{x} + the newline before it) so the
// PDF renders again
await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+End');
for (let i = 0; i < 20; i++) await page.keyboard.press('Backspace');
await page.waitForTimeout(300);
await page.click('button.primary');
await page.waitForTimeout(4000);

// 4. Click a paragraph in the PDF and confirm the SOURCE zone switches to
// the generated view (jumpToSource -> jumpTo -> .texfleet branch).
await page.waitForSelector('.pdf-page img', { timeout: 10000 });
// The OUTPUT pane renders page images, so this link is the only way to take
// the compiled PDF out of the app.
const dl = page.locator('.zone-head a.pdf-download');
record('OUTPUT head offers a PDF download after a successful compile', await dl.count() === 1);
const dlName = (await dl.getAttribute('download')) ?? '';
record('...saved under a .pdf name', /\S\.pdf$/.test(dlName), dlName);
const dlBody = await page.evaluate(async (href) => {
  const r = await fetch(href);
  return { ok: r.ok, head: new TextDecoder().decode((await r.arrayBuffer()).slice(0, 5)) };
}, await dl.getAttribute('href'));
record('...and the link serves a PDF', dlBody.ok && dlBody.head === '%PDF-', JSON.stringify(dlBody));
const img = (await page.$$('.pdf-page img'))[0];
const box = await img.boundingBox();
await img.click({ position: { x: box.width / 2, y: box.height * 0.3 } });
await page.waitForTimeout(600);
record('Clicking the PDF switches SOURCE zone to the generated view', await page.locator('.build-source').isVisible());

// 5. Fix-round-1 regression: the project-switch state leak. Switch away to
// the plain LaTeX project WHILE the generated view is still showing (do NOT
// toggle back to markdown first — that is exactly the ordinary-use sequence
// the coordinator described). Watch the network the whole time: no
// /build/source request may fire for the new project.
let buildSourceCalls = 0;
const buildSourceHandler = (req) => { if (req.url().includes('/build/source')) buildSourceCalls++; };
page.on('request', buildSourceHandler);
await page.selectOption('select[name=project]', TEX_ID);
await page.waitForTimeout(900);
await page.waitForSelector('.editor-pane .cm-content', { timeout: 15000 });
page.off('request', buildSourceHandler);

record('Project switch (generated view -> .tex): .tex project shows its editor, not the generated view', await page.locator('.build-source').count() === 0);
const toggleTex = page.locator('button.zone-act', { hasText: 'generated .tex' });
record('Project switch (generated view -> .tex): no toggle button rendered', await toggleTex.count() === 0);
record('Project switch (generated view -> .tex): no /build/source request fired', buildSourceCalls === 0, `calls=${buildSourceCalls}`);
const locateBtnTex = page.locator('button.zone-act', { hasText: 'locate in PDF' });
const disabledOnTex = await locateBtnTex.getAttribute('disabled');
record('TeX project: locate in PDF enabled (unaffected)', disabledOnTex === null, `disabled attr = ${JSON.stringify(disabledOnTex)}`);

// 6. Positive control for check #3 above: the identical selection gesture on
// the .tex project's own editor DOES fire /synctex/view — proving the
// listener and the gesture actually work, so the earlier 0-count means the
// Markdown gate, not a silent no-op.
//
// onEditorSelect (App.jsx) only fires when `compile` state is truthy, which
// requires TEX_ID's project to already have a prior compile record — the
// REST setup above compiled it before the browser ever opened, precisely so
// this control is self-sufficient rather than resting on a fixture that
// happened to be pre-compiled.
let synctexCallsTex = 0;
const netHandlerTex = (req) => { if (req.url().includes('/synctex/view')) synctexCallsTex++; };
page.on('request', netHandlerTex);
await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+Home');
await page.keyboard.down('Shift');
await page.keyboard.press('End');
await page.keyboard.up('Shift');
await page.waitForTimeout(900);
record('Positive control: the SAME selection gesture on the .tex project DOES fire /synctex/view', synctexCallsTex > 0, `calls=${synctexCallsTex}`);
page.off('request', netHandlerTex);

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log('\n============================================================');
console.log(`BROWSER CHECK: ${results.length - failed.length} passed, ${failed.length} failed`);
console.log('============================================================');
process.exit(failed.length ? 1 : 0);
