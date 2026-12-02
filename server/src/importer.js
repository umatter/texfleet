// Project import: zip upload or shallow git clone (spec §4.1 "create/import
// (zip, git URL)"). Filters build artifacts, enforces size caps, detects the
// root file by scanning for \documentclass.
import AdmZip from 'adm-zip';
import { gitInvocation, setCredential } from './gitcreds.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { spawn } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync, readdirSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { q, audit } from './db.js';
import { takeSnapshot } from './history.js';
import { redactSecrets } from './redact.js';
import { ensureProjectDirs, writeFileContent, fileErrorMessage, readFileContent, isBuildArtifact, isOptionLikePath, isReservedPath, isUnaddressablePath, listFiles, projectDir, cancelPendingTouch } from './store.js';
import { getProject } from './api.js';
import { pickRootFile, MD_FRONT_MATTER, TYP_DOC_SET } from './rootdetect.js';
import { rootNameRefusal } from './docformat.js';
import { zipDirectoryRefusal } from './zipguard.js';
import { collectCapped } from './compile/childio.js';

const MAX_TOTAL = 30 * 1024 * 1024;   // 30 MB per import
// Exported because a direct upload through PUT /api/projects/:id/file is the
// same product rule arrived at from the other direction -- a figure too big to
// arrive inside a zip must not slip in one file at a time -- and two numbers
// meaning "the largest file this instance will hold" would drift apart.
export const MAX_FILE = 10 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__MACOSX', '.svn', '.hg']);

function acceptable(relPath) {
  const parts = relPath.split('/');
  if (parts.some((p) => SKIP_DIRS.has(p) || p.startsWith('.DS_Store'))) return false;
  if (parts.some((p) => p === '..' || p === '')) return false;
  // A reserved component would also be refused by safePath at write time —
  // that per-file try/catch a few dozen lines below already turns such a
  // throw into a `skipped` entry, so screening here is not what stops it
  // from going unreported. What screening here actually buys, all in
  // importZip: the entry is filtered out of `usable` before a single byte is
  // decompressed; it never counts toward MAX_ENTRIES; and it never reaches
  // the compression-ratio pre-pass, which throws for the WHOLE archive — so
  // without this screen, one high-ratio `.texfleet/...` entry could refuse
  // an entire import rather than just itself.
  //
  // What it must NOT buy is silence. importZip runs this before
  // createProjectFromEntries builds `skipped`, so a zip carrying
  // `.texfleet/paper.tex` imported as `skipped_files: []` while the git lane
  // — which applies the same predicate inside its own walk and records the
  // result — reported it correctly. importZip therefore records a pre-skipped
  // entry of its own for everything this refuses, so the two lanes agree and
  // spec §4's promise holds. (It also restores a small regression: before this
  // predicate learned about reserved names, a `.latexmkrc` in a zip surfaced
  // via the per-file safePath catch; screened here without a record, it simply
  // vanished.)
  if (isReservedPath(relPath)) return false;
  return !isBuildArtifact(relPath);
}

// The one wording for what `acceptable` refuses, shared by both lanes so a
// zip and a clone of the same tree produce the same report.
const UNACCEPTABLE = 'build artifact or reserved name';

// Everything a half-made project leaves behind. The row is INSERTed before any
// of the work that can throw, and membership is granted afterwards BY THE
// ROUTE — so a failure in between leaves a project nobody is a member of and
// nobody can reach. Harmless once; a migration does it thirty times.
async function rollbackProject(id) {
  try { await q.run('DELETE FROM snapshot_binaries WHERE project_id=?', id); } catch { /* nothing to undo */ }
  try { await q.run('DELETE FROM snapshots WHERE project_id=?', id); } catch { /* nothing to undo */ }
  try { await q.run('DELETE FROM project_members WHERE project_id=?', id); } catch { /* nothing to undo */ }
  try { await q.run('DELETE FROM projects WHERE id=?', id); } catch { /* nothing to undo */ }
  try { rmSync(projectDir(id), { recursive: true, force: true }); } catch { /* nothing to undo */ }
}

