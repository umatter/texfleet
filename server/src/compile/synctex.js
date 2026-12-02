// SyncTeX bridge: bidirectional source <-> PDF mapping via the synctex CLI.
// Runs against the build PDF next to the sources (where the .synctex.gz lives).
import { spawn } from 'node:child_process';
import { join, dirname, basename, relative, isAbsolute, sep } from 'node:path';
import { filesDir, isRealDirChain } from '../store.js';
import { compiledRoot, outputBase, buildDir } from '../docformat.js';
import { WORK_MOUNT } from './sandbox.js';
import { collectCapped } from './childio.js';

// Bounded and timed. This is the highest-FREQUENCY child in the product — the
// UI fires it on every text selection and every click in the PDF — so an
// unbounded read and an unbounded wait here are felt long before they are
// noticed: `out += d` grew without limit, and a synctex that never exited left
// the promise pending and the request with it.
const SYNCTEX_TIMEOUT_MS = 2_000;   // interactive: an answer that is late is no answer
const SYNCTEX_LIMIT = 256 * 1024;   // a mapping is a handful of lines
function run(cmd, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const io = collectCapped(child, { limit: SYNCTEX_LIMIT, tailBytes: 0, streams: 'stdout' });
    const killer = setTimeout(() => child.kill('SIGKILL'), SYNCTEX_TIMEOUT_MS);
    child.on('close', () => { clearTimeout(killer); resolve(io.finish().text); });
    child.on('error', () => { clearTimeout(killer); resolve(''); });
  });
}

// The build's PDF and .synctex.gz live beside the file latexmk was handed —
// which for a LaTeX root is the root itself (latexmk -cd) and for a Markdown
// root is the generated .tex inside the reserved build directory. Both cases
// are the one derivation in docformat.js rather than a .tex suffix strip: that
// strip silently produced a PDF named 'paper.md' for a Markdown root, and both
// synctex directions 404'd as a result.
//
// `real` is false when the build directory is anything but a chain of real
// directories. synctex runs IN that directory and opens the PDF and
// .synctex.gz there, on the host, so a symlinked `.texfleet` would have it
// parse whatever host directory the link named. Both directions answer
// "no mapping" instead.
function rootCtx(project) {
  const base = filesDir(project.id);
  return {
    base,
    real: isRealDirChain(base, buildDir(project)),
    // dirname of the OUTPUT, not of the compiled root: since LaTeX gained
    // -outdir the two differ (the .tex stays in the source tree, the .pdf and
    // .synctex.gz go to .texfleet/). synctex is run here because this is where
    // it finds the PDF; the source paths it reports are re-rooted below.
    dir: dirname(join(base, outputBase(project))),
    pdf: basename(outputBase(project)) + '.pdf',
    // where latexmk actually ran, which is what a RELATIVE source path synctex
    // reports is relative to (-cd for LaTeX; the sandbox's chdir for Markdown)
    srcDir: dirname(join(base, compiledRoot(project))),
  };
}

// PDF (page, x, y in PDF points, origin top-left) -> source file:line
export async function synctexEdit(project, page, x, y) {
  const { base, dir, srcDir, pdf, real } = rootCtx(project);
  if (!real) return null;
  const out = await run('synctex', ['edit', '-o', `${page}:${x}:${y}:${pdf}`], dir);
  const input = /^Input:(.+)$/m.exec(out)?.[1];
  const line = /^Line:(\d+)$/m.exec(out)?.[1];
  if (!input || !line) return null;
  const raw = input.trim();
  // Sandboxed compiles record paths under /work; re-root them at base before relative() conversion.
  // A RELATIVE path is relative to where latexmk RAN (srcDir), not to where the
  // PDF landed (dir) — the two were the same directory until LaTeX gained
  // -outdir, and joining against `dir` now yields '.texfleet/main.tex'.
  let path = isAbsolute(raw)
    ? raw.startsWith(WORK_MOUNT + '/') ? raw.replace(WORK_MOUNT, base) : raw
    : join(relative(base, srcDir), raw.replace(/^\.\//, ''));
  // the client matches against the project file list, so answer project-relative
  let file = isAbsolute(path) ? relative(base, path) : path;
  if (file.split(sep)[0] === '..') return null; // outside the project (a system .sty) — no usable mapping
  file = file.split(sep).join('/');
  return { file, line: Number(line) };
}

// source file:line -> PDF page + box (points, origin top-left)
export async function synctexView(project, file, line) {
  const { base, dir, pdf, real } = rootCtx(project);
  if (!real) return null;
  const input = isAbsolute(file) ? file : join(base, file); // absolute: resolves whatever the cwd is
  const out = await run('synctex', ['view', '-i', `${line}:1:${input}`, '-o', pdf], dir);
  // synctex prints the hot point (x,y), the box origin (h,v) and the box size
  // (W,H). Returning the size too lets the viewer draw the actual extent of the
  // line rather than a bare tick at its baseline.
  const num = (k) => {
    const m = new RegExp(`^${k}:([\\d.]+)$`, 'm').exec(out);
    return m ? Number(m[1]) : null;
  };
  const page = num('Page');
  if (page === null) return null;
  // Measured against real output: v grows down the page and v-H lands just above
  // the baseline y, so v is the box BOTTOM. The viewer wants a top-left rect.
  const v = num('v') ?? num('y') ?? 0;
  const h = num('H') ?? 0;
  return { page, x: num('h') ?? 0, y: Math.max(0, v - h), w: num('W') ?? 0, h };
}
