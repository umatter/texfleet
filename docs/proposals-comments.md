# Proposals & comments

## Proposals

A proposal is an agent's change that waits for a human. The agent calls
`propose_edit` with the new content of a file; TexFleet diffs it against the
file as it was when the proposal opened, and **04 PROPOSALS** (Alt+4) shows
the result as hunks.

**Review** opens the overlay. Each hunk can be accepted or rejected on its
own, and each hunk has a comment thread — an agent can answer there
(`comment_on_hunk`) and revise. **Resolve** applies the accepted hunks.

Application is careful:

- Hunks are applied to the file *as it is now*, by searching for their
  context, bottom-up — so edits you made in the meantime are preserved.
- A hunk whose context can no longer be found is reported as a conflict, not
  forced.
- A snapshot is taken before anything is applied.
- Hunk identities are anchored to the original text, so if the agent grows the
  proposal, your decisions and comments stay on the hunks you made them on.
- The apply is still refused if the content changed while you were reading it.
  Opening a proposal hands you a version of it; **Resolve** sends that version
  back, and a diff the agent has reworked or extended since answers *the
  proposal changed after you read it* (HTTP 409), applying nothing. Re-open it
  — ids, threads and your accept/reject flags survive, new hunks arrive set to
  accept — and apply again. Stable ids are why the check has to exist: without
  it your accept would ride onto whatever the agent substituted while you read,
  which on an imported project is the case proposals-by-default is there to
  contain. Driving `/resolve` yourself, `version` is not optional — a request
  without one is refused the same way.

One proposal per agent per project is open at a time; a second `propose_edit`
from the same agent extends it.

## Suggestions

A suggestion is the same thing, written by a person. The SOURCE header carries
an **EDIT / SUGGEST** switch. In EDIT, which is where you start, typing changes
the file and your coauthors see it as you type. In SUGGEST, typing changes
nothing: it goes into a private draft of your own, and switching back to EDIT
files that draft as a change-set for a coauthor to decide on.

Your own unsent text is underlined while you draft, in the same red as a
suggestion waiting for review — because that is what it is. Anything you remove
is struck through and left in place, so you can see what you took out. Plain
text with no marking is what was already in the file and you have not touched.

So a suggestion is ordinary typing, in a mode. Rewrite a paragraph, move a
sentence, fix a table — anything you would do in the editor. Nothing you type
in SUGGEST reaches the file or the people you are working with until you leave
the mode, and even then it reaches them as a proposal rather than as text.

You get one open change-set per project, the way an agent does — suggest again
somewhere else and it joins the same set. Leave SUGGEST and come back and your
draft is still there, because it is that same change-set being reopened.

Three things are worth knowing before you rely on it:

- **Your draft is not saved continuously the way ordinary editing is.** It is
  written to the change-set a moment after you stop typing, and again when you
  leave the mode, switch file or close the tab. A browser that crashes mid
  sentence loses the last few seconds. The shared document is never at risk,
  because nothing was written to it.
- **If a save fails, TexFleet keeps your draft and keeps trying.** A dropped
  connection or a hit rate limit does not discard it: the text is held in the
  tab and retried until it lands, and you are told once the quick attempts are
  over. While a draft is waiting like that, closing the tab is the one thing
  that really would lose it, so the browser will ask before you do.
- **Other people's pending suggestions are hidden while you draft.** They are
  positioned against the file as everyone else sees it, and what you are
  looking at is that file plus your own unsent changes, so their marks would
  sit in the wrong places. Switch back to EDIT to read them.
- **Your cursor disappears for your coauthors while it sits inside your own
  unsent text.** They see it again the moment you move off. There is nothing
  wrong; the position you are at does not exist in the document they hold.

A file whose bytes are not valid UTF-8 cannot be suggested against, and the
SUGGEST half of the switch is disabled for it. Such a file cannot carry a
change-set at all — see the note on encodings in [the editor page](editor.md).

## Tracked changes, inline

Every **open** change-set on the file you have open is drawn in the text
itself: what it would remove is struck through, what it would put there is
underlined beside it. Yours, your coauthor's and an agent's all render the same
way — the red accent is the app's one accent, not a colour per person, so
**click a change** to see whose it is.

The card names the author and how old their change-set is. That matters: a
change-set is diffed against the file as it was when it opened, so a suggestion
left for a month is a proposal about text that has since moved.

**Accept** applies that one hunk and leaves the rest of the change-set open;
**Reject** drops it. Either way the others stay exactly as they were, and the
change-set closes on its own once nothing is left in it. This is the same
careful application the overlay does — searched for by context, conflicting
rather than forcing, snapshotted first — one hunk at a time. A hunk whose
surroundings have moved too far to place says so and changes nothing; open it
in **04 PROPOSALS** to see the whole change-set.

A change-set is never part of the document. It is not compiled, not pushed by
the git bridge, not in a snapshot, and an agent reading the file sees the
accepted text and nothing else.

## Proposals-by-default

A per-project switch — **AGENT WRITES** in **07 AGENTS & MCP** (Alt+7),
`Direct` or `Proposals`. When on, *every* agent write — the
assistant's `write_file`, an MCP `write_file`, an agent's `restore_snapshot`
— lands as a proposal instead of being applied. The agent is told this in the
tool result and carries on. An agent's git pull and git push are refused
outright instead, since neither can be turned into a proposal; a member runs
them.

Imported projects (zip or git) start with it **on**: content from someone
else's repository is exactly the case where an agent might be talked into
something, and a diff you read is the defence. Turn it off once you trust the
project.

## Comments

**Alt+C** on a line or a selection opens a thread; **05 COMMENTS** (Alt+5)
lists them. A red dot marks the line in the gutter; a passage is tinted across
its lines. Reply, or resolve. There is no reopen — resolving is one-way — but
a resolved thread still takes replies, so a concern that comes back is argued
out under the thread that raised it.

Threads anchor to the **text** of their line rather than a position, so they
follow the line as the file changes above it and survive an agent rewriting
the whole file. If the text is gone, the thread says so instead of pointing
somewhere wrong.

A comment is at most 20,000 characters, a thread holds at most 500 messages,
and a project keeps at most 2,000 open threads — resolve some to make room.
Comments go on text files only. An agent token is also held to a total per
project — 2,000 comments and 2,000,000 characters, resolved ones included; when
it is reached, mint the agent a token under a new name.

Agents use the same threads (`add_comment`, `reply_comment`). Review commands
like [`/check_grammar`](assistant.md#slash-commands) speak only through
comments: they annotate, you decide.
