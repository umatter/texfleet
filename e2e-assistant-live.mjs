// Drive the embedded assistant against a REAL model and check whether it
// actually repairs a broken build ("validate assistant quality"; the
// measurements are in docs/internals/assistant.md). The sibling
// e2e-assistant.mjs pins the deterministic mock instead; this one needs a key.
//
// Start the server with the provider env set, then point this at it:
//
//   ANTHROPIC_API_KEY=$OPENROUTER_API_KEY \
//   ANTHROPIC_BASE_URL=https://openrouter.ai/api \
//   ANTHROPIC_MODEL=openai/gpt-5-nano \
//   TEXFLEET_DATA=/tmp/tf-live PORT=3996 node server/src/index.js &
//   TF_URL=http://localhost:3996 node e2e-assistant-live.mjs
//
// It prints a verdict rather than asserting: model quality is the thing under
// test, so a weaker model failing to fix the build is a result, not a bug.
const BASE = process.env.TF_URL ?? 'http://localhost:3996';
const MODEL = process.env.ANTHROPIC_MODEL ?? '(default)';
const uniq = Date.now().toString(36);

const reg = await fetch(BASE + '/api/auth/register', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: `live-${uniq}@example.com`, name: 'liveuser', password: 'texfleet-dev-1' }),
});
const cookie = (reg.headers.get('set-cookie') ?? '').split(';')[0];
const api = async (path, opts = {}) => {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), cookie },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return r.json();
};

// Three realistic, independent errors: an undefined control sequence, an
// unbalanced \frac argument, and an unclosed environment.
const BROKEN = `\\documentclass{article}
\\usepackage{amsmath}
\\title{Agent-Native Editing}
\\author{Alice}
\\begin{document}
\\maketitle
\\section{Introduction}
This paper studies \\textbfx{agent-native} editing environments
and how humans and agents share one document.
\\begin{equation}
  E = \\frac{mc^2
\\end{equation}
\\begin{itemize}
  \\item Humans and agents are peers.
  \\item Every edit is attributed and revertible.
\\end{document}
`;

const project = await api('/api/projects', { method: 'POST', body: { name: `Live Assistant ${uniq}` } });
await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path: 'main.tex', content: BROKEN } });

const before = await api(`/api/projects/${project.id}/compile`, { method: 'POST', body: {} });
const errsOf = (c) => (c.log?.entries ?? []).filter((e) => e.severity === 'error');
console.log(`model: ${MODEL}`);
console.log(`broken build: ${before.status}, ${errsOf(before).length} errors`);
for (const e of errsOf(before)) console.log(`   ${e.file}:${e.line} ${e.message}`);

console.log('\n--- assistant run ---');
const t0 = Date.now();
const res = await fetch(BASE + `/api/projects/${project.id}/assistant`, {
  method: 'POST', headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ message: 'Fix my build.' }),
});
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '';
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
    if (!chunk.startsWith('data: ')) continue;
    const ev = JSON.parse(chunk.slice(6));
    if (ev.type === 'text') console.log('  assistant:', ev.text.trim().replace(/\s+/g, ' ').slice(0, 220));
    else if (ev.type === 'tool') console.log('  → tool', ev.name, JSON.stringify(ev.input).slice(0, 110));
    else if (ev.type === 'tool_result') console.log('  ← ', ev.name + ':', ev.brief);
    else if (ev.type === 'error') console.log('  !! error:', ev.message);
  }
}
console.log(`--- ${((Date.now() - t0) / 1000).toFixed(1)}s ---\n`);

const after = await api(`/api/projects/${project.id}/compile/latest`);
const afterErrs = (after.log ? after.log : JSON.parse(after.log_json ?? '{}'))?.entries?.filter((e) => e.severity === 'error') ?? [];
console.log(`final build: ${after.status}, ${afterErrs.length} errors`);
for (const e of afterErrs.slice(0, 5)) console.log(`   ${e.file}:${e.line} ${e.message}`);

const finalText = (await api(`/api/projects/${project.id}/file?path=main.tex`)).content;
console.log('\nfixes actually made:');
console.log('  \\textbfx removed/corrected :', !finalText.includes('\\textbfx'));
console.log('  \\frac braces balanced      :', /\\frac\{mc\^2\}/.test(finalText) || !finalText.includes('\\frac{mc^2\n'));
console.log('  itemize closed             :', finalText.includes('\\end{itemize}'));
console.log('  prose preserved            :', finalText.includes('Humans and agents are peers.'));

const audit = await api(`/api/projects/${project.id}/audit`);
const snaps = await api(`/api/projects/${project.id}/snapshots`);
console.log('\nharness:');
console.log('  attributed to agent:assistant :', audit.some((r) => r.principal === 'agent:assistant'));
console.log('  assistant-run snapshot        :', snaps.some((s) => s.label === 'assistant-run'));
console.log('  writes in audit               :', audit.filter((r) => r.action === 'write_file').length);
console.log('\n--- final main.tex ---');
console.log(finalText);
