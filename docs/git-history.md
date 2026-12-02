# Git & history

**06 GIT & HISTORY** (Alt+6) has two sections.

## History

Every destructive path takes a snapshot first — every compile, every assistant
run, every proposal application, every git pull, every file deletion, every
restore. The list shows when each one was taken, its label, and who caused it
(`user:name` or `agent:name`). The diff is not in the panel: it is a REST call
(`GET /api/projects/:id/diff?from=<snapshot>&to=<snapshot>`, `to` defaulting to
the current working state; a missing or repeated `from` or `to` is a 400) and
the agent tool `get_history_diff`. **Revert**
restores the project to that snapshot, live in open editors, without showing you
first what will change, and is itself snapshotted, so a revert can be reverted.

History is capped: a project keeps its newest **200** snapshots
(`TEXFLEET_SNAPSHOT_KEEP`) and prunes the rest after every new one, by time
alone — a label does not exempt a snapshot. Since one is taken before every
compile, a day of real work turns much of that list over, so history is an undo
for the last few working days, not an archive; for a state you mean to keep,
push it to git. Pruning also collects the stored bytes no surviving snapshot
still references. An operator can raise the cap, or set
`TEXFLEET_SNAPSHOT_KEEP=0` to keep everything — at the cost of a database that
grows by the project's full text on every compile, which is why the cap exists.

A snapshot covers **binary assets too**, not just prose and code: figures,
images and data files are stored by content hash, so an unchanged figure costs
nothing however often you compile, and a figure you delete or overwrite by
mistake comes back byte-for-byte from any snapshot still in the list. The diff
names them (`Binary file figures/plot.png differs`) rather than trying to show
them, so an agent — or you, over REST — can see they are in scope; the panel's
**revert** does not preview them. A revert reports what it put back, and what it
could not — a snapshot whose stored bytes are missing says so instead of
claiming success.

