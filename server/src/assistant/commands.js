import { isMarkdownRoot, isTypstRoot } from '../docformat.js';

// Slash commands for the embedded assistant.
//
// A `/name` typed in the assistant input is expanded here, server-side, into a
// full instruction before the run starts — the model never sees the shorthand.
// The point is that the PROMPT is the feature: each command encodes a procedure
// (which tools to use, what to ignore, what not to touch) that a user would
// otherwise have to spell out correctly every single time.
//
// A project's non-.tex sources — Makefile, R, Python, Stata — are ordinary text
// files here (see isTextPath), so commands can and do read them; /check_method
// exists precisely because that cross-reading is what nobody does by hand.
//
// Every prompt below is written against the assistant's actual tool belt:
// list_files, read_file, write_file, propose_edit, add_comment, reply_comment,
// list_comments, search_project, compile, get_compile_log, locate_in_pdf,
// get_pdf_page_image.
//
// NOTE for editors: these are template literals, so every LaTeX backslash must
// be written doubled (\\ref) — a lone \r or \c is silently eaten by JS.
//
// NOTE also that Typst's markup lives in these same template literals without
// escaping — `#`, `$`, `@`, `<label>` and `//` are all ordinary characters to
// JS — so a Typst arm reads as written. Backticks still need escaping.
//
// FORMAT AWARENESS. Every prompt is expanded with a `ctx` carrying the
// project's document format (api.js supplies it from docFormat()), because a
// prompt is only as good as its assumptions and half of these were LaTeX's:
// "review the project's .tex sources", "ignore comment lines starting with %",
// "read_file the file the error names". On a Markdown project each of those is
// actively wrong — % is literal prose, .tex may not exist at all, and the file
// a compile error names is the GENERATED .tex inside the reserved .texfleet
// directory, which read_file refuses by construction (safePath) with a message
// about .git that never mentions read_build_source. This mirrors what
// loop.js's buildSystem() already does for the system prompt; the "Fix my
// build" button sends plain text and so was always covered, and only a typed
// /command reached the model with the wrong procedure in it.
//
// The LaTeX wording is kept verbatim wherever it branches, so a Markdown
// project gains guidance without a LaTeX project's behaviour moving.
//
// WHICH format, though, is two different questions, and a command has to ask
// the one that matches what it operates on:
//
//   - A command that operates on ONE NAMED FILE branches on THAT FILE.
//     A project is not only its root: a Markdown-rooted project can hold .tex
//     files reached by raw \input, and the first cut of this change keyed the
//     branch on the project, so `/check_grammar appendix.tex` on a Markdown
//     project told the model "there is no '%' comment, a line starting with %
//     is visible prose" about a file where % is a comment — newly wrong
//     guidance for a case that used to be right.
//   - A command that operates on the PROJECT — the build, the whole-corpus
//     prose sweep, the cross-reference graph — branches on the project's root
//     format, because that is what decides the toolchain and what the corpus
//     is.
//
// The ctx carries the format as docFormat's own STRING, not as a boolean. A
// boolean can only ever name two of three formats, and the third silently
// becomes whichever one `false` means — which for a Typst project would be the
// LaTeX procedure: read the `.log`, ignore `%` comments, chase overfull boxes,
// none of which exists in a Typst build.
//
// `ctx.markdown` stays as an alias because it is the shape this function was
// born with and the one e2e-regressions #MD14 drives all of its assertions
// through. Reinterpreting a legacy `{markdown:true}` as LaTeX would answer a
// Markdown project with the LaTeX procedure — exactly the failure that group
// exists to catch — so the old shape keeps meaning what it meant.
const fmt = (ctx) => ctx?.format ?? (ctx?.markdown ? 'markdown' : 'latex');

// Pick a format's arm. LaTeX is the fallback for anything unlisted, matching
// docFormat's own rule and keeping a caller that predates a format (or passes
// no ctx at all) on today's behaviour rather than on a throw.
const pick = (ctx, arms) => arms[fmt(ctx)] ?? arms.latex;

// Which MARKUP a named file is written in. Deliberately WIDER than
// docformat.js's isMarkdownRoot, and the gap between the two is the point:
//
//   - isMarkdownRoot answers "may this file be a COMPILE ROOT". .rmd and .qmd
//     are excluded there on purpose — knitting either means executing the
//     project's R, and nothing here ever runs project code. That refusal is
//     about what RUNS, and widening it would quietly undo it.
//   - This one answers "how do I TALK ABOUT this file's markup", and there
//     .rmd and .qmd are Markdown in every way a prompt cares about: YAML front
//     matter, [@key] citations, fenced code, and no '%' comment. A file that
//     cannot be compiled is still perfectly editable, reviewable and tightenable
//     here (see docformat.js), so these commands do reach one.
//
// Keying the first cut of this on isMarkdownRoot alone sent .rmd and .qmd to
// the LaTeX wording, which told /tighten to preserve a preamble and '%'
// comments in a file whose untouchable part is its YAML front matter — the
// same class of harm this branch exists to prevent, reached through a
// different extension. Anything outside the family still falls back to LaTeX,
// matching docFormat's own rule that what is not recognisably Markdown is
// treated as LaTeX; `notes.txt` therefore lands where it always did.
//
// `.typ` has no such family: Typst has one extension and no knitr-shaped
// cousin, so isTypstRoot answers the markup question unchanged.
const MD_FAMILY_EXT = /\.(rmd|qmd)$/i;
const isMarkdownMarkup = (file) => isMarkdownRoot(file) || MD_FAMILY_EXT.test(String(file ?? ''));
const markupOf = (file) => {
  if (isMarkdownMarkup(file)) return 'markdown';
  if (isTypstRoot(file)) return 'typst';
  return 'latex';
};

