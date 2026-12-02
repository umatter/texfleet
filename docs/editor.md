# The editor

## Layout

The screen is a numbered grid. The numbers are also the
[keyboard shortcuts](shortcuts.md).

```
┌────┬──────────────────┬──────────────────┐
│ 00 │ 01 SOURCE        │ 02 OUTPUT        │
│    │                  │                  │
│ FI │  CodeMirror,     │  the typeset     │
│ LE │  collaborative   │  PDF, page by    │
│ S  │                  │  page            │
├────┴──────────────────┴──────────────────┤
│ 03 ASSISTANT · 04 PROPOSALS · 05 COMMENTS │
│ 06 GIT & HISTORY · 07 AGENTS & MCP · 08 LOG│
└──────────────────────────────────────────┘
```

- **00 FILES** — the project's files. `+` creates one, `↑` uploads (see
  [Adding files you already have](#adding-files-you-already-have)); `«` folds
  the column to a strip (**Alt+B**). Each row carries a `✎` that
  [renames or moves it](#renaming-or-moving-a-file) and a `×` that
  [deletes that file](#deleting-a-file). Files that are code or data carry a small type tag
  (`R`, `PY`, `MAKE`, `YML`…). The three document formats — `.tex`, `.md`
  and `.typ` — carry none, because a tag is there to mark what is *not* the
  manuscript.
- **01 SOURCE** and **02 OUTPUT** — drag the hairline between them to resize.
  Double-click a hairline to reset it. The switch in the header (or
  **Alt+0/1/2**) shows both panes, source only, or PDF only. For a
  [Markdown project](markdown.md), the SOURCE header also carries a toggle
  to the read-only `.tex` pandoc generated — where a `latexmk` error
  actually points. Markdown is the only format with one: a `.tex` and a
  [`.typ`](typst.md#errors-name-your-own-file) root are compiled as written,
  so their errors already name a file you can edit.
- The **footer tabs** open a panel below the panes. Pressing a tab's shortcut
  again closes it. Drag the hairline above the panel to give it more room.

Every panel puts the caret where the work happens when it opens: the
assistant's input, the first button, or the panel itself so it can be
scrolled from the keyboard.

The UI follows your system's light or dark preference until you choose one
yourself: the **dark**/**light** button in the header (**Alt+D**) switches
theme and remembers the choice in this browser. PDF pages stay white either
way — they are paper.

## Collaboration

Every text file is a live shared document. Open the same file in two browsers
and keystrokes appear in both, with named cursors; a coauthor's cursor goes
away as soon as they close the file. Agents write through the
same channel, so an agent's edit appears in your editor as it lands — and is
attributed to the agent in **06 GIT & HISTORY**.

There is no save button. Disk is a mirror of the live document, flushed
continuously and always before a compile.

## Files that are not the document

A project can hold the Makefile and the R, Python, Stata, Julia, shell, SQL,
YAML and JSON that build its tables. They open in the editor, they are
searchable, and agents can read them. Most are highlighted for their
language; Stata is the exception — CodeMirror ships no Stata mode, so `.do`
and `.ado` open as plain text, tagged `DO` in the file rail and editable
like anything else. **Nothing ever runs them** — they are context, so that
an agent can check what the paper says against what the code does
([`/check_method`](assistant.md#slash-commands)).

`.rmd` and `.qmd` are the same story: TexFleet edits, highlights and
searches them like any Markdown, but never knits them, because that would
mean running your R or Python — see
[Markdown projects → .rmd and .qmd are not compilable](markdown.md#rmd-and-qmd-are-not-compilable).

**The carve-out:** when a project's root is [Markdown](markdown.md) or
[Typst](typst.md) instead of LaTeX, that `.md` or `.typ` file *is* the
document — its front matter or `#set` rules, its citations and its
cross-references are content the build reads and acts on, not inert context.
Everything above still holds for every *other* file in that project; only
the root file itself changes sides. A `.typ` sitting in a LaTeX project, or
a `.tex` sitting in a Typst one, is an ordinary text file like any other.

Two files are deliberately not editable: `.latexmkrc` (latexmk would execute it
as Perl) and `.ipynb` (too large for a live document). Images, PDFs and genuinely
binary data (`.dta`, `.xlsx`, `.rds`) upload as binary assets and appear greyed
in the file list. `.csv` and `.tsv` are text here and open in the editor like
any other source file — an agent is meant to be able to read the table the
paper cites.

**A text file whose bytes are not valid UTF-8** — a `.bib` saved as latin-1, a
`.csv` exported by something older — opens **read-only**, with a banner saying
so. What you see is the server's best UTF-8 decoding, which reads correctly
except for a `�` where each non-UTF-8 byte was; it is not the file, which is
why nothing here can be typed into it. Editing it live would mean saving that
decoding back over the original bytes, and merely opening the file used to do
exactly that. To change one, replace it whole — re-upload it as UTF-8 from the
FILES rail, or let an agent write it with `write_file`; either says what the
bytes should be, and the file becomes ordinary again. It is safe in the
meantime: snapshots store it byte-for-byte, and a git pull or a revert puts the
original bytes back unchanged.

## Adding files you already have

`↑` in the FILES header offers **files…** and **folder…**; you can also drop
either straight onto the rail. A folder keeps its shape — dropping `figures/`
gives you `figures/plot.pdf`, not a flat pile — and a loose file lands at the
project root.

- Text files (`.tex`, `.bib`, `.R`, a Makefile…) land as live documents, so
  they are attributed and revertible like anything else you type.
- Images, PDFs and other binaries land as assets.
- Uploading over a file that already exists asks first, and lists what it
  would replace. The previous contents are snapshotted before the next
  compile, so it stays revertible from **06 GIT & HISTORY**.
- The per-file limit is the same 10 MB a zip import allows. Anything the
  store refuses — a `.git` directory, a `.latexmkrc`, a path climbing out of
  the project — is reported by name and the rest of the batch still lands.

## Renaming or moving a file

The `✎` on a file's row, next to the `×`, renames it. The field holds the
file's whole path, so typing a folder in front of the name moves it:
`intro.tex` to `sections/intro.tex` files it into `sections/`, creating that
folder if it is not there yet.

The project is snapshotted first, so a rename is revertible from
**06 GIT & HISTORY**. Comment threads follow the file to its new name, and
renaming the root file repoints the project at it — the root can only be
renamed to another `.tex`, `.md` or `.typ` name, since that extension decides
how the project compiles. A root's name (and the folders above it) may use
only letters, digits, spaces and `. _ - +`, with no space at the start or end
of a name or just before its extension, because compiling builds command
lines from it; the root menu shows any other `.tex`, `.md` or `.typ`
file with a note to rename it first. Other files can be called anything.

What a rename does **not** do is rewrite your sources. An `\input{intro}` or
`\includegraphics{fig1}` that names the old path still names it, and the next
compile will say so; search for the old name and fix those lines.

Three things can refuse it: the new path already exists, the new name is one
the project hides as a build product (`.aux`, `.log`, …), or an open change-set
in **04 PROPOSALS** touches the file — accept or reject that first. A coauthor
with the file open is disconnected from the old name and finds it under the
new one in the file list. Agents have the same operation as the MCP tool
`rename_file`.

## Deleting a file

The `×` at the end of a file's row deletes it. It appears on hover and on
keyboard focus, and it asks before it does anything.

The file is snapshotted first, so a delete is revertible from
**06 GIT & HISTORY** like every other destructive step — which is why the
confirmation is an ordinary one rather than the type-the-name gate the
PROJECTS panel uses to delete a whole project. That one cannot be undone;
this one can.

Two things worth knowing. Deleting the file you are currently looking at
moves you to the project's root file rather than leaving the editor on a path
that no longer exists, and a coauthor with that file open is disconnected from
it the moment it goes. And the root file itself can be deleted — replacing a
root is a legitimate thing to do — but the confirmation says so, because every
compile then fails with *root file not found* until you pick a new root in
**07 AGENTS & MCP**.

Binary assets delete the same way. That `×` is the only thing you can do to a
binary row, since there is nothing to open.

Deleting a *folder* is not offered. There is no folder operation anywhere in
the API, so it would be one request per file, each taking its own full-project
snapshot.

For a whole existing repository, an [import](getting-started.md#first-project)
is the better tool: it detects the root file and, for git, points the project
back at the remote so [push and pull](git-history.md) work.

## Compile

**COMPILE** in the header, or **Alt+Enter**. Which program runs is decided by
the root document's extension, and by nothing else:

- **`.tex`** — `latexmk`, inside a sandbox that can see only the project and
  TeX Live.
- **`.md`** — [`pandoc`](markdown.md) runs first, inside that same sandbox,
  turning the `.md` into the `.tex` that `latexmk` then compiles.
- **`.typ`** — [`typst`](typst.md), once. No TeX is involved at all, and the
  project is mounted read-only for the run.

Errors and warnings are parsed into a structured list in **08 LOG**; click
one to jump to its line. In a Markdown project which file that is depends on
which stage produced the entry: a `latexmk` error names the
[generated file](markdown.md#the-generated-tex) pandoc produced and opens it
read-only, while pandoc's own failures and its citeproc warnings name your
`.md`. An entry carrying no line at all — an unresolved `[@key]` is the
common one — has nothing to jump to, and clicking it does nothing.
**Fix my build** (**Alt+F**) hands the errors to the
[assistant](assistant.md).

The tab label counts what it found: `08 LOG — 2 ERRORS`, or the number of
warnings when there are no errors, or `CLEAN` only when there is genuinely
nothing. Undefined citations and undefined references are **warnings**, so the
usual state of a paper mid-draft is a warning count rather than a clean tab —
which is the point: those two are exactly what you want to see before you
submit, and a tab that said CLEAN over them was the most consequential thing
this interface got wrong.

A build that fails without the LaTeX log explaining why now says so. Two cases
produce one: the **bibliography stage**, where `biber` and `bibtex` report on
`latexmk`'s output rather than into the `.log` — a malformed `.bib` used to
compile as a success with an empty log and a paper with no bibliography — and a
compile **stopped at the 90-second limit**, which leaves a truncated log with no
error in it. Both now appear as the first entry in the list, carrying no file or
line, because they did not come from the log and will not pretend otherwise —
except a `bibtex` error, which names the `.bib` and the line it stopped at
when that file is one of the project's own, so clicking it opens your
bibliography there.

## Downloading the PDF

After a successful compile, **↓ pdf** in the **02 OUTPUT** header downloads
the compiled PDF, saved under the project's name. It is offered only while the
latest compile succeeded: after a failed one the file on the server is the
previous build, and the link would hand that over as if it were current.

## PDF ↔ source

For a `.tex` or `.md` root, both directions work, through SyncTeX:

- **Click** a spot on the page → the caret moves to that source line.
  **Double-click** → the line is selected.
- Select text in the source, or press **Alt+L** on a line → the matching box is
  outlined on the page and scrolled into view.

The output pane shows page *images*, not a text layer, so text on the PDF side
cannot be selected — the source is where you select.

**A [Typst](typst.md#no-synctex-and-what-that-costs) project has neither
direction.** typst emits no SyncTeX and nothing standing in for one, so
**locate in PDF** is disabled with a tooltip saying so, and clicking the page
does nothing rather than firing a request that could only fail. Nothing is
approximated here on purpose; scroll the output pane instead.

In a Markdown project the mapping is to the *generated* `.tex`, which is what
latexmk actually compiled — so **Alt+L** wants the generated view, not the
`.md`.

## Comments

Put the caret on a line, or select a passage, and press **Alt+C** (or
**+ comment**). The thread appears in **05 COMMENTS** and a red dot marks the
line in the gutter; a selected passage is tinted across its lines. Threads
anchor to the *text* of the line, so they follow it when lines above are added
or deleted, and survive an agent rewriting the whole file.

Agents leave comments the same way (`add_comment`), which is how review-only
commands such as `/check_grammar` speak: they annotate, you decide.
