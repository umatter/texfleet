# Coming from Overleaf

**overleaf** in the header (`Import from Overleaf`, on the boot screen until
you have a first project) clones one or many Overleaf projects into TexFleet,
using Overleaf's own git bridge. It is git-first: it does not scrape the
Overleaf UI and it never asks for your Overleaf password — TexFleet is handed
a project list and a git token, and does exactly what you could do by hand
with `git clone`, just for a whole account at once.

## What you get, and what you don't

Source files cross over: every `.tex`, image, bibliography, and the
Makefile or R/Python scripts that build your tables — the whole project
tree as git sees it.

What does **not** come across:

- **The compiled PDF.** Press Compile once the project is open; nothing builds it for you.
- **Any history at all.** The migration clones your Overleaf project shallow,
  copies the files out of the working tree and throws the clone away — a
  TexFleet project is a file store, not a repository. Nothing arrives but the
  files as they stand, plus the commit sha the clone was at, which becomes the
  sync point the [git bridge](git-history.md#git-bridge) compares against.
  Labelling versions in Overleaf first does not change what comes across. Your
  history stays where it is, in Overleaf.
- **Comments.** Overleaf's review comments live in its own database, not in
  git; they are not exported.
- **Collaborators.** TexFleet has its own [membership](git-history.md), and
  you [share](getting-started.md#first-project) a migrated project the same
  way as any other.
- **Compiler settings** (engine choice, main file override in the Overleaf
  UI). TexFleet detects the root file itself: it prefers a top-level
  `main.tex`, then, among files that declare `\documentclass`, the one that
  looks most like a paper rather than a supplement — not `\input`/`\include`d
  by anything else, itself pulling in other files, and not named like a
  supplement, a latexdiff artefact, or a stale copy (`SI.tex`, `SM.tex`,
  `appendix.tex`, `diff.tex`, anything with "old"/"archive"/"backup" in its
  name or folder). This gets it right for ordinary papers and
  supplement-heavy ones alike, but check the detected root after migrating a
  project shaped unusually — several standalone `\documentclass` files with
  none of them named `main.tex`, for instance. Only when a project carries
  **no** `\documentclass` file at all does the same detection look past LaTeX,
  and it then tries both other formats' signals before guessing at either: a
  [Markdown](markdown.md) file with YAML front matter, then a
  [Typst](typst.md) file with a document-level `#set document(…)`,
  `#set page(…)` or `#set text(…)`, then any `.md`, then any `.typ`. So a
  `main.typ` carrying the signal beats a `README.md`, and beats a top-level
  `main.md` that has no front matter. An ordinary Overleaf project, being
  LaTeX, is essentially never affected by this half of the rule.

## Getting your project list

Open <https://www.overleaf.com/user/projects> in a tab where you're signed
in to Overleaf, select all, and copy — then paste it straight into the
**overleaf** overlay. What loads is a dense wall of JSON starting with
`{"projects":[…` — not a readable list, and not an error. That's what
the page is supposed to show; select all of it and copy it as it is. There
is nothing to run and nothing to install, only text to copy. The parser
accepts that JSON, a bare array, a list of `overleaf.com/project/…` URLs, or
even the mangled tree text some browsers' built-in JSON viewers copy instead
of the raw JSON — paste whatever you got, and the overlay tells you how many
projects it found.

Don't confuse this with the Overleaf **dashboard**
(`overleaf.com/project`) — the table of project names, owners and dates
you land on after signing in. That table has no project ids in it at all,
so pasting it finds nothing; the overlay recognizes it and says so, but the
list you actually want is the JSON at `/user/projects` above.

This list **excludes archived and trashed projects**, and it **includes**
every project you ever opened via someone else's share link, even ones you
don't own — the next section covers both.

## Archived and trashed projects

`/user/projects` only reflects your active dashboard. To reach projects
you've archived or trashed, there is no supported export — only the
internal endpoint the dashboard itself calls. This is **unofficial and
unsupported**: it is not a published Overleaf API, it can change or vanish
without notice, and if it stops working, downloading the affected projects
as zips (see below) is the fallback.

It is paginated at 20 projects per page, and it keys projects by `id`, not
`_id` (the field `/user/projects` uses) — a script that reuses the same key
name for both silently drops every row from this endpoint. Open your
browser's devtools console on any Overleaf page while signed in, and run:

```js
(async () => {
  let all = [], page = 0, totalSize = Infinity;
  while (all.length < totalSize) {
    const res = await fetch('/api/project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: { size: 20, page } }),
    });
    const data = await res.json();
    totalSize = data.totalSize;
    all.push(...data.projects.map((p) => ({ id: p.id, name: p.name })));
    page++;
  }
  copy(JSON.stringify({ projects: all }));
  console.log(`${all.length} projects copied to the clipboard`);
})();
```

Paste the clipboard contents into the same **overleaf** overlay as the
regular list.

The request shape above (`POST /api/project` with `{page:{size,page}}`) has
not been run against a live Overleaf account — it is built from Overleaf's
documented pagination behavior (20 per page, loop until `totalSize`, `id`
not `_id`), not confirmed byte-for-byte. If it errors or returns nothing,
that's not "Overleaf changed something since this was written" — it may
simply be wrong today. Open your browser's Network tab, reload
`overleaf.com/user/projects`, find the real request the dashboard sends for
the next page, and adjust the snippet's `body` to match before assuming the
endpoint itself is gone.

## The token

**Overleaf → Account Settings → Git integration** issues the token. The
username for every Overleaf git clone is always the literal string `git` —
never your Overleaf username or email. One token reaches every project
your account can see, expires after a year, and Overleaf caps you at ten
per account. Paste it into the overlay's token field. **TexFleet uses it
only for the clones in that run and does not store it** — pulling from
Overleaf again later will ask for a token again (see below).

## Premium

Git access requires an Overleaf premium plan, but **the gate is an OR**:
either your own account has one, or the project's **owner** does. A
project shared with you can migrate cleanly even if you personally have no
plan at all. (Overleaf's own git-integration help page states only the
owner half of this and disagrees with their premium-features page — don't
trust it as the full picture.)

## When something fails

Overleaf answers "the project doesn't exist", "nobody with premium has git
access to it" and "the token is wrong or expired" with the exact same
message — deliberately, as an anti-enumeration measure, so a stranger
probing project ids can't learn which ones exist. TexFleet cannot see
through that any more than you can by reading the response yourself, so a
failed row just says access was refused. If one fails, check, in order:

1. **The id.** It should be 24 hexadecimal characters, taken from the
   project's URL — `overleaf.com/project/0123456789abcdef01234567`, not a
   link-sharing URL (see below).
2. **The token.** Re-copy it from Account Settings → Git integration; it
   may have expired or been revoked.
3. **Premium**, on either side — yours or the project owner's.

## Link-sharing links can't be cloned

Overleaf's shared "anyone with the link can edit" URLs use a different id
shape, and Overleaf's own git bridge refuses them outright. TexFleet
recognizes the pattern and tells you so rather than letting the clone fail
with a bare error: open the project itself in Overleaf first, and read the
24-hex id from its address bar.

## Rate limits

Two separate limits can pause a large migration, and they're unrelated to
each other:

- **Overleaf's own limit**, on git operations per client IP. It's
  undocumented — Overleaf publishes no number. TexFleet migrates one
  project at a time, in order, rather than firing them all at once, and if
  Overleaf answers with a rate-limit message TexFleet backs off before
  continuing on its own.
- **TexFleet's own import budget** — `TEXFLEET_IMPORT_QUOTA`, 60 requests
  per principal per 10 minutes by default, shared across `import zip`,
  `import git` and `import overleaf` alike (see
  [Security → rate limits](security-deployment.md#rate-limits)). A batch
  large enough to matter can hit this ceiling on its own, with no Overleaf
  involvement at all. An operator running a self-hosted instance can raise
  it for a big one-off migration.

Either way the overlay's behavior is the same: the affected row shows a
countdown and retries once it expires, without losing progress on the rows
already done. If a whole run stops for longer than that, wait and press
**Migrate** again — already migrated projects are skipped (next section),
so it only clones what's left.

## Re-running is safe

A project that's already been migrated is recognized and **skipped**, not
duplicated and not refreshed — press **Migrate** again after adding more
projects to your paste, or after a run was interrupted, and only the new
ones clone.

## The remote is set but unauthenticated

After migrating, the project's git remote points at Overleaf, but — since
the token isn't stored — there's no credential behind it. **Pulling** from
Overleaf again later will ask you to paste a token. **Pushing** back
mirrors your TexFleet project onto Overleaf, which is destructive and not
revertible from TexFleet: see
[Git & history → migrated projects](git-history.md#migrated-projects) for
what that means before you use it.

## If you have no git access

Without a premium plan on either side, download each project's zip from
Overleaf's project menu and use **zip** in the header, one at a time —
TexFleet's importer expects one project per archive.

If you download several projects at once from the Overleaf dashboard,
it hands you one outer zip containing a zip per project — unpack that
outer archive locally first, then import each inner zip separately.

**Watch out for "select all" on the Overleaf dashboard**: it only selects
the rows currently rendered on the page, typically 20. If you have more
projects than that, selecting all and exporting will silently leave the
rest behind — page through the dashboard and export each page, rather than
trusting a single "select all".

## Self-hosted Overleaf

Overleaf Server Pro instances expose the same git bridge at a different
host. Set `TEXFLEET_OVERLEAF_GIT_BASE=https://<your-site>/git` (operator-set
only — it is never accepted from a request) to point migrations at it. If
that instance is on your own network rather than the public internet,
you'll also need
[`TEXFLEET_ALLOW_PRIVATE_GIT=1`](security-deployment.md#network-egress),
since TexFleet otherwise refuses git hosts on private and loopback
addresses as a defence against SSRF.

## Where your data goes

Content leaves Overleaf only through an export you start yourself — the
project list you paste, and the token you paste. TexFleet never holds an
Overleaf session credential, never logs into Overleaf as you, and never
contacts Overleaf except to clone the exact project ids you supplied.
Everything after that — compiling, editing, running the assistant or an
agent — happens entirely on the TexFleet copy.

## Partial imports

A migrated project can legitimately finish with files it did not bring across,
and the count in the row covers two different things. Most of it is deliberate:
build artifacts (`.aux`, `.log`, `.bbl`, `.synctex`, `.fdb_latexmk` and the
rest) and reserved names (`.git`, `.latexmkrc`) are dropped on purpose and want
no action from you — the project compiles them again. The rest is real: a file over the 10 MB per-file limit was not imported and
needs adding by hand. Two caveats worth knowing. The row gives you a **count,
not the names** — the server returns them but the migration overlay renders only
how many — so compare the file list against Overleaf to find which. And the same
10 MB limit applies to dragging a file into the FILES rail, so a file too large
to import is also too large to add that way: use the
[git bridge](git-history.md#git-bridge) for those.

The **30 MB total** budget behaves differently and is worth knowing about. When
it runs out the walk stops there and everything after it is dropped without
being counted, so the number you see under-reports what is missing. Compare the
file list against Overleaf if a large project finishes suspiciously fast.
