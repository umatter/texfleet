// Finding the typst binary, and building the one command that compiles with it.
//
// This exists as its own module for a reason latexmk and pandoc do not need:
// typst is not packaged for Debian or Ubuntu (verified — the distributions
// carry only pandoc's haskell-typst libraries, not the CLI), so it is
// distributed as a single static release binary that an operator puts
// SOMEWHERE. latexmk and pandoc are always under /usr, which sandbox.js already
// binds read-only; typst may legitimately not be, and a binary the sandbox
// cannot see fails with an exec error that says nothing about why.
//
// So the path is resolved once, up front, and handed to the sandbox as an extra
// read-only bind when it falls outside the roots already bound. That also makes
// `TEXFLEET_TYPST_BIN` a real answer rather than advice to reinstall: the
// pandoc equivalent of this problem is documented as "install it under /usr",
// which is a papercut this format does not have to inherit.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { BUILD_DIRNAME, rootBaseName, rootDir } from '../docformat.js';

// Host paths sandbox.js already binds read-only. A binary under one of these
// needs no extra bind; anything else does.
const ALREADY_BOUND = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/lib32/'];

let resolved;  // { path, version } | null, memoised

function lookup() {
  const explicit = process.env.TEXFLEET_TYPST_BIN;
  const candidates = [];
  if (explicit) candidates.push(explicit);
  else {
    for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
      if (dir) candidates.push(join(dir, 'typst'));
    }
  }
  for (const p of candidates) {
    if (!isAbsolute(p) || !existsSync(p)) continue;
    // Ask the binary, not the filesystem: an unreadable or wrong-architecture
    // file exists just as convincingly as a working one.
    const v = spawnSync(p, ['--version'], { encoding: 'utf8' });
    if (v.error || v.status !== 0) continue;
    return { path: p, version: String(v.stdout ?? '').trim() };
  }
  return null;
}

/** { path, version } for the typst binary, or null if there isn't a usable one. */
export function typstBin() {
  if (resolved === undefined) resolved = lookup();
  return resolved;
}

/** Test seam: forget the memoised lookup. */
export function resetTypstBin() { resolved = undefined; }

/** Host paths the sandbox must bind read-only for typst to be executable in it. */
export function typstExtraRo() {
  const bin = typstBin();
  if (!bin) return [];
  return ALREADY_BOUND.some((p) => bin.path.startsWith(p)) ? [] : [bin.path];
}

/**
 * argv for compiling a project's root, relative to the project directory.
 *
 * Everything here is a deliberate choice about what typst may reach:
 *
 *   --root .        the project, and only the project. typst then refuses `..`
 *                   and re-roots an absolute path into it. Written as '.' and
 *                   not as /work because the argv must also be correct on the
 *                   unsandboxed path, where /work does not exist.
 *   ./<root>        './'-prefixed for the same reason latexmk's root is: typst
 *                   parses argv with clap, so a leading '-' on a filename is an
 *                   option. store.js refuses to create such a name and
 *                   isSelectableRoot re-checks it; this is the argv-level
 *                   backstop, so no single layer has to be perfect.
 *   --diagnostic-format short   the only machine-readable diagnostic shape
 *                   typst offers; typstlog.js parses exactly it.
 *
 * And what is deliberately NOT passed, because passing it would open something:
 *
 *   --font-path / --package-path / --package-cache-path / --input
 *                   never derived from project content. They all take paths,
 *                   and the cache directories are pinned by TYPST_POLICY in
 *                   sandbox.js instead, where the project cannot reach them.
 *   --features      html and bundle export are gated behind it. `bundle` is the
 *                   one mode that writes MULTIPLE files rather than the single
 *                   output named here, which is the property the read-only
 *                   project mount depends on. Never passing --features keeps
 *                   both unreachable.
 *   --open          runs an external viewer program. There is no version of
 *                   this that belongs on a server.
 */
export function typstArgs(project) {
  const dir = rootDir(project);
  const out = `${dir ? `${dir}/` : ''}${BUILD_DIRNAME}/${rootBaseName(project)}.pdf`;
  return [
    'compile',
    '--root', '.',
    '--diagnostic-format', 'short',
    `./${project.root_file}`,
    `./${out}`,
  ];
}
