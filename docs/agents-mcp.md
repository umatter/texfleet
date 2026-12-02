# Agents & MCP

Any agent that speaks [MCP](https://modelcontextprotocol.io) can work on a
project with exactly the capabilities a person has in the browser. The
endpoint is `POST /mcp` (streamable HTTP, stateless), authenticated with a
project-scoped bearer token.

## Minting a token

**07 AGENTS & MCP** (Alt+7) → **Mint agent token**. Give it a name — that
name is how the agent's actions appear everywhere (`agent:<name>`) — and pick
its scopes. The token is shown once. Revoke it from the same panel, which also
lists the account each token answers to.

Because the name *is* the attribution, a few names are refused: `assistant` and
`origin` (this instance already uses them for the built-in assistant and for the
git bridge), anything beginning `user:`, `agent:` or `git:`, a name already used
by another agent on the project, and the display name of a person on this
instance. That last one matters more than it looks — a push publishes a real
commit to your real remote, authored from this name — so an agent may not be
named after a colleague.

## Rotating a token, and when one expires

A token minted today lives 90 days by default (`TEXFLEET_TOKEN_DAYS`). The mint dialog
asks for a name and its scopes and nothing else, so a token minted from the
panel always gets the instance default. A different lifetime — including `0`,
which never expires — is set over REST, with a `days` field in the body of
`POST /api/projects/:id/tokens` or of the rotate route below: a build bot that
runs for a week and an agent wired into someone's editor for a year are both
legitimate, and one instance-wide number cannot be right for both. Tokens that
predate the column have no expiry, and neither does one deliberately minted
with `days: 0` — and **rotation now keeps it that way**. A rotation with no
`days` in the request re-stamps the expiry at the instance default only when
the row already had one; a row with no expiry stays that way. That carries
forward the row's *policy*, not its stored timestamp — the two are not the
same thing. Literally preserving `expires_at` was considered and rejected:
a token 89 days into a 90-day life would then rotate into one that expires
tomorrow, which defeats the very next paragraph's advice to rotate a token
that is close to expiring. An explicit `days` in the request — `0` included —
still wins over all of that, exactly as it does at mint: that is how you
deliberately give an existing token a different lifetime, turn an expiring one
permanent, or put an end date on one that never had one. The panel's rotate
button sends no `days`, so on an instance that has a default lifetime, rotating
an immortal legacy token, or one minted with `days: 0`, from the UI keeps it
immortal.

When one is close to expiring — or you think its secret has been seen —
**rotate** it from the same panel rather than minting a replacement. Rotation
issues a new secret onto the same row, so the identity survives: the name
stays, the rate-limit budget stays, and any proposal that agent has open stays
attached to it. Paste the new secret into the agent's config and the agent
carries on. Three things about the row do change. The expiry follows the rule
above — a fresh instance-default stamp if the row already had an expiry, still
no expiry if it did not, either one overridden by a `days` in the request —
which is what makes rotation, not a re-mint, the way to give an existing token
a different lifetime. The last-used stamp is cleared, because it described the
old secret. And the token now answers to whoever rotated it rather than to whoever minted
it, which is what decides who can kill it: deactivating that person's account
suspends the token, and removing them from the project revokes it. Minting a replacement
under the same name is refused precisely because the old token, or a proposal
still open in that agent's name, holds it.

An expired token answers with a message saying so and telling you to rotate it —
deliberately different from a revoked one (gone) and a suspended one (the
account it answers to was deactivated; an administrator can re-enable it).

## Using TexFleet beside a local clone

There is a shape TexFleet supports deliberately: **your local clone owns the
GitHub relationship, and TexFleet is just another place you sometimes edit.**
Useful when you want to work on a paper in the browser, in your own checkout,
and with an agent in that checkout, without TexFleet ever pushing anything.

Set it up by giving the project **no git remote** — import once, then clear the
remote (which also drops the stored credential). Push and pull then answer
`no git remote configured` and stop. TexFleet has no way to reach your
repository, which is the point.

Moving work between the two is then the agent's job, and two tools make it
cheap:

- **`project_manifest`** returns every file with a `sha256` of its bytes, in one
  call. Hash your local files the same way and you know exactly what differs
  without reading anything — then `read_file` only what changed, and
  `write_file` only what you changed locally.
- **`delete_file`** removes a file, so a sync can actually converge. It
  snapshots first, needs the `write` scope, and is refused on a
  proposals-by-default project, because a proposal cannot carry a deletion and
  silently routing one would report success while dropping it. The snapshot
  it takes is charged to the token's `snapshot` budget (see
  [Rate limits](#rate-limits)), so a sync that deletes many files may have to
  wait.
- **`rename_file`** renames or moves a file (`from`, `to`) without losing its
  comment threads; renaming the root file repoints the project. Same terms as
  `delete_file` — snapshot first, `write` scope, refused on a
  proposals-by-default project — and it is also refused while an open
  change-set touches the file. It does not rewrite `\input` lines that name
  the old path.

Deletion is the half to be careful with. Ask your agent to **report** adds,
changes and deletions and to apply deletions only when you say so — a sync that
mirrors without asking is what `git push` already is, and this arrangement
exists precisely to avoid that.

Two things the manifest deliberately leaves out, so a sync does not carry them
into your working copy: a `.pdf` sitting beside its own `.tex` (a build product,
which an Overleaf import often brings along), and anything under `.texfleet/`,
where compiles write. An unrelated binary — a figure — *is* listed, with a hash,
so it can be synced like any other file.

## When access ends

Two things end an agent's access, and they behave differently on purpose.

**Removing a member** from a project permanently revokes the tokens that
*answer to them* there — the ones they minted and nobody has since rotated,
plus any they last rotated — and closes any proposal still open in that
agent's name. The response lists what is still authorized on the project
afterwards — tokens answering to someone else, the git remote, and any stored
credential — because a token handed to a colleague answers to whoever minted
it until somebody else rotates it, not to whoever holds it, and only you can
judge which of those should also go.

**Deactivating an account** (an administrator, from `POST
/api/admin/users/:id/disable`) is reversible, so it *suspends* rather than
deletes: the person cannot log in, their sessions stop working immediately, and
every agent that answers to them anywhere stops with a message saying an
administrator is involved rather than the generic "invalid token" a mistyped key gets.
Re-enabling the account brings those agents back.

An account that is the only active owner of a project cannot be deactivated
until somebody else is made an owner there — otherwise the project would be left
with nobody who can share it, remove a member, or delete it.

Scopes:

| Scope | Allows |
|---|---|
| `read` | list, read and search files; read the compile log and PDF; snapshots and diffs |
| `write` | write files, take and restore snapshots |
| `compile` | compile, read the compile log |
| `propose` | open proposals and inspect its own, comment on hunks |
| `git` | the [git bridge](git-history.md): status, pull, push |

**Comments need either `propose` or `write`.** A comment changes no source, so
it is the one thing a suggest-but-do-not-touch agent must still be able to do —
a reviewer that cannot say what it found is not a reviewer.

**`git` is its own scope, and it is the only one whose effect leaves this
instance.** A push publishes the project to the configured remote, where other
people see it, so it is grantable and revocable on its own rather than folded
into `write`. It does not imply anything: `git_pull` also needs `write`, because
it changes project text and a git-only token must not become a way around the
`write` scope; `git_push` also needs `read`, because you may not publish a
manuscript you were not allowed to read.

A read-only reviewer gets `read`; an agent that should suggest but not touch
gets `read,propose`; a full collaborator gets `read,write,compile,propose`, and
`git` on top only if it should reach the remote.

## Connecting

Point your MCP client at the server's `/mcp` with the header
`Authorization: Bearer <token>`. For Claude Code, running TexFleet locally:

```bash
claude mcp add --transport http texfleet http://localhost:3000/mcp \
  --header "Authorization: Bearer <token>"
```

Behind a TLS proxy the address is the only thing that changes:

```bash
claude mcp add --transport http texfleet https://texfleet.example.org/mcp \
  --header "Authorization: Bearer <token>"
```

Nothing else needs configuring for a remote instance — in particular
`TEXFLEET_ORIGIN` is irrelevant here. It exists for cross-origin *browser*
requests, and an MCP client is not a browser, so it sends no `Origin` and CORS
never enters into it.

**A token addresses one project.** There is no project selector in an MCP
session: the token names the project, which is what makes every tool below take
file paths rather than a project id. Working on a second project means minting a
second token and adding it as a second server — give them distinguishable names
(`texfleet-thesis`, `texfleet-jss-paper`), because that name is what you will
see in `claude mcp list` and in the tool names your agent is offered.

The scopes you mint with are the whole boundary. A token is not your account: it
cannot see your other projects, cannot add or remove members, and cannot mint
further tokens. Revoke it in **07 AGENTS & MCP** and it stops working at once —
there is no session to expire.

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `list_files` | read | All files, with `text: true` on the editable ones — the project's root document (`.tex`, `.md` or `.typ`), and the Makefile / R / Python beside it |
| `read_file` | read | Contents of a text file |
| `search_project` | read | Substring search across every text file, with file and line — the first 100 hits only |
| `write_file` | write | Replace a text file's contents. Appears live in open editors |
| `propose_edit` | propose | Same, but as a [proposal](proposals-comments.md) a human reviews hunk by hunk |
| `compile` | compile | Build; returns status and the structured error list `{file, line, message}` |
| `get_compile_log` | compile or read | The full structured log of the last build. For a [Markdown project](markdown.md), errors name the generated `.tex`, not the `.md`; for a LaTeX or [Typst](typst.md) one they name the file you wrote |
| `read_build_source` | read | The LaTeX pandoc generated from a [Markdown](markdown.md) project's root — the file `get_compile_log`'s errors actually point at. Only Markdown has one; on a LaTeX or Typst project this returns an error. A generated file over 20 MB (twice the upload limit) is refused with its size; that size usually means something in the document wrote into the build directory |
| `get_pdf_info` | read | Whether a compiled PDF exists and how many bytes it is — `{exists, bytes}`, and nothing else. `locate_in_pdf` is how you find the page you want (the only page count an agent sees is in `get_pdf_page_image`'s refusal of a page past the end) |
| `locate_in_pdf` | read | Which page a `file:line` lands on (SyncTeX) — call this **before** rendering a page. Refuses on a [Typst](typst.md#no-synctex-and-what-that-costs) project, which has no source map |
| `get_pdf_page_image` | read | One page rendered as an image, to see the result. A page past the end of the PDF is refused with the page count (`pages`) rather than rendered |
| `add_comment`, `reply_comment`, `resolve_comment` | propose or write | Review remarks anchored to a line of a **text** file, at most 20,000 characters each. A token holding neither `read` nor `propose` is not shown the quoted line in `add_comment`'s result |
| `list_comments` | read | Open threads, resolved on request |
| `list_proposals`, `get_proposal` | read or propose | Inspect proposals and the reviewer feedback on them. `read` was added because that is the scope for reading the manuscript, and it could not see the review of a change against it; a token without `read` is answered with the proposals it authored and no others |
| `comment_on_hunk` | propose | Answer a reviewer under one hunk |
| `git_status` | git | Remote, branch, last synced commit, and anything a pull could not reconcile. `check_remote` also asks the remote whether it has moved — a network round trip, so once before a push, not routinely |
| `git_pull` | git + write | Bring the remote's changes in. Files only the remote changed land; files changed on both sides become a proposal instead of overwriting anything. **Refused outright on a project with [proposals-by-default](proposals-comments.md#proposals-by-default)** — merging someone else's commits into a manuscript is a review decision, and a remote is a live channel of exactly the content that flag exists to contain |
| `git_push` | git + read | Publish the project as one commit. Refused, naming the files, if any changed on the remote since this project last synced. **There is no way for an agent to override that refusal** — a member can, from the panel. **Refused outright on a project with [proposals-by-default](proposals-comments.md#proposals-by-default)**: an imported project's remote is the place it was imported from, and a push is the one agent action whose effect leaves this instance |
| `snapshot`, `restore_snapshot` | write | Take a named snapshot; restore one |
| `list_snapshots`, `get_history_diff` | read | Browse history; unified diff between snapshots |

**`propose` implies read access to text content.** A proposal is a diff, and
`propose_edit` captures the file's current contents as that diff's base — so
`get_proposal` hands back every base line as a removal, whether or not the token
also holds `read`. This is inherent rather than an oversight: you cannot propose
a change to a file without seeing the file. Treat `propose` as "may read the
text and suggest changes to it", and mint it only where `read` would also be
acceptable. The scopes that genuinely withhold something are `write` (land an
edit directly) and `compile` (spend build time). What `propose` alone does
*not* reach is another agent's change-set. `list_proposals` and `get_proposal`
are gated `read` **or** `propose`, and which proposals they answer with
follows from which of the two the token holds: `read` already grants
`read_file` over the same text, so hunk text is no additional disclosure and
such a token sees every proposal on the project, the `git:origin` ones a pull
opens included — a reviewer agent needs exactly that. A token *without* `read`
— `propose` alone, or `propose` beside `write` or `compile` — sees the
proposals it authored and no others, and an id belonging to someone else
answers `not found` rather than confirming that the id exists.

**`search_project` returns the first 100 hits and does not say so.** The result
is a bare array — no total, no truncation marker — so a query matching 150 lines
and one matching exactly 100 are indistinguishable to the caller. Read a count of
exactly 100 as "at least 100" and narrow the query: it is the project-wide sweeps
this tool is for (every `\cite{`, every `TODO`, every call site of a function)
that reach the cap on any real paper. The server knows the true count and writes
it to the audit row — `\cite{ (312 hits)` in **07 AGENTS & MCP**'s ACTIVITY list
— so that is where a truncation is visible. The assistant's own copy of the tool
stops at 50.

**`read_file` refuses a file whose bytes are not valid UTF-8** — a latin-1
`.bib`, a `.csv` in some other encoding — rather than handing you the server's
decoding of it. Handing it over would mean every undecodable byte arrives as
U+FFFD, and the next call is `write_file`: a read-modify-write bakes that
corruption in permanently, and no snapshot before it holds the original either.
`search_project` still finds such a file and tags the hits `lossy: true`, so the
file stays discoverable; the REST `GET /file` a human's browser uses returns the
decoding with the same flag and a note, because that is the one surface that can
show a person the file. To change such a file, replace it whole with
`write_file` (which sets what the bytes should be) or ask a human.

The loop most agents run: `compile` → read the errors → `read_file` →
`write_file` → `compile` → `locate_in_pdf` → `get_pdf_page_image` to check
the page. On a long paper, `locate_in_pdf` is what saves a dozen blind page
renders.

**When a tool fails, the result says so in words.** `read_file` on a name that
does not exist answers `not found`; a path that runs through an existing file
(`main.tex/x.tex`) answers `part of that path is a file, not a folder`; a path
the project refuses (`..`, `.git`, a leading `-`) keeps its own reason. Anything
else that goes wrong on the server comes back as `the tool failed on the server;
the details are in the server log`, with the detail left for the operator.

Read the result's `error` field rather than relying on the `isError` flag. A
failure the server throws, as `read_file` does on a missing path and `read_file`
and `write_file` do on a refused one, comes back as an error result (`isError: true`). A tool that
checks its input itself answers an ordinary result instead, with the reason in
its `error` field: `delete_file` and `rename_file` on a refused or missing
path, `propose_edit` on a refused path, `write_file` on a binary name (`not a
text file`), and a quota answer such as `search quota reached`. (`compile` is
the exception to both: its quota, like any failed build, comes back as a compile
result whose `status` and `errors` say why.)

**The document format changes two of these**, and both are derived from the
root file's extension rather than announced anywhere:

- For a [Markdown project](markdown.md), SyncTeX and `locate_in_pdf` work
  from the coordinates of the file latexmk actually compiled — the generated
  `.tex` — not the `.md`. Read it with `read_build_source` first if a
  compile error sends you there.
- For a [Typst project](typst.md), `locate_in_pdf` **always refuses**, before
  doing any lookup: typst emits no SyncTeX and nothing standing in for one,
  so the question has no answer rather than an empty one. Its refusal names
  the alternative — render pages with `get_pdf_page_image` and read them.
  `read_build_source` refuses too, for the opposite reason: a Typst compile
  has no generated intermediate, so errors already name a `.typ` file that
  `read_file` will open and `write_file` will fix.

The assistant's tools follow the same rules; on a Typst project it is started
without `locate_in_pdf` at all rather than being handed a tool that can only
say no.

## Attribution and revert

Every write lands in **06 GIT & HISTORY** as `agent:<name>` with a diff, and
every destructive path snapshots first. Restore any snapshot with one click.
If the project has [proposals-by-default](proposals-comments.md#proposals-by-default)
on, an agent's `write_file` and `restore_snapshot` are rerouted into a
proposal instead — the agent is told so in the tool result.

## Rate limits

Several tools carry their own budget over a 10-minute window, each counted per
token:

| Budget | Per 10 min | Spent by |
|---|---|---|
| compiles (`TEXFLEET_COMPILE_QUOTA`) | 60 | `compile` |
| search (`TEXFLEET_SEARCH_QUOTA`) | 300 | `search_project` |
| manifest (`TEXFLEET_MANIFEST_QUOTA`) | 120 | `project_manifest` |
| snapshot (`TEXFLEET_SNAPSHOT_QUOTA`) | 60 | `snapshot`, and every tool that snapshots first: `delete_file`, `rename_file`, and `restore_snapshot` when it restores directly (one routed into a proposal takes no snapshot and is not charged) |
| propose (`TEXFLEET_PROPOSE_QUOTA`) | 120 | `propose_edit` |
| comment (`TEXFLEET_COMMENT_QUOTA`) | 240 | `add_comment`, `reply_comment`, `comment_on_hunk` |
| git (`TEXFLEET_GIT_QUOTA`) | 60 | `git_pull`, `git_push`, and `git_status` with `check_remote` |
| page renders | 600 | `get_pdf_page_image`, only for a page not already rendered for this PDF |
| SyncTeX lookups | 600 | `locate_in_pdf` |

The snapshot and comment budgets are charged only once every other check has
passed, so a rename of a missing file, a restore of an unknown snapshot or a
comment over the size limit spends nothing; a page already rendered, or one past
the end of the PDF, spends nothing from the page budget either. Exhausting a
budget comes back as an ordinary tool result naming a `retry_after` rather than
as a transport error, so an agent can read it and wait. Above all of them sits a per-IP ceiling of 600
requests a minute to `/mcp` (`TEXFLEET_MCP_RATE`).

The snapshot budget is shared by those four tools for a reason: every snapshot
prunes the oldest one past `TEXFLEET_SNAPSHOT_KEEP`, so a token free to rename a
file back and forth could otherwise push every earlier snapshot out of history.

Comments have three further bounds, the same for agents and people: a body is at
most 20,000 characters, a thread holds at most 500 messages (open a new one
after that), and a project keeps at most 2,000 **open** threads — resolving one
makes room. An agent token has one more: in each project it may write at most
2,000 comments and 2,000,000 characters in total (`TEXFLEET_AGENT_COMMENT_CHARS`),
counting resolved threads too, so resolving does not make room under it. Once
reached it stays reached for that token's name; a project member mints a token
under another name.

Compiles are budgeted at 60 per 10 minutes (`TEXFLEET_COMPILE_QUOTA`), keyed
**per token** — not pooled with the browser or the assistant, which both spend
the acting user's budget. An agent therefore never eats a human's compiles, and
the ceiling an instance actually runs at scales with the number of tokens minted
on it: a second token is a second budget. The refusal comes back as a normal
compile result with `status: "rate_limited"` and a readable log entry, whose sentence names the
agent (`agent:<name>`) rather than the token that was counted.
