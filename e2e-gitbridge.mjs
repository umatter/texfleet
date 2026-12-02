// E2E git bridge: push project -> bare remote; edit in an external clone and
// push there; pull into TexFleet -> change lands through the CRDT path.
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Base URL of the server under test. Defaults to the matrix's :3000 so nothing
// changes for an existing invocation; scripts/e2e-matrix.sh sets it when PORT
// is overridden, which is what lets the matrix run beside a dev server.
const TF_BASE = process.env.TF_URL ?? 'http://localhost:3000';

const loginRes = await fetch(`${TF_BASE}/api/auth/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'alice@example.com', password: 'texfleet-dev-1' }),
});
const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
const api = async (path, opts = {}) => {
  const r = await fetch(`${TF_BASE}` + path, {
    headers: { 'content-type': 'application/json', cookie },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return r.json();
};

const projects = await api('/api/projects');
const project = projects.find((p) => p.name === 'Cloned Article') ?? projects[0];
console.log('project:', project.name);

// bare remote + configure
const bare = mkdtempSync(join(tmpdir(), 'tf-bare-'));
execSync(`git init -q --bare -b main ${bare}`);
await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { git_remote: `file://${bare}` } });

// push
const push1 = await api(`/api/projects/${project.id}/git/push`, {
  method: 'POST', body: { message: 'Initial sync from TexFleet' },
});
console.log('push 1:', push1.pushed === true, '· commit', push1.commit, '· files', push1.files);

// external clone sees the files with attribution
const clone = mkdtempSync(join(tmpdir(), 'tf-clone-'));
execSync(`git clone -q file://${bare} ${clone}`);
const log1 = execSync(`git -C ${clone} log --format='%an|%s' -1`).toString().trim();
console.log('commit attributed:', log1.includes('alice via TexFleet'), '·', log1);

// idempotent push
const push2 = await api(`/api/projects/${project.id}/git/push`, { method: 'POST', body: {} });
console.log('no-op push detected:', push2.pushed === false);

// collaborator edits outside TexFleet and pushes
const rootFile = project.root_file;
const p = join(clone, rootFile);
writeFileSync(p, readFileSync(p, 'utf8').replace('\\begin{document}',
  '\\begin{document}\n% edited outside TexFleet, arrived via git pull'));
execSync(`git -C ${clone} -c user.name=externalbruno -c user.email=b@x add -A && git -C ${clone} -c user.name=externalbruno -c user.email=b@x commit -qm 'external edit' && git -C ${clone} push -q origin main`);

// pull into TexFleet
const pull = await api(`/api/projects/${project.id}/git/pull`, { method: 'POST', body: {} });
console.log('pull:', pull.ok === true, `· +${pull.added} ~${pull.updated} @ ${pull.commit}`);
const content = (await api(`/api/projects/${project.id}/file?path=${rootFile}`)).content;
console.log('external edit landed in project:', content.includes('arrived via git pull'));

// snapshot was taken before the pull; audit shows both directions
const snaps = await api(`/api/projects/${project.id}/snapshots`);
console.log('pre-pull snapshot exists:', snaps.some((s) => s.label === 'pre-git-pull'));
const auditRows = await api(`/api/projects/${project.id}/audit`);
console.log('audit git_push + git_pull:',
  auditRows.some((r) => r.action === 'git_push'), auditRows.some((r) => r.action === 'git_pull'));

// TexFleet edit -> push again -> external clone gets it
await api(`/api/projects/${project.id}/file`, {
  method: 'PUT', body: { path: 'from-texfleet.tex', content: '% round trip complete\n' },
});
await api(`/api/projects/${project.id}/git/push`, { method: 'POST', body: { message: 'round trip' } });
execSync(`git -C ${clone} pull -q`);
console.log('round trip file in external clone:',
  readFileSync(join(clone, 'from-texfleet.tex'), 'utf8').includes('round trip complete'));

console.log('E2E GITBRIDGE DONE');