// entries: [{path, buffer}] — writes into a fresh project, returns it.
// preSkipped carries what the CALLER already dropped (importZip refuses to
// decompress an oversize entry at all), so the one report the user sees covers
// everything that did not make it, not just the half this function saw.
async function createProjectFromEntries(name, entries, principal, sourceLabel, preSkipped = []) {
  let total = 0;
  const id = nanoid(8);
  // Imported content is the untrusted case: a .tex or .R from someone else's
  // repo can carry instructions aimed at the assistant. Proposals-by-default
  // means whatever an agent is talked into lands as a diff for a human to
  // read, not as an edit. The owner can switch it off in the project settings.
  await q.run('INSERT INTO projects (id, name, proposals_default) VALUES (?, ?, 1)', id, name);
  try {
    ensureProjectDirs(id);
    let count = 0;
    let truncated = false;
    const skipped = [...preSkipped];
    for (const e of entries) {
      if (!acceptable(e.path)) { skipped.push({ path: e.path, reason: UNACCEPTABLE }); continue; }
      if (e.buffer.length > MAX_FILE) { skipped.push({ path: e.path, reason: `larger than ${MAX_FILE} bytes` }); continue; }
      if (total + e.buffer.length > MAX_TOTAL) { truncated = true; break; }
      total += e.buffer.length;
      // safePath is the authority on what may be written, and it refuses more
      // than `acceptable` screens (reserved components, symlinked parents). One
      // hostile entry must cost that entry, not the whole import.
      // The reason goes back to whoever imported, which is any logged-in
      // user: node's own message names the absolute TEXFLEET_DATA path.
      try { writeFileContent(id, e.path, e.buffer); }
      catch (err) { skipped.push({ path: e.path, reason: fileErrorMessage(err) }); continue; }
      count++;
    }
    // root detection, in two passes that never mix.
    //
    // LaTeX first, unchanged: the candidate pool is .tex files containing
    // \documentclass. Markdown is considered ONLY when that pool is empty,
    // which is what guarantees no existing project's detection can change — a
    // repo with paper.tex and a README.md cannot flip to the README.
    //
    // One read pass per pool collects both the "is this a candidate" check and
    // the source pickRootFile needs for its structural signals, rather than
    // reading each file twice.
    //
    // root_file is handed to latexmk's argv, and this is the ONE place it is set
    // without a human choosing it — a hostile archive whose only \documentclass
    // file is named `-pdflatex=<shell command> #.tex` would otherwise be selected
    // automatically, and the victim's first Compile would run it. safePath already
    // refuses to create such a name, so this should never fire; it fires anyway,
    // because "should never" is how the interactive route was reasoned about too.
    // pickRootFile re-checks this itself (defence in depth), but candidates are
    // filtered here too so a rejected name never even enters the scoring pool.
    // A name carrying a character a shell acts on is refused the same way, for
    // the same reason — latexmk runs the root through /bin/sh, and a backtick
    // survives its double quotes (ROOT_NAME_RE in docformat.js). It stays an
    // ordinary FILE of the import; it just never becomes the root by default.
    const usableRoot = (p) => typeof p === 'string' && !isOptionLikePath(p) && !rootNameRefusal(p);

    const texs = listFiles(id).filter((f) => f.path.endsWith('.tex'));
    const withDocclass = [];
    const allTexFiles = [];
    for (const f of texs) {
      const src = readFileSyncSafe(id, f.path);
      allTexFiles.push({ path: f.path, source: src });
      if (src && src.includes('\\documentclass')) withDocclass.push(f.path);
    }

    let pool = allTexFiles;
    let usableCandidates = withDocclass.filter(usableRoot);
    let fallback = texs.map((f) => f.path).find(usableRoot) ?? null;
    // What goes in root_file_candidates. Normally the size of the candidate
    // pool, but the Markdown branch below has a second, weaker pool that must
    // not be reported as if it were the first — see there.
    let candidateCount = null;

    // Neither Markdown nor Typst has a \documentclass equivalent, so each has a
    // weaker positive signal of its own, and BOTH are tried before either
    // fallback. That ordering is the whole point: the Markdown fallback pool is
    // "every .md in the repository", which a Typst project reaches merely by
    // having a README — and it would then be handed a README as its root while
    // a main.typ carrying a real signal sat beside it, unconsidered.
    //
    //   .md  — YAML front matter, which is what makes a .md a standalone pandoc
    //          document rather than an included fragment.
    //   .typ — a document-level `#set document(...)` / `#set page(...)` /
    //          `#set text(...)`, which configure a whole document and so appear
    //          in a root rather than in something `#include`d into one.
    //
    // Both signals are optional, so each format keeps a fallback pool of every
    // file of its kind — but those run last, after both signals have missed.
    const signalled = (ext, re) => {
      const files = listFiles(id).filter((f) => f.path.toLowerCase().endsWith(ext));
      if (!files.length) return null;
      const all = files.map((f) => ({ path: f.path, source: readFileSyncSafe(id, f.path) }));
      const withSignal = all.filter((f) => re.test(f.source ?? '')).map((f) => f.path);
      return { all, strong: withSignal.filter(usableRoot), weak: all.map((f) => f.path).filter(usableRoot) };
    };
    // MD_FRONT_MATTER and TYP_DOC_SET live in rootdetect.js, with the reason
    // each is spelled the way it is.

    if (usableCandidates.length === 0) {
      const md = signalled('.md', MD_FRONT_MATTER);
      const typ = signalled('.typ', TYP_DOC_SET);
      // strong signals first, in the order the formats were added; then the
      // fallback pools in the same order.
      const tiers = [
        [md, md?.strong], [typ, typ?.strong],
        [md, md?.weak, true], [typ, typ?.weak, true],
      ];
      for (const [group, candidates, isFallback] of tiers) {
        if (!group || !candidates?.length) continue;
        pool = group.all;
        usableCandidates = candidates;
        fallback = candidates[0];
        // Record 0 for a fallback pool, matching what the column means
        // everywhere else (see below) and what the UI does with it: a repo
        // holding nothing but README.md was recording `1` — "detection had
        // nothing to guess between", a confident answer — so the UI stopped
        // showing the "check this is the file you compile" notice for a root
        // nobody had any evidence for. Before this branch such a repo got 0
        // and the notice.
        if (isFallback) candidateCount = 0;
        break;
      }
    }

    // Never fall back to a name that does not exist. 'main.tex' as a terminal
    // default leaves a Markdown project pointing at a missing file, and the
    // first compile then reports "root file not found" for a file the author
    // never had — with, until now, no way to correct it from the UI.
    const root = (usableCandidates.length ? pickRootFile(pool, usableCandidates) : null)
      ?? fallback ?? 'main.tex';
    // root_file_candidates records how many usable candidates this scan saw:
    // 1 means detection had nothing to guess between, >1 means it really did
    // guess (see the UI, which nags only in the >1 case), and 0 means even the
    // fallback is a guess. A human explicitly setting root_file later (PATCH,
    // server/src/api.js) clears this back to NULL.
    await q.run('UPDATE projects SET root_file=?, root_file_candidates=? WHERE id=?',
      root, candidateCount ?? usableCandidates.length, id);
    audit(principal, id, 'import_project', redactSecrets(`${sourceLabel} · ${count} files · root ${root}`));
    // Baseline snapshot. Without one an imported project has NO history at all
    // until its first compile, so overwriting an imported figure — the one copy
    // of it that exists — was unrecoverable. Cheap: it is the only snapshot that
    // has to hash every asset, and later ones reuse those hashes.
    await takeSnapshot(id, principal, 'import');
    // The writes above each touched updated_at via store.js's debounced
    // touchProject (writeFileContent's "so a browser edit and an import look
    // the same" behaviour) — indistinguishable from a project a human has
    // actually opened and edited here. That is wrong for an import: set it
    // explicitly instead of leaving the touch (or its still-pending timer) as
    // the last word. Default here is NULL — correct for a zip or plain git
    // import, which carry no meaningful source timestamp — and the Overleaf
    // migration route (api.js's /api/import/overleaf) overwrites it again
    // right after this returns, with a date decoded from the project id.
    // cancelPendingTouch matters, not just the UPDATE: a timer left running
    // fires up to TOUCH_DEBOUNCE_MS later and clobbers whichever of the two
    // values just landed back to "now".
    cancelPendingTouch(id);
    await q.run('UPDATE projects SET updated_at=? WHERE id=?', null, id);
    // A green "done" on a run that stopped at file 240 of 600 is the worst
    // failure available to a tool whose premise is that the user is abandoning
    // the source of truth. Say what did not come across.
    return { ...(await getProject(id)), imported_files: count, skipped_files: skipped, truncated };
  } catch (err) {
    await rollbackProject(id);
    throw err;
  }
}

