# Typst projects

A project's root document can be [Typst](https://typst.app) instead of LaTeX
or Markdown. Compile, the MCP `compile` tool and the assistant all work the
same way — a Typst project is a first-class project, not a stripped-down mode.

Under the hood there is no TeX at all. TexFleet runs `typst compile` once, in
the same sandbox a LaTeX build gets, and the PDF that comes out is the
compile's only product. There is no second stage, no `.aux`, no bibliography
pass and no rerun-until-stable: one program, one pass. On the demo project
that takes about half a second through the server.

**A Typst project needs bubblewrap** (`bwrap`), and — like a
[Markdown](markdown.md) root and unlike a LaTeX one — `TEXFLEET_SANDBOX=0`
does not waive it. Without it a `.typ` root fails to compile with a message
saying so. The reason is [below](#why-a-typst-root-requires-bubblewrap), and
it is not the same reason Markdown has. Installing bubblewrap is the fix.

It does **not** need TeX Live, and it does not need fonts installed: the
`typst` binary is a single ~56 MB static executable carrying its own four font
families. A machine that only ever compiles Typst wants `typst`,
`bubblewrap` and `poppler-utils` (for the page images) — nothing else from
[the requirements list](getting-started.md#requirements).

## Starting one

- **Create one directly as Typst.** The **+ project** dialog has a FORMAT
  choice (LaTeX / Markdown / Typst); picking Typst seeds a demo `main.typ`
  the way the LaTeX seed works for a new project. Under the hood this is
  `POST /api/projects` with `{"name": "My Paper", "format": "typst"}`, which
  is also how to do it from a script — `format` is the only field that
  differs from creating any other project.
- **Switch an existing project's root.** Create a file ending in `.typ`
  (the **+** in **00 FILES**), write it, then open **ROOT FILE** in the
  **07 AGENTS & MCP** panel (Alt+7) and pick it — the picker lists `.tex`, `.md` and `.typ` files
  interchangeably. A project can hold all three; only the root decides what
  runs.
- **Import.** `import zip` and `import git` look past LaTeX only when no
  `.tex` in the repository carries `\documentclass`. The Typst signal is
  then a document-level `#set` — `#set document(…)`, `#set page(…)` or
  `#set text(…)` — because those configure the whole document and so
  appear only in a root; an included fragment inherits them from
  whatever includes it. A top-level `main.typ` wins among *the files
  carrying that signal*, the way `main.tex` does for a LaTeX repository
  — but the Markdown signal is tried first, so the `.typ` files are
  scored only once no `.md` in the repository opens with YAML front
  matter. A Typst manuscript beside a `README.md` that has some
  therefore imports with **the README as its root**, and quietly: one
  candidate counts as detection having had nothing to guess between, so
  the project page does not flag it either. Only if neither signal is
  found anywhere do the fallback pools open — every `.md`, then every
  `.typ`, so a repository with any `.md` in it never reaches the `.typ`
  pool — and the page then says no root was identified at all. A
  document-level `#set` lifts a manuscript out of that fallback, but it
  cannot win against a front-mattered `.md`, which is settled a tier
  earlier; for that case the fix is **ROOT FILE** after importing. See
  [Git & history → Importing](git-history.md#importing).

The format is never stored. It is read off the root file's extension every
time, so renaming or repointing the root switches toolchains immediately,
with nothing to fall out of sync. Repointing `paper.tex` → `paper.typ` is a
supported thing to do mid-project; the LaTeX build's leftovers are ignored
rather than read.

## Paths, includes and the project root

`typst` is given `--root .` — the project, and nothing above it. Inside that:

- A relative path resolves against **the file that contains it**, not against
  the root. `sec/chapter.typ` reading `#read("data.csv")` gets
  `sec/data.csv`.
- A path starting with `/` is **project-root-relative**, not
  filesystem-absolute. `#read("/refs/notes.txt")` reads
  `<project>/refs/notes.txt`, and `#read("/etc/hostname")` looks for
  `<project>/etc/hostname` and reports it missing.
- `..` out of the project is refused outright:
  *path `"../elsewhere/x.txt"` would escape the project root*.

`#include "sections/intro.typ"` and `#import "lib/style.typ"` work on ordinary
project files with no configuration. Files pulled in this way are yours: they
are CRDT-backed, comment-able and visible to agents like any other source.

## Why a Typst root requires bubblewrap

Typst's own confinement is genuinely better than pandoc's — and it is still
not a boundary. Two independent reasons, both measured on typst 0.15.1.

**A symlink is followed straight out of the project.** The `--root` check is
*lexical*: it inspects the path you wrote, not the file it lands on. With a
`leak.txt -> ../outside/canary.txt` inside the root and a document containing
`#read("leak.txt")`, an unsandboxed `typst compile` **exits 0 and typesets the
canary into the PDF** — that is the measurement, not a worry about one. Under
bubblewrap the same document fails with *file not found (searched at
/work/leak.txt)* and produces nothing, because the target is not in the mount
namespace at all. Upstream has had this open as
[typst/typst#5454](https://github.com/typst/typst/issues/5454) since November
2024.

TexFleet [refuses to create or import a symlink](security-deployment.md#what-a-project-file-may-be),
so a project *should* not contain one. "Should not" is the same standing the
Markdown front-matter scanner has, and it is not what anyone should be
relying on: the mount namespace is what turns *should not* into *cannot*.

**`@preview` packages are fetched over the network, into your project.**
`#import "@preview/cetz:0.4.2"` is not a local dependency — typst downloads it
at compile time and caches it under `$HOME`, which for a compile is the
project directory. Measured elsewhere in this codebase: one such import
deposited 612 KB of third-party `.typ` files into a project's source tree,
written behind TexFleet's back — no audit row, no proposal routing, no live
document. Inside the sandbox there is no network to reach and the two cache
directories are pinned at the private `/tmp`, so neither half can happen.

Neither reason has anything to do with pandoc's, which is why
[Security → the compile sandbox](security-deployment.md#the-compile-sandbox)
states them separately. The refusal, when it comes, names the cause and the
way out, and it is a compile failure rather than a silent degradation.

## What a compile writes

Nothing in your project. **The project directory is mounted read-only** for a
Typst build, with the reserved `.texfleet` directory as the single writable
exception.

Typst is the one toolchain here that can be run that way, because its language
has no file-writing primitive at all: the only file a compile produces is the
output path it was handed. LaTeX cannot — TeX writes `.aux`, `.toc` and
friends beside the source, which is the whole reason a LaTeX build is confined
with `-outdir` instead. Read-only is structurally stronger than a confined
write path: a `.typ` document cannot overwrite the `analysis.R` sitting next
to it even in principle.

`.texfleet` holds one file for a Typst project — the PDF. There is no
generated source and no `.log`; every diagnostic arrives on stderr and goes
straight into **08 LOG**. Nothing can open, edit, comment on, snapshot or
push anything inside `.texfleet`, and its contents are overwritten on every
compile.

## Errors name your own file

This is the practical difference from a [Markdown](markdown.md) project.
There is no generated intermediate, so a compile error names the `.typ` file
**you wrote**, at a real line in it, and clicking the error in **08 LOG** goes
there. The SOURCE header carries no `generated .tex →` toggle, and
`GET /api/projects/:id/build/source` (the `read_build_source` agent tool)
answers *this project has no generated source — its root file is compiled
directly*.

Typst also reports a **column**, which TeX does not. TexFleet appends it to
the message text (`… (column 7)`) rather than adding a field, so it shows up
everywhere the log does.

## No SyncTeX, and what that costs

There is no PDF ↔ source mapping for a Typst project, in either direction,
because typst emits no SyncTeX and has nothing standing in for one. TexFleet
does not approximate it. Concretely:

- **`locate in PDF`** (Alt+L) is disabled, with a tooltip saying why.
- **Clicking the page** does not move the caret. The crosshair and the
  jump-to-source behaviour are off rather than firing requests that can only
  fail.
- **`/api/projects/:id/synctex/edit` and `/synctex/view`** answer `404` with
  *this project has no SyncTeX data*.
- **`locate_in_pdf`** refuses for agents before doing any lookup, and its
  refusal names the alternative.

That alternative is [`get_pdf_page_image`](agents-mcp.md#tools): render the
page and look at it. For a human the equivalent is scrolling the output pane,
which for a document you are actively editing is usually where you already
are. The cost is real and lands mostly on agents working through a long
document — with SyncTeX an agent renders the one page its edit touched;
without it, it has to know or guess the page number.

This is a deliberate refusal rather than an omission. The alternative was to
read a `.synctex.gz` that a Typst build never writes — or worse, after a root
was repointed from `.tex` to `.typ`, a **stale** one left by the previous
toolchain, which answers with confident coordinates into a PDF that no longer
exists.

## Diagnostics that will surprise you

Four behaviours are typst's own, all measured, and each one looks like a
TexFleet bug the first time.

**Parse errors arrive all at once; everything else is fail-fast.** A file with
three unclosed delimiters reports all three. A document with a missing image,
a second missing image and a bad `#read` reports **one** error — evaluation
and layout stop at the first failure. So a one-entry log does not mean one
mistake, and only a clean compile proves you are done.

**A warning alone exits 0 and still produces a PDF.** The common one is
`unknown font family`, and it silently changes how the entire document looks.
Read the warnings even on a green build; **08 LOG** shows them.

**A broken reference is a hard error, not a degradation.** `@nosuchthing`
fails the build with *label `<nosuchthing>` does not exist in the document*.
There is no Typst equivalent of LaTeX's `??` or of Markdown's bold
`(key?)` — which cuts both ways: you can never ship a broken reference by
accident, and you can never compile a draft that has one.

**A missing citation key reports the same message as a missing label.** In
Typst a citation *is* a reference: `@smith2019` resolves against the
bibliography and `@sec:intro` against a `<sec:intro>` anchor, through one
mechanism and one error message. When you see *label does not exist*, the
answer is in the `.bib` about as often as it is in the prose. `/check_refs`
(see [the assistant](assistant.md#slash-commands)) knows this and says which
of the two it thinks you meant.

One thing typst does **not** report at all: box fitting. There is no
Overfull/Underfull equivalent, so the `typesetting` count in the log is always
zero for a Typst project rather than quietly meaning something else.

## References and bibliographies

Labels are written as `<name>` after the thing they mark, and referenced (or
cited) as `@name`:

```typst
#set heading(numbering: "1.")
#set math.equation(numbering: "(1)")

= Introduction <sec:intro>

$ integral_(-oo)^(oo) e^(-x^2) dif x = sqrt(pi) $ <eq:gauss>

See @sec:intro and @eq:gauss. As @smith2019 shows, …

#bibliography("refs.bib")
```

`#bibliography` takes a BibTeX `.bib` (or Hayagriva YAML) from the project and
formats it natively — **no biber, no citeproc, no second pass**, and no
`\bibliography` machinery to get wrong. `#cite` exists for the cases `@key`
cannot express.

Two rules with no LaTeX counterpart:

- **A reference needs its target to be numbered.** `@sec:intro` on a heading
  with no `#set heading(numbering: …)` fails with *cannot reference heading
  without numbering*. The fix is the `#set` rule, not the reference.
- **Dropping a `<label>` breaks the build**, because every `@name` pointing at
  it becomes an error. Rewriting a line means carrying its anchor with it —
  which is why `/tighten` treats anchors and references as untouchable in a
  Typst project.

## Packages

`@preview` imports **do not work**, by construction. The compile sandbox has
no network, so the fetch fails with a source-located error — measured, on this
machine:

```
main.typ:1:8: error: failed to download package (OpenSSL error)
```

It is loud and it names the line. (With a network available, a package that
does not exist reports *package not found (searched for @preview/…)* instead;
the exact wording depends on where the download attempt dies.)

There is a flag that would serve pre-vendored packages from a local directory
without any network — `--package-path` — and TexFleet does not pass it, along
with `--font-path`, `--package-cache-path`, `--input`, `--features` and
`--open`. Every one of them takes a path or turns on an export mode, and none
of them will ever be derived from project content; `--features` in particular
gates the `bundle` mode, which writes *several* files rather than the single
output path the read-only project mount depends on. If you need a package,
vendor its `.typ` sources into the project and `#import` them as ordinary
files.

## Fonts and typefaces

The `typst` binary embeds four families, so a Typst project typesets on a
machine with no fonts installed at all:

| Family | For |
|---|---|
| **New Computer Modern** | the Computer Modern text face — what a LaTeX reader expects |
| **New Computer Modern Math** | maths |
| **Libertinus Serif** | a second serif |
| **DejaVu Sans Mono** | monospace, code |

Fonts installed on the server under `/usr/share/fonts` are visible too — the
sandbox binds `/usr` read-only for TeX Live anyway — so `#set text(font:
"DejaVu Sans")` works if the host has it. That is a property of *that server*,
though: the same document may fall back elsewhere.

And falling back is quiet. Naming a family typst cannot find is a **warning,
not an error**: the build exits 0, produces a PDF, and typesets the whole
document in a substitute face. If a compile is green and the PDF looks wrong,
that warning is the first thing to check.

## The assistant

The [slash commands](assistant.md#slash-commands) know this format.
`/fix_build` reads typst's errors, knows the file an error names is the file
to fix, and knows a single error may be hiding two more behind it.
`/check_grammar` reads `#`-prefixed calls, `<label>` anchors, `@name`
references, raw blocks and math as markup rather than prose — and treats a
line starting with `%` as ordinary visible text, because **`%` is not a
comment in Typst**. Typst's comments are `//` and `/* … */`, and a new `.typ`
file is seeded with a `//` line for the same reason.

`/check_refs` is worth more here than elsewhere, in one specific way: because
every broken reference fails the build, a Typst project that compiles cannot
have one — so the command spends its run on what a clean compile does *not*
rule out (duplicate labels, anchors nothing points at), and on telling label
from citation when something does break.

## Installing typst

Typst is **not** an apt package. Debian and Ubuntu carry pandoc's
`haskell-typst` libraries, not the CLI, so `apt install typst` is not the
missing step — there is nothing to install that way. Upstream ships a single
static release binary instead, and this repository pins one:

```bash
cd /path/to/texfleet
sudo scripts/install-typst.sh              # → /usr/local/bin/typst
sudo scripts/install-typst.sh /opt/bin     # → /opt/bin/typst; see below
```

That script is the **only** place a typst version lives — currently 0.15.1,
with a per-architecture sha256 the script checks before installing and refuses
on mismatch. The Dockerfile's typst stage runs it and CI runs it, so an image
and a CI run cannot end up on different versions. It is safe to re-run: an
already-correct binary costs no download. It picks amd64 or arm64 from
`TARGETARCH` (or `uname -m`), which is what keeps a `docker compose up --build`
on Apple Silicon off an x86_64 URL.

`/usr/local/bin` is the default for a reason rather than a preference: the
compile sandbox binds `/usr` read-only, so a binary under it is executable
inside the sandbox with no configuration at all. A binary somewhere else works
too: TexFleet looks `typst` up on the server process's `PATH`, and where what
it resolves falls outside the roots the sandbox already binds — `/usr`,
`/bin`, `/sbin`, `/lib*` — it binds that one path in as an extra read-only
mount. So a `typst` in `/opt/bin` that the server can already run compiles
with no environment variable at all. **`TEXFLEET_TYPST_BIN`** is for a binary
that is *not* on that `PATH`, or for pinning a particular one when several are
reachable: an absolute path there is what gets resolved, in place of the
`PATH` walk rather than alongside it. One sharp edge: if the pinned path is
missing or will not run, the lookup fails rather than falling back, but the
compile then invokes the bare name — which `PATH` inside the sandbox may still
resolve, so a mistyped pin can quietly run a different typst. Either is an
escape hatch for a typst you already have; prefer `/usr/local/bin` for a
deployment.

TexFleet resolves the binary once per process, by running `--version` on it
rather than by checking that a file exists — an unreadable or
wrong-architecture file exists just as convincingly as a working one. The
[Docker image](deployment.md#docker) ships typst already, at
`/usr/local/bin/typst`, unconditionally at every TeX Live tier.
