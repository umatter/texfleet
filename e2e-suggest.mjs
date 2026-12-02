// E2E: human-authored suggestions, rendered inline as tracked changes, and
// accepted or rejected one hunk at a time.
//
// The server halves are covered over REST by e2e-regressions.mjs, in the #TC
// groups: #TC1/#TC1b incremental resolution (driven as a module), #TC2 the
// attribution of an accepted hunk, #TC3 human authorship and the `user:<id>`
// key, #TC4/#TC6 where a hunk sits in the live text, #TC5/#TC5b a hunk against
// a deleted path, #TC7 the resolve-hunks ROUTE — its snapshot discipline and
// its quota — and #TC8 the suggestion quota. What cannot be covered there is
// everything this suite exists for:
//
//   - a change-set is DECORATION, never document text. The struck-through old
//     text is a CodeMirror mark over bytes that are really there; the proposed
//     new text is a WIDGET, because it is not in the document at all. Neither
//     exists over REST, and the whole design rests on the second one staying
//     out of the Y.Doc — so this suite also asserts, from the server side,
//     that suggesting changed no file.
//   - one accent, not a per-author palette: the underline colour is read out
//     of getComputedStyle, which only a browser can answer.
//   - clicking a tracked change opens a card naming the author and the age of
//     their change-set. A month-old suggestion diffs against text that has
//     moved, and the reader has to see that before accepting it.
//   - accept moves the text into the document — through the resolve route, the
//     CRDT and back into the open editor, live. Three surfaces, one gesture.
//   - two people suggesting on one file at once. Expected, not exceptional:
//     both change-sets must render, each hunk carrying its own author.
//   - suggest mode itself: the EDIT / SUGGEST switch, typing into a fork of
//     the document that is never bound to the provider, and the draft landing
//     as a change-set on leaving the mode. None of that is reachable over
//     REST, and the thing it must never do — reach a coauthor — can only be
//     asked of a second browser context, which this suite opens.
//   - the failure path: a save that cannot reach the server must hold the
//     draft and retry it, with the mode already left and the fork destroyed.
//
// Self-provisioning and order-independent, like e2e-projects.mjs and
// e2e-account.mjs: registers its own two users, creates its own project over
// REST, then does everything else through the UI. Needs the server started
// with TEXFLEET_OPEN_REGISTRATION=1 — scripts/e2e-matrix.sh already sets that.
// TF_URL overrides the base URL; PW_CHROMIUM the browser.
import { chromium } from 'playwright';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
// Both names start with `suggest-` so one assertion can say "a name from this
// suite appears on the card"; the `-b` suffix is what tells the two apart.
const A = { email: `suggest-${uniq}@example.com`, name: `suggest-${uniq}` };
const B = { email: `suggest-${uniq}-b@example.com`, name: `suggest-${uniq}-b` };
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

async function register(who) {
  const r = await raw('/api/auth/register', {
    method: 'POST', body: { email: who.email, name: who.name, password: PW },
  });
  if (!r.ok) {
    console.error(`setup: registration failed (${r.status}): ${JSON.stringify(r.json)}`);
    console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1');
    process.exit(2);
  }
  return r.cookie;
}

const ckA = await register(A);
const ckB = await register(B);

const proj = (await raw('/api/projects', { method: 'POST', body: { name: `Suggest ${uniq}` } }, ckA)).json;
if (!proj?.id) { console.error('setup: could not create the project'); process.exit(2); }
const share = await raw(`/api/projects/${proj.id}/share`, { method: 'POST', body: { email: B.email } }, ckA);
if (!share.ok) { console.error(`setup: share failed: ${JSON.stringify(share.json)}`); process.exit(2); }

// Three one-word lines, so a hunk's changed extent is exactly one line and the
// struck-through span can be compared against the word itself. 'beta' occurs
// nowhere else in the document (\begin is 'begin'), so the replaces below are
// unambiguous.
const DOC = '\\documentclass{article}\n\\begin{document}\nalpha\nbeta\ngamma\n\\end{document}\n';
const put = (content, cookie = ckA) =>
  raw(`/api/projects/${proj.id}/file`, { method: 'PUT', body: { path: 'main.tex', content } }, cookie);
const fileNow = async (id = proj.id) => (await raw(`/api/projects/${id}/file?path=main.tex`, {}, ckA)).json?.content ?? '';
const suggestAs = (cookie, content) =>
  raw(`/api/projects/${proj.id}/suggestion`, { method: 'PUT', body: { path: 'main.tex', content } }, cookie);

await put(DOC);
// B's change-set, authored before the browser ever opens: the renderer's job
// is to show every OPEN change-set on the file, not only the reader's own.
const bSuggest = await suggestAs(ckB, DOC.replace('beta', 'BETA'));
if (!bSuggest.ok) { console.error(`setup: suggestion failed: ${JSON.stringify(bSuggest.json)}`); process.exit(2); }