function readFileSyncSafe(projectId, path) {
  try { return readFileContent(projectId, path).toString('utf8'); } catch { return null; }
}

const MAX_RATIO = 100;        // declared uncompressed : compressed
const MAX_ENTRIES = 5000;

// adm-zip's getData() caps an inflate at the entry's DECLARED size, which the
// archive chooses — so the decision to decompress has to be made from the
// central directory first, and each inflate has to carry its own hard output
// limit in case the header lies. This process hosts every live Yjs session; an
// OOM here drops every connected editor and loses unflushed CRDT state
// instance-wide.
//
// Note what is REFUSED versus what is SKIPPED. An implausible compression
// ratio or an absurd entry count is an attack, and the archive is refused
// whole. A single file that is merely too big is ordinary — a figure someone
// committed — so it is skipped, exactly as before, and the rest imports.
function inflateEntry(entry, limit) {
  // method 0 is STORED, 8 is DEFLATED; anything else adm-zip cannot read anyway
  if (entry.header.method === 0) {
    const raw = entry.getCompressedData();
    return raw.length > limit ? raw.subarray(0, limit) : raw;
  }
  // Floor the cap at one byte. An EMPTY file is ordinary -- an untouched
  // .bib, a .gitkeep, an `__init__.py` beside the table-building code -- and
  // a writer that deflates unconditionally (python's zipfile with
  // ZIP_DEFLATED, and most library writers; adm-zip and the `zip` CLI happen
  // to store empties instead, which is why this never showed up in a
  // round-trip test) gives it method 8 with a declared size of 0. node's zlib
  // refuses maxOutputLength: 0 outright -- "must be >= 1" -- so the whole
  // import died on one empty file with a RangeError that named an option the
  // user never set. One byte of slack keeps the guard honest: an entry whose
  // header lied about being empty still overruns the cap and is refused,
  // while an honestly empty one inflates to nothing.
  return inflateRawSync(entry.getCompressedData(), { maxOutputLength: Math.max(1, limit) });
}

