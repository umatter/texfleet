// Per-project git credentials, and the environment every git call runs in.
//
// Before this file, git ran with the server's own environment — so it used
// whatever the OS account running the server could reach: ~/.git-credentials,
// ~/.ssh keys, an ssh-agent. On a laptop that quietly made private repos
// work; on a shared instance it meant every TexFleet user cloned and pushed as
// the operator. Now the environment is STRIPPED (no HOME of the operator's, no
// agent socket, no system gitconfig) and a project supplies its own identity:
// a token (GitHub fine-grained PAT, GitLab project token, …) or an SSH deploy
// key, stored encrypted at rest and injected into that project's git calls
// only.
//
// Encryption: AES-256-GCM. The key is TEXFLEET_SECRET if set, else a file
// generated once at <DATA_DIR>/secret.key (mode 0600) — zero-config on a
// laptop, an explicit secret in a deployment.
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import { spawnSync } from 'node:child_process';
import { q, audit, DATA_DIR } from './db.js';
import { redactSecrets } from './redact.js';

let KEY = null;
function key() {
  if (KEY) return KEY;
  if (process.env.TEXFLEET_SECRET) {
    KEY = createHash('sha256').update(process.env.TEXFLEET_SECRET).digest();
    return KEY;
  }
  const f = join(DATA_DIR, 'secret.key');
  if (!existsSync(f)) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(f, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  }
  KEY = createHash('sha256').update(readFileSync(f, 'utf8').trim()).digest();
  return KEY;
}
function encrypt(text) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(b64) {
  const buf = Buffer.from(b64, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

export const CRED_KINDS = ['token', 'ssh'];

// A C0/DEL byte anywhere in a credential is refused HERE, at the single writer,
// rather than only at the two import routes that already knew to check.
// child_process.spawn rejects an env value containing a NUL with a TypeError
// that quotes the offending value VERBATIM — and gitInvocation puts the secret
// in TF_GIT_TOKEN, so that throw carried the token itself. redactSecrets never
// saw it: the string was thrown, not returned, so it reached Fastify's default
// error handler and came back to the client as a 500 body, and went to the log.
// PUT /api/projects/:id/git/credential had no such check at all.
// An ssh key is a PEM: it is legitimately multi-line, and it is written to a
// 0600 FILE rather than into the environment, so newlines and tabs are allowed
// there and only the bytes that can truncate or corrupt the file are refused.
// A token is single-line by construction and goes into the environment, so it
// is held to the stricter rule — the same one the two import routes apply.
export function controlByteRefusal({ kind, username, secret }) {
  const strict = /[\x00-\x1f\x7f]/;
  const pem = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // everything but \t \n \r
  const re = kind === 'ssh' ? pem : strict;
  if (typeof secret === 'string' && re.test(secret)) {
    return 'the git credential contains control characters and cannot be used';
  }
  if (typeof username === 'string' && strict.test(username)) {
    return 'the git username contains control characters and cannot be used';
  }
  return null;
}

// {kind:'token', username?, secret} | {kind:'ssh', secret: privateKeyPem}
// `origin` is the scheme://host[:port] this credential is for, so gitremote.js
// can clear it when the remote moves off that host. Callers pass the remote URL
// they know about: the import route passes the URL it cloned, the credential
// route passes the project's current git_remote. null means unknown.
export async function setCredential(projectId, principal, { kind, username, secret }, remoteUrl = null) {
  if (!CRED_KINDS.includes(kind)) return { error: `kind must be one of ${CRED_KINDS.join(', ')}` };
  if (typeof secret !== 'string' || !secret.trim()) return { error: 'secret required' };
  const ctrl = controlByteRefusal({ kind, username, secret });
  if (ctrl) return { error: ctrl };
  if (kind === 'ssh' && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(secret)) {
    return { error: 'ssh credential must be a private key in PEM/OpenSSH form (-----BEGIN … PRIVATE KEY-----)' };
  }
  // GitHub accepts any username with a PAT; x-access-token is the documented
  // one and also what GitHub Apps use. GitLab wants oauth2 for OAuth tokens.
  const user = kind === 'token' ? (username?.trim() || 'x-access-token') : null;
  await q.run('DELETE FROM git_credentials WHERE project_id=?', projectId);
  await q.run('INSERT INTO git_credentials (project_id, kind, username, secret_enc, origin) VALUES (?, ?, ?, ?, ?)',
    projectId, kind, user, encrypt(secret.trim() + (kind === 'ssh' ? '\n' : '')), credentialOrigin(remoteUrl));
  // redacted: `username` sits beside a write-only secret and is the field a
  // token pasted into the wrong box lands in — and this row is readable by every
  // member, forever, since clearCredential deletes the credential but never the
  // audit trail. redact.js is the single definition of what a secret looks like.
  audit(principal, projectId, 'set_git_credential', redactSecrets(`${kind}${user ? ' as ' + user : ''}`));
  return { ok: true, ...(await describeCredential(projectId)) };
}

export async function clearCredential(projectId, principal) {
  await q.run('DELETE FROM git_credentials WHERE project_id=?', projectId);
  audit(principal, projectId, 'clear_git_credential', '');
  return { ok: true, credential: null };
}

// What the UI may see: never the secret.
export async function describeCredential(projectId) {
  const r = await q.get('SELECT kind, username, created_at, origin FROM git_credentials WHERE project_id=?', projectId);
  return { credential: r ? { kind: r.kind, username: redactSecrets(r.username ?? '') || null, set_at: r.created_at, origin: r.origin ?? null } : null };
}

export async function loadCredential(projectId) {
  const r = await q.get('SELECT kind, username, secret_enc FROM git_credentials WHERE project_id=?', projectId);
  if (!r) return null;
  try { return { kind: r.kind, username: r.username, secret: decrypt(r.secret_enc) }; }
  catch { return { error: 'stored git credential cannot be decrypted (TEXFLEET_SECRET changed?) — set it again' }; }
}

// A HOME for git that contains nothing of the operator's: no .gitconfig, no
// .git-credentials, no .ssh. known_hosts lives here so that accept-new pins
// a host on first contact and later changes are refused.
function gitHome() {
  const h = join(DATA_DIR, 'git-home');
  mkdirSync(join(h, '.ssh'), { recursive: true, mode: 0o700 });
  return h;
}

// `protocol://host[:port]` for a remote, or null when a token helper must not be
// offered at all — anything that is not http(s) (ssh authenticates with the key
// instead) or that does not parse. Lowercased host, no path, no userinfo: this
// string becomes a git config key, and it must describe exactly one origin.
export function credentialScope(remoteUrl) {
  try {
    const u = new URL(String(remoteUrl ?? ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!u.hostname) return null;
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch { return null; }
}

// The origin a credential is ISSUED FOR, for any remote shape — not just the
// http(s) ones credentialScope() answers for, because an ssh deploy key is also
// offered to whatever host the remote names. Used only for the clear-on-repoint
// comparison in gitremote.js; the git config KEY still comes from
// credentialScope(), which must stay http(s)-only.
export function credentialOrigin(remoteUrl) {
  const scope = credentialScope(remoteUrl);
  if (scope) return scope;
  const u = String(remoteUrl ?? '');
  const scp = /^[\w.-]+@([^:/]+):/.exec(u);          // git@host:owner/repo
  if (scp) return `ssh://${scp[1].toLowerCase()}`;
  try {
    const p = new URL(u);
    return p.hostname ? `${p.protocol}//${p.host.toLowerCase()}` : null;
  } catch { return null; }
}

// The environment and extra args for ONE git invocation. `remoteUrl` is the
// remote this call talks to — the token helper is scoped to it, so a credential
// can only ever be offered to the host the project configured. `cleanup()` must
// run afterwards: an ssh key is materialised as a 0600 file for the call.
//
// `pin` is what importer.js's gitHostPin checked — `{host, port, scheme,
// addresses}` — and makes git connect to those addresses instead of resolving
// the name a second time, which is what a DNS-rebinding host relies on. The
// https half needs git >= 2.37 (gitPinNotice below); the ssh half does not.
export function gitInvocation(cred, remoteUrl = null, pin = null) {
  const home = gitHome();
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    // no agent, no default keys: without a project credential, ssh fails fast
    // instead of trying the operator's identity
    GIT_SSH_COMMAND: `ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityFile=/nonexistent -o UserKnownHostsFile=${join(home, '.ssh', 'known_hosts')} -o StrictHostKeyChecking=accept-new`,
  };
  // start from an empty helper list, so nothing configured on the machine is consulted
  const args = ['-c', 'credential.helper='];
  let tmp = null;
  if (cred?.kind === 'token') {
    // Scope the helper to the ORIGIN of the remote this invocation is for. An
    // unscoped `credential.helper` answers for EVERY host git contacts, so a
    // member who points git_remote at a host they control and presses Push had
    // the project's token delivered to it as HTTP Basic auth — the secret the
    // API is so careful never to return, leaving by a different door. It also
    // closes the redirect case: a 302 to another host no longer matches.
    const scope = credentialScope(remoteUrl);
    if (scope) {
      env.TF_GIT_USER = cred.username || 'x-access-token';
      env.TF_GIT_TOKEN = cred.secret;
      // the helper reads the secret from the environment, so it never appears in argv or on disk
      args.push('-c', `credential.${scope}.helper=!f() { printf "username=%s\\npassword=%s\\n" "$TF_GIT_USER" "$TF_GIT_TOKEN"; }; f`);
      // git only consults a URL-scoped helper once it knows the request needs
      // auth for that exact context; useHttpPath keeps the match host-wide
      args.push('-c', `credential.${scope}.useHttpPath=false`);
    }
  } else if (cred?.kind === 'ssh') {
    tmp = mkdtempSync(join(tmpdir(), 'tf-key-'));
    const kf = join(tmp, 'id');
    writeFileSync(kf, cred.secret, { mode: 0o600 });
    chmodSync(kf, 0o600);
    env.GIT_SSH_COMMAND = env.GIT_SSH_COMMAND.replace('-o IdentityFile=/nonexistent', `-i ${kf}`);
  }
  // Only address literals and a DNS-shaped name ever reach these strings:
  // GIT_SSH_COMMAND is run through a shell. gitHostPin refuses anything else
  // first; this is the second gate, and it drops the pin rather than quoting.
  const addrs = (pin?.addresses ?? []).filter((a) => isIP(a) !== 0);
  if (addrs.length && /^[a-z0-9_.-]+$/i.test(pin.host ?? '') && Number.isInteger(pin.port)) {
    if (pin.scheme === 'ssh') {
      // HostKeyAlias keeps known_hosts keyed by the NAME, so accept-new still
      // pins the host's key and a changed key is still refused.
      env.GIT_SSH_COMMAND += ` -o HostName=${addrs[0]} -o HostKeyAlias=${pin.host}`;
    } else {
      // libcurl's CURLOPT_RESOLVE, `host:port:addr[,addr]`; git ≥ 2.37, which
      // index.js checks at boot — an older git ignores the key (gitPinNotice).
      args.push('-c', `http.curloptResolve=${pin.host}:${pin.port}:${addrs.map((a) => (a.includes(':') ? `[${a}]` : a)).join(',')}`);
    }
  }
  return { env, args, cleanup: () => { if (tmp) rmSync(tmp, { recursive: true, force: true }); } };
}

// The https half of the pin above is a config key git learned in 2.37. An
// older git ignores an unknown `-c` key without a word, so every https clone,
// fetch and push resolves the name again when it connects — the rebinding
// window the pin closes — and nothing said so: the docs presented the pin as
// unconditional, and a host install on a distribution shipping git 2.34 has
// exactly that git. The ssh half (`HostName` in GIT_SSH_COMMAND) does not
// depend on git's version. Checked once, at boot (index.js), from `git
// --version`; this returns the warning to print, or null when git pins.
export const PIN_MIN_GIT = [2, 37];
export function gitPinNotice(versionText) {
  const m = /^git version ((\d+)\.(\d+)\S*)/.exec(String(versionText ?? '').trim());
  if (!m) {
    return `could not read git's version${versionText ? ` (${String(versionText).trim().slice(0, 80)})` : ''}: `
      + `https git remotes are pinned to the addresses the SSRF check approved only by git ${PIN_MIN_GIT.join('.')} or later, `
      + 'so DNS-rebinding protection for https remotes cannot be confirmed';
  }
  const major = Number(m[2]), minor = Number(m[3]);
  if (major > PIN_MIN_GIT[0] || (major === PIN_MIN_GIT[0] && minor >= PIN_MIN_GIT[1])) return null;
  return `git ${m[1]} is older than ${PIN_MIN_GIT.join('.')}: https git remotes are NOT pinned to the addresses the SSRF check approved, `
    + 'so git resolves the name again when it connects and a DNS-rebinding host can answer that second lookup with a private address '
    + `(ssh remotes are still pinned). Install git ${PIN_MIN_GIT.join('.')} or later.`;
}
export function gitVersionText() {
  try {
    const r = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH } });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}
