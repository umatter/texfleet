// E2E: the PROJECTS panel and the FILES rail's upload — the only automated
// coverage either has in a browser.
//
// Both features' server halves are covered over REST by e2e-regressions.mjs
// (#PM1 renames and deletes, #PM2 the `encoding: 'base64'` write). What cannot
// be covered there is everything this suite exists for:
//
//   - the delete confirmation stays DISABLED until the typed name matches
//     exactly. That gate lives entirely in the browser; over REST a DELETE is
//     a DELETE, so a regression that dropped the comparison would ship green.
//   - deleting the project you are LOOKING AT switches you to another one
//     rather than rendering a workspace around a project that no longer
//     exists. That is a React state transition with no server involvement.
//   - a rename reaches the masthead <select>, not only the panel's own row —
//     the bug that lives here is mutating the project object in place, which
//     updates the list and leaves the header showing the old name.
//   - a folder upload keeps its shape. `webkitRelativePath` is set by the
//     browser and by nothing else, so the path a folder pick produces cannot
//     be constructed in a REST test.
//   - an overwrite is confirmed before it happens.
//   - the rail arms on a drag carrying files and disarms after the drop.
//   - the per-row file delete: that the control does not also open the file it
//     sits in, that cancelling writes nothing, that the root file's
//     confirmation warns about it, and that deleting the file you are LOOKING
//     AT moves you to another one instead of leaving the editor bound to a
//     path that is gone. All of that is React state with no server half.
//
// Self-provisioning and order-independent, like e2e-account.mjs and
// e2e-mdview.mjs: registers its own user and creates its own projects over
// REST, then does everything else through the UI. Needs the server started
// with TEXFLEET_OPEN_REGISTRATION=1 — scripts/e2e-matrix.sh already sets that.
// TF_URL overrides the base URL; PW_CHROMIUM the browser.
import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const EMAIL = `projects-${uniq}@example.com`;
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

