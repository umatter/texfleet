#!/usr/bin/env node
// Regenerate the PNG favicons from web/public/favicon.svg — the master of the
// TexFleet mark (web/src/Mark.jsx repeats the same geometry inline; keep the
// two in step by hand). Rendered with the repo's own Playwright Chromium, the
// same one the e2e matrix uses:
//
//   node scripts/render-icons.mjs            # or PW_CHROMIUM=/path/to/chrome
//
// Writes web/public/favicon-32.png (the rel=icon fallback for browsers that
// do not take SVG favicons) and web/public/apple-touch-icon.png (180px, what
// Safari/iOS actually fetch). Run it after any edit to favicon.svg and commit
// the PNGs with it.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(resolve(root, 'web/public/favicon.svg'), 'utf8');
const exe = process.env.PW_CHROMIUM;
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const page = await browser.newPage();

async function render(size, out) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`
  );
  await page.screenshot({ path: resolve(root, out), clip: { x: 0, y: 0, width: size, height: size } });
  console.log('wrote', out, `${size}x${size}`);
}

await render(32, 'web/public/favicon-32.png');
await render(180, 'web/public/apple-touch-icon.png');
await browser.close();
