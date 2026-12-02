// Compile sandbox: wrap latexmk in bubblewrap so TeX sees only the project.
//
// -no-shell-escape stops TeX from RUNNING things; it does nothing about what
// TeX can READ. \input{/etc/hostname}, \openin on any path the server process
// can see — the contents land in the PDF, and every project member (and any
// agent with the compile scope) can ask for that. Measured before this file
// existed: `\input{/etc/hostname}` typeset the host name into the PDF.
//
// bwrap gives the compile a mount namespace with TeX Live read-only, the
// project directory read-write at /work, a private /tmp, and nothing else —
// no network, no other PIDs, none of the server's data dir or the operator's
// home. Overhead is a few ms; it needs no daemon and no privileges beyond
// unprivileged user namespaces (the default on current distros).
//
// TEXFLEET_SANDBOX:  auto (default) — use bwrap if present; without it, run
//                    unsandboxed with a one-time warning ONLY when the server
//                    is bound to loopback, and refuse to compile otherwise;
//                    1 — required everywhere;  0 — off.
//
// The auto rule is what makes the safe setting not depend on anyone
// remembering a variable at deploy time: a laptop degrades with a warning, a
// server that other people can reach does not degrade at all.
//
// A MARKDOWN root is the one exception to all three settings: it compiles only
// when the sandbox is actually in use, `0` included. pandoc dereferences three
// metadata keys as filesystem paths — `bibliography:`, `csl:` and
// `citation-abbreviations:` — and it does so without kpathsea, so TeX's own
// openin_any never sees them — and openin_any is `a` in TeX Live anyway
// (measured: `kpsewhich -var-value openin_any`), so it governs little on the
// LaTeX side either, which is why the namespace is the boundary for both.
// frontmatter.js scans the source for a traversing value first, but that
// scanner is a line-oriented approximation of YAML and cannot be made complete
// — a value carried by an anchor defined on some other key never appears on a
// scanned key line at all. Under bwrap the class is unreachable by construction:
// only the project's own files dir is bound, so a sibling project under
// TEXFLEET_DATA is not in the namespace however the path is spelled. Without
// bwrap the scanner would be the only thing standing there, and it is not
// strong enough to be that. Hence the refusal rather than a degradation.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const MODE = process.env.TEXFLEET_SANDBOX ?? 'auto';
const HOST = process.env.HOST || '127.0.0.1';
// A loopback BIND is not the same as a loopback-only SERVER. The deployment
// docs/security-deployment.md tells an operator to build ("Running it for
// others") is a TLS-terminating proxy in front of :3000 with HOST left at its
// default — so the instance is reachable by everyone while HOST still reads
// 127.0.0.1, and the auto rule degraded to an UNSANDBOXED compile on exactly
// the deployment whose own documentation promises it "refuses to compile at
// all". Either proxy variable is the operator saying something in front of this
// process serves other people; neither has any other reason to be set.
//
// ANY non-empty value counts. The test used to be `=== '1'`, which recognised
// only one of the spellings the server itself accepts: index.js reads
// TEXFLEET_TRUST_PROXY as a hop COUNT or a CIDR/address list ('2',
// '10.0.0.0/8', a comma list), and CLAUDE.md documents it that way — so on the
// commonest proxied deployments this classified the instance as loopback-only
// and degraded a LaTeX compile to an unsandboxed one, which is exactly the
// deployment the docs promise a refusal for.
//
// '0', 'false' and an empty value are read as NOT proxied. index.js already
// resolves TEXFLEET_TRUST_PROXY=0 to Fastify's trustProxy: 0 — trust no hops —
// so an operator who writes it means "off", and the safe reading of an
// ambiguous value is not worth refusing a laptop's compiles over.
//
// This is deliberately WIDER than the other readers of these variables, and
// they do not agree in every case. auth.js's cookie `secure` flag and
// index.js's HSTS header both test TEXFLEET_SECURE_COOKIES === '1', so
// TEXFLEET_SECURE_COOKIES=true is proxied HERE while the cookie is not Secure
// and HSTS is off THERE. That disagreement is one-way and the safe way round —
// this module errs toward requiring the sandbox — so it is left as it is
// rather than narrowed to match. ('false' is dead as a TEXFLEET_TRUST_PROXY
// value: Fastify throws `invalid IP address: false` at construction, so the
// process never reaches a compile. It is live for TEXFLEET_SECURE_COOKIES.)
const proxyDeclared = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false';
};
const PROXIED = proxyDeclared(process.env.TEXFLEET_TRUST_PROXY)
  || proxyDeclared(process.env.TEXFLEET_SECURE_COOKIES);
