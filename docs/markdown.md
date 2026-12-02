# Markdown projects

A project's root document can be Markdown instead of LaTeX (or
[Typst](typst.md) — a third format with a page of its own). Compile, the
MCP `compile` tool and the assistant all work exactly the same way — a
Markdown project is a first-class project, not a stripped-down mode.

Under the hood, TexFleet runs the root `.md` through `pandoc` to produce a
LaTeX file, then compiles *that* with the same `latexmk` pipeline a `.tex`
project uses — same sandbox, same incremental compiles, same SyncTeX. See
[The editor → Compile](editor.md#compile).

**A Markdown project needs bubblewrap** (`bwrap`) on the server, as well as
`pandoc`. It is optional for a LaTeX-only instance on a laptop; it is not
optional here, and `TEXFLEET_SANDBOX=0` does not waive it. Without it a
Markdown root fails to compile with a message saying so — the sandbox is
what confines pandoc's `bibliography:`, `csl:` and `citation-abbreviations:`
reads to the project, and
[Security](security-deployment.md#the-compile-sandbox) explains why nothing
short of it will do. Installing bubblewrap is the fix; a project that
happens to have a LaTeX root as well can be pointed at that instead, but an
imported Markdown-only repository has no such fallback.

## Starting one

There are three ways to get a Markdown root, all of them a button in the
browser:

- **Create one directly as Markdown.** The **+ project** dialog has a
  FORMAT choice (LaTeX / Markdown / Typst); picking Markdown seeds a demo
  `main.md`, the way the default LaTeX seed works for a new project. Under
  the hood this is `POST /api/projects` with `{"format": "markdown"}`.
- **Import.** `import zip` or `import git` looks past LaTeX only when no
  `.tex` in the repository carries `\documentclass`. What it considers then
  is not every `.md` but the ones that **open with a YAML front matter
  block** — the thing that makes a `.md` a standalone pandoc document rather
  than a fragment included into one — and a top-level `main.md` or
  `index.md` wins among *those* the way `main.tex` does for a LaTeX
  repository. A manuscript `main.md` written without front matter, beside a
  `README.md` that has some, therefore imports with the README as its root,
  and quietly: one candidate counts as detection having had nothing to guess
  between, so the project page does not flag it either. Only if no `.md` in
  the repository has front matter — and no `.typ` a document-level `#set`,
  since both signals are tried before either fallback — does every `.md`
  become a weaker pool, and the page then says no root was identified at
  all. Give the manuscript front matter, or check **ROOT FILE** after
  importing. See [Git & history → Importing](git-history.md#importing).
- **Switch an existing project's root.** Create a file ending in `.md`
  (the **+** in **00 FILES**), write it, then open **ROOT FILE** in the
  **07 AGENTS & MCP** panel (Alt+7) and pick it — the picker lists `.tex`, `.md` and `.typ` files
  interchangeably. `.rmd`/`.qmd` are visible in the file tree but never
  appear in this picker; see [below](#rmd-and-qmd-are-not-compilable).

Either way, the format is never stored — it is read off the root file's
extension every time — so renaming or repointing the root switches
toolchains immediately, with nothing to fall out of sync.

## Front matter

TexFleet passes these keys straight through to pandoc's default LaTeX
template:

```yaml
---
title: A Paper
author: Jane Doe
date: 2026-01-01
abstract: |
  One paragraph summarising the paper.
bibliography: refs.bib
csl: apa.csl
documentclass: article
classoption:
  - twocolumn
geometry: margin=1in
fontsize: 11pt
numbersections: true
toc: true
header-includes: |
  \usepackage{siunitx}
---
```

**`author` must be a plain string, or a list of plain strings — never a
list of maps.** Quarto and R Markdown documents often write authors with
affiliations attached, like this:

```yaml
author:
  - name: Jane Doe
    affiliation: University
```

pandoc's stock LaTeX template does not understand that shape. It does not
error: it renders the literal word **`true`** as the author on the title
page, because the map is truthy and the template prints it as if it were.
The form that actually works is a plain list:

```yaml
author:
  - Jane Doe
  - John Smith
```

which typesets `Jane Doe and John Smith`, correctly.

Pin `date:` to a fixed value rather than writing something that means "today".
Nothing in this pipeline makes a date float on its own — pandoc is passed no
metadata of its own and the build runs under a fixed `SOURCE_DATE_EPOCH`, so the
generated `.tex` is byte-identical between compiles — but a dated draft that
says what it means is worth more than one that says when it was built.

`bibliography:`, `csl:` and `citation-abbreviations:` must be paths
**inside the project** — no leading `/`, no `~`, no `..` segment, and no
`file:` URL. These are the three keys pandoc reads directly off disk
without TeX's own path checks, so TexFleet checks them itself before pandoc
ever runs; see
[Security → the compile sandbox](security-deployment.md#the-compile-sandbox).

That check is not limited to the block at the top of the file. pandoc
merges *every* metadata block in the document into one metadata map — and a
block can start anywhere a new paragraph could, including straight after a
code block, a table or a `:::` div with no blank line between, and inside a
blockquote or a list item, even on the item's own line (`* ---`, `1. ---`) —
and TexFleet scans all of them, in the YAML
spellings you are likely to write:
a bare scalar, a block list (a `#` comment between the key and its items
does not end it), a `[a, b]` sequence written on one line or several, a
`{key: value}` mapping written on one line, and a `>` or `|` block scalar.
It errs toward refusing — a `---`
fence inside a fenced code block is scanned as if it were metadata, and so is
a `---` with text straight after it unless the line before it is ordinary
prose (a `* ---` or `1. ---` list item opens one even then) — so a document
that quotes YAML front matter as an example may be refused for a path it never
meant as one.

**There is a ceiling on how much metadata a document may present: 512 KiB of
characters, added up across every metadata block.** Over it the **compile is
refused** — the check is not skipped for a large document, because a check you
can get past by padding the file is not a check. Real front matter is a few
kilobytes: a title, a long author list, an abstract and a bibliography list. If
you hit this and your document has no metadata anywhere near that size, the
likely cause is **two `---` thematic breaks far apart in your prose**: a `---`
line with text straight after it opens a metadata block (unless the line before
it is ordinary prose, which makes it a heading underline), so everything between
the two is read as metadata. The refusal says so, and the fix is to write your
thematic breaks as `***`, which pandoc renders identically and which cannot open
a block — or to leave a blank line after each `---`.

Two companion limits bound the same check from the other side: a document may
not be longer than **1,000,000 lines**, and may not open more than **1,024**
metadata blocks. Both refuse the compile rather than skipping the check, and the
block message names the same `***` fix. Neither is reachable by a manuscript: a
10 MB document of ordinary prose is on the order of a hundred thousand lines,
and a real document has one or two metadata blocks. In practice, thematic breaks
written as `---` are fine at any size a paper actually is — a megabyte with
twenty of them compiles; it takes several megabytes, or a few thousand breaks,
to reach any of these three ceilings.

The check is a conservative best effort, not a boundary. It reads YAML by
line rather than parsing it, so it does not cover every form pandoc accepts
— a value carried in by a YAML anchor, for one, never appears on a
`bibliography:` line for it to find. Nor was the key list itself obvious:
`citation-abbreviations:` was guarded only after the other two had been,
having been missed for four rounds. What actually keeps these reads inside
the project is the compile sandbox, which is why a Markdown root requires
bubblewrap; see
[Security → the compile sandbox](security-deployment.md#the-compile-sandbox)
for the full argument.

`documentclass`, `classoption`, `geometry` and `fontsize` reach
`\documentclass[...]{...}` and the `geometry` package unmodified. That is
the extent of layout control available: there is no way to select a custom
pandoc template, data directory or filter from front matter, or at all —
see [Security](security-deployment.md#the-compile-sandbox) for why.

## Citations

Citations use pandoc's built-in `--citeproc`, on by default: `[@smith2020]`
against a `bibliography:` (BibTeX, CSL-JSON or CSL-YAML — whatever pandoc's
own bibliography reader accepts) renders as `(Smith 2020)` with a formatted
reference list at the end of the document, styled by `csl:` if one is set.

**Citeproc bypasses latexmk's bibtex/biber pass — for `[@key]` only.**
pandoc's `--natbib` and `--biblatex` are never passed and cannot be asked
for, so `[@key]` has exactly one resolver: citeproc, against
`bibliography:`.

Raw LaTeX is the other route, and it works. `\cite{}` with
`\bibliographystyle{plain}` and `\bibliography{refs}`, or
`\usepackage[backend=biber]{biblatex}` and `\addbibresource{refs.bib}` in
`header-includes:` with `\autocite{}` and `\printbibliography`, pass through
the Markdown reader untouched the way `\ref{}` does, and latexmk then runs
bibtex or biber over the generated `.tex` unprompted — the `.bib` stays an
ordinary project file beside your `.md`. Measured on this pipeline's own
invocation, both produce a numbered citation and a formatted reference list.

Pick one per document, because the two never meet. A `[@key]` in a biblatex
document is not routed into `\cite{}`: citeproc still owns it, finds no
`bibliography:` in the front matter, and leaves it unresolved in the same
PDF where the `\autocite{}` on the next line typesets correctly.

An unresolved key does not fail the compile. `[@doesnotexist]` typesets as
a bold, visibly-wrong `(doesnotexist?)` in place of the citation, and
citeproc's warning is captured into the compile log rather than silently
lost. That same warning is what catches the next mistake. (A
[Typst](typst.md#diagnostics-that-will-surprise-you) project is the opposite:
a bad key fails the build outright, so nothing degrades and nothing ships
broken.)

## Cross-references

`pandoc-crossref` — the filter behind `[@fig:x]`-style references some
tutorials teach — **is not installed, and will not be**: accepting an
arbitrary pandoc filter is a code-execution vector this server refuses to
open (see [Security](security-deployment.md#the-compile-sandbox)). Written
anyway, `[@fig:x]` is indistinguishable from a real citation, so it
degrades exactly the way an unresolved one does above — a bold
`(fig:x?)` — with nothing to say it was ever meant as a cross-reference
rather than a typo'd citation.

What works instead:

- **Sections and figures** take a `{#sec:name}` or `{#fig:name}` attribute:

  ```markdown
  # Introduction {#sec:intro}

  ![Caption](figures/plot.pdf){#fig:one}

  See Section \ref{sec:intro} and Figure \ref{fig:one}.
  ```

  The attribute becomes a real `\label`; `\ref{...}` is raw LaTeX, and
  passes straight through pandoc's Markdown reader untouched.

- **Tables and equations** have no attribute syntax pandoc understands, so
  write the raw LaTeX yourself, `\label` included:

  ```latex
  \begin{equation}
  x = 1
  \label{eq:one}
  \end{equation}

  See Equation \ref{eq:one}.
  ```

  A `$$...$$` block cannot carry a label this way — pandoc emits it as an
  unnumbered `\[...\]`, so `\label` captures whatever counter LaTeX last
  stepped rather than an equation number, and neither pandoc nor latexmk
  warns. With section numbering off (pandoc's default) that is nothing:
  `\ref{eq:one}` typesets as an empty string. With `numbersections: true` —
  the setting in the front matter above — it is the enclosing heading's
  number instead: `See Equation 1.` inside a section, `1.1` inside a
  subsection, and still empty for an equation placed before the first
  numbered heading. A wrong number reads as a working reference, which makes
  it the harder of the two to catch. Use a raw `equation` environment when
  the equation needs a number.

- **Never both on one float.** A `{#fig:x}` attribute already produces a
  label; adding your own raw `\label{fig:x}` to the same figure creates a
  second, conflicting one.

## The generated `.tex`

Which file a compile error names tells you which **stage** failed, and the
two are attributed differently on purpose. A **latexmk** error names the
file pandoc generated, `.texfleet/<name>.tex`, and a line number in *that*
file — not a line in your `.md`. A **pandoc** error names the `.md` itself:
the conversion never ran, so there is no generated file to point at.
citeproc's warnings — an unresolved `[@key]` — name the `.md` too, with no
line at all.

The **01 SOURCE** zone header grows a toggle when the root is Markdown
(`paper.md │ generated .tex →`); clicking a latexmk error, or the toggle
itself, opens the generated file read-only, with the same LaTeX syntax
highlighting and jump-to-line as any `.tex` file. A pandoc error jumps into
the `.md` like any other error. Agents get the same view through the
`read_build_source` [MCP tool](agents-mcp.md#tools). A generated file over
20 MB is not shown, in either place: that is twice the largest file an
upload may be, and pandoc's output for an ordinary paper is a small fraction
of it, so one that size was almost certainly written by something in the
document itself.

**A YAML error's line number is one short.** pandoc parses the front matter
with the opening `---` stripped and counts from there, so `author: Z: bad`
on line 6 of your `.md` is reported at `line 5`, and the LOG row jumps you
to the line above the mistake — every YAML error it emits, measured. For a
metadata block further down the document the count restarts at that block,
so those numbers are not `.md` lines at all. The file is right; treat the
line as a starting point. pandoc's other stage-1 failures — a
`bibliography:` it cannot find, the front-matter path refusal above — carry
no line and jump nowhere.

There is deliberately **no mapping from a generated line back to a Markdown
line.** It was tried and measured: the offset between a line of Markdown and
its generated LaTeX is not constant — it shifts with every figure, list or
code block earlier in the document — and matching the generated text back
into the `.md` produced confidently *wrong* line numbers more often than
useful ones. Showing the real file at the real line, once, is more honest
than a heuristic that is sometimes exactly wrong with no way to tell which
time.

`.texfleet/` is not a project file: nothing can open, edit, comment on,
snapshot, or push anything inside it, and its contents are regenerated —
and can be silently overwritten — on every compile. Editing it by hand is
not possible and would have no effect if it were; edit the `.md`.

## Slash commands

The assistant's [slash commands](assistant.md#slash-commands) know this
format. `/fix_build` tells a pandoc failure from a LaTeX one and fixes your
`.md` either way, reading the generated file when the error points there
rather than trying to edit it. `/check_grammar` treats the front matter,
fenced code and `[@key]` citations as markup, and a line starting with `%`
as ordinary prose. `/check_refs` checks `{#sec:}`/`{#fig:}` attributes and
`[@key]` citations against the front matter's `bibliography:`, and flags
the `[@fig:x]` form described above. `/tighten` leaves the front matter
byte for byte.

A command given a **file name** follows that file, not the project: in a
Markdown project, `/check_grammar appendix.tex` applies the LaTeX rules,
which is what a `.tex` file pulled in as raw LaTeX needs.

## `.rmd` and `.qmd` are not compilable

R Markdown and Quarto files are fully editable, searchable, and readable
by agents — the same as any text file in a project — but they cannot be a
project's compile root, and choosing one is refused with a message saying
why. Making either compile means **knitting** it: running the project's R
(or Python, for Quarto) to execute its code chunks and produce a plain
`.md`. "Nothing ever executes project code" is the invariant that keeps a
write-scoped agent from ever getting an interpreter — an `.rmd`/`.qmd`
compile would break that outright, inside the compile sandbox, with no
reviewer in the loop before the code ran. Knit the file yourself, or with
your own pipeline outside TexFleet, and point the project's root at the
resulting `.md`.

## Unbalanced math is not an error

`$x = 3` — a dollar sign with no matching close — is a hard compile error
in LaTeX. In Markdown, pandoc treats the stray `$` as a literal character,
escapes it to `\$`, and moves on. Both pandoc and latexmk exit 0, the
compile log is empty, and the PDF quietly shows a literal dollar sign
where an equation was meant to open. Nothing in the log ever mentions it,
because nothing failed.

There is no fix for this in the pipeline — catching it needs a
Markdown-aware validation pass TexFleet does not have, and cannot get from
parsing latexmk's own log, which never sees the mistake. The only defence
is the same one that catches an unresolved citation or a stray
pandoc-crossref reference: look at the PDF. A stray `$` sitting in running
text is the tell.

## Installing pandoc

Compiling a Markdown root needs `pandoc` on the machine running TexFleet,
**installed under `/usr`** (`apt install pandoc` on Debian/Ubuntu satisfies
this). The compile sandbox already mounts `/usr` read-only for TeX Live,
so a `/usr/bin/pandoc` needs no sandbox change at all — but a `pandoc`
installed from a snap, from Nix, or into `~/.local/bin` is either outside
the sandbox's `PATH` or unable to reach its own data files at
`/usr/share/pandoc/data`, and a Markdown compile then fails at the first
stage. See [Getting started → requirements](getting-started.md#requirements).