const reg = await raw('/api/auth/register', {
  method: 'POST', body: { email: EMAIL, name: `projects-${uniq}`, password: PW },
});
if (!reg.ok) {
  console.error(`setup: registration failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1');
  process.exit(2);
}
// Three, so there is something to switch TO after a delete, and something to
// leave alone. The names deliberately avoid the words the row's own actions
// use ("open", "rename", "delete"): a row is matched by its text and its
// buttons by their accessible names, and a project called "Rename …" makes
// those two the same locator.
const NAMES = { keep: `Kappa ${uniq}`, target: `Sigma ${uniq}`, doomed: `Doomed ${uniq}` };
for (const n of [NAMES.keep, NAMES.target, NAMES.doomed]) {
  await raw('/api/projects', { method: 'POST', body: { name: n } }, reg.cookie);
}

// Files on disk for the pickers to select. A folder with two files in it, so
// "the folder keeps its shape" is distinguishable from "one file landed".
const dir = mkdtempSync(join(tmpdir(), 'tf-upload-'));
mkdirSync(join(dir, 'figures'));
writeFileSync(join(dir, 'notes.tex'), '\\section{Uploaded}\nFrom a picker.\n');
writeFileSync(join(dir, 'figures', 'data.csv'), 'x,y\n1,2\n');
writeFileSync(join(dir, 'figures', 'plot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium',
});
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const [ckName, ...ckRest] = reg.cookie.split('=');
  await ctx.addCookies([{ name: ckName, value: ckRest.join('='), url: TF_BASE }]);
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('header select[name=project]', { timeout: 15000 });

  const openPanel = async () => {
    await page.click('button[title^="All projects"]');
    await page.waitForSelector('.dlg-projects', { timeout: 10000 });
  };
  const rowOf = (name) => page.locator('.proj-row', { hasText: name });
  // Scoped to .proj-actions: the row's NAME is a button too (it is the switch),
  // so an accessible-name match alone is ambiguous for any project whose name
  // happens to contain an action word.
  const act = (name, what) => rowOf(name).locator('.proj-actions button', { hasText: what });
  // The header marks a project nobody has edited yet with a trailing ' ·'
  // (isUntouched: updated_at still NULL). A new project is untouched until its
  // first debounced flush, about half a second after creation, and the header
  // lists what the page loaded — so on a fast runner the page opens inside that
  // window and every name keeps the marker. Compare identity, not the marker.
  const headerName = async () => (await page.locator('header select[name=project] option:checked').textContent())?.trim().replace(/\s*·$/, '');

  // ------------------------------------------------------------- the panel
  await openPanel();
  const listed = await page.locator('.proj-row').count();
  record('the panel lists every project', listed === 3, `${listed} rows`);
  record('every row names its root file',
    (await page.locator('.proj-row .proj-root').allTextContents()).every((t) => t.trim() === 'main.tex'));
  // Which project the workspace opened is NOT assumed: memberProjects orders
  // by COALESCE(updated_at, created_at) DESC with the id as tiebreaker, and
  // three projects created inside one second are tied on a second-resolution
  // column — so "newest" is whichever nanoid sorts highest. Read it instead.
  const openedWith = await headerName();
  record('the open project is marked in the list',
    (await page.locator('.proj-row.on').innerText()).includes(openedWith), openedWith);

  // ------------------------------------------------------------- filtering
  await page.fill('#proj-filter', NAMES.keep);
  record('filtering narrows the list', (await page.locator('.proj-row').count()) === 1);
  await page.fill('#proj-filter', 'main.tex');
  record('...and matches the root file too', (await page.locator('.proj-row').count()) === 3);
  await page.fill('#proj-filter', '');

  // ---------------------------------------------------------------- rename
  const RENAMED = `Renamed ${uniq}`;
  await act(NAMES.target, 'rename').click();
  await page.fill('.proj-edit input', RENAMED);
  await page.click('.proj-edit button[type=submit]');
  await page.waitForSelector(`.proj-row:has-text("${RENAMED}")`, { timeout: 10000 });
  record('a rename shows in the panel', true);
  const persisted = (await raw('/api/projects', {}, reg.cookie)).json.find((p) => p.name === RENAMED);
  record('...and reached the server', !!persisted);

  // The masthead is the half an in-place mutation gets wrong: switch to the
  // renamed project and read the <select>, which re-renders only if the
  // project object's IDENTITY changed.
  await rowOf(RENAMED).locator('.proj-name').click();
  await page.waitForSelector('.dlg-projects', { state: 'detached' });
  record('...and the masthead shows the new name after switching to it',
    (await headerName()) === RENAMED, await headerName());

  // -------------------------------------------------- delete: the type gate
  await openPanel();
  await act(NAMES.doomed, 'delete').click();
  await page.waitForSelector('.proj-danger', { timeout: 10000 });
  const delBtn = page.locator('.proj-danger button[type=submit]');
  record('the delete button starts disabled', await delBtn.isDisabled());
  await page.fill('.proj-danger input', NAMES.doomed.slice(0, -1));
  record('...and stays disabled on a near miss', await delBtn.isDisabled());
  await page.fill('.proj-danger input', NAMES.doomed.toUpperCase());
  record('...and on a case difference', await delBtn.isDisabled());
  await page.fill('.proj-danger input', NAMES.doomed);
  record('...and enables only on an exact match', !(await delBtn.isDisabled()));

  // Escape backs out of the row without closing the panel — otherwise the way
  // out of a confirmation is also the way out of the list.
  await page.keyboard.press('Escape');
  record('Escape backs out of the confirmation', (await page.locator('.proj-danger').count()) === 0);
  record('...and leaves the panel open', (await page.locator('.dlg-projects').count()) === 1);

  // ---------------------------------------------- delete, and what follows
  await act(NAMES.doomed, 'delete').click();
  await page.fill('.proj-danger input', NAMES.doomed);
  await delBtn.click();
  await page.waitForFunction((n) => !document.body.innerText.includes(n), NAMES.doomed, { timeout: 10000 });
  record('the deleted project leaves the list',
    (await page.locator('.proj-row').count()) === 2);
  const gone = (await raw('/api/projects', {}, reg.cookie)).json.some((p) => p.name === NAMES.doomed);
  record('...and the server agrees it is gone', !gone);
  // It was not the open project (we switched to RENAMED above), so the
  // workspace must be untouched — this is the control for the next check.
  record('...and the project on screen is unchanged',
    (await headerName()) === RENAMED, await headerName());

  // Now delete the one that IS open.
  await act(RENAMED, 'delete').click();
  await page.fill('.proj-danger input', RENAMED);
  await page.locator('.proj-danger button[type=submit]').click();
  await page.waitForFunction((n) => !document.body.innerText.includes(n), RENAMED, { timeout: 10000 });
  await page.click('.dlg-foot .dlg-cancel');
  await page.waitForSelector('.dlg-projects', { state: 'detached' });
  record('deleting the OPEN project drops you into another one',
    (await headerName()) === NAMES.keep, await headerName());
  record('...and the workspace still renders', (await page.locator('aside.files').count()) === 1);

  // ------------------------------------------------------- upload: a picker
  const uploadBtn = '.aside-head button[aria-label="Upload files or a folder"]';
  await page.click(uploadBtn);
  await page.waitForSelector('.upload-menu');
  await page.locator('.upload-menu button', { hasText: 'files…' }).click();
  await page.locator('aside.files input[type=file][multiple]')
    .setInputFiles([join(dir, 'notes.tex'), join(dir, 'figures', 'plot.png')]);
  await page.waitForSelector('.dlg-title:has-text("Uploaded 2 files")', { timeout: 20000 });
  await page.locator('.dlg button', { hasText: 'Dismiss' }).click();
  await page.waitForSelector('.file:has-text("notes.tex")', { timeout: 10000 });
  record('a multi-file upload lands both files',
    (await page.locator('.file:has-text("plot.png")').count()) === 1);
  // A text file must have gone through the CRDT path, not the binary one:
  // .file.binary is the class the rail gives an unopenable file.
  const notesBinary = await page.locator('.file:has-text("notes.tex")').first().getAttribute('class');
  record('...with the .tex landing as an editable text file', !notesBinary.includes('binary'), notesBinary);
  const pngBinary = await page.locator('.file:has-text("plot.png")').first().getAttribute('class');
  record('...and the .png as a binary asset', pngBinary.includes('binary'), pngBinary);

  // -------------------------------------------------- upload: a folder pick
  await page.click(uploadBtn);
  await page.locator('.upload-menu button', { hasText: 'folder…' }).click();
  await page.locator('aside.files input[type=file][webkitdirectory]').setInputFiles(join(dir, 'figures'));
  await page.waitForSelector('.dlg-title:has-text("Uploaded 2 files")', { timeout: 20000 });
  // The report lists the paths it wrote — this is where the folder either kept
  // its shape or was flattened.
  const reported = await page.locator('.dlg-msg').innerText();
  record('a folder upload keeps its shape',
    reported.includes('figures/data.csv') && reported.includes('figures/plot.png'), reported.replace(/\n/g, ' | '));
  await page.locator('.dlg button', { hasText: 'Dismiss' }).click();
  await page.waitForSelector('.file.dir:has-text("figures")', { timeout: 10000 });
  record('...and the rail draws it as a directory', true);

  // ---------------------------------------------------- overwrite is asked
  await page.click(uploadBtn);
  await page.locator('.upload-menu button', { hasText: 'files…' }).click();
  await page.locator('aside.files input[type=file][multiple]').setInputFiles([join(dir, 'notes.tex')]);
  await page.waitForSelector('.dlg-title:has-text("Overwrite")', { timeout: 20000 });
  record('re-uploading an existing file asks first',
    (await page.locator('.dlg-msg').innerText()).includes('notes.tex'));
  await page.locator('.dlg button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.dlg-scrim', { state: 'detached', timeout: 10000 });
  record('...and cancelling writes nothing',
    (await page.locator('.dlg-title:has-text("Uploaded")').count()) === 0);

  // --------------------------------------------------------- drag and drop
  // A synthetic DataTransfer carries no webkitGetAsEntry, so this exercises
  // the dataTransfer.files fallback and — the part worth asserting — that the
  // rail arms on a drag carrying files and disarms after the drop.
  const dt = () => page.evaluateHandle(() => {
    const t = new DataTransfer();
    t.items.add(new File(['\\section{Dropped}\n'], 'dropped.tex', { type: 'text/plain' }));
    return t;
  });
  // WAITED for, not counted immediately: dispatchEvent returns as soon as the
  // handler has run, and the class arrives a React commit later — a straight
  // count passes on a fast machine and fails on a loaded CI runner, which is
  // exactly what it did.
  await page.locator('aside.files').dispatchEvent('dragover', { dataTransfer: await dt() });
  const armed = await page.waitForSelector('aside.files.dropping', { timeout: 5000 })
    .then(() => true).catch(() => false);
  record('the rail arms on a drag carrying files', armed);
  await page.locator('aside.files').dispatchEvent('drop', { dataTransfer: await dt() });
  await page.waitForSelector('.dlg-title:has-text("Uploaded 1 file")', { timeout: 20000 });
  await page.locator('.dlg button', { hasText: 'Dismiss' }).click();
  await page.waitForSelector('.file:has-text("dropped.tex")', { timeout: 10000 });
  record('a drop uploads what it carries', true);
  const disarmed = await page.waitForSelector('aside.files.dropping', { state: 'detached', timeout: 5000 })
    .then(() => true).catch(() => false);
  record('...and the rail disarms afterwards', disarmed);

  // ------------------------------------------------------- deleting a file
  // The server route has always existed and MCP has always exposed it; the
  // browser was the only one of the three surfaces that could not delete a
  // file. What cannot be covered over REST is all of this: that the control
  // does not also open the file it sits in, that cancelling writes nothing,
  // and that deleting the file you are LOOKING AT moves you to another one
  // instead of leaving the editor bound to a path that is gone.
  await page.waitForSelector('.file:has-text("notes.tex")', { timeout: 10000 });
  const notesRow = page.locator('.file', { hasText: 'notes.tex' }).first();
  record('a file row carries a delete control',
    (await notesRow.locator('.file-del').count()) === 1);

  // Open it first, so the delete below is a delete of the ACTIVE file.
  await notesRow.click();
  await page.waitForSelector('.file.active:has-text("notes.tex")', { timeout: 10000 });

  await notesRow.locator('.file-del').click();
  await page.waitForSelector('.dlg', { timeout: 8000 });
  const askMsg = await page.locator('.dlg-msg').innerText();
  record('deleting a file asks first, naming the file', askMsg.includes('notes.tex'), askMsg.replace(/\n/g, ' | '));
  record('...and says the delete stays revertible', /revertible|History/i.test(askMsg), askMsg.replace(/\n/g, ' | '));

  await page.locator('.dlg button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.dlg-scrim', { state: 'detached', timeout: 8000 });
  record('...and cancelling deletes nothing',
    (await page.locator('.file:has-text("notes.tex")').count()) === 1);

  await notesRow.locator('.file-del').click();
  await page.locator('.dlg button', { hasText: 'Delete file' }).click();
  await page.waitForSelector('.file:has-text("notes.tex")', { state: 'detached', timeout: 10000 });
  record('confirming removes the file from the rail', true);
  const stillActive = await page.locator('.file.active').innerText().catch(() => '');
  record('...and deleting the file you are LOOKING AT moves you to another one',
    stillActive !== '' && !stillActive.includes('notes.tex'), stillActive.replace(/\n/g, ' '));

  // The root file is deletable — replacing a root is legitimate — but the
  // next compile fails until a new one is picked, so the dialog has to say so.
  const rootRow = page.locator('.file', { hasText: 'main.tex' }).first();
  await rootRow.locator('.file-del').click();
  await page.waitForSelector('.dlg', { timeout: 8000 });
  const rootMsg = await page.locator('.dlg-msg').innerText();
  record('deleting the ROOT file warns that compiles will fail',
    /root/i.test(rootMsg), rootMsg.replace(/\n/g, ' | '));
  await page.locator('.dlg button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.dlg-scrim', { state: 'detached', timeout: 8000 });

  record('no uncaught page errors throughout', pageErrors.length === 0, pageErrors.join(' | '));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log('\n============================================================');
console.log(`PROJECTS PANEL + UPLOAD: ${results.length - failed} passed, ${failed} failed`);
console.log('============================================================');
console.log('E2E PROJECTS DONE');
process.exit(failed ? 1 : 0);