export async function importZip(name, zipBuffer, principal) {
  // The constructor reads only the end-of-central-directory record. The
  // entries are parsed by getEntries(), and what that may cost is decided
  // first, from the archive's own records — see zipguard.js.
  const zip = new AdmZip(zipBuffer);
  const refusal = zipDirectoryRefusal(zipBuffer, zip.getEntryCount());
  if (refusal) throw new Error(refusal);
  const all = zip.getEntries().filter((e) => !e.isDirectory);
  // Screen and RECORD in one pass. The screen is load-bearing (see
  // `acceptable`): it keeps refused entries out of MAX_ENTRIES and out of the
  // ratio pre-pass that condemns the whole archive. The record is what makes
  // this lane agree with the git lane, which reports the same refusals from
  // inside its own walk.
  const preSkipped = [];
  const usable = [];
  for (const e of all) {
    const path = e.entryName.replace(/\\/g, '/');
    if (acceptable(path)) usable.push(e);
    else preSkipped.push({ path, reason: UNACCEPTABLE });
  }
  if (usable.length > MAX_ENTRIES) throw new Error(`archive refused: ${usable.length} entries (limit ${MAX_ENTRIES})`);
  // ratio pre-pass over the whole central directory, before a single byte is
  // decompressed. Screened to entries we would actually keep, so a repetitive
  // build artifact we drop anyway cannot condemn the archive. Floored at
  // MAX_FILE: inflateEntry's maxOutputLength is always capped at
  // min(MAX_FILE, remaining) regardless of what the header claims, so an
  // entry declared under MAX_FILE cannot blow the real memory bound no matter
  // its ratio -- the guard below is defence in depth on top of that cap, not
  // load-bearing by itself, and ordinary highly-compressible content (a
  // sparse CSV, a generated LaTeX table with repeated cells) clears 100:1
  // easily while staying tiny. Firing on those would refuse innocent
  // archives for no safety gain.
  for (const e of usable) {
    if (e.header.size > MAX_FILE && e.header.size / (e.header.compressedSize || 1) > MAX_RATIO) {
      throw new Error(`archive refused: ${e.entryName} has a compression ratio over ${MAX_RATIO}:1`);
    }
  }

  let remaining = MAX_TOTAL;
  const entries = [];
  for (const e of usable) {
    const path = e.entryName.replace(/\\/g, '/');
    const declared = e.header.size;
    if (declared > MAX_FILE) { preSkipped.push({ path, reason: `larger than ${MAX_FILE} bytes` }); continue; }  // Task 7 reports these
    if (declared > remaining) {
      preSkipped.push({ path, reason: `the archive exceeded the ${MAX_TOTAL}-byte import budget before this file` });
      break;                                    // Task 7 reports the truncation
    }
    const buffer = inflateEntry(e, Math.min(declared, remaining));
    remaining -= buffer.length;
    entries.push({ path, buffer });
  }
  // strip a single top-level wrapper directory if every entry shares it. Runs
  // on `entries` only, so preSkipped paths keep their original prefix — which
  // is what the user recognises anyway.
  const tops = new Set(entries.map((e) => e.path.split('/')[0]));
  const stripped = (tops.size === 1 && entries.every((e) => e.path.includes('/')))
    ? entries.map((e) => ({ ...e, path: e.path.split('/').slice(1).join('/') }))
    : entries;
  return createProjectFromEntries(name, stripped, principal, 'zip', preSkipped);
}

// `git clone file:///...` is a read primitive for every repo on the host, handed
// to anyone with a session — so it stays off unless the operator opts in.
// Read at call time, not module load, so the E2E suites can set it per run.
// `label` names the thing being validated so callers ("git url", "git remote")
// get grammatical messages — a caller rewriting the returned string is fragile
// and silently stops matching the moment the wording changes.
export function gitUrlRefusal(url, label = 'git url') {
  const u = typeof url === 'string' ? url : '';
  const fileAllowed = process.env.TEXFLEET_ALLOW_FILE_IMPORT === '1';
  // A token belongs in the credential field, not the URL. Without this it is
  // stored verbatim in projects.git_remote and in the import audit row — both
  // member-readable, not owner-readable — and survives clearing the credential.
  // Checked before the file:// gate below (and by regex, not new URL(): the
  // WHATWG parser throws outright on ANY userinfo in a file: URL rather than
  // exposing it, so it could never have caught `file://git:token@/path` even
  // if asked to) — this used to run only under an `^https://` guard, so a
  // dev-only file:// import (TEXFLEET_ALLOW_FILE_IMPORT=1) with an embedded
  // credential slipped straight through. scp syntax (`git@host:owner/repo`)
  // has no `://` and is exempt by construction: its `git@` is a fixed,
  // non-secret SSH username, not embedded credentials.
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i.test(u)) {
    return `${label} must not contain a username or password — put the token in the credential field instead`;
  }
  if (/^file:\/\//.test(u)) {
    return fileAllowed ? null
      : `a file:// ${label} is not allowed: local clones read the host filesystem (the operator can set TEXFLEET_ALLOW_FILE_IMPORT=1)`;
  }
  const allowed = ['https://', 'git@', ...(fileAllowed ? ['file://'] : [])];
  if (!/^(https:\/\/|git@)/.test(u)) {
    return `${label} must start with ${allowed.slice(0, -1).join(', ')} or ${allowed[allowed.length - 1]}`;
  }
  return null;
}

// Git argument prefix for every clone/fetch/push this server runs. `ext::`
// remotes execute an arbitrary command; the scheme gate above would refuse
// one at the top level, but a repo's .gitmodules or an `insteadOf` rewrite
// could smuggle one in below it, so git itself is told never to use it.
// `http.followRedirects=false` for the same reason: git's default is `initial`,
// which follows the first request to a remote AND adopts the redirected URL as
// the base for the rest of the transfer. gitHostRefusal below resolves the host
// the USER named; a public host answering 301 to an internal one put the clone
// back on the private network with the gate already satisfied. Refusing the
// redirect is the only place that can be closed, because by then git owns the
// connection. A remote that genuinely needs a redirect must be named directly.
export const GIT_SAFE = ['-c', 'protocol.ext.allow=never', '-c', 'http.followRedirects=false'];

// ---- private-network refusal (SSRF) ----
// The server fetches whatever host a user names. On a laptop that is harmless;
// on a cloud VM it lets a user probe the private network or the instance
// metadata endpoint through the server. Refuse hosts that resolve to private,
// loopback or link-local ranges unless the operator has a LAN GitLab and says
// so (TEXFLEET_ALLOW_PRIVATE_GIT=1).
//
// The check resolves the name, and git used to resolve it AGAIN when it
// connected: a low-TTL name answering a public address to the first lookup
// and a private one to the second passed the gate and put the clone, fetch,
// ls-remote or push on the private network (blind SSRF and port probing of
// internal https and ssh services). So the gate now returns the addresses it
// checked (gitHostPin), and gitInvocation hands them to git — curl's
// `http.curloptResolve` for https, ssh's `HostName` for scp-style remotes — so
// the connection goes to an address that passed, with no second lookup. The
// https half needs git >= 2.37: an older git ignores the key and looks the
// name up again, which index.js warns about at boot (gitPinNotice).
function isPrivateAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127)
      // 192.0.0.0/24 (IETF protocol assignments), 198.18.0.0/15 (benchmarking),
      // and everything from 224.0.0.0 up (multicast, reserved, broadcast).
      || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6 === '::1' || v6 === '::') return true;
  if (/^f[cd]/.test(v6) || /^fe[89ab]/.test(v6)) return true;
  const embedded = embeddedIPv4(v6);
  if (embedded) return isPrivateAddress(embedded);
  return false;
}

