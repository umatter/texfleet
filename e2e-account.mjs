// E2E: the ACCOUNT panel in the browser — the only automated coverage it has.
//
// The panel exists because `POST /api/auth/password` had no UI at all: a
// logged-in user could not change their own password without curl. The route
// itself is covered over REST by e2e-regressions.mjs (#S13); what cannot be
// covered there, and what this suite is for, is that the panel OPENS, that the
// form actually reaches the route, and — the part worth a browser — that the
// user is still logged in afterwards. The server drops every session of that
// user on a password change and re-issues the caller's cookie; get that
// re-issue wrong and the person who just changed their password is silently
// logged out, which a REST test asserting `{ok:true}` would never notice.
//
// Self-provisioning and order-independent, like e2e-mdview.mjs: registers its
// own user over REST, then does everything else through the UI. Needs the
// server started with TEXFLEET_OPEN_REGISTRATION=1 — scripts/e2e-matrix.sh
// already sets that. TF_URL overrides the base URL; PW_CHROMIUM the browser.
import { chromium } from 'playwright';

const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const EMAIL = `account-${uniq}@example.com`;
const OLD_PW = 'texfleet-dev-1';
const NEW_PW = 'texfleet-dev-2-changed';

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
  method: 'POST', body: { email: EMAIL, name: `account-${uniq}`, password: OLD_PW },
});
if (!reg.ok) {
  console.error(`setup: registration failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  console.error('the server must be started with TEXFLEET_OPEN_REGISTRATION=1');
  process.exit(2);
}
// A project so the workspace renders its header — the panel is opened from
// there, and the empty state is a different screen.
await raw('/api/projects', { method: 'POST', body: { name: `account-${uniq}` } }, reg.cookie);

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM ?? '/opt/pw-browsers/chromium',
});
const page = await browser.newPage();

try {
  // ---------------------------------------------------------------- log in
  await page.goto(TF_BASE, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="email"]', EMAIL);
  await page.fill('input[name="password"]', OLD_PW);
  await page.click('button[type="submit"]');
  await page.waitForSelector('header', { timeout: 20000 });
  record('logged in and the workspace rendered', true);

  // -------------------------------------------------------- open the panel
  // The trigger is the user's own name in the header's user-box, which is
  // also the only thing there that was previously not a button.
  await page.click('.user-box button:has-text("account-")');
  await page.waitForSelector('[role="dialog"][aria-modal="true"]', { timeout: 5000 });
  const label = await page.textContent('.dlg-label');
  record('the ACCOUNT panel opens from the header', (label ?? '').trim() === 'ACCOUNT', label);

  const body = await page.textContent('.dlg-body');
  record('it shows the signed-in email', (body ?? '').includes(EMAIL));
  record('it states the role', /Instance administrator|Member/.test(body ?? ''));

  // Passwords must never be typed into a visible field.
  const types = await page.$$eval('.dlg-field input', (els) => els.map((e) => e.type));
  record('all three password fields are type=password',
    types.length === 3 && types.every((t) => t === 'password'), types.join(','));

  // ------------------------------------------------- client-side guardrails
  await page.fill('#acct-cur', OLD_PW);
  await page.fill('#acct-new', NEW_PW);
  await page.fill('#acct-cnf', `${NEW_PW}-typo`);
  await page.click('button[type="submit"]:has-text("Change password")');
  const mismatch = await page.textContent('.auth-err').catch(() => '');
  record('a mismatched confirmation is refused before any request',
    /do not match/.test(mismatch ?? ''), mismatch);

  // ------------------------------------------------------ the real change
  await page.fill('#acct-cnf', NEW_PW);
  await page.click('button[type="submit"]:has-text("Change password")');
  await page.waitForSelector('[role="status"]', { timeout: 10000 });
  const okMsg = await page.textContent('[role="status"]');
  record('the panel confirms the change', /Password changed/.test(okMsg ?? ''), okMsg);
  record('and says other sessions were signed out',
    /signed out/.test(okMsg ?? ''), okMsg);

  // THE point of doing this in a browser: the server drops every session of
  // this user and re-issues the caller's cookie. If that re-issue regresses,
  // the user who just changed their password is silently logged out.
  await page.click('.dlg-cancel');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const stillIn = await page.waitForSelector('header', { timeout: 10000 }).then(() => true).catch(() => false);
  record('still logged in after the change (the cookie was re-issued)', stillIn);

  // ------------------------------------------------------ the password took
  const oldTry = await raw('/api/auth/login', { method: 'POST', body: { email: EMAIL, password: OLD_PW } });
  record('the old password no longer works', oldTry.status === 401 || !oldTry.ok, String(oldTry.status));
  const newTry = await raw('/api/auth/login', { method: 'POST', body: { email: EMAIL, password: NEW_PW } });
  record('the new password works', newTry.ok && !!newTry.cookie, String(newTry.status));

  // The pre-change session must be dead — that is what "signs out every other
  // session" means, and reg.cookie is exactly such a session.
  const oldSession = await raw('/api/auth/me', {}, reg.cookie);
  record('the pre-change session was evicted', !oldSession.ok, String(oldSession.status));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log('\n============================================================');
console.log(`ACCOUNT PANEL: ${results.length - failed} passed, ${failed} failed`);
console.log('============================================================');
console.log('E2E ACCOUNT DONE');
process.exit(failed ? 1 : 0);
