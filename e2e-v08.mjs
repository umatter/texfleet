// E2E v0.8: (1) proposals-by-default routes a WRITE-scoped agent's write_file
// into a proposal; (2) zip import; (3) git import (local file:// clone).
// Both imports must detect the root file and compile.
import AdmZip from './server/node_modules/adm-zip/adm-zip.js';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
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

// ---------- 1) proposals-by-default ----------
const [project] = await api('/api/projects');
await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { proposals_default: true } });
console.log('proposals_default set:', (await api(`/api/projects/${project.id}`)).proposals_default === 1);

const tok = await api(`/api/projects/${project.id}/tokens`, {
  method: 'POST', body: { name: 'claude-writer', scopes: 'read,write,compile' },
});
const mcp = async (name, args, id) => {
  const r = await fetch(`${TF_BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  return JSON.parse(JSON.parse(t.split('\n').find((l) => l.startsWith('data: ')).slice(6)).result.content[0].text);
};

const before = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
const res = await mcp('write_file', { path: 'main.tex', content: before + '\n% direct write attempt\n' }, 2);
console.log('write routed to proposal:', res.routed_to_proposal === true, '· proposal:', res.proposal_id);
const after = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
console.log('file NOT touched by write-scoped agent:', after === before);
const open = await api(`/api/projects/${project.id}/proposals?status=open`);
console.log('proposal awaits review:', open.some((p) => p.id === res.proposal_id));
// turn it back off + clean up the routed proposal
const detail = await api(`/api/projects/${project.id}/proposals/${res.proposal_id}`);
await api(`/api/projects/${project.id}/proposals/${res.proposal_id}/resolve`, { method: 'POST', body: { decisions: {}, version: detail.version } });
await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { proposals_default: false } });

// ---------- 2) zip import ----------
const zip = new AdmZip();
zip.addFile('paper/thesis.tex', Buffer.from(`\\documentclass{article}
\\begin{document}
\\section{Imported from a zip}
This project arrived as an archive; TexFleet found the root file itself.
\\end{document}
`));
zip.addFile('paper/notes.md', Buffer.from('# working notes\n'));
zip.addFile('paper/build/thesis.aux', Buffer.from('junk')); // must be filtered
const fd = new FormData();
fd.append('name', 'Imported Thesis');
fd.append('file', new Blob([zip.toBuffer()], { type: 'application/zip' }), 'thesis.zip');
const zr = await fetch(`${TF_BASE}/api/import/zip`, { method: 'POST', headers: { cookie }, body: fd });
const zp = await zr.json();
console.log('zip import ok:', zr.ok, '· root detected:', zp.root_file, '· files:', zp.imported_files);
const zfiles = (await api(`/api/projects/${zp.id}/files`)).map((f) => f.path);
console.log('artifact filtered out:', !zfiles.includes('build/thesis.aux'), '· files:', zfiles.join(', '));
const zc = await api(`/api/projects/${zp.id}/compile`, { method: 'POST', body: {} });
console.log('imported zip compiles:', zc.status);

// ---------- 3) git import (local repo, file:// clone) ----------
const repo = mkdtempSync(join(tmpdir(), 'tf-repo-'));
mkdirSync(join(repo, 'sections'), { recursive: true });
writeFileSync(join(repo, 'article.tex'), `\\documentclass{article}
\\begin{document}
\\input{sections/body}
\\end{document}
`);
writeFileSync(join(repo, 'sections', 'body.tex'), '\\section{From git}\nCloned, filtered, root-detected.\n');
execSync(`cd ${repo} && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm x`);
const gp = await api('/api/import/git', { method: 'POST', body: { url: `file://${repo}`, name: 'Cloned Article' } });
console.log('git import ok:', !gp.error, '· root detected:', gp.root_file, '· files:', gp.imported_files);
const gc = await api(`/api/projects/${gp.id}/compile`, { method: 'POST', body: {} });
console.log('imported git project compiles:', gc.status);

console.log('E2E V0.8 DONE');