// The IPv4 hiding inside an IPv6 address, as dotted quad, or null.
//
// The dotted spelling almost never survives to get here: callers take the host
// from `new URL(...)`, whose WHATWG parser CANONICALISES an address literal, so
// `https://[::ffff:127.0.0.1]/x` arrives as `::ffff:7f00:1`. The old check was
// `v6.slice(7)` on a `::ffff:` prefix, which then handed `7f00:1` to the IPv4
// branch, failed `isIP`, fell through to the IPv6 branch and returned false —
// so every loopback, RFC1918 and link-local address had one spelling that
// walked straight past the SSRF gate, at every entry point.
//
// Both embeddings are decoded, because both carry a routable v4 destination:
// `::ffff:0:0/96` (v4-mapped) and `2002::/16` (6to4, whose v4 is the next two
// groups). An `::ffff:` form that decodes to neither is refused by the caller
// rather than guessed at.
function embeddedIPv4(v6) {
  const quad = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const hex = /^[0-9a-f]{1,4}$/;
  if (v6.startsWith('::ffff:')) {
    const rest = v6.slice(7);
    if (isIP(rest) === 4) return rest;
    const p = rest.split(':');
    if (p.length === 2 && p.every((g) => hex.test(g))) return quad(parseInt(p[0], 16), parseInt(p[1], 16));
    return '127.0.0.1'; // undecodable ::ffff: form — treat as private, do not guess
  }
  const six2four = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/.exec(v6);
  if (six2four) return quad(parseInt(six2four[1], 16), parseInt(six2four[2], 16));
  return null;
}
export function gitUrlHost(url) {
  const u = typeof url === 'string' ? url : '';
  const scp = /^[\w.-]+@([^:/]+):/.exec(u);   // git@host:owner/repo
  if (scp) return scp[1];
  try { return new URL(u).hostname.replace(/^\[|\]$/g, ''); } catch { return null; }
}
// The SSRF gate, returning what it checked: `{error}` for a refusal, else
// `{pin}` — `{host, port, scheme, addresses}` for a name that was resolved, or
// null when there is nothing to pin (an address literal, a file:// url, or the
// operator's TEXFLEET_ALLOW_PRIVATE_GIT=1, which turns the check off). A call
// that will CONNECT must pass the pin on to gitInvocation; a caller that only
// vets a url it is about to store can use gitHostRefusal below. `resolve` is
// dns.lookup; it is a parameter so a rebinding resolver can be tested.
export async function gitHostPin(url, label = 'git url', resolve = lookup) {
  if (process.env.TEXFLEET_ALLOW_PRIVATE_GIT === '1') return { pin: null };
  if (/^file:\/\//.test(url ?? '')) return { pin: null }; // its own gate, above
  const host = gitUrlHost(url);
  if (!host) return { error: `${label}: cannot parse a host from it` };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    return { error: `${label} points at ${host}: private hosts are refused (the operator can set TEXFLEET_ALLOW_PRIVATE_GIT=1)` };
  }
  const literal = isIP(host) !== 0;
  // The name reaches git's config (`http.curloptResolve=<host>:…`) and, for an
  // scp-style remote, GIT_SSH_COMMAND — which git runs through a shell. The scp
  // form's host is whatever sits between `@` and `:`, so hold it to the
  // characters a DNS name can have.
  if (!literal && !/^[a-z0-9_.-]+$/i.test(host)) return { error: `${label}: ${host} is not a host name` };
  let addrs;
  try { addrs = literal ? [{ address: host }] : await resolve(host, { all: true }); }
  catch { return { error: `${label}: ${host} does not resolve` }; }
  if (!addrs?.length) return { error: `${label}: ${host} does not resolve` };
  if (addrs.some((a) => isPrivateAddress(a.address))) {
    return { error: `${label} points at ${host}, which resolves to a private address: refused (the operator can set TEXFLEET_ALLOW_PRIVATE_GIT=1)` };
  }
  if (literal) return { pin: null }; // no name, so nothing for git to re-resolve
  const scp = /^[\w.-]+@[^:/]+:/.test(url);
  let scheme = 'ssh', port = 22;
  if (!scp) {
    const u = new URL(url);
    scheme = u.protocol.replace(/:$/, '');
    port = Number(u.port) || (scheme === 'http' ? 80 : 443);
  }
  return { pin: { host, port, scheme, addresses: addrs.map((a) => a.address) } };
}
export async function gitHostRefusal(url, label = 'git url') {
  return (await gitHostPin(url, label)).error ?? null;
}

