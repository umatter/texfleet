// Helper for driving TexFleet's in-app dialogs from Playwright.
//
// The UI used to call window.prompt/alert/confirm, which suites drove with
// `page.on('dialog', d => d.accept(value))`. Those are now designed in-app
// dialogs (web/src/Dialog.jsx), so Playwright's dialog API never fires — the
// suites have to interact with the DOM like a person would.

const PANEL = '.dlg';

// Type `value` into the dialog's first field (if any) and submit it.
// Pass no value for a notify/confirm dialog that only needs acknowledging.
export async function submitDialog(page, value, { timeout = 8000 } = {}) {
  await page.waitForSelector(PANEL, { timeout });
  if (value !== undefined && value !== null) {
    const field = await page.$(`${PANEL} textarea, ${PANEL} input`);
    if (!field) throw new Error('submitDialog: dialog has no input field');
    await field.fill(String(value));
  }
  await page.click(`${PANEL} button[type=submit]`);
  await page.waitForSelector(PANEL, { state: 'detached', timeout });
}

// Cancel whatever dialog is open (the Escape path the reviewer would take).
export async function cancelDialog(page, { timeout = 8000 } = {}) {
  await page.waitForSelector(PANEL, { timeout });
  await page.keyboard.press('Escape');
  await page.waitForSelector(PANEL, { state: 'detached', timeout });
}

// Click something that opens a dialog, then answer it in one step.
export async function clickAndAnswer(page, selector, value, opts) {
  await page.click(selector);
  await submitDialog(page, value, opts);
}
