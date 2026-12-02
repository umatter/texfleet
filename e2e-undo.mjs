// E2E: undo and redo in a SHARED document — the only automated coverage either has.
//
// This exists because the bug it pins was live for the whole life of the editor
// and nothing could have caught it. `Editor.jsx` installed CodeMirror's own
// `history()` alongside `yCollab`. CodeMirror's history is per-EDITOR: it undoes
// the last change this view saw, and in a shared document that includes every
// change yCollab applied from the Y.Text — a coauthor's edit, and the very first
// transaction that fills the empty CodeMirror doc from the synced text when you
// open a file. Measured before the fix: open a file, press Ctrl+Z once having
// typed nothing, and the editor emptied and flushed the deletion to disk
// (131 bytes -> 0). yCollab had already installed a Y.UndoManager and called
// addTrackedOrigin(syncConf) on it; undo simply never reached it.
//
// Every check here needs TWO browser clients on one document, which is why none
// of this can live in e2e-regressions.mjs — that suite is browser-free by
// construction. e2e-v03.mjs drives two clients but prints rather than asserts.
//
// Self-provisioning and order-independent, like e2e-projects.mjs and
// e2e-account.mjs: registers its own two users over REST, then works entirely in
// the browser. Needs TEXFLEET_OPEN_REGISTRATION=1 — scripts/e2e-matrix.sh sets it.
import { chromium } from 'playwright';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const PW = 'texfleet-dev-1';

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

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

const reg = async (who) => {
  const email = `${who}-${uniq}@example.com`;
  const r = await raw('/api/auth/register', { method: 'POST', body: { email, name: `${who}-${uniq}`, password: PW } });
  if (!r.ok) {
    console.error(`setup: registration failed (${r.status}): ${JSON.stringify(r.json)}`);
    console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1');
    process.exit(2);
  }
  return { email, cookie: r.cookie };
};

const alice = await reg('undo-a');
const bob = await reg('undo-b');