// Process-wide semaphore bounding concurrent `git clone` children to ONE
// (spec §5.6), shared by both import routes — they both funnel through
// importGit below, so wrapping the clone here covers both without a second
// mechanism. Same chaining idea compiler.js uses to serialize per-project
// compiles, generalised from a per-key Map to a single global tail: this
// isn't about ordering a shared resource, it's about bounding how many `git
// clone` children and dirBytes-walking timers (below) can exist at once.
// Without it, one account's import quota alone (60/10min) can hold ~60
// clones in flight, each polling dirBytes's SYNCHRONOUS full-tree walk every
// 5s on the one event loop that also serves every live editing session.
// Exported so a regression test can drive it directly with synthetic async
// work — proving mutual exclusion against REAL git clones would mean timing
// two live HTTP requests from a separate process against internal state it
// cannot see, which is exactly the kind of test that is green today and
// flaky under load tomorrow.
let cloneQueue = Promise.resolve();
export function withCloneSlot(fn) {
  const job = cloneQueue.then(fn, fn);
  cloneQueue = job.then(() => {}, () => {}); // never let one failed clone wedge the queue
  return job;
}

const MAX_CLONE_BYTES = 200 * 1024 * 1024;

// `git clone --depth 1` had no size limit, so one large repository filled the
// tmpdir of the process that hosts every editing session. Sampling the clone is
// crude, but it is the only bound git gives us on a transfer without a partial
// clone the Overleaf bridge may not support. It bounds what crosses the wire
// and nothing else — git deflates blobs, so what a checkout WRITES can be
// thousands of times that, which is why neither lane checks out unmeasured
// (readCloneTree below; treeRefusal in gitbridge.js). Exported because the git
// bridge bounds its own clone and fetch with it.
export function dirBytes(dir) {
  let n = 0;
  const walk = (d) => {
    for (const nm of readdirSync(d)) {
      const abs = join(d, nm);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else n += st.size;
    }
  };
  try { walk(dir); } catch { /* the clone is mid-write; the next tick re-reads */ }
  return n;
}

// A local git command in the import's clone, stdout collected as a Buffer up to
// `limit`. Bounded like every other child (childio.js), and in the stripped
// environment gitInvocation builds, so nothing configured for the operator —
// a filter driver, an attribute file — takes part.
function gitRead(dir, args, { input = null, limit, timeoutMs = 60_000 } = {}) {
  const inv = gitInvocation(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', [...GIT_SAFE, ...inv.args, '-C', dir, ...args], {
        env: inv.env,
        stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      });
    } catch {
      return resolve({ code: -1, raw: Buffer.alloc(0), truncated: false });
    }
    const io = collectCapped(child, { limit, tailBytes: 0, streams: 'stdout' });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(t); const { raw, truncated } = io.finishRaw(); resolve({ code, raw, truncated }); });
    child.on('error', () => { clearTimeout(t); resolve({ code: -1, raw: Buffer.alloc(0), truncated: false }); });
    if (input !== null) {
      child.stdin.on('error', () => { /* git exited early; 'close' reports it */ });
      child.stdin.end(input);
    }
  });
}