const LOOPBACK = !PROXIED
  && (HOST === 'localhost' || HOST === '::1' || HOST === '[::1]' || /^127\./.test(HOST));

// index.js's startup line has to describe the compile that sandboxRefusal()
// will actually make, and it was computing its own `loopback(HOST)` — which
// ignores PROXIED and so can now say "compiles run unsandboxed on this
// loopback-only server" about an instance where the next compile is refused.
// Exported so that line asks this module rather than restating its rule, the
// same discipline it already follows for sandboxDecision.
export function sandboxLoopback() {
  return LOOPBACK;
}

// Sandbox mount point: where the project root is bound inside the sandbox.
// Synctex records paths relative to this mount, so synctexEdit must re-root them.
export const WORK_MOUNT = '/work';

// Host paths TeX needs, bound read-only IF they exist. /usr carries the
// binaries and texmf-dist on Debian/Ubuntu/Fedora; the /opt and /usr/local
// entries cover a vanilla TeX Live install; /var/lib/texmf holds Debian's
// generated formats; /etc gets only the pieces TeX and fontconfig read — not
// the whole directory.
const RO = [
  '/usr', '/opt/texlive', '/usr/local/texlive',
  '/var/lib/texmf', '/var/cache/fontconfig',
  '/etc/texmf', '/etc/fonts', '/etc/ld.so.cache', '/etc/alternatives',
  '/etc/passwd', // getpwuid() in perl/latexmk; contents are not secret
];

let available = null;
let reason = null;      // why not, when available === false
let warned = false;

