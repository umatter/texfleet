// E2E: the Typst root format in the browser — that a .typ project opens and
// edits at all, and that the UI advertises exactly the capabilities a Typst
// build actually has. Typst emits no SyncTeX and nothing standing in for one
// (upstream has none planned), and it produces no generated intermediate, so
// `locate in PDF`, click-to-source and the SOURCE zone's generated-source
// toggle are all things this format cannot do.
//
// The bug this suite exists to lock down shipped live until the format
// capabilities landed. App.jsx computed
//
//     canLocate = !isMarkdownProject || showGenerated
//
// which reads as "not Markdown, therefore LaTeX, therefore SyncTeX" — so it
// evaluated TRUE for a .typ root. `locate in PDF` rendered ENABLED, Alt+L
// fired, and every text selection spawned a debounced /synctex/view that could
// only 404, swallowed by the `r.ok` test in locateLine. PdfView had the
// mirror-image half: every page click fired /synctex/edit under a
// `cursor: crosshair` and a tooltip promising a caret move that was never
// going to happen. Both are now gated on hasSourceMap (docformat.js's
// capability predicate, mirrored in App.jsx).
//
// That failure is INVISIBLE to a screenshot and to any suite that only reads
// the DOM — the request goes out, 404s, and nothing on screen changes. So the
// assertions here are made at the NETWORK level (page.on('request')), and every
// negative assertion is paired with a positive control on a LaTeX project in
// the same run: without that half, "no /synctex request was issued" passes
// just as well when the app is broken, the editor never mounted, or the
// gesture never registered.
//
// Self-provisioning and order-independent, the way e2e-mdview.mjs and
// e2e-regressions.mjs are: it registers its own user and builds its own Typst
// and LaTeX projects over REST, compiling both there before the browser ever
// opens (the PDF pane needs a compile record to render a page at all, and
// App.jsx's onEditorSelect returns early unless `compile` state is already
// populated — which is exactly what the positive control in phase 7 depends
// on). Nothing above it in the matrix is a prerequisite and it disturbs
// nothing above it.
//
// The checks were falsified before being trusted, against two servers running
// deliberately broken builds: restoring the pre-fix `canLocate` and dropping
// PdfView's `sourceMap` gate turned exactly five checks red (the disabled
// button, its tooltip, the /synctex silence, the crosshair, the page tooltip)
// while every positive control stayed green; making the sync WebSocket refuse
// a .typ room turned the CRDT and reconnect-loop checks red, at 34 new sockets
// in the 3.5 s idle window against 0 on a healthy build.
//
// Needs the server started with registration reopened (TEXFLEET_OPEN_
// REGISTRATION=1) and with `typst` resolvable BY THE SERVER — on the PATH it
// was started with, or named by TEXFLEET_TYPST_BIN. The first is what
// scripts/e2e-matrix.sh passes through from whoever ran it; the second is the
// operator's, exactly as it is in production. TF_URL overrides the base URL
// (default the matrix's :3000); PW_CHROMIUM overrides the Chromium binary
// (default /opt/pw-browsers/chromium, matching every other browser suite).
import { chromium } from 'playwright';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const EMAIL = `typst-${uniq}@example.com`;
const PASSWORD = 'texfleet-dev-1';

const results = [];
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

// Poll rather than sleep a fixed span, so a slow machine does not turn a
// passing check into a flake and a fast one does not pay for the worst case.
// Only used where something is EXPECTED to appear; the negative assertions
// below deliberately wait out a fixed window instead, since there is no event
// to wait for when the correct behaviour is "nothing happens".
async function until(fn, { timeout = 15000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch { /* mid-render; try again */ }
    if (Date.now() - t0 > timeout) return false;
    await new Promise((r) => setTimeout(r, interval));
  }
}

// ---------------------------------------------------------------- REST setup
// Plain fetch, mirroring e2e-mdview.mjs's inline client: this suite needs
// register + create + write + compile, not e2e-regressions.mjs's fuller
// assert/skip/mcp harness.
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