// What a `--no-checkout` clone would import, read from its objects: the files
// to keep (as {path, buffer}), what was skipped and why, and the commit they
// came from. Nothing is written outside .git, so what the remote's tree would
// expand to on disk never matters — `ls-tree -l` reads every blob's size from
// the objects, and only the blobs that will land are read (`cat-file --batch`),
// each within MAX_FILE and all within MAX_TOTAL. The bytes are the blobs as
// committed: no .gitattributes conversion, filter or working-tree-encoding,
// which is also what the git bridge carries (see gitbridge.js's
// BYTE_EXACT_ATTRIBUTES), so an imported project and its first pull agree.
async function readCloneTree(tmp) {
  const unreadable = { error: 'git clone failed: the cloned tree could not be read' };
  // The commit this project's files came from. It is the bridge's sync point,
  // and recording it is what gives the very FIRST push something to compare
  // against — without it, a project imported from a repository a colleague is
  // also working in has no way to tell their commits from its own until after a
  // pull, which is precisely the window in which the first push does damage.
  // A clone of an empty repository has no HEAD: it imports as an empty project,
  // and the bridge copes.
  const head = await gitRead(tmp, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { limit: 1024 });
  const sha = head.code === 0 ? head.raw.toString('utf8').trim() || null : null;
  const entries = [];
  // preSkipped for the git path, mirroring importZip's: a file this lane drops
  // for size still has to reach the one report the caller sees, or a user
  // migrating off Overleaf on the strength of a clean "done — N files" would
  // never learn their oversize figure did not come across.
  const skipped = [];
  if (!sha) return { entries, skipped, sha: null };
  // a tree's listing is ~100 bytes a file, so 64 MB is over half a million files
  const ls = await gitRead(tmp, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha], { limit: 64 * 1024 * 1024 });
  if (ls.code !== 0 || ls.truncated) return unreadable;
  // Running budget, mirroring importZip's `remaining` counter: without it this
  // lane buffered EVERY file up to MAX_FILE into `entries` with only
  // MAX_CLONE_BYTES (200 MB) as a ceiling, even though createProjectFromEntries
  // enforces the real 30 MB budget anyway — so a legitimately-cloned 150 MB
  // repo (all files individually small) sat fully in memory before being thrown
  // away at write time. Stop READING file content once the budget is spent; a
  // single truncation note is enough (matching importZip), so the listing halts
  // rather than reporting every remaining file one by one.
  let remaining = MAX_TOTAL;
  const wanted = [];
  const raw = ls.raw;
  for (let at = 0; at < raw.length;) {
    let end = raw.indexOf(0, at);
    if (end === -1) end = raw.length;
    const ent = raw.subarray(at, end);
    at = end + 1;
    const tab = ent.indexOf(9);
    if (tab === -1) continue;
    // <mode> SP <type> SP <oid> SP+ <size> TAB <path>
    const [mode, type, oid, size] = ent.subarray(0, tab).toString('latin1').split(/ +/);
    const nameBytes = ent.subarray(tab + 1);
    const rel = nameBytes.toString('utf8');
    // Silently dropped, as the working-tree walk this replaces dropped them: a
    // folder it never descended into (node_modules, a nested .svn), and
    // anything that is not a regular file. A symlink (120000) committed in
    // someone else's repository is a request to read THIS host's filesystem —
    // following one copied the target's bytes into the project, past the
    // file:// gate — and a submodule (a `commit` entry) has no content here.
    if (rel.split('/').some((c) => SKIP_DIRS.has(c))) continue;
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue;
    if (!Buffer.from(rel, 'utf8').equals(nameBytes)) { skipped.push({ path: rel, reason: 'file name is not valid UTF-8' }); continue; }
    // Charge the budget only for files that could actually LAND: a build
    // artifact or reserved name is discarded for free by
    // createProjectFromEntries's own acceptable() check, so charging it here
    // first let a repo's large committed .log/.aux/.bbl spend the whole 30MB
    // budget on bytes that were never going to be written, truncating real
    // sources that used to import whole.
    if (!acceptable(rel)) { skipped.push({ path: rel, reason: UNACCEPTABLE }); continue; }
    const bytes = Number(size);
    if (!Number.isSafeInteger(bytes) || bytes < 0) return unreadable;
    if (bytes > MAX_FILE) { skipped.push({ path: rel, reason: `larger than ${MAX_FILE} bytes` }); continue; }
    if (bytes > remaining) {
      skipped.push({ path: rel, reason: `the clone exceeded the ${MAX_TOTAL}-byte import budget before this file` });
      break;
    }
    remaining -= bytes;
    wanted.push({ path: rel, oid, size: bytes });
  }
  if (!wanted.length) return { entries, skipped, sha };
  // `<oid> blob <size>\n<bytes>\n` per object, in request order; a header is
  // under 100 bytes, so the cap below is exact enough to refuse a stream that
  // is not what was asked for rather than buffer it.
  const want = wanted.reduce((n, w) => n + w.size + 128, 0);
  const cat = await gitRead(tmp, ['cat-file', '--batch'], { input: wanted.map((w) => w.oid).join('\n') + '\n', limit: want });
  if (cat.code !== 0 || cat.truncated) return unreadable;
  let at = 0;
  for (const w of wanted) {
    const nl = cat.raw.indexOf(10, at);
    if (nl === -1) return unreadable;
    const [oid, type, size] = cat.raw.subarray(at, nl).toString('latin1').split(' ');
    if (oid !== w.oid || type !== 'blob' || Number(size) !== w.size || nl + 1 + w.size > cat.raw.length) return unreadable;
    entries.push({ path: w.path, buffer: Buffer.from(cat.raw.subarray(nl + 1, nl + 1 + w.size)) });
    at = nl + 1 + w.size + 1;
  }
  return { entries, skipped, sha };
}