const SEED = '\\documentclass{article}\n\\begin{document}\nParagraph one, written days ago.\nParagraph two, also old.\n\\end{document}\n';
const proj = (await raw('/api/projects', { method: 'POST', body: { name: `undo ${uniq}` } }, alice.cookie)).json;
await raw(`/api/projects/${proj.id}/share`, { method: 'POST', body: { email: bob.email } }, alice.cookie);
await raw(`/api/projects/${proj.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: SEED } }, alice.cookie);

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium',
});
try {
  const open = async (cookie) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const [n, ...v] = cookie.split('=');
    await ctx.addCookies([{ name: n, value: v.join('='), url: TF_BASE }]);
    const page = await ctx.newPage();
    await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.cm-content', { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('.cm-content')?.innerText.includes('Paragraph one'), null, { timeout: 20000 });
    return page;
  };
  const textOf = (page) => page.locator('.cm-content').innerText();
  const typeAtEnd = async (page, s) => {
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(s);
    // past Y.UndoManager's 500 ms capture window, so the next edit is a
    // separate undo step rather than being merged into this one
    await page.waitForTimeout(800);
  };

  const a = await open(alice.cookie);

  // ---------------------------------------------- the bug, in its purest form
  await a.locator('.cm-content').click();
  await a.keyboard.press('Control+z');
  await a.waitForTimeout(700);
  const afterBlindUndo = await textOf(a);
  record('Ctrl+Z on a file you have not typed in leaves the document intact',
    afterBlindUndo.includes('Paragraph one') && afterBlindUndo.includes('Paragraph two'),
    JSON.stringify(afterBlindUndo.slice(0, 60)));
  await a.waitForTimeout(1200);
  const onDisk = (await raw(`/api/projects/${proj.id}/file?path=main.tex`, {}, alice.cookie)).json;
  record('...and nothing was flushed to disk', onDisk.content === SEED, `${onDisk.content?.length} bytes of ${SEED.length}`);

  // ------------------------------------------------------------- two clients
  const b = await open(bob.cookie);
  await typeAtEnd(b, ' BOB-EDIT');
  await a.waitForFunction(() => document.querySelector('.cm-content')?.innerText.includes('BOB-EDIT'), null, { timeout: 15000 })
    .then(() => record('a coauthor\'s edit arrives live in the other editor', true))
    .catch(() => record('a coauthor\'s edit arrives live in the other editor', false));

  // Alice undoes with Bob's edit as the document's most recent change. Under
  // CodeMirror's history that is what she would have undone.
  await typeAtEnd(a, ' ALICE-EDIT');
  await a.keyboard.press('Control+z');
  await a.waitForTimeout(900);
  const afterUndo = await textOf(a);
  record('undo removes your OWN last edit', !afterUndo.includes('ALICE-EDIT'), JSON.stringify(afterUndo.slice(-70)));
  record('...and leaves the coauthor\'s edit alone', afterUndo.includes('BOB-EDIT'), JSON.stringify(afterUndo.slice(-70)));

  // The undo must reach Bob's screen too — it is a document change like any other.
  await b.waitForFunction(() => !document.querySelector('.cm-content')?.innerText.includes('ALICE-EDIT'), null, { timeout: 15000 })
    .then(() => record('...and the undo propagates to the coauthor', true))
    .catch(() => record('...and the undo propagates to the coauthor', false));

  // ------------------------------------------------------------------- redo
  // Capital Z, deliberately. Playwright's `press('Control+Shift+z')` delivers
  // `key: 'z'` — lowercase — which no real keyboard produces with Shift held,
  // and CodeMirror strips Shift for a single-character key on its first lookup,
  // so the lowercase form resolves to the plain Mod-z binding and UNDOES
  // instead. Measured while writing this: two undo steps, one
  // `Control+Shift+z`, and the second step was undone. `Control+Shift+Z` is
  // what a person's keyboard sends and it redoes correctly. The distinction is
  // the test's to get right, not the editor's.
  await a.locator('.cm-content').click();
  await a.keyboard.press('Control+Shift+Z');
  await a.waitForTimeout(800);
  record('Ctrl+Shift+Z redoes it', (await textOf(a)).includes('ALICE-EDIT'), JSON.stringify((await textOf(a)).slice(-70)));

  await a.keyboard.press('Control+z');
  await a.waitForTimeout(700);
  await a.keyboard.press('Control+y');
  await a.waitForTimeout(800);
  record('Ctrl+Y redoes it too', (await textOf(a)).includes('ALICE-EDIT'), JSON.stringify((await textOf(a)).slice(-70)));

  // ------------------------------------------------- and it all reaches disk
  await a.waitForTimeout(1400);
  const finalDisk = (await raw(`/api/projects/${proj.id}/file?path=main.tex`, {}, alice.cookie)).json.content;
  record('the file on disk holds both authors\' text',
    finalDisk.includes('BOB-EDIT') && finalDisk.includes('ALICE-EDIT'), JSON.stringify(finalDisk.slice(-80)));

  // -------------------------------------------- undo cannot cross a reopen
  // A fresh view must not be able to undo history it never made; this is the
  // same class as the blind-undo check above, after real editing has happened.
  const c = await open(alice.cookie);
  await c.locator('.cm-content').click();
  for (let i = 0; i < 3; i++) { await c.keyboard.press('Control+z'); await c.waitForTimeout(300); }
  const reopened = await textOf(c);
  record('a freshly opened editor cannot undo away the document',
    reopened.includes('Paragraph one') && reopened.includes('BOB-EDIT'), JSON.stringify(reopened.slice(0, 60)));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log('\n============================================================');
console.log(`UNDO IN A SHARED DOCUMENT: ${results.length - failed} passed, ${failed} failed`);
console.log('============================================================');
console.log('E2E UNDO DONE');
process.exit(failed ? 1 : 0);
