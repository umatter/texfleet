// What build this is.
//
// `GET /healthz` deliberately answers `{ok:true}` and nothing else — it is
// unauthenticated, and a version string on an open endpoint tells a scanner
// which advisories to try. So the build is reported to people who are already
// logged in, and printed once at startup for whoever reads the container log.
//
// Resolved in three steps, most reliable first: TEXFLEET_BUILD, which the image
// bakes in at build time and is the only thing available in a container with no
// .git; the checked-out git HEAD, for a host install or a dev run; then the
// package version, which is honest about being all that is known.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function fromGit() {
  try {
    const root = join(here, '..', '..');
    const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
    const ref = head.startsWith('ref: ') ? head.slice(5) : null;
    const sha = ref ? readFileSync(join(root, '.git', ref), 'utf8').trim() : head;
    return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : null;
  } catch { return null; }
}

function fromPackage() {
  try { return JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version ?? null; }
  catch { return null; }
}

// Resolved once: the answer cannot change while the process runs, and reading
// .git on every request would be a file read on an authenticated route.
export const BUILD = process.env.TEXFLEET_BUILD?.trim() || fromGit() || fromPackage() || 'unknown';
export const BUILD_SOURCE = process.env.TEXFLEET_BUILD?.trim() ? 'env'
  : fromGit() ? 'git' : fromPackage() ? 'package' : 'unknown';