const reg = await raw('/api/auth/register', { method: 'POST', body: { email: EMAIL, name: `typst-${uniq}`, password: PASSWORD } });
if (!reg.ok || !reg.cookie) {
  console.error(`setup: registration failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1 for a second/third account to register');
  process.exit(2);
}
const cookie = reg.cookie;
const api = async (path, opts) => raw(path, opts, cookie);
console.log(`setup: registered ${EMAIL}`);

// `format: 'typst'` is the whole of "create a Typst project" — api.js's
// FORMAT_SEEDS turns it into a root FILE NAME (main.typ) and nothing stores
// the format, so docFormat derives it back from that extension (docformat.js).
const typProj = await api('/api/projects', { method: 'POST', body: { name: `Typst Test ${uniq}`, format: 'typst' } });
const texProj = await api('/api/projects', { method: 'POST', body: { name: `TeX Test ${uniq}` } });
if (!typProj.ok || !texProj.ok) {
  console.error(`setup: project creation failed — typ:${typProj.status} tex:${texProj.status}`);
  process.exit(2);
}
const TYP_ID = typProj.json.id;
const TEX_ID = texProj.json.id;
if (typProj.json.root_file !== 'main.typ') {
  console.error(`setup: format:'typst' seeded root_file=${JSON.stringify(typProj.json.root_file)}, expected main.typ`);
  process.exit(2);
}
console.log(`setup: created Typst project ${TYP_ID} (root ${typProj.json.root_file}) and TeX project ${TEX_ID}`);

// A SECOND .typ file, so "the root is clickable in FILES" can be tested as a
// click that actually moves the editor rather than as the root's own
// auto-open. Not referenced by main.typ: typst compiles the root alone, and an
// unused sibling keeps the compile assertions about the format rather than
// about #include resolution.
const second = await api(`/api/projects/${TYP_ID}/file`, {
  method: 'PUT',
  body: { path: 'notes.typ', content: '// scratch — not included by main.typ\n= Notes\n\nA second .typ file.\n' },
});
if (!second.ok) {
  console.error(`setup: writing notes.typ failed (${second.status}): ${JSON.stringify(second.json)}`);
  process.exit(2);
}

const typCompile = await api(`/api/projects/${TYP_ID}/compile`, { method: 'POST', body: {} });
const texCompile = await api(`/api/projects/${TEX_ID}/compile`, { method: 'POST', body: {} });
if (!typCompile.json?.status?.startsWith('success')) {
  console.error(`setup: Typst project compile did not succeed — status=${typCompile.json?.status} log=${JSON.stringify(typCompile.json?.log?.entries?.slice(0, 3))}`);
  console.error('a `typst` binary must be resolvable by the SERVER — on its PATH, or named by TEXFLEET_TYPST_BIN');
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

// Every /synctex/* request the page makes, for the whole session. Counted by
// snapshotting the length around a gesture rather than by attaching and
// detaching listeners, so a request that arrives late — after the phase that
// provoked it — still lands somewhere it can be seen instead of vanishing.
const synctexReqs = [];
page.on('request', (req) => { if (req.url().includes('/synctex/')) synctexReqs.push(req.url()); });
// Sync-WebSocket opens, for the reconnect-loop check in phase 1.
const wsOpens = [];
page.on('websocket', (ws) => { if (ws.url().includes('/sync/')) wsOpens.push(ws.url()); });

await page.goto(TF_BASE + '/');
await page.fill('input[name=email]', EMAIL);
await page.fill('input[name=password]', PASSWORD);
await page.click('button.primary');
await page.waitForSelector('.cm-content', { timeout: 15000 });
console.log('logged in');

const srcMeta = page.locator('.zone.src .zone-meta');
const outputMeta = page.locator('.zone:has(.zone-name:text-is("OUTPUT")) .zone-meta');
const locateBtn = page.locator('button.zone-act', { hasText: 'locate in PDF' });

// Land on the LaTeX project first so the switch to Typst below is always a
// REAL project switch (a fresh mount of the editor and the PDF pane),
// whichever project the app happened to open on its own — memberProjects
// orders by last touch, which the setup's writes and compiles move around.
await page.selectOption('select[name=project]', TEX_ID);
await until(async () => (await srcMeta.textContent()) === 'main.tex');

// ================================================================ 1. it opens
await page.selectOption('select[name=project]', TYP_ID);
await page.waitForSelector('.editor-pane .cm-content', { timeout: 15000 });
record('Typst project: SOURCE zone opens the .typ root', await until(async () => (await srcMeta.textContent()) === 'main.typ'), await srcMeta.textContent());

// The rail marks a row `binary` when listFiles says the file is not text, and
// a binary row has no click handler at all. `.typ` is in store.js's TEXT_EXT,
// so the root must be an ordinary editable row — if it were not, the whole
// format would be unopenable in the browser however well it compiled.
const rootRow = page.locator('.file[title="main.typ"]');
record('FILES: the .typ root has a row', await rootRow.count() === 1);
const rootRowClass = await rootRow.getAttribute('class');
record('FILES: the .typ root is not rendered as an unopenable binary', !/\bbinary\b/.test(rootRowClass ?? ''), `class="${rootRowClass}"`);

// Click away and back: the root's own auto-open would prove nothing about the
// row being clickable.
await page.locator('.file[title="notes.typ"]').click();
record('FILES: clicking the sibling .typ opens it', await until(async () => (await srcMeta.textContent()) === 'notes.typ'), await srcMeta.textContent());
await rootRow.click();
record('FILES: clicking the .typ root opens it', await until(async () => (await srcMeta.textContent()) === 'main.typ'), await srcMeta.textContent());

// The CRDT actually synced. This is the load-bearing half of "the editor
// mounts": a non-TEXT root produced an EMPTY CodeMirror, because ydocs.js's
// getDoc throws 'not a text file', syncws.js answers the upgrade with a plain
// conn.close(), and y-websocket reconnects on every close code but 4404 —
// Editor.jsx only stops reconnecting on 4404 ('file deleted'), by design, so
// anything else spins forever. Content present means a doc was served.
const editorHasDemo = await until(async () => ((await page.locator('.editor-pane .cm-content').textContent()) ?? '').includes('Welcome to TexFleet'));
record('Typst project: the editor syncs the .typ root over the CRDT (non-empty doc)', editorHasDemo);

// ...and stays connected. A reconnect loop is invisible in the DOM but shows
// as a stream of new sockets, so count NEW ones across an idle window: the
// backoff in y-websocket's setupWS starts at 100ms, so a loop opens several
// within this span and a healthy provider opens none.
const wsBefore = wsOpens.length;
await page.waitForTimeout(3500);
const wsNew = wsOpens.slice(wsBefore);
record('Typst project: the sync WebSocket does not reconnect-loop (no new /sync/ sockets while idle)', wsNew.length === 0, `new sockets=${wsNew.length}`);

// ======================================================== 2. compile in the UI
// Requirement of its own, and setup for everything below: the PDF pane must be
// showing a page rendered from a compile the BROWSER ran, not only the one the
// REST setup ran. The <img> src is keyed on the compile id, so a changed src
// is the pane genuinely re-reading a new build.
const pdfImg = page.locator('.pdf-page img').first();
await pdfImg.waitFor({ timeout: 15000 });
const srcBeforeCompile = await pdfImg.getAttribute('src');
await page.click('header button.primary'); // Compile
const compiled = await until(async () => /^ok · /.test((await outputMeta.textContent()) ?? ''), { timeout: 60000 });
record('Typst project: compiling from the browser succeeds', compiled, `OUTPUT meta = ${JSON.stringify(await outputMeta.textContent())}`);
const srcAfterCompile = await until(async () => (await pdfImg.getAttribute('src')) !== srcBeforeCompile) && await pdfImg.getAttribute('src');
record('Typst project: the OUTPUT zone shows the PDF from that compile', !!srcAfterCompile, `src = ${srcAfterCompile || (await pdfImg.getAttribute('src'))}`);
// Waited for, not sampled: the src has just been swapped for the new compile
// id, so the browser is still fetching the freshly rasterized page. That the
// bytes arrive is the check — poppler rasterizing typst's output is the last
// link in the chain, and a 0-width image is what a missing or unreadable PDF
// looks like on screen.
record('Typst project: the rendered page actually loaded',
  await until(async () => pdfImg.evaluate((el) => el.complete && el.naturalWidth > 0)),
  `naturalWidth=${await pdfImg.evaluate((el) => el.naturalWidth)}`);

// ================================================ 3. locate in PDF is dead
const typDisabled = await locateBtn.getAttribute('disabled');
record('Typst project: `locate in PDF` is DISABLED', typDisabled !== null, `disabled attr = ${JSON.stringify(typDisabled)}`);
// The tooltip is the button's other half of the same claim: a disabled control
// that still promises SyncTeX is still lying to the reader.
const typTitle = await locateBtn.getAttribute('title');
record('Typst project: `locate in PDF` does not advertise SyncTeX in its tooltip', !/show the current line in the PDF/.test(typTitle ?? ''), JSON.stringify(typTitle));

// ================================ 4. NO /synctex traffic — the actual regression
// Three gestures, each of which fired a doomed request before the capability
// gate: a text selection (App.jsx's debounced onEditorSelect -> locateLine),
// Alt+L (which a disabled BUTTON does not stop — it reaches locateInPdf
// through the window keydown handler, so locateInPdf re-checks canLocate
// itself), and a click plus double-click on the page image (PdfView's
// onSingle/onDouble -> resolve).
const synctexBefore = synctexReqs.length;

await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+Home');
await page.keyboard.down('Shift');
await page.keyboard.press('End');
await page.keyboard.up('Shift');
await page.waitForTimeout(900); // longer than onEditorSelect's 300ms debounce

await page.keyboard.press('Alt+l');
await page.waitForTimeout(600);

const typBox = await pdfImg.boundingBox();
await pdfImg.click({ position: { x: typBox.width / 2, y: typBox.height * 0.3 } });
await page.waitForTimeout(700); // longer than PdfView's 250ms double-click hold
await pdfImg.dblclick({ position: { x: typBox.width / 2, y: typBox.height * 0.3 } });
await page.waitForTimeout(700);

const typSynctex = synctexReqs.slice(synctexBefore);
record('Typst project: selection + Alt+L + PDF click/double-click issue NO /synctex request', typSynctex.length === 0, `requests=${JSON.stringify(typSynctex)}`);

// ======================= 5. the PDF pane does not advertise click-to-source
// .pdf-page img carries `cursor: crosshair` in style.css — the page ADVERTISING
// that a click resolves to a point in the source. PdfView overrides it inline
// and drops the title when there is no source map, so both the pointer and the
// tooltip have to be checked: either one alone still promises the caret move.
const typCursor = await pdfImg.evaluate((el) => getComputedStyle(el).cursor);
record('Typst project: the PDF page does not show the crosshair cursor', typCursor === 'default', `cursor=${typCursor}`);
const typImgTitle = await pdfImg.getAttribute('title');
record('Typst project: the PDF page carries no click-to-source tooltip', typImgTitle === null, JSON.stringify(typImgTitle));

// ================================== 6. no generated-source toggle for Typst
// hasGeneratedSource is Markdown ALONE: pandoc writes a .tex the author did not
// write, and the SOURCE zone offers to show it. Typst compiles the file you are
// looking at — errors name main.typ at a real line — so there is no second
// side to toggle to, and GET /build/source answers 404 for the same reason.
record('Typst project: no `generated .tex` toggle in the SOURCE zone', await page.locator('button.zone-act', { hasText: 'generated .tex' }).count() === 0);
record('Typst project: the generated-source view is not rendered', await page.locator('.build-source').count() === 0);
const buildSourceReqs = [];
const bsHandler = (req) => { if (req.url().includes('/build/source')) buildSourceReqs.push(req.url()); };
page.on('request', bsHandler);
await page.waitForTimeout(500);
page.off('request', bsHandler);
record('Typst project: no /build/source request is issued', buildSourceReqs.length === 0, `requests=${buildSourceReqs.length}`);

// ============================================ 7. positive controls (LaTeX)
// Without this half every assertion above passes on a broken app: "no request
// was issued" is also what a dead editor, a missing PDF pane and a gesture that
// never registered look like. The SAME gestures on a .tex project in the SAME
// run must produce the requests, the enabled button and the crosshair.
await page.selectOption('select[name=project]', TEX_ID);
await page.waitForSelector('.editor-pane .cm-content', { timeout: 15000 });
await until(async () => (await srcMeta.textContent()) === 'main.tex');

const texDisabled = await locateBtn.getAttribute('disabled');
record('Positive control (.tex): `locate in PDF` is ENABLED', texDisabled === null, `disabled attr = ${JSON.stringify(texDisabled)}`);

const texPdfImg = page.locator('.pdf-page img').first();
await texPdfImg.waitFor({ timeout: 15000 });
await until(async () => texPdfImg.evaluate((el) => el.complete && el.naturalWidth > 0));
const texCursor = await texPdfImg.evaluate((el) => getComputedStyle(el).cursor);
record('Positive control (.tex): the PDF page DOES show the crosshair cursor', texCursor === 'crosshair', `cursor=${texCursor}`);
record('Positive control (.tex): the PDF page DOES carry the click-to-source tooltip', /click to put the caret/.test((await texPdfImg.getAttribute('title')) ?? ''), JSON.stringify(await texPdfImg.getAttribute('title')));

// The forward direction. onEditorSelect only fires when `compile` state is
// truthy, which is why the REST setup compiled this project before the browser
// opened rather than leaving the control resting on a fixture that happened to
// be pre-compiled.
const texViewBefore = synctexReqs.length;
await page.click('.editor-pane .cm-content');
await page.keyboard.press('Control+Home');
await page.keyboard.down('Shift');
await page.keyboard.press('End');
await page.keyboard.up('Shift');
await until(async () => synctexReqs.slice(texViewBefore).some((u) => u.includes('/synctex/view')), { timeout: 5000 });
record('Positive control (.tex): the SAME selection gesture DOES issue /synctex/view',
  synctexReqs.slice(texViewBefore).some((u) => u.includes('/synctex/view')),
  `requests=${JSON.stringify(synctexReqs.slice(texViewBefore))}`);

// The reverse direction — the mirror-image half of the bug, and the control
// for the crosshair/tooltip checks above.
const texEditBefore = synctexReqs.length;
const texBox = await texPdfImg.boundingBox();
await texPdfImg.click({ position: { x: texBox.width / 2, y: texBox.height * 0.3 } });
await until(async () => synctexReqs.slice(texEditBefore).some((u) => u.includes('/synctex/edit')), { timeout: 5000 });
record('Positive control (.tex): the SAME PDF page click DOES issue /synctex/edit',
  synctexReqs.slice(texEditBefore).some((u) => u.includes('/synctex/edit')),
  `requests=${JSON.stringify(synctexReqs.slice(texEditBefore))}`);

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log('\n============================================================');
console.log(`TYPST BROWSER CHECK: ${results.length - failed.length} passed, ${failed.length} failed`);
console.log('============================================================');
// scripts/e2e-matrix.sh greps each suite's output for DONE|FAIL|Error|error and
// prints the last five matches, so a suite that says neither shows as a bare
// `[exit 0]` with nothing behind it. The version suites all end on this line;
// matching them is what puts a visible confirmation in the matrix log.
if (!failed.length) console.log('E2E TYPST DONE');
process.exit(failed.length ? 1 : 0);
