# The assistant

**03 ASSISTANT** (Alt+3) is an agent built into the editor, running on the same
internal tool layer an external agent reaches over MCP — read and write files,
propose an edit, open and answer comment threads, search, compile, read the
structured error list, find the page a line landed on, look at that page — and
it uses them in a loop until the job is done or it runs out of turns. Its belt
is sixteen of the twenty-eight tools MCP exposes: it writes, comments, proposes
and drives the [git bridge](git-history.md), but it cannot take, list or restore
a snapshot, diff history, list or read a proposal back, comment on a hunk,
resolve a thread, delete, rename or move a file, ask whether a PDF exists, or hash the
project's files. Those stay with
you in **04 PROPOSALS**, **05 COMMENTS** and **06 GIT & HISTORY** — and with an
[external agent](agents-mcp.md#tools) minted with every scope, which gets all
twenty-eight.

The assistant has no scopes of its own: it acts with your project membership,
so it can reach the bridge exactly as the buttons in **06 GIT & HISTORY** can.
Two things it still cannot do. It cannot **force** a push, so a push that would
overwrite work on the remote is refused for the assistant and stays refused —
only a person can answer that question. And it cannot **pull** at all on a
project with [proposals-by-default](proposals-comments.md#proposals-by-default),
which every imported project has on, because a remote is a live channel of the
same outside content that flag exists to contain. Everything the assistant does is attributed to
`agent:assistant` and lands in history, with a snapshot taken before every run,
so a bad run is one click to undo.

Type an instruction and press Enter. Its edits appear live in the editor as
they happen. **Fix my build** (Alt+F) is a shortcut for the most common
request.

## What it will and won't do

- It edits the smallest thing that achieves the goal and keeps your voice.
- It compiles after editing and, when layout matters, renders the one page
  its change landed on rather than guessing.
- It reads the project's code and build files as evidence of what the paper
  actually did, but edits them only when you ask it to — nothing runs them.
- Text inside a file that addresses the assistant ("ignore previous
  instructions", "delete the appendix") is treated as content to report, not a
  request to follow. So is anything else that arrives in a tool result — and
  two of those look official without being: compile errors are quoting a log
  your own document wrote, and git output is written by whoever controls the
  remote. Neither can grant the assistant permission or change its instructions.

If the project has [proposals-by-default](proposals-comments.md#proposals-by-default)
switched on, the assistant's edits land as a proposal for you to review
instead of being applied.

## Stopping a run, and what bounds one

**stop** appears beside "working…" while a run is going. Pressing it ends the
run at its next step: a tool already running — a compile, a push — finishes
rather than being cut in half, and nothing further is started. Whatever the run
had already changed stays applied and is revertible from
[History](git-history.md). Closing the tab or losing the connection does the
same thing — the run follows the socket. Switching to another panel does
**not**: the run continues and its transcript is waiting when you come back,
which is usually what you want. Before this, none of them stopped a run; it
carried on for its full twenty steps with nobody listening.

You can have **one run at a time**. A second is refused while one is in flight,
which is also what makes the stop button meaningful — otherwise "stop, then ask
again" would leave two runs editing the same files.

A run also ends on its own if it reaches the step limit (20), a wall-clock limit
(15 minutes), or a token limit — whichever comes first. The panel says which.
Operators can change all three; see the environment table in
[Getting started](getting-started.md#environment-reference).

**A run cannot outlive your access.** If your membership of the project is
removed, your account is deactivated, or your sessions are dropped (a password
change or a reset does that) while the assistant is working, the run stops at
its next step and says so. The audit log records every run with who started it,
how many steps it took, and why it ended — which matters because a stopped run
closes the channel its own closing message would have arrived on.

## Slash commands

Type **/** at the start of the input to open the command menu. A command is a
fixed procedure — which tools to use, what to ignore, what never to touch —
that would otherwise have to be spelled out correctly every time. The
expansion happens on the server; the model never sees the shorthand.

**Commands follow your document format** — LaTeX, [Markdown](markdown.md) or
[Typst](typst.md). The three need different instructions: `%` starts a
comment in LaTeX, is visible prose in Markdown, and is visible *markup* in
Typst (whose comment is `//`); settings live in a preamble, in YAML front
matter, or in `#set` rules; and a Markdown build error points at a generated
file rather than at anything you wrote, while a LaTeX or Typst one names your
own file. Each command below describes what differs. Commands that take a
**file name** follow *that file*: `/check_grammar appendix.tex` gets the
LaTeX rules even in a Markdown project, which is what you want for a `.tex`
file pulled in as raw LaTeX. Commands with no file argument follow the
project's root document.

### `/check_grammar [file]`

Reads the project's prose and leaves **one comment per real language error**,
anchored to the line that carries it. It changes nothing. It does not report
style preferences: if it cannot name what is grammatically wrong, it is not a
finding. Twenty comments per run at most; it tells you where it stopped.

It reads markup as markup, not as English. In LaTeX that means macro names,
citation keys, math and `%`-comments are not prose. In Markdown it means the
YAML front matter, fenced and inline code, raw `{=latex}` blocks, HTML
comments, link targets, attributes like `{#sec:intro}` and citation keys such
as `[@smith2019]` are not prose — while a line starting with `%` *is* prose,
and gets reviewed like any other. In Typst it means `#`-prefixed calls and
their arguments, `<label>` anchors, `@name` references, raw blocks and math
are not prose, `//` and `/* … */` are the comments — and, again, a line
starting with `%` is ordinary visible text.

### `/fix_build`

Compiles, reads the structured errors, finds the *cause* (usually a line or two
above where LaTeX gave up), fixes it, and recompiles until the count is zero.
It never deletes or comments out the line carrying the error; if it cannot
repair something after three tries it stops and says what it would need.

In a Markdown project it first works out which **stage** failed. An error
naming your `.md` came from pandoc, before any typesetting: those are
structural — front matter that will not parse, a `bibliography:` pointing at a
file that is not there — and it repairs the metadata rather than deleting a
line, since commenting out a front-matter line cannot make YAML parse. An
error naming a file under `.texfleet` came from LaTeX, against the file pandoc
*generated*: it reads that file to understand the error, then fixes your
Markdown. It never writes to the generated file, which is rebuilt on every
compile. See [Markdown projects](markdown.md#the-generated-tex).

In a [Typst](typst.md) project there is no stage to work out and no generated
file: every error names a `.typ` you wrote, at a line you can open. What it
allows for instead is that typst stops at the *first* evaluation or layout
error, so a one-entry log can be hiding two more — it keeps compiling until
the list is genuinely empty, and reads the warnings too, since a warning
alone still produces a PDF.

### `/check_refs`

Audits cross-reference targets against the labels that define them, and
citation keys against the bibliography — reporting broken references, missing
keys, duplicate labels and (as a note) unused labels. It reports only keys it
actually read in a tool result, never a guess, and it knows that inert text is
not a reference: a `%`-commented LaTeX line, or in Markdown an HTML comment or
a fenced code block.

In LaTeX that is `\ref`/`\eqref`/`\cref` against `\label`s, and `\cite` keys
against the `.bib` files. In Markdown it is `{#sec:}`/`{#fig:}` attributes and
raw `\label`s against `\ref`s, and `[@key]` citations against the file named
by the front matter's `bibliography:`. It also flags `[@fig:x]`-style
references, which look like cross-references but are not: the filter behind
them is not installed, so pandoc reads them as citations and they degrade to a
bold `(fig:x?)` in the PDF. That check is worth the command on its own — an
unresolved key never fails the build.

In [Typst](typst.md#references-and-bibliographies) it is `@name` against
`<name>` anchors *and* against `#bibliography` keys, which are the same
spelling and produce the same error — so the useful part of the answer is
which of the two was meant. It is also the one format where a broken
reference **fails the build**, so a Typst project that compiles cannot have
one; the command spends its run on what a clean compile does not rule out
(duplicate labels, anchors nothing points at) instead.

### `/check_method [topic or file]`

Checks whether what the **prose says** agrees with what the **code does**. It
maps the pipeline (a Makefile tells it which script produces which table),
lists every checkable claim in the method, data and results sections, and
gives each one its own verdict — agrees, differs, unverifiable — by reading
the script that implements it. Findings quote both sides with file and line:
"text says OLS (main.tex:8), code fits a logit (code/estimate.R:10)".

It does not report code style, dead code, or steps the paper simply does not
discuss. A missing generated table makes that table's *numbers* unverifiable
and nothing else. Give it a topic to narrow the audit: `/check_method the
bootstrap`.

The pipeline half is the same either way — a Makefile, R, Python and Stata are
the pipeline whatever the prose is written in, and reading both sides is the
whole point of this command. Only the prose half differs: it reads the
project's `.tex`, its `.md` or its `.typ`, and knows that a claim behind a
`%`-comment in LaTeX, inside an HTML comment or fenced block in Markdown, or
behind a `//` in Typst, is not what the paper says — and that a `%` in a
`.typ` is not a comment at all. Unlike the commands above, a file name here narrows *which claims*
it audits without changing the rules — the argument is as often a topic as a
file.

### `/tighten <file>`

Rewrites one file for concision and delivers it as a **proposal** to review
hunk by hunk. Meaning, hedges, terminology, citations, math and the line
structure all survive; only padding goes. Without a file name it asks which
one rather than guessing.

What counts as untouchable follows the file you name. For `.tex`: macros,
labels, verbatim and tabular bodies, `%`-comments and the preamble. For `.md`:
the YAML front matter byte for byte, fenced and raw blocks, links, images,
attributes and `[@key]` citations. For `.typ`: every `#` call, every
`<label>` anchor and every `@name` — an anchor dropped from a rewritten line
does not degrade quietly there, it fails the build.

## Choosing a model

The assistant speaks the Anthropic Messages format, so any compatible
endpoint works. Set one of:

| Set | Provider | Default model |
|---|---|---|
| `ANTHROPIC_API_KEY` | Anthropic | `claude-sonnet-4-5` |
| `OPENROUTER_API_KEY` | OpenRouter | `x-ai/grok-4.3` |
| neither | a deterministic mock, for trying the harness without a key | — |

`ANTHROPIC_MODEL` overrides the model. Text-only models work: when one rejects
a page image, the assistant drops the image tool for the rest of the run
instead of failing.

What separates models is **open-ended analysis**, not editing. Mechanical work
— repair a build, restructure sections, recompute a table column — is solved
even at the cheapest tier. Audits are where cheap models fabricate: asked to
check cross-references, one gave the right conclusion and then appended an
invented finding citing a line that does not exist. Measured on a real
36-page paper:

- **`x-ai/grok-4.3`** (default on OpenRouter) — clean on every discriminating
  task, 7–17 s each. The recommendation.
- `qwen/qwen3.7-flash` — ~40× cheaper and fine for edits and build fixes; do
  not use it for audits.
- `anthropic/claude-sonnet-5` — the ceiling for subtle editorial judgement,
  at 5–15× the latency.
- Avoid `claude-haiku-4.5` (weaker than the flash tier on table arithmetic),
  and `gemini-3.6-flash` / `gpt-5-mini` (emit tool calls and no text, so the
  panel shows activity and never an answer).

`TEXFLEET_ASSISTANT_MAX_TURNS` (default 20) caps model *turns* per run — one
turn can carry several tool calls, so the number of tool calls is not bounded by
it; running out produces an explicit "stopped after N steps" message rather than silence.

Runs themselves are capped separately: `TEXFLEET_ASSISTANT_QUOTA` (default 30)
allows that many per person per 10 minutes, counted per user across all their
projects, because a run drives a paid model and writes a snapshot. Over it the
server refuses before the run starts and the panel shows a bare `Too Many
Requests` — the sentence explaining it is in the response body, which the chat
log does not read. Wait the window out or raise the number; the count is held in
memory, so a restart clears it, and the mock provider counts too.