// "Is bwrap installed" and "can bwrap do its job here" are DIFFERENT questions,
// and only the second one matters. On a host they coincide, which is why this
// probed `--version` for a long time. Inside a container they do not: Docker's
// default seccomp profile blocks the namespace-creating clone(), the
// docker-default AppArmor profile denies the mounts, and masked /proc paths
// stop a fresh procfs mounting over them — all three while leaving
// `bwrap --version` perfectly happy.
//
// The cost of asking the wrong question was a container that printed
// `compile sandbox: bubblewrap` at boot and then failed every compile with a
// raw bwrap error and no explanation, or none at all. So the probe is now the
// real thing: unshare everything and mount /proc and /dev, which is what the
// production invocation does. `--ro-bind / /` is deliberately the most
// permissive bind possible — this asks about namespaces, not about paths, and
// a false negative here would refuse compiles on a working host.
//
// Memoised, so it costs one fork per process.
export function sandboxAvailable() {
  if (available !== null) return available;
  if (MODE === '0') { reason = 'off'; return (available = false); }
  const v = spawnSync('bwrap', ['--version'], { stdio: 'ignore' });
  if (v.error || v.status !== 0) { reason = 'not-installed'; return (available = false); }
  const probe = spawnSync('bwrap', [
    '--unshare-all', '--die-with-parent',
    '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev',
    'true',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (!probe.error && probe.status === 0) return (available = true);
  // A failed probe is only evidence of a namespace problem if the namespace is
  // what failed. `true` is resolved through PATH inside the sandbox, so a host
  // without it (or with an empty PATH) fails at execvp having ALREADY built
  // the namespace successfully — concluding 'cannot-unshare' there would newly
  // refuse compiles on a machine where they have always worked, which is a
  // worse failure than the one this probe exists to catch. bwrap names that
  // case in its own message, so treat only the others as conclusive.
  const err = String(probe.stderr ?? '');
  if (/execvp/.test(err)) return (available = true);
  reason = 'cannot-unshare';
  return (available = false);
}

// 'off' | 'not-installed' | 'cannot-unshare', or null while the sandbox is
// usable. Only meaningful after sandboxAvailable() has run.
export function sandboxReason() {
  return available === false ? reason : null;
}

// Why a Markdown root cannot compile without the sandbox. Split out so the two
// spellings differ only in the cause and the remedy, and so neither can drift
// from the other.
const MD_WHY = 'pandoc reads the bibliography:, csl: and '
  + 'citation-abbreviations: metadata keys as filesystem paths, without the path '
  + "restrictions TeX applies to \\input, and the sandbox's mount namespace is "
  + "what keeps those reads inside this project. TexFleet's own front-matter "
  + 'check runs first, but it reads YAML by line and cannot cover every '
  + 'spelling, so it is not enough on its own.';

// What an operator can actually DO about it. Deliberately not "keep the root
// as .tex": a repository imported with no LaTeX file in it has no .tex to keep,
// so that advice is unachievable for exactly the projects most likely to hit
// this. Installing bubblewrap is the remedy that always exists.
const MD_FIX = 'A LaTeX root is unaffected, so pointing this project at a .tex '
  + 'root also works if it has one.';

// Why a Typst root cannot compile without the sandbox either. The shape of the
// argument is the Markdown one, but the mechanism is different and worth
// stating separately.
//
// typst confines a document's own reads to the project root: `..` is refused
// outright and an absolute path is re-rooted (`#read("/etc/hostname")` looks
// for <root>/etc/hostname). That is genuinely stronger than pandoc, and it is
// still not a boundary, because the check is LEXICAL — measured on 0.15.1, a
// symlink inside the root is followed straight out of it and its target was
// typeset into the PDF. Upstream has had that open since 2024 (typst/typst
// #5454). store.js refuses to create or import a symlink, so a project should
// not contain one; "should not" is the same standing frontmatter.js has, and
// the mount namespace is what turns it into "cannot".
//
// The second reason is unconditional and does not depend on any bug: typst
// resolves `#import "@preview/..."` over the NETWORK at compile time and caches
// it under $HOME, which for a compile is the project directory. Unsandboxed,
// a document therefore reaches the internet and writes what it fetched into the
// author's source tree, outside store.js — no audit row, no proposal routing,
// no CRDT. --unshare-all is what stops both.
const TY_WHY = 'typst confines a document to its project root lexically, but '
  + 'follows a symlink straight out of it (typst/typst#5454), and the '
  + "sandbox's mount namespace is what makes that unreachable rather than "
  + 'merely unspelled. Unsandboxed, a compile also fetches @preview packages '
  + 'over the network and writes them into the project.';

// The whole compile-may-proceed decision, as a pure function of the four
// things that decide it. Exported so the regression suite can drive the matrix
// directly instead of re-launching a server per cell — the same reason
// rootdetect.js's pickRootFile is a pure function. sandboxRefusal() below is
// the only production caller and supplies the module-level values.
//
// `available` means bwrap is present and usable. `sandboxAvailable()` already
// folds MODE '0' in and returns false for it; this function folds it in again
// via `inUse`, so a caller that passes a raw `bwrap --version` probe instead
// gets the same answers. `host` only ever reaches the message text.
//
// Returns a refusal string, or null to proceed.
// `cause` names WHY the sandbox is unavailable and defaults to 'not-installed',
// which is the only case that existed before and the reason every string below
// is byte-for-byte what it always was under the default. 'cannot-unshare' —
// bwrap present but unable to create a namespace, which in practice means a
// container run without the right --security-opt flags — swaps the opening
// clause and appends the fix, because "install bubblewrap" is useless advice
// to someone who already has it.
// `format` is the modern input ('latex' | 'markdown' | 'typst'). `markdown` is
// kept because it was the whole vocabulary when there were two formats and the
// regression matrix drives this function directly with it; a caller that passes
// only `markdown` gets byte-identical answers to the ones it always got.
export function sandboxDecision({ mode, available, loopback, markdown = false, format = null, host = '', cause = 'not-installed' }) {
  const fmt = format ?? (markdown ? 'markdown' : 'latex');
  const inUse = mode !== '0' && available;
  if (inUse) return null;

  const ABSENT = cause === 'cannot-unshare'
    ? 'bubblewrap (bwrap) is installed but cannot create a namespace on this system'
    : 'bubblewrap (bwrap) is not installed';
  const FIX = cause === 'cannot-unshare' ? 'Enable it' : 'Install bubblewrap';
  const HINT = cause === 'cannot-unshare'
    ? ' In a container this needs --security-opt seccomp=unconfined, --security-opt apparmor=unconfined and --security-opt systempaths=unconfined; docker-compose.yml sets all three. On a host, check that unprivileged user namespaces are permitted.'
    : '';

  // Markdown: no degradation path at all, including under TEXFLEET_SANDBOX=0.
  // That is a deliberate narrowing of what 0 means, so say so.
  if (fmt === 'markdown') {
    return mode === '0'
      ? `TEXFLEET_SANDBOX=0 turns the compile sandbox off, but a Markdown root requires it — refusing to compile. ${MD_WHY} Install bubblewrap (bwrap) and unset TEXFLEET_SANDBOX. ${MD_FIX}`
      : `${ABSENT} and a Markdown root requires the compile sandbox — refusing to compile. ${MD_WHY} ${FIX}. ${MD_FIX}${HINT}`;
  }

  // Typst: the same no-degradation rule as Markdown, for the reasons in TY_WHY.
  if (fmt === 'typst') {
    return mode === '0'
      ? `TEXFLEET_SANDBOX=0 turns the compile sandbox off, but a Typst root requires it — refusing to compile. ${TY_WHY} Install bubblewrap (bwrap) and unset TEXFLEET_SANDBOX. ${MD_FIX}`
      : `${ABSENT} and a Typst root requires the compile sandbox — refusing to compile. ${TY_WHY} ${FIX}. ${MD_FIX}${HINT}`;
  }

  // LaTeX: unchanged. auto on a non-loopback bind behaves as 1.
  const required = mode === '1' || (mode === 'auto' && !loopback);
  if (!required) return null;
  return mode === '1'
    ? `TEXFLEET_SANDBOX=1 but ${ABSENT} — refusing to compile unsandboxed${HINT}`
    : `${ABSENT} and the server is bound to ${host}, reachable from the network — refusing to compile unsandboxed. ${FIX} (or set TEXFLEET_SANDBOX=0 to accept that any project can read this machine's files).${HINT}`;
}

// Whether a compile may proceed at all. Returns an error string when the
// sandbox is required and missing; null otherwise.
export function sandboxRefusal({ markdown = false, format = null } = {}) {
  const ok = sandboxAvailable();
  const refusal = sandboxDecision({
    mode: MODE, available: ok, loopback: LOOPBACK, markdown, format, host: HOST,
    cause: sandboxReason() ?? 'not-installed',
  });
  if (refusal) return refusal;
  if (MODE !== '0' && !ok && !warned) {
    warned = true;
    const why = sandboxReason() === 'cannot-unshare'
      ? 'bubblewrap (bwrap) is installed but cannot create a namespace here (in a container, see docs/deployment.md)'
      : 'bubblewrap (bwrap) not found';
    console.warn(`[warn] ${why}: compiles run UNSANDBOXED, so a project can \\input any file this process can read. Install bubblewrap, or set TEXFLEET_SANDBOX=0 to silence this.`);
  }
  return null;
}

// Turn {cmd, args, cwd, env} for a compile into the same thing wrapped in
// bwrap. `cwd` is the project's files dir; inside it is /work.
//
// `chdirRel` runs the command in a SUBDIRECTORY of the project while still
// binding the whole project at /work. latexmk does this for itself with -cd;
// pandoc has no equivalent, and it must: `bibliography:` and `csl:` in a
// document's front matter resolve against pandoc's working directory, so a
// root file in a subdirectory fails with exit 99 ("File refs.bib not found in
// resource path") if pandoc runs at the project root. Binding the project
// rather than the subdirectory is what keeps `../shared/refs.bib` working.
// The TeX policy every compile runs under, sandboxed or not. It used to live
// entirely inside the bwrap branch below, so the UNSANDBOXED path — an
// explicitly supported mode (bwrap absent on a loopback-only bind, or
// TEXFLEET_SANDBOX=0) — got none of it:
//
//   * HOME is the project directory (compiler.js sets it), so kpathsea's
//     per-user trees resolved INSIDE the project: TEXMFHOME -> <project>/texmf,
//     TEXMFCONFIG/TEXMFVAR -> <project>/.texlive*/. A project could therefore
//     supply its own texmf tree to a build running on the host filesystem.
//   * openout_any / openin_any were inherited from the host's texmf.cnf. TeX
//     Live ships `p`, which is safe, but a site that sets `a` silently lifts
//     every path restriction — and unsandboxed there is no namespace behind it.
//     Pinning them here makes the policy TexFleet's rather than the host's.
const TEX_POLICY = {
  TEXMFHOME: '/nonexistent',
  TEXMFVAR: '/tmp/texmf-var',
  TEXMFCONFIG: '/tmp/texmf-config',
  // openout_any only. `p` is what TeX Live already ships, so pinning it changes
  // nothing on a stock install and takes the setting out of the host's hands on
  // one that overrode it to `a`. Measured: it does NOT block writing into the
  // dot-prefixed .texfleet build directory, so the Markdown pipeline is fine.
  //
  // openin_any is deliberately NOT pinned. TeX Live ships `a`, and `p`/`r` both
  // refuse to READ a dot-prefixed component — which is exactly what a Markdown
  // compile does when latexmk opens `./.texfleet/<root>.tex`. Measured: pinning
  // it breaks every Markdown project with "I can't find file". Reads are the
  // mount namespace's job anyway, which is the same reason a Markdown root is
  // refused outright when bubblewrap is not in use (see sandboxDecision).
  openout_any: 'p',
};

// Per-tool policy for typst, applied for the same reason TEX_POLICY is: HOME is
// the project directory, so every default that hangs off $HOME resolves INSIDE
// the author's source tree. Measured: one `#import "@preview/cetz"` deposited
// 612 KB of third-party .typ under <project>/.cache/typst — files store.js never
// saw, which the compile's own source fingerprint then reports as the build
// having rewritten the project. Pinned at the private /tmp, they cannot.
//
// This does not MAKE @preview work: the namespace has no network, so an
// uncached package still fails (loudly, naming the URL). It makes the failure
// the only consequence.
const TYPST_POLICY = {
  TYPST_PACKAGE_CACHE_PATH: '/tmp/typst-cache',
  TYPST_PACKAGE_PATH: '/tmp/typst-packages',
};

// `readOnlyProject` binds the project read-only and makes only `writableRel`
// (the reserved build directory) writable. Typst is the one toolchain that can
// run this way: its language has no file-writing primitive at all, so the only
// thing a compile writes is the output path it was handed. LaTeX cannot — TeX
// writes .aux, .toc and friends beside the source, and the whole `-outdir`
// argument exists because it writes them wherever it is allowed to.
//
// `extraRo` binds host paths that are not already under one of the RO roots.
// It exists because typst is not packaged for Debian or Ubuntu, so unlike
// latexmk and pandoc it may legitimately live outside /usr — see typstBin().
export function sandboxed({ cmd, args, cwd, env, chdirRel = '', readOnlyProject = false, writableRel = [], extraRo = [] }) {
  // The caller derives this from root_file, which safePath has already
  // validated — but this function hands it to --chdir, so it re-checks rather
  // than trusting the caller. Anything suspicious degrades to the project root.
  const rel = String(chdirRel ?? '');
  const safeRel = (!rel || rel.startsWith('/') || rel.split('/').includes('..')) ? '' : rel;
  const localCwd = safeRel ? join(cwd, safeRel) : cwd;
  if (!sandboxAvailable()) {
    // Unsandboxed: no /tmp of our own, so point the writable trees at the real
    // temp dir rather than at the project (which is what HOME resolves to).
    return {
      cmd, args, cwd: localCwd,
      env: {
        ...env, ...TEX_POLICY, ...TYPST_POLICY,
        TEXMFVAR: join(tmpdir(), 'texfleet-texmf-var'),
        TEXMFCONFIG: join(tmpdir(), 'texfleet-texmf-config'),
        // A Typst root never reaches this branch (sandboxDecision refuses it
        // outright), but the pin costs nothing and keeps the two paths honest.
        TYPST_PACKAGE_CACHE_PATH: join(tmpdir(), 'texfleet-typst-cache'),
        TYPST_PACKAGE_PATH: join(tmpdir(), 'texfleet-typst-packages'),
      },
    };
  }
  const b = ['--unshare-all', '--die-with-parent', '--new-session'];
  for (const p of RO) if (existsSync(p)) b.push('--ro-bind', p, p);
  for (const p of extraRo) if (p && existsSync(p)) b.push('--ro-bind', p, p);
  // merged-/usr hosts have /bin -> usr/bin etc.; reproduce the symlink rather
  // than binding twice. Non-merged hosts get the real directories read-only.
  for (const d of ['/bin', '/sbin', '/lib', '/lib64', '/lib32']) {
    if (!existsSync(d)) continue;
    if (lstatSync(d).isSymbolicLink()) b.push('--symlink', 'usr' + d, d);
    else b.push('--ro-bind', d, d);
  }
  // The project itself. Read-only when the toolchain provably does not write
  // into it; the writable exceptions are layered on top afterwards, which is
  // the order bwrap resolves them in.
  b.push(readOnlyProject ? '--ro-bind' : '--bind', cwd, WORK_MOUNT);
  for (const rel of writableRel) {
    const r = String(rel ?? '');
    if (!r || r.startsWith('/') || r.split('/').includes('..')) continue;
    b.push('--bind', join(cwd, r), join(WORK_MOUNT, r));
  }
  b.push('--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev',
    '--chdir', join(WORK_MOUNT, safeRel), '--clearenv');
  const inner = {
    ...env,
    HOME: WORK_MOUNT,
    // kpathsea's per-user trees default to $HOME/.texliveYYYY — that is now the
    // project dir, so point them at the private /tmp instead of littering it.
    // openout_any/openin_any come from TEX_POLICY for the same reason they are
    // applied on the unsandboxed path: the policy is ours, not the host's.
    ...TEX_POLICY,
    ...TYPST_POLICY,
  };
  for (const [k, v] of Object.entries(inner)) if (v !== undefined) b.push('--setenv', k, String(v));
  return withRlimits('bwrap', [...b, cmd, ...args], cwd);
}

// ---- resource ceilings on the compile child ----
//
// bwrap builds mount, network, PID, IPC and user namespaces and NOTHING else —
// no cgroup, no rlimits. So a pathological pdflatex, typst or pandoc allocates
// until the HOST is out of memory, and the kernel then picks the largest RSS to
// kill, which on this box is node: every editor's session, to punish one
// document. `prlimit` puts a ceiling on the child without touching the server.
//
// Two limits, and deliberately not a third. RLIMIT_AS bounds address space and
// RLIMIT_FSIZE bounds any single file the build writes. RLIMIT_NPROC is NOT set:
// it counts every process of the real UID, not of this process tree, so a value
// low enough to matter would stop the SERVER spawning anything at all. Process
// count is bwrap's PID namespace plus the container's own pids_limit.
//
// The limits are the CHILD's. Never apply --as to the server: V8 reserves
// address space far beyond its heap and dies under it.
const MEM_MB = Number(process.env.TEXFLEET_COMPILE_MEM_MB ?? 4096);
const FSIZE_MB = Number(process.env.TEXFLEET_COMPILE_FSIZE_MB ?? 512);

let prlimitOk = null;
function prlimitAvailable() {
  if (prlimitOk !== null) return prlimitOk;
  // Probe rather than assume: prlimit comes from util-linux, which is Required
  // in Debian and therefore present in the image, but a host install may differ
  // and a missing ceiling must degrade to no ceiling rather than to no compile.
  prlimitOk = spawnSync('prlimit', ['--version'], { stdio: 'ignore' }).status === 0;
  return prlimitOk;
}

export function withRlimits(cmd, args, cwd) {
  if (!(MEM_MB > 0 || FSIZE_MB > 0) || !prlimitAvailable()) return { cmd, args, cwd, env: {} };
  const pre = [];
  if (MEM_MB > 0) pre.push(`--as=${MEM_MB * 1024 * 1024}`);
  if (FSIZE_MB > 0) pre.push(`--fsize=${FSIZE_MB * 1024 * 1024}`);
  return { cmd: 'prlimit', args: [...pre, cmd, ...args], cwd, env: {} };
}

// What a build killed by one of those limits looks like, so the panel does not
// show `failed` over an empty log.
//
// The signal is NOT the way to detect it, which is the first thing measured
// here: prlimit wraps bwrap wraps latexmk, and the limit kills the innermost
// pdflatex — so the child this server waits on exits with a code, not a signal.
// What is observable differs by limit, and only one of them is legible:
//
//   RLIMIT_FSIZE — latexmk relays `File size limit exceeded (core dumped)`.
//   RLIMIT_AS    — nothing. Measured at 32 MB and at 256 MB, the run produced
//                  no matching output at all; perl or TeX simply fails to start.
//                  So it can only be offered as a POSSIBILITY on an otherwise
//                  silent failure, never asserted.
export function rlimitHint({ signal, out } = {}) {
  if (FSIZE_MB > 0 && (signal === 'SIGXFSZ' || /File size limit exceeded/i.test(out ?? ''))) {
    return `The build tried to write a file larger than ${FSIZE_MB} MB and was stopped (TEXFLEET_COMPILE_FSIZE_MB).`;
  }
  return null;
}

// The last word on a failed build that said nothing at all — after the log, the
// .blg and the toolchain's own output have all come up empty. Better a line
// naming the exit code and what could have caused it than an empty list.
export function silentFailureHint(code) {
  return `The build failed (exit ${code}) and produced no diagnostic. If the document is large or loads many packages, it may have exceeded the ${MEM_MB} MB address-space limit (TEXFLEET_COMPILE_MEM_MB), which is not reported by the toolchain.`;
}