Restores by agents respect [proposals-by-default](proposals-comments.md#proposals-by-default);
a proposal is a review of *text*, so an agent's restore never carries binary
assets past it — ask a project member to revert a figure from History.

## Git bridge

A project can mirror a git repository.

1. Create an empty repository on GitHub (or anywhere) — private is fine.
2. **Set remote** with its URL: `https://…` or `git@…`. **Set branch** if you
   want somewhere other than the remote's default — a branch the remote does
   not have yet is created by the next push, which is how you work against a
   repository whose default branch is protected.
3. For a **private** repository, give the project its own credential —
   see [Authentication](#authentication) below. Public repositories need
   nothing to pull; pushing needs a credential either way, since it needs
   write access.
4. **Push** writes the project's current files as one commit, authored
   `user:<name> via TexFleet` — the `user:`/`agent:` prefix stays on the commit
   so a reader of the remote can tell a person from an agent. It mirrors — read
   [Working from TexFleet and somewhere else](#working-from-texfleet-and-somewhere-else)
   before pushing to a repository anything else writes to. Deletions wait for a pull: until
   this project has been shown the remote's tree, a file the remote has and the
   project does not is left where it is, and the push reports how many. A git or
   Overleaf **import** counts as having been shown it — it cloned the tree — so
   long as nothing was dropped on the way in that a push could then delete
   upstream; a figure skipped for size leaves the project in the not-yet-shown
   state, a skipped `.aux` or `.latexmkrc` does not, because the push would
   never have deleted those anyway. **Pull** brings
   the remote's changes in through the live documents, after a snapshot; files
   deleted on the remote are deleted here too, but files that were never pushed
   are left alone.

## Working from TexFleet and somewhere else

TexFleet does not merge text — there is no three-way merge of a paragraph, and
there never will be one here. What it does instead is refuse to guess. Both
directions compare against the **sync point**: the remote commit this project
was last shown, recorded on import and updated by every push and pull.

- **Pull** applies only what the remote actually changed. A file you edited
  here and nobody touched there is left exactly as it is — and so is a file you
  **deleted** here and nobody touched there: the pull leaves it deleted instead
  of bringing it back, and the next push carries the deletion. A file changed on
  **both** sides is not applied at all — it becomes a **proposal** in
  [04 PROPOSALS](proposals-comments.md), where you accept or reject it hunk by
  hunk like any other review. Rejecting is a decision too: it means your
  version wins, and the bridge takes it as settled.
- **Push** stops before overwriting. If any file changed on the remote since
  the sync point, the push is refused and names them, having committed nothing.
  You can pull and review, or press **Overwrite them** and take the remote's
  version out — deliberately, with the list in front of you.

A pull keeps to the same limits as an upload. A file larger than 10 MB is
not brought in. If the project does not have that file, the pull lists it
under `too_large` and it stays on the remote, where a push leaves it alone
rather than deleting it. If the project does have it and the remote changed
it, the pull holds it back and the next push names it rather than
overwriting the remote's version: press **Overwrite them** if your copy
should win, or delete your copy to leave the remote's in place. And if what a
pull would bring in takes the project past its size limit
(`TEXFLEET_PROJECT_MAX_BYTES`), the pull is refused as a whole, before
anything changes; delete something here first.

Some things a proposal cannot carry, so the pull holds them back and says so
rather than applying them: a **binary** changed on both sides (a figure), and a
file the remote **deleted** that you have since edited here. Both are reported
in the pull's own message; neither is applied.

A snapshot is still taken before every pull, so History covers the local side.
There is no equivalent for the remote — TexFleet never snapshots someone else's
repository — which is why the push guard exists and why forcing it asks twice.

You no longer have to pass a baton. Editing in both places is fine; what you
must not do is ignore a refusal.

## Migrated projects

A project migrated from Overleaf (see [Coming from Overleaf](overleaf.md))
arrives with its git remote already pointed at Overleaf and **no credential
stored** — the token used for the clone is account-wide and good for a
year, and TexFleet does not keep a copy of it. **Pull** therefore asks for
a token again the first time you use it after migrating, the same as any
other project with a cleared credential. **Push mirrors**, same as any git
bridge push — see [working from two places](#working-from-texfleet-and-somewhere-else).
A coauthor's edit made on Overleaf after the migration, to a file that came
across with it, is **not** silently overwritten: the migration records the
commit it cloned as the project's sync point, and the push compares against it
before writing anything, so a file the remote has moved whose bytes differ is
refused and named. Pull first, then push. A *new* chapter a coauthor added on
Overleaf after the migration is not silently dropped either: the migration
recorded the commit it cloned as the sync point *and* as the tree the project
has been shown, so the file counts as one the push would delete — and because
the remote added it since that commit, the push is **refused and names it**
rather than deleting it there. Pull it in first. (If the migration itself had
to skip a file for its size, the project counts as not yet shown the tree
instead, and such a file is reported as *left alone* rather than blocking the
push.)

## Agents and the bridge

An [agent](agents-mcp.md) can drive the bridge too, behind its own `git` scope —
`git_status`, `git_pull` and `git_push`. Two limits are deliberate and are not
configurable:

- **No agent can force a push.** The overwrite refusal has no override on the
  agent surface at all, so an agent that would overwrite work on the remote
  stops there and reports it. Only a person, looking at the list of files, can
  answer that question.
- **No agent can pull or push on a project with
  [proposals-by-default](proposals-comments.md#proposals-by-default)** — which
  every imported project has on. A remote is a live channel of exactly the
  outside content that flag exists to contain, and on an imported project it
  is the repository the project was imported from: an agent that a comment in
  that content talked into pushing would publish your manuscript there.

## Authentication

TexFleet never uses the identity of the account running the server — no
`~/.ssh`, no stored git credentials, no agent. Each project carries its **own**
credential, stored encrypted, used only for that project's git calls, and
visible in the panel only as "auth: token as x-access-token" or "auth: ssh
deploy key". Two kinds:

**Access token** (`https://` remotes). On GitHub: *Settings → Developer
settings → Personal access tokens → Fine-grained tokens → Generate new token*;
under *Repository access* pick **Only select repositories** and choose the
paper's repo; under *Permissions → Repository permissions* set **Contents:
Read and write** (nothing else is needed); choose an expiry you will
remember. Copy the `github_pat_…` value and paste it under **set token**. The
username defaults to `x-access-token`, which is what GitHub expects. On
GitLab, use a *project access token* with the `write_repository` scope and
the token's name as username.

**SSH deploy key** (`git@` remotes). Generate a pair on your machine:
`ssh-keygen -t ed25519 -f texfleet-deploy -N ""`. On GitHub, open the
repository's *Settings → Deploy keys → Add deploy key*, paste the contents of
`texfleet-deploy.pub`, and tick **Allow write access** if TexFleet should
push. Then paste the contents of `texfleet-deploy` (the private half) under
**set ssh key**, and delete both files. A deploy key belongs to one
repository, which is exactly the scope you want. The key is written to a private file only
for the duration of each git call. The host's key is pinned on first contact.

**Importing a private repository**: the import dialog takes an optional
token; it is used for the clone and stored on the new project as its
credential, and the project is pointed back at the URL it came from — so push
and pull are ready without setting anything up. Repointing the remote at a
different host later drops that credential, since it was issued for the host
you imported from — see [Authentication](#authentication).

## What the bridge is not

It is a mirror, not a git client: one commit per push, to one branch, no pull
requests, and no text merge. A push is
therefore refused only by the *remote* — a protected default branch that
requires a pull request will reject it outright, and so will a repository
demanding signed or verified-email commits, since TexFleet authors as
`user:<name> via TexFleet <texfleet@local>` rather than as your GitHub identity
(those commits do not count as your contributions either). A push is also refused when it
would overwrite work done on the remote since this project last synced — that
one names the files and can be overridden deliberately, see
[working from two places](#working-from-texfleet-and-somewhere-else).

Submodules and Git LFS are not handled at all; a clone brings neither.
`.gitattributes` is not applied either: a pull, a push and an import all carry
each file exactly as committed — no line-ending conversion, no
`working-tree-encoding`, no filters — so what lands is what the remote stores.

There is no "Connect GitHub" login — each project carries a token or key you
create — because that needs a registered GitHub App and a public callback,
which a self-hosted instance may not have. Both are on the list.

**clear** removes the credential; push and pull on a private repository then
fail with a message saying so. Revoking the token or deploy key on GitHub has
the same effect. Setting and clearing are audited (never the secret).

Secrets are encrypted with a key from `TEXFLEET_SECRET`, or — when that is
unset — from `secret.key` in the data directory, generated once. Back that
file up with the data, or set the variable in a deployment; losing it means
every project has to be given its credential again.

## Importing

**zip** and **git** in the header create a *new* project from an archive or a
clone (`--depth 1`; the history is not kept, and files are read straight from
git's objects rather than checked out). For a private repository, paste
an access token into the import dialog's optional field — it is stored on the
new project as its credential, and the project is pointed back at the URL it
was cloned from, so push and pull work with nothing further to set up. Build artefacts
are filtered out; the root file is detected automatically. TexFleet prefers a
top-level `main.tex`, then, among files that declare `\documentclass`, the one
that looks most like a paper rather than a supplement — not
`\input`/`\include`d by anything else, itself pulling in other files, and not
named like a supplement, a latexdiff artefact, or a stale copy (`SI.tex`,
`SM.tex`, `appendix.tex`, `diff.tex`, anything with "old"/"archive"/"backup" in
its name or folder). Only when a repository has **no** `\documentclass` file
at all does TexFleet look past LaTeX.

Neither of the other two formats has a `\documentclass` equivalent, so each has
a weaker signal of its own, and **both signals are tried before either
fallback**: a [Markdown](markdown.md) file with YAML front matter (what makes a
`.md` a standalone pandoc document rather than an included fragment), then a
[Typst](typst.md) file with a document-level `#set document(…)`, `#set page(…)`
or `#set text(…)` (those configure a whole document, so they appear in a root
and not in something `#include`d into one). Only if neither signal is found
anywhere does it fall back to guessing — any `.md`, then any `.typ` — and a
top-level `main.md`, `index.md` or `main.typ` wins its format outright the way
`main.tex` does. The ordering matters for a Typst repository that happens to
contain a `README.md`. If that README carries no front matter it is only a
fallback guess, the `main.typ` is a signal, and the signal wins. If it opens
with `---` it is a signal too — Markdown's, which is tried first — so it
becomes the root and the `.typ` is never scored.

Whichever format it lands on, check the detected root after importing a project
shaped unusually — the project page says so when detection was guessing rather
than following a signal. Imports are capped at 30 MB. A zip is also refused
outright when its directory is shaped like an attack rather than a project:
more than 10,000 entries in all (folders and build files count), a path more
than 32 folders deep, more than 5,000 distinct folders, more than 4 MB of file
names, or deep folders repeated under thousands of files. The message names
the limit it hit.

The git bridge and imports refuse URLs pointing at private networks and
`file://` paths unless the operator has allowed them — see
[Security](security-deployment.md#network-egress).