record('a suggestion writes no file — the document still says "beta"',
  (await fileNow()).includes('\nbeta\n'));

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium',
});
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const [ckName, ...ckRest] = ckA.split('=');
  await ctx.addCookies([{ name: ckName, value: ckRest.join('='), url: TF_BASE }]);
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // The suite's user owns exactly one project, so the workspace opens it and
  // its root file with no navigation.
  const openEditor = async () => {
    await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('header select[name=project]', { timeout: 15000 });
    await page.waitForSelector('.cm-line:has-text("gamma")', { timeout: 15000 });
  };
  // Distinct hunks, not DOM nodes: a mark that spans a line boundary is drawn
  // as one span per line, so counting elements would over-count one change.
  const hunksOf = (sel) => page.locator(sel).evaluateAll(
    (els) => [...new Set(els.map((e) => e.dataset.hunk))]);
  // Poll for a settled value and RETURN it, rather than waitForFunction, whose
  // timeout throws into the outer catch and is then recorded under a different
  // check's name — the shape docs/internals/testing.md records as the bug that
  // had e2e-assistant silently reporting three checks as false. Every caller
  // records the real comparison on what comes back.
  const settle = async (get, ok, timeout = 15000) => {
    const until = Date.now() + timeout;
    let v = await get();
    while (!ok(v) && Date.now() < until) {
      await page.waitForTimeout(150);
      v = await get();
    }
    return v;
  };

  // The EDIT/SUGGEST pick-one in the SOURCE zone header. Suggest mode is a
  // MODE, so every authoring gesture below is: switch to SUGGEST, type into
  // CodeMirror, switch back to EDIT — which flushes the draft to the
  // change-set. There is no dialog any more.
  const mode = (which) => page.click(
    `.segmented[aria-label="Editing mode"] button:has-text("${which}")`);

  await openEditor();

  // ------------------------------------------------- inline rendering
  // SETTLE, do not read once. A tracked change needs two things that land
  // independently: the Yjs sync filling the document, and loadTracked's three
  // round trips returning the open change-sets. openEditor waits for the text
  // only, so reading the decorations immediately is a race — it passed on a
  // developer machine and failed on CI, which is the wrong way round to find
  // out. Every other decoration check in this suite already settles.
  const ins = await settle(() => hunksOf('.cm-tc-ins'), (v) => v.length >= 1);
  record('an insertion renders as a tracked change', ins.length >= 1, ins.join(','));
  const del = await settle(() => hunksOf('.cm-tc-del'), (v) => v.length >= 1);
  record('...and the removed text renders as a struck-through mark', del.length >= 1, del.join(','));
  record('...over the line the change-set actually replaces',
    (await page.locator('.cm-tc-del').first().innerText()).includes('beta'));
  record('...showing the text it proposes instead',
    (await page.locator('.cm-tc-ins').first().innerText()).includes('BETA'));
  const decoration = await page.locator('.cm-tc-ins').first()
    .evaluate((el) => getComputedStyle(el).textDecorationLine);
  record('...in the accent, not a per-author colour', decoration === 'underline', decoration);
  const accent = await page.locator('.cm-tc-ins').first().evaluate((el) => {
    const c = getComputedStyle(el);
    return { deco: c.textDecorationColor, red: getComputedStyle(document.documentElement).getPropertyValue('--red').trim() };
  });
  record('...and that accent is the theme token, not a literal',
    accent.deco.replace(/\s/g, '').toLowerCase() === hexToRgb(accent.red),
    `${accent.deco} vs ${accent.red}`);

  // ------------------------------------------------- the card
  await page.locator('.cm-tc-ins').first().click();
  await page.waitForSelector('.tc-card', { timeout: 8000 });
  const card1 = await page.locator('.tc-card').innerText();
  record('clicking one opens a card naming the author', card1.includes('suggest-'), card1.replace(/\n/g, ' | '));
  record('...and the card says whose it is and how old it is',
    /suggest-.*·/.test(card1), card1.replace(/\n/g, ' | '));
  record('...naming the OTHER person, not the reader', card1.includes(B.name), card1.replace(/\n/g, ' | '));

  // ------------------------------------------------- accept
  await page.locator('.tc-card button', { hasText: 'Accept' }).click();
  // The `detached` wait is LOAD-BEARING, not a convenience, and it has to come
  // BEFORE the assertion below rather than after it. The widget renders the
  // proposed text ('BETA') into `.cm-content` while the change is still only a
  // suggestion, so every one of the three checks in this block is satisfiable
  // by an accept that did nothing at all — the original of the third one was
  // exactly that, and passed. Waiting for the tracked-change decoration to go
  // away first is what makes them assertions about the DOCUMENT instead of
  // about the decoration. Do not reorder these four lines.
  await page.waitForSelector('.cm-tc-ins', { state: 'detached', timeout: 15000 });
  record('accepting moves the text into the document', (await fileNow()).includes('\nBETA\n'));
  record('...and the tracked change is gone', (await hunksOf('.cm-tc-ins')).length === 0);
  record('...and the editor shows the accepted text',
    (await page.locator('.cm-content').innerText()).includes('BETA'));
  const closed = (await raw(`/api/projects/${proj.id}/proposals?status=open`, {}, ckA)).json ?? [];
  record('...and the change-set closed, having nothing left in it', closed.length === 0, JSON.stringify(closed));

  // ------------------------------------------------- authoring, from the UI
  // Double-click selects the word under the pointer; the line holds nothing
  // else, so the selection is exactly `gamma`.
  await mode('Suggest');
  // Double-click selects the word under the pointer; the line holds nothing
  // else, so the selection is exactly `gamma` and typing replaces it. This is
  // the whole authoring gesture now: ordinary typing, in a mode.
  await page.locator('.cm-line', { hasText: 'gamma' }).first().dblclick();
  await page.keyboard.type('GAMMA');
  await mode('Edit');
  await page.waitForSelector('.cm-tc-ins', { timeout: 15000 });
  record('typing in suggest mode opens a change-set of your own',
    (await hunksOf('.cm-tc-ins')).length === 1);
  record('...and still writes no file', (await fileNow()).includes('\ngamma\n'));
  const mine = (await raw(`/api/projects/${proj.id}/proposals?status=open`, {}, ckA)).json ?? [];
  record('...recorded on the server as this person\'s change-set',
    mine.length === 1 && mine[0].author.includes(A.name), JSON.stringify(mine.map((p) => p.author)));

  // ------------------------------------------------- two authors at once
  // Two people suggesting on one file is expected, not exceptional. B's slot
  // is free again — their first change-set closed when it was accepted.
  const now = await fileNow();
  const second = await suggestAs(ckB, now.replace('alpha', 'ALPHA'));
  record('a second person can open a change-set on the same file', second.ok,
    JSON.stringify(second.json));
  await openEditor();
  await page.waitForSelector('.cm-tc-ins', { timeout: 15000 });
  const both = await hunksOf('.cm-tc-ins');
  record('a second author\'s change-set renders alongside the first',
    both.length === 2, both.join(','));
  const struck = (await page.locator('.cm-tc-del').allInnerTexts()).join(' ');
  record('...each over its own line', struck.includes('alpha') && struck.includes('gamma'), struck);

  // Each card carries ITS OWN author — the identity lives in the card, which is
  // the whole reason there is no per-author colour.
  // The card is a fixed overlay anchored to the click, so it can sit over the
  // next line's change — close it before reaching for another, exactly as a
  // person would.
  const closeCard = async () => {
    if (await page.locator('.tc-card').count()) {
      await page.locator('.tc-card button', { hasText: 'Close' }).click();
      await page.waitForSelector('.tc-card', { state: 'detached', timeout: 8000 });
    }
  };
  const authorOf = async (hunkId) => {
    await closeCard();
    await page.locator(`.cm-tc-ins[data-hunk="${cssEscape(hunkId)}"]`).first().click();
    await page.waitForSelector('.tc-card', { timeout: 8000 });
    return page.locator('.tc-card').innerText();
  };
  const cards = [await authorOf(both[0]), await authorOf(both[1])];
  record('...and each card names the person who wrote that hunk',
    cards.some((c) => c.includes(A.name) && !c.includes(B.name))
    && cards.some((c) => c.includes(B.name)),
    cards.map((c) => c.split('\n')[0]).join(' / '));

  // ------------------------------------------------- reject
  // `authorOf(both[1])` left THAT hunk's card open, so it is the one rejected.
  const before = await fileNow();
  await page.locator('.tc-card button', { hasText: 'Reject' }).click();
  const left = await settle(() => hunksOf('.cm-tc-ins'), (v) => v.length === 1);
  record('rejecting drops that hunk and leaves the other one',
    left.length === 1 && left[0] === both[0], `left: ${left.join(',')} · rejected: ${both[1]}`);
  record('...and changes no text', (await fileNow()) === before);

  // ------------------------------------------------- one hunk, two edits
  // structuredPatch merges two changes closer together than its context window
  // into ONE hunk, and locateHunks' contract is one span per hunk id — so the
  // unchanged line BETWEEN the two edits is swept into the struck-through span
  // along with them. That decides what a reader sees marked for deletion, so it
  // is asserted here rather than left to be discovered. A second project, so
  // the change-sets still open on the first one cannot be mistaken for it.
  const DOC2 = '\\documentclass{article}\n\\begin{document}\none\ntwo\nthree\n\\end{document}\n';
  const proj2 = (await raw('/api/projects', { method: 'POST', body: { name: `Suggest2 ${uniq}` } }, ckA)).json;
  await raw(`/api/projects/${proj2.id}/file`,
    { method: 'PUT', body: { path: 'main.tex', content: DOC2 } }, ckA);
  await raw(`/api/projects/${proj2.id}/suggestion`, {
    method: 'PUT',
    body: { path: 'main.tex', content: DOC2.replace('one', 'ONE').replace('three', 'THREE') },
  }, ckA);
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('header select[name=project]', { timeout: 15000 });
  await page.selectOption('header select[name=project]', proj2.id);
  await page.waitForSelector('.cm-line:has-text("two")', { timeout: 15000 });
  await page.waitForSelector('.cm-tc-ins', { timeout: 15000 });
  const merged = await hunksOf('.cm-tc-ins');
  record('two edits sharing one context window are ONE tracked change',
    merged.length === 1, merged.join(','));
  const spans = (await page.locator('.cm-tc-del').allInnerTexts()).join('\n');
  record('...and the unchanged line between them is swept into the same span',
    spans.includes('one') && spans.includes('two') && spans.includes('three'),
    spans.replace(/\n/g, ' | '));

  // ------------------------------------- a file with NO trailing newline
  // The case every fixture above misses, and CodeMirror never appends a final
  // newline, so it is ordinary input rather than a corner. structuredPatch
  // marks such a hunk with a '\ No newline at end of file' pseudo-line, and
  // locateHunks' offset table then reports `to` one past the end of the
  // document. Two failures stacked: read as a changed line, the marker made a
  // one-word edit to line 1 claim the WHOLE file; read as out of range, the
  // one-past-the-end span made the hunk render as NOTHING at all — no
  // decoration, no warning, visible only in the proposals panel.
  //
  // Two change-sets, one from each person, so the two are separable: A edits
  // only the FIRST line (the marker sits at the end of that same hunk) and B
  // only the LAST (whose span is the one that overruns). #TC6 in
  // e2e-regressions.mjs pins the same two cases on locateHunks directly.
  const DOC3 = 'alpha\nbeta\ngamma';           // deliberately no final newline
  const proj3 = (await raw('/api/projects', { method: 'POST', body: { name: `Suggest3 ${uniq}` } }, ckA)).json;
  await raw(`/api/projects/${proj3.id}/share`, { method: 'POST', body: { email: B.email } }, ckA);
  await raw(`/api/projects/${proj3.id}/file`,
    { method: 'PUT', body: { path: 'main.tex', content: DOC3 } }, ckA);
  await raw(`/api/projects/${proj3.id}/suggestion`,
    { method: 'PUT', body: { path: 'main.tex', content: 'ALPHA\nbeta\ngamma' } }, ckA);
  await raw(`/api/projects/${proj3.id}/suggestion`,
    { method: 'PUT', body: { path: 'main.tex', content: 'alpha\nbeta\nGAMMA' } }, ckB);
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('header select[name=project]', { timeout: 15000 });
  await page.selectOption('header select[name=project]', proj3.id);
  await page.waitForSelector('.cm-line:has-text("beta")', { timeout: 15000 });
  const tail = await settle(() => hunksOf('.cm-tc-ins'), (v) => v.length === 2);
  record('a change in a file with no trailing newline still renders',
    tail.length === 2, tail.join(','));
  // Exactly two struck spans, `alpha` and `gamma`. Both failures show here and
  // show differently: reading the marker as a change puts `beta` in the first
  // span, and refusing the one-past-the-end span drops one of them entirely.
  const tailStruck = (await page.locator('.cm-tc-del').allInnerTexts()).map((t) => t.trim()).sort();
  record('...struck over exactly the two changed lines, not the whole file',
    tailStruck.join('|') === 'alpha|gamma', JSON.stringify(tailStruck));
  const tailIns = (await page.locator('.cm-tc-ins').allInnerTexts()).map((t) => t.trim()).sort();
  record('...and proposing exactly ALPHA and GAMMA in their place',
    tailIns.join('|') === 'ALPHA|GAMMA', JSON.stringify(tailIns));
  record('...with the file itself still untouched', (await fileNow(proj3.id)) === DOC3);

  // ------------------------------- the fork: a draft reaches nobody
  //
  // The whole design in one block, and the only place it can be asserted: a
  // suggestion is DECORATION plus a database row, and the text a person types
  // in suggest mode never enters the shared Y.Doc at all. Two browser contexts
  // on one document, the way e2e-undo.mjs does it for collaborative undo,
  // because "did this reach a coauthor" cannot be asked of one.
  const ctxB = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const [bName, ...bRest] = ckB.split('=');
  await ctxB.addCookies([{ name: bName, value: bRest.join('='), url: TF_BASE }]);
  const pageB = await ctxB.newPage();
  // Bound here, not left to `page`'s listener: an exception inside B's own
  // remote-selection or sync plugin would otherwise be invisible, and every
  // pageB fact this block asserts is an ABSENCE that a dead page satisfies.
  pageB.on('pageerror', (e) => pageErrors.push('B: ' + e.message));
  await pageB.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await pageB.waitForSelector('header select[name=project]', { timeout: 15000 });
  await pageB.selectOption('header select[name=project]', proj3.id);
  await pageB.waitForSelector('.cm-line:has-text("beta")', { timeout: 15000 });

  // ---- the switch keeps your place in the file
  //
  // Switching mode REBUILDS the CodeMirror view — a reconfigure silently
  // leaves the binding on the shared document, which is the failure this whole
  // feature exists to prevent — and a fresh view starts at offset 0 unless the
  // caret is carried across. Dropping someone at the top of the file on a
  // gesture they make in the middle of a sentence is a small thing that
  // happens every single time.
  // Compared by line POSITION, not by the line's rendered text. The two modes
  // deliberately render the same line differently — suggest mode hides every
  // tracked-change decoration, so a line reading `gammaGAMMA` in EDIT reads
  // `gamma` in SUGGEST — and comparing the text asserts that suppression
  // rather than the caret. This was the check's first version and it failed
  // against correct code.
  const activeLineNo = () => page.evaluate(() => {
    const lines = [...document.querySelectorAll('.cm-line')];
    const i = lines.findIndex((el) => el.classList.contains('cm-activeLine'));
    return i;
  });
  await page.locator('.cm-line', { hasText: 'gamma' }).first().click();
  const caretLine = await activeLineNo();
  await mode('Suggest');
  const caretAfterEnter = await settle(activeLineNo, (v) => v >= 0);
  record('entering suggest mode keeps the caret on the same line',
    caretLine > 0 && caretAfterEnter === caretLine, `line ${caretLine} -> ${caretAfterEnter}`);
  await mode('Edit');
  const caretAfterLeave = await settle(activeLineNo, (v) => v >= 0);
  record('...and leaving it does too', caretAfterLeave === caretLine,
    `line ${caretLine} -> ${caretAfterLeave}`);

  // A is already on proj3 from the block above. Type into the middle line, so
  // the string is unambiguous and cannot be confused with the ALPHA/GAMMA
  // change-sets already open on this file.
  await mode('Suggest');
  await page.locator('.cm-line', { hasText: 'beta' }).first().click();
  await page.keyboard.type('DRAFTONLY');
  // INSIDE the unsent run, not beside it. Relative positions are taken with
  // assoc 0, so they name the item to the RIGHT: a caret sitting just after
  // the insertion names the next SHARED character and resolves fine on the
  // peer. Only a caret with fork-only text to its right fails to resolve, so
  // the arrow keys here are the whole point of the check below, not padding.
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(1500);            // well past the 800 ms debounce

  // ---- your own unsent text is MARKED while you draft
  //
  // Before this, typing in SUGGEST looked exactly like typing in EDIT: the
  // only thing on screen saying your keystrokes were going nowhere was the
  // mode switch in the header. The mark is a red underline, the same one a
  // change-set's proposed text carries, because it means the same thing.
  const draftMarked = await settle(
    () => page.locator('.cm-draft-ins').allInnerTexts().then((t) => t.join('')),
    (v) => v.includes('DRAFTONLY'));
  record('your own unsent text is underlined while you draft',
    draftMarked.includes('DRAFTONLY'), JSON.stringify(draftMarked));
  // ...and only what is YOURS. `ALPHA` is marked too and should be: it is this
  // reader's own change-set, restored into the fork by seedEdits on entering
  // the mode, so it is unsent text of theirs exactly like the DRAFTONLY they
  // just typed. What must NOT be marked is the shared text it sits in, and —
  // the one that would be a real bug — the OTHER person's change-set, which
  // belongs in their draft and not in this one.
  record('...along with this reader\'s own restored draft',
    draftMarked.includes('ALPHA'), JSON.stringify(draftMarked));
  record('...but not the shared text, and not the OTHER person\'s suggestion',
    !draftMarked.includes('beta') && !draftMarked.includes('GAMMA'),
    JSON.stringify(draftMarked));
  const draftDeco = await page.locator('.cm-draft-ins').first()
    .evaluate((el) => {
      const c = getComputedStyle(el);
      return { line: c.textDecorationLine, col: c.textDecorationColor,
               red: getComputedStyle(document.documentElement).getPropertyValue('--red').trim() };
    });
  record('...in the accent, not a literal colour',
    draftDeco.line === 'underline'
    && draftDeco.col.replace(/\s/g, '').toLowerCase() === hexToRgb(draftDeco.red),
    `${draftDeco.line} ${draftDeco.col} vs ${draftDeco.red}`);

  // ...and text you REMOVE from your draft is drawn back in, struck through.
  // Without it a deletion in suggest mode simply vanished: the line was gone
  // from your view with nothing saying you had proposed removing it.
  await page.locator('.cm-line', { hasText: 'gamma' }).first().dblclick();
  await page.keyboard.press('Delete');
  const removed = await settle(
    () => page.locator('.cm-draft-del').allInnerTexts().then((t) => t.join('')),
    (v) => v.includes('gamma'));
  record('text you remove while drafting is shown struck through',
    removed.includes('gamma'), JSON.stringify(removed));
  const delDeco = await page.locator('.cm-draft-del').first().evaluate((el) => {
    const c = getComputedStyle(el);
    return { line: c.textDecorationLine,
             col: c.textDecorationColor,
             red: getComputedStyle(document.documentElement).getPropertyValue('--red').trim() };
  });
  record('...struck through in the accent, not a literal colour',
    delDeco.line === 'line-through'
    && delDeco.col.replace(/\s/g, '').toLowerCase() === hexToRgb(delDeco.red),
    `${delDeco.line} ${delDeco.col} vs ${delDeco.red}`);
  // It is a WIDGET, not document text: the file must not contain it, and the
  // deletion must not have reached the shared document either.
  record('...without the removal reaching the file',
    (await fileNow(proj3.id)) === DOC3);
  // put it back, so the checks below run against the text they expect
  await page.keyboard.press('Control+z');
  await settle(() => page.locator('.cm-draft-del').count(), (v) => v === 0);

  const bSees = await pageB.locator('.cm-content').innerText();
  record('a suggestion never reaches a coauthor\'s editor', !bSees.includes('DRAFTONLY'), bSees.replace(/\n/g, ' | '));
  // Not merely "the other tab looks the same": a broadcast that had not yet
  // rendered would still be in the server's copy of the file.
  // One fact, one record, one round trip: equality with DOC3 cannot hold while
  // the content contains DRAFTONLY, so asserting both was asserting the
  // stronger one twice.
  record('...and never reaches the file, which is byte-identical to what it was',
    (await fileNow(proj3.id)) === DOC3);

  // The KNOWN GAP, asserted as a gap rather than left to be rediscovered. A
  // relative position inside your own unsent text names the FORK's clientID,
  // which no peer has ever seen, so createAbsolutePositionFromRelativePosition
  // returns null on the peer and it draws no caret at all — not a stale one,
  // none. The caret is sitting inside DRAFTONLY right now, having just typed
  // it. If this check ever starts FAILING, someone has closed the gap: delete
  // it, and the ruling in the design document with it.
  const carets = await pageB.locator('.cm-ySelectionCaret').count();
  record('a caret inside unsent text is a known gap, not a regression', carets === 0, `carets: ${carets}`);

  // ------------------------------- the draft round-trips
  await mode('Edit');
  // Asserted on the TEXT, not on a hunk count. This person already had an open
  // change-set on this file (the ALPHA one), and the slot rule is one per
  // person per project — so the draft EXTENDS it rather than opening a second,
  // and structuredPatch then merges the two adjacent changed lines into a
  // single hunk. A count would be asserting jsdiff's context window.
  const drafted = await settle(
    () => page.locator('.cm-tc-ins').allInnerTexts().then((t) => t.join(' ')),
    (v) => v.includes('DRAFTONLY'));
  record('the draft mark is gone once you leave the mode',
    (await page.locator('.cm-draft-ins').count()) === 0);
  record('leaving suggest mode lands the draft as a tracked change',
    drafted.includes('DRAFTONLY'), drafted.replace(/\n/g, ' | '));
  record('...and STILL writes no file', (await fileNow(proj3.id)) === DOC3);
  const openNow = (await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [];
  record('...extending this person\'s existing change-set rather than opening a second',
    openNow.filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b')).length === 1,
    JSON.stringify(openNow.map((r) => r.author)));

  // Re-entering seeds the fork from the shared document, so without seedEdits
  // the editor would show `beta` again and the next debounced save would send
  // that as the whole proposed content — erasing the suggestion just made.
  await mode('Suggest');
  const restored = await settle(
    () => page.locator('.cm-content').innerText(),
    (v) => v.includes('DRAFTONLY'));
  record('re-entering suggest mode restores the draft rather than erasing it',
    restored.includes('DRAFTONLY'), restored.replace(/\n/g, ' | '));
  await mode('Edit');
  // SETTLE on the save having landed, rather than sleeping and hoping. Leaving
  // the mode saves and then refetches, and `tracked` only updates when that
  // refetch resolves — until then this reads the value that was already
  // asserted correct two checks ago, so a slow machine gets a pass on stale
  // state. The suite's convention is settle; a fixed wait is exactly the shape
  // that turned CI red once already in this suite's first two checks.
  await settle(() => page.locator('.cm-tc-ins').allInnerTexts().then((t) => t.join(' ')),
    (v) => v.includes('DRAFTONLY'));
  // EXACTLY, not `includes`. The fixture has no trailing newline on purpose —
  // it is the shape that produced the data-loss bug and then the regression
  // inside its own fix — and every other assertion here is a substring, which
  // a fabricated trailing newline satisfies just as well. This is the one
  // check that fails if seedEdits ever starts inventing or eating one.
  const openMine = ((await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [])
    .filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b'));
  const mineDetail = openMine.length
    ? (await raw(`/api/projects/${proj3.id}/proposals/${openMine[0].id}`, {}, ckA)).json : null;
  const proposedMain = (mineDetail?.files ?? []).find((f) => f.path === 'main.tex');
  // proposalDetail returns hunks, so rebuild what the change-set proposes by
  // applying them to the base — the same thing a reviewer would accept.
  const proposedText = (proposedMain?.hunks ?? []).flatMap((h) => h.lines)
    .filter((l) => l[0] === '+' || l[0] === ' ').map((l) => l.slice(1)).join('\n');
  record('the change-set proposes the drafted line with no invented trailing newline',
    proposedText.includes('betaDRAFTONLY') && !/\n$/.test(proposedText),
    JSON.stringify(proposedText));

  record('...and the round trip leaves the change-set intact',
    (await fileNow(proj3.id)) === DOC3
    && (await page.locator('.cm-tc-ins').allInnerTexts()).join(' ').includes('DRAFTONLY'));

  // POSITIVE CONTROL for everything above, deliberately LAST. Every assertion
  // in this block is an ABSENCE, and an absence passes just as well against a
  // second context that never loaded, never synced, or is looking at another
  // project — so the channel has to be shown live at least once. It is done
  // here rather than first because an EDIT-mode write moves the text the
  // ALPHA/GAMMA change-sets are anchored to, which would make their hunks
  // conflict and silently empty out the assertions above.
  await mode('Edit');
  await page.locator('.cm-line', { hasText: 'gamma' }).first().click();
  await page.keyboard.type('SHARED');
  const bGot = await settle(
    () => pageB.locator('.cm-content').innerText(),
    (v) => v.includes('SHARED'));
  record('an ordinary EDIT-mode change DOES reach the coauthor — the channel was live',
    bGot.includes('SHARED'), bGot.replace(/\n/g, ' | '));

  // ------------------------- a save that FAILS must not lose the draft
  //
  // The failure path is the one this feature kept getting wrong, and it is
  // invisible to every test that only exercises the happy gesture. The first
  // version logged the error and returned, on the stated grounds that "the
  // fork still holds the draft and the next debounce retries it" — there was
  // no debounce, and leaving the mode destroys the fork in the same commit, so
  // one 429 from the suggestion quota discarded a whole session. The second
  // version held the text but gave up after three attempts while telling the
  // person it would keep trying.
  //
  // Driven by aborting the route at the network layer, which is the only way
  // to make the save fail without breaking the server for everything else.
  await raw(`/api/projects/${proj3.id}/file`,
    { method: 'PUT', body: { path: 'retry.tex', content: 'RETRY BASE\n' } }, ckA);
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('header select[name=project]', { timeout: 15000 });
  await page.selectOption('header select[name=project]', proj3.id);
  await page.waitForSelector('.cm-line', { timeout: 15000 });
  await page.locator('text=retry.tex').first().click();
  await page.waitForSelector('.cm-line:has-text("RETRY BASE")', { timeout: 15000 });

  let blocked = true;
  await page.route('**/api/projects/*/suggestion', (route) => {
    if (blocked) return route.abort('failed');
    return route.continue();
  });

  await mode('Suggest');
  await page.locator('.cm-line', { hasText: 'RETRY BASE' }).first().click();
  await page.keyboard.type('SURVIVED');
  await mode('Edit');
  await page.waitForTimeout(1000);

  const duringOutage = ((await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [])
    .filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b'));
  const beforeRetry = duringOutage.length
    ? (await raw(`/api/projects/${proj3.id}/proposals/${duringOutage[0].id}`, {}, ckA)).json : null;
  record('a draft whose save fails is not recorded yet — and no file is touched',
    !(beforeRetry?.files ?? []).some((f) => f.path === 'retry.tex')
    && (await raw(`/api/projects/${proj3.id}/file?path=retry.tex`, {}, ckA)).json?.content === 'RETRY BASE\n');

  // The mode has ENDED, so the fork is destroyed and the draft exists only as
  // the text App is holding. Let the retry through.
  blocked = false;
  const recovered = await settle(async () => {
    const open = ((await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [])
      .filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b'));
    if (!open.length) return '';
    const d = (await raw(`/api/projects/${proj3.id}/proposals/${open[0].id}`, {}, ckA)).json;
    const f = (d?.files ?? []).find((x) => x.path === 'retry.tex');
    return JSON.stringify(f ?? '');
  }, (v) => v.includes('SURVIVED'), 25000);
  record('...and the retry lands it once the server is reachable again',
    recovered.includes('SURVIVED'), recovered.slice(0, 200));
  record('...still without writing the file',
    (await raw(`/api/projects/${proj3.id}/file?path=retry.tex`, {}, ckA)).json?.content === 'RETRY BASE\n');
  await page.unroute('**/api/projects/*/suggestion');

  // ------------------------- switching file while still in SUGGEST
  //
  // The gesture that lost a draft AND filed a bogus one. App used to read the
  // path and the fork at flush time from its own state and the editor ref; but
  // the Editor is keyed on the path, so a file change REMOUNTS it, and the ref
  // already pointed at the new file's editor. The draft was never sent, and
  // what WAS sent was the new file's empty fork as `content: ''` — a change-set
  // proposing to delete a file the person had never suggested on. Nothing on
  // the branch covered it, and it is reachable without any gesture at all when
  // a git pull deletes the open file and the rail falls back to the root.
  await raw(`/api/projects/${proj3.id}/file`,
    { method: 'PUT', body: { path: 'other.tex', content: 'OTHER ONE\nOTHER TWO\n' } }, ckA);
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('header select[name=project]', { timeout: 15000 });
  await page.selectOption('header select[name=project]', proj3.id);
  await page.waitForSelector('.cm-line:has-text("beta")', { timeout: 15000 });
  await mode('Suggest');
  await page.locator('.cm-line', { hasText: 'beta' }).first().click();
  await page.keyboard.type('SWITCHDRAFT');
  // No EDIT click: go straight to the other file, the way a person reaching
  // for the rail does.
  await page.click(`.files .file:has-text("other.tex"), .file-name:has-text("other.tex")`)
    .catch(() => page.locator('text=other.tex').first().click());
  await page.waitForSelector('.cm-line:has-text("OTHER ONE")', { timeout: 15000 });
  // Settle on the SWITCH having been filed, for the same reason as above.
  const paths = JSON.parse(await settle(async () => {
    const open = ((await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [])
      .filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b'));
    if (!open.length) return '[]';
    const d = (await raw(`/api/projects/${proj3.id}/proposals/${open[0].id}`, {}, ckA)).json;
    return JSON.stringify((d?.files ?? []).map((f) => f.path));
  }, (v) => v.includes('main.tex')));
  const openNow2 = ((await raw(`/api/projects/${proj3.id}/proposals?status=open`, {}, ckA)).json ?? [])
    .filter((r) => r.author.includes(A.name) && !r.author.endsWith('-b'));
  const detail = openNow2.length
    ? (await raw(`/api/projects/${proj3.id}/proposals/${openNow2[0].id}`, {}, ckA)).json : null;
  record('switching file in SUGGEST files the draft against the file it was typed in',
    paths.includes('main.tex'), JSON.stringify(paths));
  record('...and does NOT open a change-set against the file just opened',
    !paths.includes('other.tex'), JSON.stringify(paths));
  record('...and other.tex is untouched on disk',
    (await raw(`/api/projects/${proj3.id}/file?path=other.tex`, {}, ckA)).json?.content
      === 'OTHER ONE\nOTHER TWO\n');
  const mainProposed = (detail?.files ?? []).find((f) => f.path === 'main.tex');
  record('...with the typed draft actually in it',
    JSON.stringify(mainProposed ?? {}).includes('SWITCHDRAFT'));

  await ctxB.close();

  record('no uncaught page errors throughout', pageErrors.length === 0, pageErrors.join(' | '));
} catch (e) {
  // A missing locator throws rather than answering false, and an uncaught
  // throw would skip the tally below and report only a stack. Record it as the
  // failure it is, so a partial regression still prints which checks passed.
  record('the suite ran to the end', false, String(e?.message ?? e).split('\n')[0]);
} finally {
  await browser.close();
}

// #RRGGBB -> "rgb(r, g, b)" with the spaces stripped, which is how the
// comparison above normalises getComputedStyle's answer.
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return hex.replace(/\s/g, '').toLowerCase();
  return `rgb(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)})`;
}

// `data-hunk` carries hunkKey()'s composite, `<proposalId>#<path>#<hash>` —
// the hunk id alone is not unique across two authors proposing the same edit.
// Either way it contains '#', which has to be escaped for an attribute
// selector, and Playwright has no CSS.escape of its own.
function cssEscape(v) { return v.replace(/["\\]/g, '\\$&'); }

const failed = results.filter((r) => !r.ok).length;
console.log('\n============================================================');
console.log(`SUGGESTIONS + TRACKED CHANGES: ${results.length - failed} passed, ${failed} failed`);
console.log('============================================================');
console.log('E2E SUGGEST DONE');
process.exit(failed ? 1 : 0);
