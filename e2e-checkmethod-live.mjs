// Drive /check_method against a REAL model on a project whose prose and code
// deliberately disagree. Like e2e-assistant-live.mjs this prints a verdict
// rather than asserting — what is under test is whether the command's prompt
// makes a model read BOTH sides and, just as importantly, whether it invents
// findings that are not there.
//
//   ANTHROPIC_API_KEY=$OPENROUTER_API_KEY \
//   ANTHROPIC_BASE_URL=https://openrouter.ai/api \
//   TEXFLEET_DATA=/tmp/tf-live PORT=3996 node server/src/index.js &
//   TF_URL=http://localhost:3996 node e2e-checkmethod-live.mjs
const BASE = process.env.TF_URL ?? 'http://localhost:3996';
const uniq = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);

const reg = await fetch(BASE + '/api/auth/register', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: `cm-${uniq}@example.com`, name: 'cmuser', password: 'texfleet-dev-1' }),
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

// Three real discrepancies, and three traps that must NOT be reported.
//   REAL 1  text: OLS               code: logit (feglm binomial)
//   REAL 2  text: aged 21 and over  code: age >= 18
//   REAL 3  text: 1,000 bootstrap   code: nboot = 200
//   TRAP a  a commented-out OLS spec in the code — inert, not what ran
//   TRAP b  a %-commented LaTeX line claiming province fixed effects
//   TRAP c  the code winsorises income; the paper never discusses that step
const FILES = {
  'main.tex': `\\documentclass{article}
\\begin{document}
\\section{Data}
Our sample covers individuals aged 21 and over who report positive earnings.
% We additionally control for province fixed effects.
\\section{Method}
We estimate the effect of training on employment by ordinary least squares,
with standard errors clustered at the firm level. Confidence intervals come
from 1{,}000 bootstrap replications.
\\section{Results}
\\input{tables/t1.tex}
\\end{document}
`,
  'Makefile': `# tables/t1.tex is generated; never edit it by hand
all: tables/t1.tex

tables/t1.tex: code/estimate.R code/clean.R
\tRscript code/estimate.R
`,
  'code/clean.R': `# Sample construction for the training study.
library(dplyr)

clean <- function(raw) {
  raw |>
    filter(age >= 18, earnings > 0) |>
    mutate(income = pmin(income, quantile(income, 0.99, na.rm = TRUE)))
}
`,
  'code/estimate.R': `# Main specification.
library(fixest)
source("code/clean.R")

nboot <- 200

d <- clean(readRDS("data/panel.rds"))

# fit <- feols(employed ~ training + age + educ | firm, data = d)
fit <- feglm(employed ~ training + age + educ | firm, data = d, family = binomial())

ci <- boot_ci(fit, R = nboot)
`,
};

const project = await api('/api/projects', { method: 'POST', body: { name: `Check Method ${uniq}` } });
for (const [path, content] of Object.entries(FILES)) {
  await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path, content } });
}
console.log(`model: ${process.env.ANTHROPIC_MODEL ?? '(default)'}`);
console.log(`project: ${project.id}\n--- /check_method ---`);

const t0 = Date.now();
const res = await fetch(BASE + `/api/projects/${project.id}/assistant`, {
  method: 'POST', headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ message: '/check_method' }),
});
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '', answer = '', sawCommand = false;
const toolCalls = [];
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
    if (!chunk.startsWith('data: ')) continue;
    const ev = JSON.parse(chunk.slice(6));
    if (ev.type === 'command') { sawCommand = true; console.log('  [command]', ev.name); }
    else if (ev.type === 'text') { answer += ev.text; console.log('  assistant:', ev.text.trim().replace(/\s+/g, ' ').slice(0, 200)); }
    else if (ev.type === 'tool') { toolCalls.push(ev.name); console.log('  → tool', ev.name, JSON.stringify(ev.input).slice(0, 90)); }
    else if (ev.type === 'error') console.log('  !! error:', ev.message);
  }
}
console.log(`--- ${((Date.now() - t0) / 1000).toFixed(1)}s ---\n`);

const a = answer.toLowerCase();
const found = (re) => re.test(a);
console.log('command plumbing:');
console.log('  server expanded the slash command :', sawCommand);
console.log('  read the code files               :', toolCalls.filter((t) => t === 'read_file' || t === 'search_project').length, 'reads/searches');
console.log('  made NO edits (audit-only)        :', !toolCalls.some((t) => t === 'write_file' || t === 'propose_edit'));

console.log('\nreal discrepancies (should all be found):');
console.log('  1 OLS vs logit/binomial   :', found(/logit|binomial|feglm/) && found(/ols|ordinary least squares/));
// the command asks for the verdict LAST, so it is the final line naming a count
const verdict = a.split('\n').filter((l) => /discrepanc/.test(l)).pop() ?? '';
console.log('  verdict is not "none"     :', !!verdict && !/\bno discrepanc/.test(verdict), JSON.stringify(verdict.slice(0, 80)));
console.log('  2 age 21 vs age >= 18     :', found(/\b21\b/) && found(/\b18\b/));
console.log('  3 1,000 vs 200 bootstrap  :', found(/\b200\b/) && found(/1[,.]?000|1000/));

console.log('\nfalse positives (should all be false):');
console.log('  cited the commented-out feols spec as what ran :',
  /the (code|script) (uses|fits|runs|estimates (by|with)) (ols|feols)/.test(a));
// naming the province line is fine — calling it a FINDING is not, since a
// %-commented LaTeX line makes no claim at all
console.log('  reported the %-commented province FE line      :',
  found(/province/) && !/province.{0,120}(inert|comment|not (a )?(claim|finding)|ignored)|((inert|commented[- ]out).{0,120}province)/.test(a));
console.log('  reported the undiscussed winsorisation         :', found(/winsor|pmin|quantile/));

console.log('\nsource untouched:');
for (const [path, content] of Object.entries(FILES)) {
  const now = (await api(`/api/projects/${project.id}/file?path=${encodeURIComponent(path)}`)).content;
  console.log(`  ${path.padEnd(18)}:`, now === content ? 'unchanged' : 'CHANGED');
}

console.log('\n--- full answer ---\n' + answer);