// cred: optional {kind, username, secret} for a private repository. It is used
// for the clone and, by default, stored on the new project so the bridge can
// push back with the same identity. `persistCredential: false` is for the
// Overleaf migration lane below, where the credential is account-wide and
// must not be copied onto every project it touches.
export async function importGit(name, url, principal, cred = null, { persistCredential = true, timeoutMs = 120_000 } = {}) {
  const refusal = gitUrlRefusal(url);
  if (refusal) return { error: refusal };
  // the addresses the gate checked are the ones the clone connects to
  const gate = await gitHostPin(url);
  if (gate.error) return { error: gate.error };
  const pin = gate.pin;
  // tmp and inv are created INSIDE the semaphore callback, not before it: an
  // ssh credential is materialised by gitInvocation as a 0600 private-key
  // file on disk, and creating it before the slot is granted left it sitting
  // there for the whole queue wait rather than one clone's worth of time --
  // which, under the very contention the semaphore exists to create, can be
  // minutes.
  let tmp, inv;
  const res = await withCloneSlot(() => {
    tmp = mkdtempSync(join(tmpdir(), 'tf-git-'));
    inv = gitInvocation(cred, url, pin);
    return new Promise((resolve) => {
      // spawn THROWS on a control byte in an env value, quoting that value —
      // and TF_GIT_TOKEN is the credential. See gitbridge.js's git() for the
      // full reasoning; keep every failure inside the resolve contract.
      // --no-checkout: the clone holds objects only. The import never needs a
      // working tree — readCloneTree reads the blobs it keeps from the objects —
      // and a checkout here is what wrote a remote's zero-filled file out at
      // full size: 2 GB from a 2 MB clone, measured, between two samples of the
      // watchdog below and with the import then succeeding.
      let child;
      try {
        child = spawn('git', [...GIT_SAFE, ...inv.args, 'clone', '--depth', '1', '--no-checkout', url, tmp, '--quiet'], {
          env: inv.env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch {
        return resolve({ ok: false, err: 'git could not be started' });
      }
      // Bounded, like every other child this server spawns (childio.js). This
      // one was `err += d`, and its stderr is not ours: `--quiet` silences
      // git's progress, not the sideband-2 `remote:` lines a server chooses to
      // send, so an https remote could stream them for the whole two-minute
      // clone — heap the process never gets back, then a string at V8's
      // length limit going through redactSecrets and `.split('\n')` on the
      // event loop. 256 KB is the git bridge's stderr ceiling; the kept tail
      // is where git's own last word lands, which the message below quotes.
      const errIo = collectCapped(child, { limit: 256 * 1024, streams: 'stderr' });
      let oversize = false;
      const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      const sizer = setInterval(() => {
        // A synchronous tree walk on the one event loop that also serves every
        // live Yjs session is a stall each time it fires. The cap only has to
        // catch a runaway before it fills the disk over a ~120s clone, so 5s
        // costs nothing in protection and more than halves the stall frequency.
        if (dirBytes(tmp) > MAX_CLONE_BYTES) { oversize = true; child.kill('SIGKILL'); }
      }, 5000);
      const done = (ok, e) => { clearTimeout(t); clearInterval(sizer); resolve({ ok, err: e }); };
      child.on('close', (c) => {
        // and once at the end, as the bridge's git() does: a fast transfer
        // finishes between two samples
        if (!oversize && dirBytes(tmp) > MAX_CLONE_BYTES) oversize = true;
        done(c === 0 && !oversize && !errIo.truncated,
          oversize ? `repository is larger than ${MAX_CLONE_BYTES} bytes` : errIo.finish().text.trim());
      });
      child.on('error', (e) => done(false, String(e)));
    });
  });
  inv.cleanup();
  if (!res.ok) {
    rmSync(tmp, { recursive: true, force: true });
    // Full redacted stderr, not just importGit's own cooked one-liner below:
    // overleafHint (server/src/overleaf.js) needs the actual git output to
    // classify a rate limit or a projectHasDotGit marker, and `.pop()` below
    // throws away everything but the last line — which is where git's own
    // "remote: ..." detail usually lands.
    const stderr = redactSecrets(res.err);
    const auth = /authentication|permission denied|could not read username|publickey|403|repository not found/i.test(res.err);
    return {
      error: auth
        ? (cred ? 'git clone failed: the credential was refused for this repository' : 'git clone failed: this looks like a private repository — supply a token or SSH key')
        : 'git clone failed (check the URL): ' + redactSecrets(res.err.split('\n').pop() || 'unknown error'),
      stderr,
    };
  }
  // The commit this project's files came from, and those files, read from the
  // clone's objects before it is removed.
  const tree = await readCloneTree(tmp);
  if (tree.error) {
    rmSync(tmp, { recursive: true, force: true });
    return { error: tree.error };
  }
  const { entries, skipped, sha: clonedSha } = tree;
  rmSync(tmp, { recursive: true, force: true });
  const project = await createProjectFromEntries(name, entries, principal, `git ${url}`, skipped);
  if (clonedSha) await q.run('UPDATE projects SET git_base_sha=? WHERE id=?', clonedSha, project.id);
  // A clone has put the remote's tree in front of the user, which is exactly
  // what `git_pulled_at` records — and it was not being written here. Without
  // it, on an imported project the first pull re-adds a file the user deleted
  // (gitbridge.js reads "the project does not have it" as "the project never
  // had it" until this column is set) and the first push refuses to mirror that
  // same deletion. Both clear after one pull, so it is the import case alone.
  //
  // Withheld only when the import dropped something a PUSH could delete: that
  // file is still on the remote and absent here, so unlocking deletion
  // mirroring would delete it THERE, and the overwrite gate cannot catch it —
  // it refuses deletions of paths the remote MOVED since the base, and the base
  // is the sha just cloned, so nothing has.
  //
  // "Could delete" is asked with the bridge's own two predicates rather than a
  // restated list of extensions, so the two sides cannot drift: gitbridge.js's
  // push loop skips isBuildArtifact and diverts isUnaddressablePath into
  // `refused` before either can reach willDelete. So a committed `.aux`, a
  // `.bbl` kept for arXiv or a `.latexmkrc` — an entirely ordinary LaTeX repo,
  // and the majority of what `acceptable()` records — is safe to stamp over.
  // What is NOT is a file dropped for its SIZE (over MAX_FILE), the MAX_TOTAL
  // truncation, or a name neither predicate covers (a committed `.DS_Store`:
  // readCloneTree drops it, gitbridge's SKIP set does not).
  //
  // Known residue: `.svn`/`.hg` are dropped by readCloneTree SILENTLY, with no
  // skipped_files entry, and are not in gitbridge's SKIP either — a clone
  // carrying one is stamped as whole. Vanishingly rare in a git remote, and a
  // second flag threaded through the listing is not worth it. Symlinks are
  // safe without one: both lanes skip them.
  const atRisk = project.truncated
    || (project.skipped_files ?? []).some((s) => !isBuildArtifact(s.path) && !isUnaddressablePath(s.path));
  if (!atRisk) {
    await q.run("UPDATE projects SET git_pulled_at=datetime('now') WHERE id=?", project.id);
  }
  // The migration lane passes false: an Overleaf olp_ token is account-wide and
  // reaches every project the account can see, so storing it on N projects
  // multiplies one secret into N encrypted copies — and any member can repoint
  // git_remote, which would then offer that token to a host of their choosing.
  if (cred && persistCredential) {
    // Bind the credential to the origin it was issued for. Without this the row
    // carries no origin and the project's git_remote is still NULL, which is the
    // exact pair that let the first repoint keep the token (gitremote.js).
    const r = await setCredential(project.id, principal, cred, url);
    if (r.error) return { ...project, warning: 'project created, but the credential could not be stored: ' + r.error };
  }
  return project;
}