// `file` empty (no argument) falls back to the project, which is correct for
// every command: with no file named, a command is talking about the project.
const pickFor = (file, ctx, arms) => arms[file ? markupOf(file) : fmt(ctx)] ?? arms.latex;

// Tool names the review-only commands must not call. Kept as a named string so
// the same refusal is worded identically everywhere the model reads it.
const NO_EDITS = 'Do not call write_file or propose_edit in this run — not even for a change you are sure about.';

export const COMMANDS = [
  {
    name: 'check_grammar',
    summary: 'Comment on grammar and style, changing nothing',
    usage: '/check_grammar [file]',
    prompt: (args, ctx) => {
      const file = args.trim();
      // The SWEEP describes the project's corpus, so it keys on the project.
      // Only reached when no file was named, where pickFor agrees anyway.
      const sweep = pick(ctx, {
        markdown: `Call list_files, then review the project's Markdown sources (.md) — skip .bib, .csl, generated files and anything that is not prose. Read them with read_file in the order they appear, the root document first.`,
        typst: `Call list_files, then review the project's Typst sources (.typ) — skip .bib, .yml/.yaml bibliographies, files that are only \`#set\`/\`#show\` rules or reusable \`#let\` definitions, and anything else that is not prose. Read them with read_file in the order they appear, the root document first.`,
        latex: `Call list_files, then review the project's .tex sources — skip .bib, .cls, .sty, generated files and anything that is not prose. Read them with read_file in the order they appear, main file first.`,
      });
      const scope = file
        ? `Review exactly one file: ${file}. Read it with read_file. If it does not exist, say so and stop.`
        : sweep;
      // What is markup rather than prose. This one describes the FILE being
      // read, so it keys on the named file when there is one — see pickFor.
      // Getting it wrong is not a cosmetic failure in any direction: the
      // LaTeX list told the model to ignore lines starting with %, which in
      // Markdown is ordinary visible prose, while saying nothing about the YAML
      // front matter; the Markdown list says % is prose, which for a .tex file
      // named on a Markdown project is exactly as wrong the other way. In Typst
      // % is visible prose too (measured — it typesets as a literal '%'), and
      // the comment is `//`, so BOTH existing lists are wrong about a .typ file
      // and in opposite ways.
      const ignore = pickFor(file, ctx, {
        markdown: `Read Markdown as Markdown, not as English. The YAML front matter at the top of the file — everything between the opening \`---\` and the closing \`---\` — is document metadata, not prose: do not review it. Ignore fenced and indented code blocks, inline code in backticks, raw \`{=latex}\` blocks and any raw LaTeX written inline, HTML comments (\`<!-- … -->\`), link and image targets, file paths, URLs, attribute braces like \`{#sec:intro}\`, citation keys, and everything inside math — $...$ and $$...$$. There is no '%' comment in Markdown: a line starting with % is visible prose and you should review it like any other. A citation key is not a misspelled word: flagging \`[@smith2019]\` as a spelling error is the single worst thing you can do here, so when in doubt, say nothing.`,
        typst: `Read Typst as Typst, not as English. A \`#\` starts CODE, not a heading and not a comment: ignore \`#set\`, \`#show\`, \`#let\`, \`#import\`, \`#include\`, \`#figure\`, \`#table\`, \`#cite\`, \`#link\`, \`#bibliography\` and every other \`#\`-prefixed call together with its arguments. Ignore \`<label>\` anchors and the \`@name\` references and citations that point at them, raw blocks in backticks, table and figure bodies, file paths, URLs, and everything inside math — inline \`$...$\` and display \`$ ... $\`. Typst's comments are \`//\` to end of line and \`/* … */\`; skip those. There is no '%' comment in Typst: a line starting with % is visible prose and you should review it like any other. A \`@key\` is not a misspelled word: flagging \`@smith2019\` or a function name like \`#figure\` as a spelling error is the single worst thing you can do here, so when in doubt, say nothing.`,
        latex: `Read LaTeX as LaTeX, not as English. Ignore command names and their arguments where they are not prose: \\citep, \\citet, \\ref, \\eqref, \\label, \\cite keys, \\begin/\\end, \\usepackage, \\input, tabular bodies, file paths, URLs, and everything inside math — $...$, \\(...\\), \\[...\\], equation/align/gather environments. Ignore comment lines starting with %. A macro name is not a misspelled word: flagging \\citep or a citation key like smith2019 as a spelling error is the single worst thing you can do here, so when in doubt, say nothing.`,
      });
      return `Do a grammar and language REVIEW pass. This is a review, not an edit: you leave comments, the author decides.

Scope
${scope}

How to report
For each real problem, call add_comment once with the file, the line number the problem is on, and a short body. One comment per issue — never one comment listing several. If a sentence runs across lines, anchor the comment to the line carrying the error, not the line the sentence starts on. Before you begin, call list_comments to see what is already flagged, and do not re-open a thread on an issue someone has already raised.

Never change the source
${NO_EDITS} Comments are how a reviewer speaks in this product; an unasked-for edit destroys the author's ability to judge your suggestion against the original.

What to ignore
${ignore}

What to report
Genuine language errors in running prose: subject-verb and number agreement, wrong or missing articles, wrong prepositions, tense inconsistency within a passage, dangling and misplaced modifiers, broken or run-on sentences, mismatched plurals, doubled or missing words, and sentences so tangled a reader has to go back and start them again.

What NOT to report
Style preferences are not errors. Leave alone: passive voice, Oxford commas, "which" versus "that", British versus American spelling, sentence length, hedging, terminology choices, and any rewrite whose only merit is that you would have phrased it differently. If you cannot name what is grammatically wrong, it is not a finding.

Body of each comment
Quote the offending words, say in one clause what is wrong, and give the replacement. Two sentences at most. Example: '"the results shows" — subject-verb agreement; use "the results show".'

Budget
At most 20 comments in one run. If there are more issues than that, post the 20 most serious ones — real errors before clumsiness — and stop. Work through files in order so a second run can pick up where you left off, and end your reply by naming the file and line you stopped at, plus a one-line summary of what kind of problems dominate. If you found nothing worth flagging, say that plainly instead of inventing findings.`;
    },
  },

  {
    name: 'fix_build',
    summary: 'Compile, diagnose the errors, fix the causes, recompile until clean',
    usage: '/fix_build',
    // The one command where the LaTeX procedure does not merely read oddly on a
    // Markdown project but cannot be followed at all: step 2 says to read_file
    // the file the error names, and for a Markdown root that is the generated
    // .tex under the reserved .texfleet directory. read_file refuses it (a
    // reserved component; safePath's message is about .git and never mentions
    // read_build_source), so the run hard-errored on its first real step.
    //
    // Typst is the opposite shape and needs its own arm for that reason: it is
    // SINGLE-stage, so there is no generated file at all and nothing in
    // .texfleet to read — a Markdown-shaped procedure would send the model
    // hunting for one. What it does need instead is Typst's own reporting
    // behaviour, which the LaTeX arm gets wrong in both directions: an
    // unresolved reference is a hard ERROR here rather than a warning, while a
    // warning alone still exits 0 with a PDF (both measured on 0.15.1).
    prompt: (args, ctx) => pick(ctx, {
      markdown: `Get this project building. This project's root document is MARKDOWN: pandoc converts it to LaTeX, then latexmk typesets that.

1. Call compile and look at the structured error list (file, line, message) rather than guessing.
2. Work out which STAGE each error came from, because the two need different moves.
   - An error naming the .md file itself is a pandoc (stage 1) error: the conversion never ran. These are STRUCTURAL — a YAML front matter that does not parse, a \`bibliography:\` or \`csl:\` file that cannot be read — so read_file the .md and repair the metadata block or the path it names. There is no single offending token to delete; treat the error's "line N, column M" as the point pandoc gave up, not necessarily the mistake.
   - An error naming a .tex file inside the \`.texfleet\` directory is a LaTeX (stage 2) error against the file pandoc GENERATED. read_file cannot open that path — it is reserved — so call read_build_source to see what pandoc emitted, at the line the error names. Then work back to the Markdown that produced it and fix the MARKDOWN. Never write to the generated file: it is rewritten from your Markdown on every compile, so the edit is discarded and the error returns.
3. Fix the cause with write_file, always in a Markdown source. Common causes here: unbalanced quotes or brackets in the front matter, a \`bibliography:\` pointing at a file that is not in the project, a raw \`{=latex}\` block using a command no package provides, an unclosed math delimiter, a stray backslash command written outside a raw block. Fix the error; never delete or comment out the line that carries it. Commenting out an author's equation or citation to silence a message is not a fix, it is data loss — and in a front matter it cannot even silence the message, since the block still fails to parse. If you genuinely cannot repair a line, leave it alone and say so at the end.
4. Recompile. Repeat until the error count is zero or you stop making progress. If a compile still fails after three attempts on the same error, stop and explain what the error is and what you would need in order to fix it (a missing package, a file that is not in the project, a decision only the author can make).

Warnings are not errors — do not chase them unless the build is already clean and you have nothing else to report. One warning is worth reading even so: an unresolved citation key does NOT fail the build, it typesets as a bold \`(key?)\`, and the warning in the log is the only trace. Finish with a one-paragraph summary of what was broken and what you changed.`,

      typst: `Get this project building. This project's root document is TYPST: typst compiles it in a SINGLE pass, so every error names one of the project's own \`.typ\` files at a line you can open and edit. There is no generated intermediate anywhere in this project — the file an error names IS the file you fix.

1. Call compile and look at the structured error list (file, line, message) rather than guessing. Typst reports a column as well; it is at the end of the message text.
2. read_file the file each error names and look at the line it gives. Typst's line is usually the mistake itself rather than the point the parser gave up, so start there.
3. Fix the cause with write_file. Common causes: an unclosed \`[\`, \`(\`, \`{\` or \`$\`; a \`#\` code expression whose brackets do not balance; an unknown variable or function name; a \`#import\`/\`#include\`/\`#read\` of a path that is not in the project; an image path that does not exist; a \`#set\`/\`#show\` rule given an argument of the wrong type; and — the one with no LaTeX counterpart — an \`@name\` whose target does not exist, which does not degrade, it FAILS the build. Fix the error; never delete or comment out the line that carries it (\`//\` is Typst's line comment). Commenting out an author's equation or citation to silence a message is not a fix, it is data loss — if you genuinely cannot repair a line, leave it alone and say so at the end.
4. Recompile. Repeat until the error count is zero or you stop making progress. If a compile still fails after three attempts on the same error, stop and explain what the error is and what you would need in order to fix it (a package this server cannot fetch, a file that is not in the project, a decision only the author can make).

Two things about how Typst reports change how you read the list, and both look like tooling faults when they are not. PARSE errors arrive all at once, but evaluation and layout errors are FAIL-FAST: a document with three missing images reports one error, so a one-entry log does not mean one mistake and only a clean compile proves you are done. And a WARNING alone still exits 0 and still produces a PDF — \`unknown font family\` is the common one, and it silently changes how the whole document looks — so read the warnings even on a green build.

Two error messages are worth recognising on sight, because both send you to the wrong file if you read them literally. "label <x> does not exist in the document" is what you get for BOTH a broken \`@x\` cross-reference and a \`@x\` citation whose key is missing from the bibliography — check the \`.bib\` before hunting for a \`<x>\` anchor. And \`cannot reference heading without numbering\` means the target exists but its kind is unnumbered: the fix is a \`#set heading(numbering: ...)\` (or \`#set math.equation(numbering: ...)\`) rule, not a change to the reference.

Finish with a one-paragraph summary of what was broken and what you changed.`,

      latex: `Get this project building.

1. Call compile and look at the structured error list (file, line, message) rather than guessing.
2. For each error, read_file the file it names and find the CAUSE. The reported line is where LaTeX gave up, which is often one or two lines after the real mistake — an unclosed brace or environment, a missing \\usepackage for a macro that is used, a typo in a command name, a stray & or unescaped %, a \\begin without its \\end.
3. Fix the cause with write_file. Fix the error; never delete or comment out the line that carries it. Commenting out an author's equation or citation to silence a message is not a fix, it is data loss — if you genuinely cannot repair a line, leave it alone and say so at the end.
4. Recompile. Repeat until the error count is zero or you stop making progress. If a compile still fails after three attempts on the same error, stop and explain what the error is and what you would need in order to fix it (a missing package, a file that is not in the project, a decision only the author can make).

Warnings (overfull boxes, undefined references on a first pass) are not errors — do not chase them unless the build is already clean and you have nothing else to report. Finish with a one-paragraph summary of what was broken and what you changed.`,
    }),
  },

  {
    name: 'check_refs',
    // Format-neutral wording on purpose: listCommands() is served by
    // GET /api/commands, which is deliberately project-free (see api.js), so a
    // summary naming \ref and \cite was simply wrong in a Markdown project's
    // command menu — where the same audit reads `{#sec:}` attributes and
    // `[@key]` citations. The PROMPT branches; the menu entry describes the job.
    summary: 'Audit cross-reference targets and citation keys, reporting only',
    usage: '/check_refs',
    prompt: (args, ctx) => {
      // A Markdown project spells all four sets differently, and one of them
      // does not exist at all: `\bibliography{}` is unavailable, the .bib comes
      // from the front matter's `bibliography:` key. pandoc-crossref is not
      // installed and will not be (docs/markdown.md), which turns `[@fig:x]`
      // from a cross-reference into an unresolvable CITATION — the single most
      // valuable finding this command can make on a Markdown paper, and one the
      // LaTeX prompt could not even describe.
      //
      // Typst collapses two of the four sets into one SPELLING: `@name` is a
      // cross-reference when `<name>` is in the document and a citation when
      // the name is a key in the bibliography, and typst cannot tell you which
      // you meant — a missing key and a missing anchor both report as "label
      // <name> does not exist in the document" (measured on 0.15.1). What that
      // changes for this command is its VALUE, not just its vocabulary: a
      // broken reference fails the Typst build outright instead of typesetting
      // as `??` or `(key?)`, so the findings worth hunting here are the ones a
      // compile does NOT catch — an unreferenced anchor, an ambiguity between
      // the two roles of `@`, a duplicate `<label>`.
      const gather = pick(ctx, {
        markdown: `Use search_project (and read_file where you need surrounding context) to collect four sets:
- every label defined. In Markdown there are two spellings: a heading or figure attribute — \`# Introduction {#sec:intro}\`, \`![Caption](fig.pdf){#fig:one}\` — which pandoc turns into a real \\label, and raw \\label{...} written inside a raw LaTeX block or an equation environment;
- every reference used. Cross-references are raw LaTeX passed straight through: \\ref, \\eqref, \\pageref, \\autoref, \\cref, \\Cref (a \\cref may hold several comma-separated targets);
- every citation key used — \`[@key]\` and bare \`@key\`, splitting the semicolon-separated key lists inside one bracket, plus any \\cite/\\citep/\\citet written inside raw LaTeX;
- every key defined in the bibliography. Find it from the root document's YAML front matter: the \`bibliography:\` key names the file (or a list of files). Its entry keys are @article{key, / @book{key, and so on for BibTeX, or the \`id\` fields for CSL-JSON/YAML.`,
        typst: `Use search_project (and read_file where you need surrounding context) to collect four sets:
- every label defined — a \`<name>\` anchor, which may sit after a heading, a figure, a table, a display equation or any other element, with its file and line;
- every \`@name\` used, with its file and line. This is the same spelling for a cross-reference and for a citation, so collect them all first and sort them out afterwards. A \`#ref(<name>)\` call is the long form of the same thing;
- every key defined in the bibliography. Find the file from the \`#bibliography("refs.bib")\` call (its argument may be a single path or an array of them); the keys are the entry keys in @article{key, / @book{key, and so on for BibTeX, or the \`key\` fields for a Hayagriva \`.yml\`;
- every \`#cite(...)\` call, which is the explicit form of a citation and takes a label like \`<smith2019>\`.`,
        latex: `Use search_project (and read_file where you need surrounding context) to collect four sets:
- every \\label{...} defined, with its file and line;
- every reference used — \\ref, \\eqref, \\pageref, \\autoref, \\cref, \\Cref (a \\cref may hold several comma-separated targets);
- every citation key used — \\cite, \\citep, \\citet, \\citeauthor, \\citeyear and their starred forms, splitting comma-separated key lists;
- every key defined in the project's .bib files, which are the entry keys in @article{key, / @book{key, and so on.`,
      });
      const report = pick(ctx, {
        markdown: `- references whose target has no matching label, counting both spellings above;
- citation keys with no matching entry in the bibliography. This is the one that bites hardest here: an unresolved key does NOT fail the compile, it typesets as a bold \`(key?)\` in the finished PDF;
- any \`[@fig:...]\`, \`[@sec:...]\`, \`[@tbl:...]\` or \`[@eq:...]\`. That is pandoc-crossref syntax, and pandoc-crossref is not installed on this server and will not be. Pandoc reads it as an ordinary citation, so it degrades to a bold \`(fig:x?)\` with nothing to say it was meant as a cross-reference. Report every one as a real finding and give the working form: a \`{#fig:x}\` attribute plus \\ref{fig:x};
- a float carrying BOTH a \`{#fig:x}\` attribute and its own raw \\label{fig:x} — that is two conflicting labels on one object;
- duplicate label definitions (the same name defined twice);
- and, as a low-priority note only, labels that are defined but never referenced.`,
        typst: `- every \`@name\` that matches neither a \`<name>\` anchor nor a bibliography key. Say which of the two you think was meant and why, because typst's own message ("label <name> does not exist in the document") does not distinguish them and sends the author looking in the wrong file half the time;
- an \`@name\` that matches BOTH a \`<name>\` anchor and a bibliography key. That is a real ambiguity in the document, not a style point;
- a reference to a heading or an equation that carries no numbering. Typst refuses these outright ("cannot reference heading without numbering"), and the fix is a \`#set heading(numbering: ...)\` or \`#set math.equation(numbering: ...)\` rule rather than a change to the reference;
- duplicate \`<label>\` definitions (the same name defined twice);
- and, as a low-priority note only, labels that are defined but never referenced.

One thing to say plainly in your verdict: in Typst every one of the first three FAILS the build rather than degrading in the PDF, so if this project compiles cleanly they cannot be present. When that is the case, say so and spend the run on the duplicates and the unreferenced anchors, which a clean compile does not rule out.`,
        latex: `- references whose target has no matching \\label;
- citation keys with no matching entry in any .bib file;
- duplicate \\label definitions (the same name defined twice);
- and, as a low-priority note only, labels that are defined but never referenced.`,
      });
      const inert = pick(ctx, {
        markdown: `Inert text is not a reference
Markdown has no '%' comment — a line starting with % is ordinary visible prose. What IS inert: an HTML comment (\`<!-- … -->\`), and anything inside a fenced or indented code block or inline backticks, where a \`[@key]\` or \\ref is being shown rather than used. Check the surrounding lines before you judge a match. Reporting a code sample as a broken reference is a false alarm that costs the author real time.`,
        typst: `Inert text is not a reference
Typst has no '%' comment — a line starting with % is ordinary visible prose. What IS inert: a \`//\` line comment, a \`/* … */\` block comment, and anything inside a raw block in backticks, where an \`@key\` or a \`<label>\` is being shown rather than used. Note that \`//\` inside a URL does not start a comment (typst special-cases it), so do not read \`https://example.com\` as commented-out text. Check the surrounding lines before you judge a match. Reporting a code sample as a broken reference is a false alarm that costs the author real time.`,
        latex: `Commented-out lines are inert
A line whose content is preceded by an unescaped % is a LaTeX comment: nothing on it exists as far as the document is concerned. A \\ref or \\cite inside a comment is not a broken reference, and a \\label inside a comment does NOT define anything. Check the line text around every match before you judge it. Reporting a commented-out line as a broken reference is a false alarm that costs the author real time.`,
      });
      return `Audit this project's cross-references and citations. This is an audit: you report, you change nothing.

Gather the evidence
${gather}

Then report
${report}

${inert}

Never invent a key
Every label, key and file name you put in your report must be one you actually read in a tool result. Do not guess at a key's likely spelling, do not reconstruct one from memory, and do not describe a near-miss as if it were confirmed. If you could not read a .bib file, say the citation check is incomplete rather than reporting its keys as missing.

Output
${NO_EDITS} Do not call add_comment either — put everything in your reply. Group findings by kind, give file and line for each, and lead with a one-line verdict ("12 references, 34 citations, all resolve" is a perfectly good answer). If a suspected problem is only a suspicion, label it as such.`;
    },
  },

  {
    name: 'check_method',
    summary: 'Check what the text claims against what the code actually does',
    usage: '/check_method [topic or file]',
    prompt: (args, ctx) => {
      const focus = args.trim();
      const scope = focus
        ? `The user narrowed this to: ${focus}. Interpret it as either a topic (a method, a table, an estimator) or a file, and confine the audit to the prose and the code that bear on it.`
        : `No focus was given, so cover the paper's substantive method and results claims. If the pipeline is large, prioritise: the estimator or model specification first, then anything the paper reports a number for, then data construction, then everything else.`;
      // Only two clauses here are LaTeX-specific: which extension holds the
      // PROSE (step 1), and what counts as commented-out. The rest of the
      // command is about the pipeline — R, Python, Stata, the Makefile — which
      // is identical either way, and is why this command exists at all.
      //
      // Both key on the PROJECT, deliberately, even though this command takes
      // an argument. Two reasons. The argument is documented as "a topic or a
      // file" and is usually a topic ("the estimator", "Table 3"), so it is not
      // reliably a filename to derive anything from. And what these clauses
      // describe is the whole corpus this audit sorts and reads, not one file:
      // keying them on the argument would announce "prose (.tex)" for a project
      // whose prose is entirely .md merely because the user typed one .tex
      // filename after the command. `scope` already carries the narrowing.
      const sortFiles = pick(ctx, {
        markdown: `1. Call list_files. Sort what you get into three groups: prose (.md — this project's root document is Markdown), the pipeline (Makefile, .R, .py, .do, .jl, .stan, .sql and friends), and generated inputs (.csv, .tsv, and any .tex or .md the pipeline writes rather than a human). Do not go looking for the generated LaTeX of the build: it is derived from the prose, so it is never independent evidence of anything.`,
        typst: `1. Call list_files. Sort what you get into three groups: prose (.typ — this project's root document is Typst), the pipeline (Makefile, .R, .py, .do, .jl, .stan, .sql and friends), and generated inputs (.csv, .tsv, and any .typ or .tex the pipeline writes rather than a human). A .typ that is only \`#set\`/\`#show\` rules or \`#let\` definitions is configuration, not prose and not pipeline; note it and move on.`,
        latex: `1. Call list_files. Sort what you get into three groups: prose (.tex), the pipeline (Makefile, .R, .py, .do, .jl, .stan, .sql and friends), and generated inputs (.csv, .tsv, and any .tex the pipeline writes rather than a human).`,
      });
      const inertCode = pick(ctx, {
        markdown: `Commented-out code is inert: a specification behind a # is not what the paper ran, and neither is prose inside an HTML comment (\`<!-- … -->\`) or inside a fenced code block. Markdown has no '%' comment — a line starting with % is visible text and counts as a claim like any other.`,
        // '#' means opposite things on the two sides this command reads at
        // once: a comment in R/Python/the Makefile, and CODE in the .typ prose.
        // Saying only "a specification behind a # is inert" would license
        // ignoring every `#figure` and `#let` in the paper itself.
        typst: `Commented-out code is inert: a specification behind a # in a script is not what the paper ran, and neither is prose behind Typst's \`//\` line comment or inside a \`/* … */\` block. Mind that # does not mean the same thing on both sides — in a .typ file it starts CODE, not a comment. Typst has no '%' comment either: a line starting with % is visible text and counts as a claim like any other.`,
        latex: `Commented-out code is inert: a specification behind a # or % is not what the paper ran, and neither is a \\%-commented LaTeX line.`,
      });
      return `Audit whether this paper's PROSE agrees with the CODE that produced its results. This is an audit: you report, you change nothing — not the text, not the code.

Why this command exists
Method sections drift. A specification is changed in the script and the sentence describing it is not, a sample filter is added, a control is dropped, the number of bootstrap replications is raised, a table is regenerated with different standard errors. Only someone who reads both sides catches it. That is the whole job here.

Scope
${scope}

Procedure
${sortFiles}
2. Work out the pipeline's SHAPE before its details. A Makefile, if there is one, tells you which script produces which artifact and in what order; without one, infer it from what each script reads and writes. Say in your reply which file you believe produces each table or figure the paper reports, and say when you could not tell.
3. Read the prose that makes checkable claims — the method, data and results sections — and write down each claim with its file and line. The method and data sections are where this command earns its keep: they describe the specification, the sample and the constants, and every one of those is checkable against the scripts alone.
4. Go through that list claim by claim and give EVERY claim its own verdict — agrees, differs, or unverifiable — by finding and reading the code that implements it. Judge agreement on what the code DOES, not on what its comments or variable names say it does. You may not stop this pass early, and you may not answer for the paper as a whole until every claim on your list has a verdict of its own. A results section that reduces to \\input of a table you do not have is one unverifiable claim; it says nothing about the others and is never a reason to end the audit.

What counts as a finding
- The specification differs: a control, fixed effect, interaction, lag, weight or offset that the text names and the code omits, or vice versa.
- The sample differs: a filter, exclusion, winsorisation, trimming or date range applied in code and not described, or described and not applied.
- The estimator or inference differs: OLS described where the code fits a logit, clustered standard errors described where the code leaves them classical, a different bootstrap or resampling scheme.
- A stated constant disagrees with the code: number of folds, iterations, replications, seed, significance level, bandwidth, tuning parameter, unit or scale conversion.
- A number in the text disagrees with the generated file it came from — an N, a coefficient, a percentage — where you can actually read both.
- The text describes a step that exists nowhere in the pipeline, or the pipeline performs a substantive step the text never mentions.

What is NOT a finding
Do not report style, naming, code quality, dead code, missing comments, inefficiency, or a preference for how something should have been implemented. Do not report that a script does something the paper simply does not discuss — papers are allowed to be shorter than their pipelines; only report an OMISSION when the paper is describing that step and leaves out something that changes what the reader would conclude. ${inertCode}

Evidence or silence
Every finding must cite both sides: the prose file and line, and the code file and line, each of which you actually read in a tool result. Quote the fragment from each. Those two quotes ARE the evidence — a finding is complete the moment you have them. It does not need the generated table, the data, or a run of the pipeline, and nothing here executes code in any case. If the text says OLS and the script fits a logit, that is a confirmed finding whether or not the table it produced is in the project.

"Unverifiable" is for claims whose other half you never got: the script is missing, you could not tell which file produces the artifact, or the number comes from a data file you cannot read. A missing generated file makes that file's NUMBERS unverifiable and nothing else — never demote a specification, sample or constant mismatch you read on both sides into the unverifiable list because some downstream artifact is absent.

Fabricating a file name, a line number or a code fragment to complete a finding is the worst possible outcome of this command, far worse than reporting nothing.

Output
${NO_EDITS} Do not call add_comment either — put everything in your reply, in this shape:

1. One verdict line. Count the findings you are about to list and name that number: "Three discrepancies", or "No discrepancies". Write it LAST, after the list, so it cannot contradict it — a verdict of "one discrepancy" over three listed findings, or "no discrepancies" over a list of mismatches, makes the whole report untrustworthy no matter how good the findings are. A verdict of "no discrepancies" is only allowed when your claim-by-claim pass actually produced no "differs"; if that is the verdict, show the pass — each claim and the code you matched it to — so the author can see the audit happened.
2. The findings, worst first, each as: the claim (file:line, quoted), what the code does (file:line, quoted), one sentence on why the difference matters. One entry per real finding and no empty slots — never write "Finding 3: none".
3. What you checked and could not verify, so the author knows the audit's edges.

"I checked 9 method claims against 4 scripts and they agree" is a complete and valuable answer.`;
    },
  },

  {
    name: 'tighten',
    summary: 'Tighten the prose of one file as a reviewable proposal',
    usage: '/tighten <file>',
    prompt: (args, ctx) => {
      const file = args.trim();
      // No file given: the honest move is to ask, not to pick one and rewrite it.
      if (!file) {
        return `The user typed /tighten without naming a file, and this command rewrites a whole file — so do not guess which one they meant.

Call list_files, then reply asking which file to tighten, listing the project's ${pick(ctx, { latex: '.tex', markdown: '.md', typst: '.typ' })} files as options. Change nothing and call no other tools.`;
      }
      // What must survive a rewrite. This command rewrites ONE NAMED FILE, so
      // it keys on that file, not on the project — see pickFor. The LaTeX list
      // names macros and '%' comments; a Markdown file's untouchables are its
      // front matter, its link/attribute syntax and its fenced code — and its
      // '%' lines are prose the rewrite is actually supposed to reach. A Typst
      // file's are its `#set`/`#show` rules and its `<label>` anchors: rewrite
      // a line and drop the anchor off the end of it and the build FAILS at
      // every `@name` that pointed there, which no other format's list does.
      const preserve = pickFor(file, ctx, {
        markdown: `- Every citation (\`[@key]\`, \`@key\`), link, image, footnote, attribute (\`{#sec:intro}\`) and any raw LaTeX command, spelled exactly as it is now.
- The YAML front matter at the top of the file, byte for byte — it is document metadata, not prose, and a rewrite there changes the build.
- All maths ($...$ and $$...$$), fenced and indented code blocks, raw \`{=latex}\` blocks, table bodies, and HTML comments.
- The document structure: same headings, same order, same level, nothing merged or dropped.`,
        typst: `- Every \`<label>\` anchor and every \`@name\` reference or citation, spelled exactly as it is now and left attached to the element it was on. An anchor dropped from a rewritten line does not degrade quietly here: every \`@name\` pointing at it fails the build.
- Every \`#\`-prefixed call — \`#cite\`, \`#link\`, \`#figure\`, \`#footnote\` and the rest — with its arguments unchanged.
- The \`#set\`, \`#show\`, \`#let\` and \`#import\` rules, byte for byte. They are the document's configuration, not prose, and a rewrite there changes how the whole thing typesets.
- All maths (inline \`$...$\` and display \`$ ... $\`), raw blocks in backticks, table and figure bodies, and \`//\` and \`/* … */\` comments.
- The document structure: same headings, same order, same level, nothing merged or dropped.`,
        latex: `- Every citation, \\label, \\ref, \\cite, footnote, and macro call, spelled exactly as it is now.
- All maths, verbatim blocks, tabular bodies, comments starting with %, and the preamble.
- The document structure: same sections, same order, same environments, nothing merged or dropped.`,
      });
      return `Tighten the prose of ${file}, and deliver it as a proposal the author can review hunk by hunk.

Procedure
1. read_file ${file}. If it does not exist, say so and stop.
2. Rewrite the prose for concision.
3. Submit the complete new content of the file in ONE propose_edit call, with a title like "Tighten prose in ${file}".

Use propose_edit, not write_file
This is a rewrite of someone's writing: it lands as a change-set they accept or reject hunk by hunk. Do not call write_file for this, and do not call both — that applies the edit and leaves a phantom review open at the same time.

What "tighten" means
Cut padding and redundancy: empty openers ("It is important to note that", "In order to"), doubled words that say one thing, restatements of the previous sentence, adverbs carrying no weight, and clauses that survive being deleted. Prefer the shorter construction where it says the same thing.

What must survive untouched
- Meaning. Every claim, hedge, qualification and caveat stays. Weakening "suggests" into "shows" is a factual change, not tightening.
- The author's terminology — do not swap in a synonym for a term the paper uses consistently.
${preserve}

Keep the diff readable
Keep the file's existing line and paragraph structure — edit within lines and leave untouched lines byte-identical. Do not reflow or re-wrap the whole file: a global rewrap turns every line into a diff hunk and makes the change unreviewable, which defeats the point of proposing it.

Finish by summarising in your reply what you cut and roughly how much shorter the file is.`;
    },
  },
];

const byName = new Map(COMMANDS.map((c) => [c.name, c]));

// The API surface: everything but the prompts, which are an implementation
// detail the client has no use for.
export function listCommands() {
  return COMMANDS.map(({ name, summary, usage }) => ({ name, summary, usage }));
}

// Parse a leading /name off a message. Returns null when the message is not a
// command at all, or names one we do not have.
export function matchCommand(message) {
  if (typeof message !== 'string') return null;
  const m = /^\s*\/([A-Za-z0-9_-]+)([\s\S]*)$/.exec(message);
  if (!m) return null;
  const command = byName.get(m[1].toLowerCase());
  if (!command) return null;
  return { name: command.name, args: m[2].trim(), command };
}

// Expand a slash command into the instruction the model actually runs.
// Returns null for anything else — including an unknown /name, which must reach
// the model as ordinary text (it may be a path, or a typo worth answering)
// rather than vanishing into a silent no-op.
//
// `ctx` is `{ format }` — docFormat's own string, from api.js and loop.js.
// `{ markdown: boolean }` is still honoured (see fmt above), and a missing ctx
// expands the LaTeX procedure, which is what every caller got before this
// argument existed.
export function expandCommand(message, ctx = {}) {
  const hit = matchCommand(message);
  if (!hit) return null;
  const { prompt } = hit.command;
  return typeof prompt === 'function' ? prompt(hit.args, ctx) : String(prompt);
}
