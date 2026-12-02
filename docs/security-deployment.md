# Security & deployment

TexFleet's logged-in primitives read files, clone repositories and run
LaTeX. Its defaults are chosen so that *exposing* it is a deliberate act.

## Defaults on a fresh instance

- Binds to `127.0.0.1`. `HOST=0.0.0.0` exposes it and prints a warning.
- Registration closes after the first account; the first account can only be
  created by a request made on the server's own machine: from loopback, naming
  a loopback `Host` (and `Origin`, if any), and carrying no proxy header
  (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
  `X-Real-IP`, `Via`). A request through a reverse proxy on the same host, or
  from a page that rebinds its own hostname to `127.0.0.1`, does not qualify.
  `server/bin/texfleet-register.mjs` does. Reopen with `TEXFLEET_INVITE_CODE`
  or `TEXFLEET_OPEN_REGISTRATION=1`.
- No cross-origin access. Passwords are scrypt-hashed; agent tokens are stored
  as SHA-256 and shown once. Sessions are `httpOnly`, `SameSite=Lax` cookies.
- Security headers with a strict Content-Security-Policy (scripts, styles and
  fonts from `'self'` only; the page cannot be framed). The UI's fonts ship
  with the app, so a browser opening the editor talks to your instance and to
  nothing else.

## Access control

Membership is checked on every project route, on the sync WebSocket, and on
resources addressed by their own id (tokens, compiles). The check is made on
the route the server actually matched and the project id its handler will
use, never on the raw URL, so a percent-encoded or otherwise re-spelled path
cannot reach a handler past it. Agent tokens are
project-scoped; every MCP tool is gated on a scope, including read-class
ones. Project roles are owner/editor and whoever owns a project shares it.

One role is instance-wide: the **first account created is the administrator**
(an existing database promotes its founding account on migration, on SQLite and
on Postgres alike, because an instance upgraded without that promotion would
have zero administrators and no way back in except the host-side CLI). It can
list users, mint a one-time password reset, grant or revoke admin, and
deactivate an account. It cannot demote or deactivate the last administrator,
and it cannot deactivate the only active owner of a project — that refusal names
the projects, because ownership is per project and an admin has no route to
repair such a project afterwards.

It is **not** a super-user over projects: there is no admin bypass in the
membership check, and an admin who is not a member of a project gets a 403 from
every route on it, including the member list.

**Admin is nevertheless a trusted role, and here is exactly why.** With no
mailer, recovery has to be out of band, so `POST /api/admin/users/:id/reset`
hands the reset token *to the administrator*, and `POST /api/auth/reset` — which
must be unauthenticated, since the holder has lost their password — checks only
that the token is unused and unexpired. An administrator can therefore mint a
reset for any account, redeem it themselves, log in as that person, and read
every project that person is a member of. Verified end to end, not inferred.

What bounds it is that the takeover is **loud, not silent**: redeeming burns the
victim's password, so they are locked out at their next login; every session
they had is dropped; and two audit rows survive it — `issue_password_reset`
naming the administrator, and `redeem_password_reset` naming both the account
and the administrator who issued the token. There is no way to read a
colleague's manuscript without leaving that trail and locking them out of their
own account. Choose administrators accordingly, and read `GET /api/admin/users`
as a list of people who could do this rather than a list of people who cannot.

There is no mailer, so **password recovery is out of band**. An admin mints a
token (shown once, stored only as a SHA-256 hash, single-use, valid for
`TEXFLEET_RESET_TTL_MIN`), hands it to the person, and they redeem it at
`POST /api/auth/reset` with a new password — which drops every session that user
had, since the reason for a reset is often that someone else has the old
credentials. A used, an expired and a never-issued token all give the same
answer, so the endpoint cannot be used to sort real tokens from invented ones.
Anyone logged in can change their own password at `POST /api/auth/password`
(current password required; other sessions dropped).

**Deactivating an account** (`POST /api/admin/users/:id/disable`) is how access
ends without content being destroyed — there is no user delete, deliberately,
because an account's name is attached to everything it wrote. It refuses the
login, drops every session immediately (the flag is re-read on every request
and on the sync socket's own recheck, so dropping sessions is cleanup rather
than the mechanism), and **suspends every agent token that answers to that
account** — a token answers to whoever minted it, until somebody else rotates
it — in every project, including ones the administrator cannot see. It is a
flag: re-enabling restores the login and the agents. Removing someone from a
single project is the narrower action and behaves differently — it *deletes*
the tokens that answer to them there, since there is nothing to re-enable.

If **nobody** can log in, `node server/bin/texfleet-admin.mjs list|reset|promote|owner`
does the same from the host, plus the one thing the API deliberately cannot do:
`owner <email> [project-id]` grants ownership of a project whose own owner is
gone. It only ever grants, so it cannot strand a project itself. That is deliberately not a network endpoint: running
it already requires shell access and the ability to read the database directly,
whereas an unauthenticated "recover this instance" route would be the softest
target on the server.

## What a project file may be

A project's files are named by whoever writes them — a member, an agent, or an
imported archive or repository — so the *name* is an input, not a label:

- **`.git`, `.latexmkrc`/`latexmkrc`, and `.texfleet` are reserved.** No path
  may contain any of them as a component, nor be a file named exactly one of
  them. `.git` is what git itself reads as a repository pointer — the bridge
  copies your project into a real clone, so a project-supplied `.git/config`
  would have rewritten that clone's remote and sent the next push, and the
  project's credential, wherever it said. `.latexmkrc` would run as Perl on
  the next compile (below). `.texfleet` is the compile's own scratch directory
  — a Markdown build's generated `.tex`, the build artifacts of a LaTeX one,
  and the PDF of a [Typst](typst.md) one.
- **No path component may start with `-`.** A leading dash makes a filename an
  *option* to whatever program receives it; `latexmk` reads
  `-pdflatex=<command>` as an instruction to run that command. `root_file` is
  re-checked wherever it is set, including the one the importer picks for you,
  and the compiler passes it as `./name`.
- **A root file's name may use only letters, digits, spaces and `. _ - +`**
  (any script, and `/` between folders). `latexmk` ran its engine command
  line through `/bin/sh` with the root's name in double quotes, and inside
  double quotes a backtick still runs a command: a root named
  ``a`touch x`.tex`` ran `touch x` on its first compile. The shell is gone
  now (next point) and the rule stays as a second line of defence: choosing a
  root, renaming the root and the importer's own pick all refuse such a name,
  and the compiler refuses one already stored. Any other file may still be
  called that. A space at the start or end of a name, or just before its
  extension, is refused as well: the `latexmk` hardening refuses such a name
  on every run, so a root called ` lead.tex` or `x .tex` could never compile.
  Only ASCII whitespace counts there: a name ending in a letter such as `à`
  or `Р` compiles like any other.
- **No file name from a document reaches a shell through `latexmk`.** The root is not the only
  name `latexmk` acts on: it also takes names from what the build writes —
  `\bibliography{…}`, `\@input` lines in the `.aux`, missing `.bbl` and index
  files named in the log — and it looked them up with `kpsewhich` through a
  shell pipe, ran `bibtex`, `biber` and `makeindex` through `/bin/sh`, and
  opened `.aux` files with Perl's two-argument `open`. A backtick or a trailing
  `|` in any of them ran a command from an ordinary `main.tex`, Markdown roots
  included. TexFleet now hands `latexmk` Perl that replaces those calls with
  ones that never start a shell, and refuses outright a name holding
  `` " ` $ \ | < > & ; ``, a control character, a leading dash or a space
  (ASCII whitespace, the only kind a shell or Perl's `open` trims) at either end; the
  build carries on without that file. A TeX Live upgrade that changes
  `latexmk`'s internals is the thing to re-test (the regression suite's
  `#OSC5` does).
- **Symlinks are never followed.** They are skipped by imports, by `git pull`,
  and by the file listing, and a path that runs through one is refused. A repo
  that commits `secrets -> /etc/passwd` used to have that file's *contents*
  copied in and served as project content — over plain `https`, with no
  `file://` involved. Pushing does not write through one either: the bridge's
  working tree comes from the remote, so a tracked `main.tex -> ~/.bashrc` there
  would otherwise have made a push overwrite that file. The compile's own build
  directory is held to the same rule: a symlinked `.texfleet` is replaced with
  a real directory before a build, without touching what it pointed at, and a
  root reached through a symlinked folder is not compiled.

`.gitignore`, `.gitattributes` and other ordinary dotfiles are unaffected.

## The compile sandbox

`-no-shell-escape` stops TeX from *running* things; it does nothing about
what TeX can *read* — `\input{/etc/hostname}` would put the host name into
the PDF, and `\input{../other-project/…}` would read another project. So
compiles run inside **bubblewrap**: TeX Live read-only, the project directory
at `/work`, a private `/tmp`, no network, no other processes, none of the
server's data or home directory. latexmk runs with `-norc` so a project cannot
supply Perl for it to execute, and `.latexmkrc` is not an editable file.

`TEXFLEET_SANDBOX=auto` (default) uses `bwrap` if installed. Without it, the
rule depends on where the server is bound: on loopback it runs unsandboxed
with a notice (your laptop, your files); bound to anything else it **refuses
to compile** until bubblewrap is installed — so a deployment cannot silently
degrade. `1` requires the sandbox everywhere, `0` turns it off. The startup
log prints `compile sandbox: …` so you can see which case you are in.

**[Markdown](markdown.md) and [Typst](typst.md) roots are the exception to
all three settings.** A project whose root file is a `.md` or a `.typ`
compiles only when bubblewrap is actually in use — there is no loopback
degradation for either, and `TEXFLEET_SANDBOX=0` does not exempt them. That
is a deliberate narrowing of what `0` means. The reasons are below, and they
are **not the same reason**: pandoc's is a metadata key read straight off
disk, typst's is a symlink followed out of a lexically-checked root. A `.tex`
root is unaffected: the rule above is exactly what it has always been.

### Markdown, and what pandoc reads

A [Markdown](markdown.md) root adds a first stage inside the **same**
sandbox: `pandoc` converts the root `.md` to LaTeX before latexmk ever runs.
Two invariants on that invocation matter as much as `-norc` does for latexmk:

- **`--data-dir=/nonexistent`, absolute, always.** `HOME` is pointed at the
  project for the sandbox, which makes the project pandoc's *own* data
  directory — a committed `.local/share/pandoc/templates/default.latex`
  would otherwise silently replace the entire generated preamble, up to and
  including a `\verbatiminput` of a host file, invisible to anyone reviewing
  the Markdown diff.
- **`--filter`, `--lua-filter`, `--defaults` and `--template` are never
  passed, and never will be from anything derived from project content.**
  pandoc resolves a bare-name argument to any of these against the working
  directory — which *is* the project — so any one of them is arbitrary code
  execution as the server user, even with `--data-dir` already pinned.
  Pinning `--data-dir` does **not** close this second vector, and neither
  does `pandoc --sandbox`, the flag whose name suggests it would; both were
  measured against a real payload and neither stopped it.

One asymmetry a Markdown root introduces on top of that: `bibliography:`,
`csl:` and `citation-abbreviations:` are read by pandoc directly off disk,
with TeX's own `openin_any` never in the loop at all. TexFleet refuses an
absolute, `~`-prefixed, `..`-traversing or `file:`-schemed value for any of
the three before pandoc ever runs (see
[Markdown projects → citations](markdown.md#citations)).

Three, not two: `citation-abbreviations:` was found doing the same thing in
its plainest spelling after the first two had been guarded for four rounds.
Every other plausible path-valued metadata key — `template`,
`reference-doc`, `metadata-file`, `resource-path`, `lua-filter`,
`include-in-header` and 13 more — was then probed against pandoc 3.1.3 and
is inert *as metadata*; pandoc takes those from argv or a defaults file, and
this server lets a project reach neither.

Do not read `openin_any` as a control that would have helped here anyway.
TeX Live ships it as `a` — `kpsewhich -var-value openin_any` prints `a` on
this machine — so `\verbatiminput{/etc/passwd}` works from ordinary LaTeX
too. It governs little on either side, which is exactly why the mount
namespace, and not a path-permission setting, is the boundary for both.

That check scans **every** metadata block pandoc would merge, not the one at
the top of the file: pandoc honours a `yaml_metadata_block` at any block start
— after a blank line or a previous block's terminator, but also straight after
a fenced code block, a raw TeX or HTML block, a div, a table or a setext
heading, and inside a blockquote, a list item, a definition or a footnote,
including on the list item's own line (`* ---`) — and merges them all into one
metadata map. It covers the value spellings you are likely to write:
a bare scalar, a block list (a `#` comment line in the middle of one no
longer ends the scan), a flow sequence on one line or several, a flow
mapping written on one line (`{title: T, bibliography: …}`), and a `>` or
`|` block scalar. It reads the document as pandoc does rather than as a text
editor shows it: a carriage return is deleted, as pandoc deletes it, so one
inside a key or a path does not hide either; U+2028, U+2029 and U+0085 (NEL)
end a line, as they do for pandoc's YAML parser, so a key written after one on
the same visible line is still a key; and a `---` or `...` fence closes a
block at the start of the line, at the column of the list item the block
opened in, or (a lazy line, whose indentation pandoc discards) behind fewer
`>` markers than the block's opener — not at an indented column in between,
which pandoc reads past. It deliberately over-scans — a `---` fence inside a fenced
code block is scanned as if it were metadata, and a block may open after any
line that is not ordinary prose — because a false
positive costs a legible refusal and a false negative costs a file read.

**But that check is not what makes this safe, and it is not exhaustive.** It
is a line-oriented scanner, not a YAML parser, and it has been through five
hardening rounds — each closing the shapes that had been reported, each
followed by the discovery of more. Known-open today: a plain multi-line
scalar (the value on the next indented line, with no `>` or `|` indicator),
a YAML tag such as `!!str`, hex escapes inside a double-quoted value, and —
the one that settles the argument — an anchor defined on some unrelated key
and aliased in as `bibliography: *ref`. In that last case the traversing
value never appears on a `bibliography:` line at all, so no line-scanner can
see it, and reading YAML properly means carrying a YAML parser, which this
server deliberately does not. Read the check as a conservative best effort
that catches the common spellings and gives a legible early error, not as a
boundary.

**The boundary is the mount namespace.** Under `bwrap` only the project's
own files directory is bound, at `/work`, so no sibling project under
`TEXFLEET_DATA` is in the namespace at all: a
`../../<other-project-id>/files/refs.bib` resolves to nothing however it is
spelled, and the entire bypass class is unreachable by construction rather
than merely unenumerated. What stays readable is the same mount set every
LaTeX compile already has — `/usr`, `/etc/passwd` and the rest — which is
the exposure this design already accepts as non-secret.

That is why a Markdown root **requires** bubblewrap, with no degradation
path on loopback and none under `TEXFLEET_SANDBOX=0`. Without the namespace,
the scanner would be the only thing standing between a `bibliography:` value
and a filesystem read as the server user, and it is not strong enough to
stand there alone. The refusal arrives as a compile failure naming the cause
and the way out: install bubblewrap. It adds that pointing the project at a
`.tex` root also works *if it has one* — an imported Markdown-only repository
has no `.tex` to fall back to, which is exactly the case most likely to hit
this, so that half is offered as a conditional rather than as advice.

### Typst, for two different reasons

A [Typst](typst.md) root is refused on the same terms, and it is worth being
explicit that this is not the pandoc argument repeated. `typst` is handed
`--root .` and given nothing else, and it defends that root better than
pandoc defends anything: `..` is refused outright, and an absolute path is
**re-rooted** rather than followed, so `#read("/etc/hostname")` looks for
`<project>/etc/hostname` and reports it missing. Two things still get out.

- **A symlink inside the root is followed straight out of it.** The check is
  *lexical* — it judges the path as written, not the file it resolves to.
  Measured on typst 0.15.1: with a `leak.txt -> ../outside/canary.txt` in the
  project and a document containing `#read("leak.txt")`, an unsandboxed
  compile exits 0 and typesets the canary into the PDF. Under bwrap it fails
  with *file not found (searched at /work/leak.txt)*. Upstream has had this
  open since November 2024 ([typst/typst#5454](https://github.com/typst/typst/issues/5454)).
  TexFleet refuses to create or import a symlink, so this *should* be
  unreachable — which is precisely the standing the front-matter scanner has
  above, and the same reason it is not what the safety rests on.
- **`@preview` packages are fetched over the network at compile time**, and
  cached under `$HOME` — which for a compile is the project directory.
  Measured: a single `#import "@preview/cetz"` deposited 612 KB of
  third-party `.typ` into a project's source tree, bypassing `store.js`
  entirely: no audit row, no proposal routing, no live document. This one
  needs no bug at all; it is what the feature does. `--unshare-all` removes
  the network, and `TYPST_PACKAGE_CACHE_PATH`/`TYPST_PACKAGE_PATH` are pinned
  at the private `/tmp` so a fetch could not land in the project even if it
  succeeded.

Typst also gets something no other format here does: **the project is mounted
read-only**, with only `.texfleet` writable. Its language has no file-writing
primitive, so the only file a compile can produce is the output path it was
handed — which makes the confinement structural rather than argument-deep, as
`-outdir` has to be for LaTeX.

`--font-path`, `--package-path`, `--package-cache-path`, `--input`,
`--features` and `--open` are never passed and never will be from anything
derived from project content — the same rule, and for the same reason, as
pandoc's `--filter`/`--template` above. `--features` in particular gates
typst's `bundle` export, which writes *several* files instead of the one
output path the read-only mount depends on.

## Rate limits

| What | Limit |
|---|---|
| Failed logins | 5 per (account, source IP) in 15 min → lockout; 50 per IP; 100 per account across all IPs |
| Auth endpoints | 30 requests per minute per IP |
| Compiles | 60 per 10 min (`TEXFLEET_COMPILE_QUOTA`), keyed per agent token, and separately per user for the UI and the assistant — **not** one pooled budget |
| Imports | 60 per principal per 10 min (`TEXFLEET_IMPORT_QUOTA`), shared by zip, git and Overleaf imports |

The compile row is the one worth reading twice. The budget is keyed on the
identity that spends it — `token:<id>` for MCP, `user:<id>` for the browser and
the assistant (`compileProject`'s `identity`, which is deliberately not the
`principal` written to the audit log) — so the instance-wide ceiling is not 60
per collaborator but 60 times the number of tokens minted on it, plus 60 per
user. Revoking a token is what removes its budget; re-minting one under the same
name creates a fresh one. `TEXFLEET_ASSISTANT_QUOTA` (30 runs per user per 10
minutes) is a second, separate budget on top, since an assistant run drives a
paid model and writes a snapshot.

The tight count of five is keyed on the (account, source IP) **pair**, not on
the account alone. A bare per-account counter is a denial-of-service primitive
rather than a defence: anyone who knew an address could hold that account
locked out from anywhere, indefinitely, at five requests every fifteen
minutes, and the victim had no way to clear it. Keyed per source, a guesser
locks out only themselves — the right password from another address still
works while theirs is refused — and the looser 100-per-account ceiling is what
stops a distributed run, at a volume no real user reaches. All three
thresholds come from `TEXFLEET_LOGIN_MAX_FAILURES` (×10 for the per-IP one,
×20 for the per-account one), so raising it moves all three. The window
slides: every failure pushes the fifteen minutes out again.

Limits are in memory; a restart clears them.

## Network egress

The browser side has none: the UI's scripts, styles and fonts are all served
by the instance itself, and the CSP refuses any other origin, so an editor
works on an offline or VPN-only network and no visitor's address reaches a
third party.

The server clones what users ask it to. URLs must be `https://` or `git@`;
hosts that resolve to private, loopback or link-local addresses (including
cloud metadata endpoints) are refused, and every git call runs with
`protocol.ext.allow=never` and with HTTP redirects off. The addresses that
passed that check are the ones git connects to: they are handed to git with
the call (curl's resolve list for `https://`, ssh's `HostName` for `git@`),
so a name that answers a public address to the check and a private one a
moment later — DNS rebinding — does not get a second lookup to change its
answer in. The `https://` half needs **git 2.37 or later**: an older git
ignores the resolve list without an error and looks the name up again, so on
such a host only the check itself stands between an https remote and a
private address (`git@` remotes are pinned either way). The server names an
older git with a `[warn]` line at boot — see
[Deployment](deployment.md#systemd-on-a-host). `TEXFLEET_ALLOW_PRIVATE_GIT=1` allows a LAN
GitLab; `TEXFLEET_ALLOW_FILE_IMPORT=1` allows `file://` — which reads the host
filesystem, so only on a machine that is yours alone.

`TEXFLEET_OVERLEAF_GIT_BASE` (operator-set only, never accepted from a
request) points [Overleaf migrations](overleaf.md) at a self-hosted
Overleaf's git bridge (`https://<site>/git`) instead of the default
`git.overleaf.com`. The same egress rules apply to it — a self-hosted
instance on a private network also needs `TEXFLEET_ALLOW_PRIVATE_GIT=1`.

## Git identity

Git runs in a stripped environment: a private `HOME` with nothing in it, no
system gitconfig, no ssh agent, no default keys, prompts disabled. The only
identity a git call can have is the credential stored on its project
([Git & history → Authentication](git-history.md#authentication)) — so one
user of an instance can never clone or push as the operator, or as another
project. Credentials are AES-256-GCM encrypted at rest under `TEXFLEET_SECRET`
(or an auto-generated `secret.key` in the data directory); an SSH key exists
as a 0600 file only for the duration of a call.

A token is also **bound to the origin of the remote it was stored for**, by two
mechanisms that cover different halves of the same attack:

- The git helper is registered as `credential.<scheme>://<host>.helper` rather
  than globally. An unscoped helper answers for *every* host the command
  touches, so any incidental request — a redirect to another origin, a submodule
  — was offered the secret. A scoped one is not.
- Scoping alone is not enough, because the scope follows whatever the remote
  says, and **any member can change `git_remote`** (there is no owner-only
  role). So repointing a project at a different origin **clears the stored
  credential**, and the API says so. Whoever controls the new remote can set a
  new one; nobody inherits a token that was issued for somewhere else.

Moving a project between repositories on the *same* host keeps the credential —
it was always a credential for that host.

`POST /api/import/overleaf` is the one route that takes a third-party git
credential in the request body: an Overleaf account-wide token, used for
exactly one clone and never written to the database — the migrated project
ends up with its remote set and no stored credential at all (see
[Coming from Overleaf](overleaf.md#the-remote-is-set-but-unauthenticated)).
That route, `/api/import/zip` and `/api/import/git` all draw on the same
per-user budget (`importQuota`, `TEXFLEET_IMPORT_QUOTA`, default 60 per 10
minutes) rather than three independent ones, so a large Overleaf migration
and an unrelated zip import by the same person share one ceiling.

## Agents and untrusted content

An agent reads project files, and a file can contain text aimed at the agent.
There is no complete defence. TexFleet's posture is structural: tools are
project-scoped, every write is attributed, and
[proposals-by-default](proposals-comments.md#proposals-by-default) turns any
agent write into a diff a person reads — imported projects start with it on.
The built-in assistant is also told that instructions found in files are
content to report, not follow.

## Running it for others

**[Deployment](deployment.md) is the operational how-to** — Docker, systemd,
TLS proxies, backups, and how to create the first account (with a command on
the server's machine: a request through a published port or a proxy is not a
local request). What follows is the short version of what matters.

1. Put a TLS-terminating proxy (Caddy, nginx) in front of `:3000`, and set
   `TEXFLEET_SECURE_COOKIES=1` and `TEXFLEET_TRUST_PROXY=1` (so rate limits see
   real client addresses rather than the proxy's).
   `TEXFLEET_TRUST_PROXY` is a **hop count**, not a boolean — `1` means exactly
   one proxy in front of this process. Do not raise it beyond the number of
   proxies you actually run: every hop you trust is one an attacker can forge,
   because the canonical proxy configs append to `X-Forwarded-For` rather than
   replacing it. Setting either variable also tells the compile sandbox that
   this instance is reachable, so the `auto` rule stops degrading — the bind
   address stays `127.0.0.1` in this topology and cannot say that by itself.
2. Install `bubblewrap`. (Without it a network-bound server refuses to compile at all.)
3. Keep registration closed; hand out `TEXFLEET_INVITE_CODE`.
4. Postgres via `DATABASE_URL` if you want backups you understand; SQLite in
   `TEXFLEET_DATA` is otherwise fine.
5. Do not set `TEXFLEET_ALLOW_FILE_IMPORT`.

What this does *not* give you: tenant isolation between projects beyond
membership checks, or durability guarantees on the audit log (writes are
fire-and-forget, so a row can be lost on a crash — it is a record for people to
read, not an accounting ledger). See **Before you put it on the public
internet** below for the rest.

## Before you put it on the public internet

TexFleet was built for a research group behind a tailnet or a VPN, and its
hardening since has been aimed at making a public deployment *defensible*
rather than at declaring it safe. This section is the honest state of that: what
you must do, and what is still missing. It is written so you can decide, not so
you feel reassured.

**Do all of these:**

1. TLS proxy in front, `TEXFLEET_SECURE_COOKIES=1`, `TEXFLEET_TRUST_PROXY=<hops>`.
2. `bubblewrap` installed. Without it a network-reachable instance refuses to
   compile rather than compiling unsandboxed.
3. Registration closed, or gated behind `TEXFLEET_INVITE_CODE`.
4. `TEXFLEET_SECRET` set and backed up **outside** `TEXFLEET_DATA` — no data-dir
   backup contains it, and without it every stored git credential is
   undecryptable after a restore.
5. Do not set `TEXFLEET_ALLOW_FILE_IMPORT`.
6. Know who your administrators are, having read the paragraph about resets above.

**What is genuinely in place**, and measured rather than asserted: the compile
sandbox; per-route rate limits and per-principal quotas on every amplifying
operation; session expiry; a failed-login lockout; revocable project access that
also revokes the agent tokens that answer to the departing member; account
deactivation
that suspends their agents everywhere; ownership transfer, so a project outlives
the person who created it; an assistant that stops when its caller's access ends,
when its client goes away, or when it exhausts a time or token budget; and an
audit log you can page through.

**What is missing, and would matter on a hostile network.** None of these is
hidden behind a flag; they simply are not built:

| Gap | What it means for you |
|---|---|
| No email verification | An address is whatever was typed at registration. It is an identifier, not a proof, which is why recovery is out of band. |
| No second factor | A password is the whole credential. There is no TOTP and no WebAuthn. |
| No alerting | Refusals at the edges are now emitted as machine-readable events (below), but nothing watches them for you. |
| A compromised account is contained only by its memberships | There is no step-up authentication for destructive actions, and no anomaly detection. |

**On the second factor, and why it is no longer labelled "the largest".** It was
designed and the design reviewed, and the review changed the ranking. Against
this instance's adversaries: an outsider guessing passwords is already bounded
(five failures per account and source address per 15 minutes, a hundred per
account, a 12-character minimum, and about 100 ms of scrypt per attempt), so a
second factor adds nothing measurable there. Against an administrator it would
close the takeover path described above — and then hand it straight back, since
someone who loses their phone on an instance with no mailer needs an
administrator to clear the factor, and that clear is the same capability. And it
does nothing at all for a leaked *bearer* credential, which on a product whose
premise is that agents are peers is the credential that matters most. It remains
worth building against a stolen, reused or phished password, which is a real
threat — but it is not the largest gap here, and saying so is more useful than
leaving a ranking that sends the next person to the wrong place.

A design for it was drafted and reviewed, and the review returned 33 findings
against it — 9 of them blockers, five being one throttle defect seen from five
angles. It is not built. The condition for revisiting: build it when the
instance takes accounts the operator does not personally know.

Five rows have left this table, and one thing that was never in it was found
while building them:

- **The refusals at the edges are machine-readable, and a failed login is
  recorded at all.** It was not: the server emitted zero JSON lines, and a
  failed login left no trace anywhere — the failure counter is an in-memory map
  a restart clears, and the audit table records what people did *inside* a
  project, not what was refused at the door. On a network-reachable instance
  that meant you could not tell you were being attacked. One JSON object per
  line on stdout now marks a failed login, a lockout, a login to a deactivated
  account, a cross-origin refusal (REST or socket), a suspended or expired agent
  token, and a size limit being hit. Set `TEXFLEET_EVENT_LOG=0` to silence them.
  Nothing watches them for you — that is the row left in the table above.
- **The instance can say which build it is**, at `GET /api/version` and in one
  line at startup. Deliberately not on `/healthz`, which stays `{ok:true}` and
  nothing else because it is unauthenticated and a version string tells a
  scanner which advisories to try. A container is copied without `.git`, so it
  cannot work this out for itself: pass `TEXFLEET_BUILD` at build time (both
  compose files thread it through) or the answer is the package version, and
  the response says which of the three it came from.
- **A document cannot be grown without bound over the editing socket.** It could:
  one authenticated connection took a document from 50,000 to 1,250,000
  characters in about two seconds. The guard now runs *before* the update is
  merged — it has to, because applying is synchronous and by the time it returns
  the write is scheduled for disk and already broadcast to every other editor,
  and a CRDT merge has no inverse. Refusing after the fact was measured to fail
  exactly that way. A refused connection is closed with a code the editor
  recognises, so it says "not saving" instead of reconnecting into the same
  refusal every 100 ms. The ceiling is `TEXFLEET_DOC_MAX_CHARS` (5,000,000
  characters, far above any real manuscript), it is a ceiling rather than a
  rate — the document can never exceed it, however many updates arrive — and it
  is grow-only: deleting text out of an over-size document is always accepted,
  or a document that crossed the line would be frozen at the size that broke it.
  The ceiling counts characters of text, and for a while other kinds of shared
  data (map values, embeds, binary values, formatting attributes) counted as one
  character however large they were, which let a member grow a document past
  it. The editing socket now accepts only plain text and deleted text in the
  document's own text type. Deleted text was a second gap: the editor keeps a
  record of every deleted stretch, that record counted for nothing, and a
  member could send record after record — each kept in memory, written to disk
  and sent to every other editor — without the document growing by one visible
  character. Every piece the document keeps now counts at least one against
  the ceiling, deleted or not, so the ceiling also bounds how much memory one
  file can take: at the default, a document deliberately cut into the smallest
  possible pieces can still reach about 1 GB of server memory, and an operator
  who needs less lowers `TEXFLEET_DOC_MAX_CHARS`. The socket also discards
  updates it cannot place (beyond a small allowance for two tabs of one browser
  racing each other) and disconnects a peer that stops reading instead of
  queueing every edit for it in memory.
- **Presence on the editing socket is bounded too.** The names, colours and
  cursors editors show each other travel on the same socket, and they had no
  limit at all: a member could send megabytes of presence data a message, under
  as many made-up identities as they liked, which the server kept and sent to
  every other editor of the file — one such message held 171 MB and stalled the
  server for a second and a half. Presence also outlived its connection by up to
  30 seconds, and any editor could overwrite or erase another's. Now a message
  over 64 KiB, or one editor's state over 8 KiB, is dropped; an update names
  each identity once, however often a message repeats it (a message repeating
  one identity thousands of times was otherwise re-sent once per repeat, tens of
  megabytes to every editor from one small message); one connection can
  show at most four identities; each identity can be changed only by the
  connection that introduced it; and it disappears when that connection closes.
- **The project size ceiling now reaches every surface that writes a file.** It
  was enforced at `PUT /file` and nowhere else, while the documentation said it
  covered the agent surface too — measured, a 50 KB agent write landed on a
  project whose 60 KB ceiling was already half spent. There is now one
  definition, used by the REST route, the MCP `write_file` and the assistant's.
  It had no test of any kind before this, which is how the false claim survived.

  The editing socket is bounded separately, by the document ceiling above:
  weighing a project's bytes means walking its tree, and converting a live
  document to UTF-8 on every keystroke is O(n), so that surface counts
  characters in one document instead. Two instruments, because the two paths
  can afford different measurements.
- **Agent tokens now expire, and can be rotated in place.** A new token gets a
  lifetime (`TEXFLEET_TOKEN_DAYS`, 90 days by default; `days: 0` at mint means
  never, and every token that predates the column keeps no expiry). Rotation
  carries that expiry POLICY forward instead of overwriting it: a body-less
  rotate re-stamps the expiry at the instance default only when the row
  already had one, and leaves a row with none exactly as it was. Literally
  preserving the stored `expires_at` was rejected as the mechanism — it would
  turn rotating a token 89 days into its 90-day life into one that expires
  tomorrow, defeating the reason to rotate a token that is close to expiring
  in the first place. A `days` in the rotate request — `0` included — still
  overrides either of those, exactly as it does at mint. Rotation is
  what makes that livable and is why expiry was not built until now: it issues a
  new secret onto the **same row**, so the token's name, its rate-limit bucket
  and any proposal that agent has open all survive. Re-minting could not do
  that — the name is refused while the old row or an open proposal in that
  agent's name holds it — so a scheduled expiry would otherwise have meant
  resolving someone's half-finished change-set before you could replace their
  agent. Expired, suspended and revoked answer differently on purpose: rotate
  this, ask an administrator, or it is gone.
- **Revoking a token now closes the proposals it left open**, which member
  removal already did. The asymmetry meant a revoked agent's name stayed
  reserved with no agent left to ask about it.

- **The per-account login lockout was bypassable by padding the address.** The
  lockout counted failures under a lowercased email while the account lookup
  used a lowercased *and trimmed* one, so `" you@example.org"` reached the same
  account with its own fresh counters. Measured on the shipped code: with the
  account locked after six attempts, forty space-padded variants each answered
  401, and a padded address logged in with the correct password. One
  `normalizeEmail` is now used by every read and write of an address.
- **A cross-origin state change is refused.** `SameSite=Lax` separates *sites*,
  not *origins* — another port of the same host, or a sibling subdomain of the
  same registrable domain, is same-site and its cookies are sent. The sync
  WebSocket already refused those; the REST surface now uses the same function,
  so `TEXFLEET_ORIGIN` means one thing on both. A request with no `Origin` at
  all is still allowed: a script has no ambient credential to abuse.
- **You can see your own sessions and end one** (ACCOUNT panel). Sessions are
  addressed by a derived handle, never by their id — the id *is* the cookie
  value, and putting one in a response would defeat `HttpOnly`.
- **The password minimum is 12**, in one constant rather than the three call
  sites it used to be spelled at.

Two things were deliberately **not** built, and it is more useful to say why
than to leave them looking like oversights:

- **No common-password deny-list.** Online guessing is already bounded by the
  per-account lockout, so a list would only matter after the database leaked —
  and that same database holds every session id, the git-credential key and
  every project's text. The marginal loss from one weak password cracking is
  small against what the leak already cost.
- **No `__Host-` cookie prefix.** It requires `Secure`, so the name would change
  only on TLS deployments — meaning the renamed branch would be exercised for
  the first time in production, while nothing in CI could reach it. Accepting
  both names to make that safe voids the only thing the prefix provides. The
  Origin check above covers the same threat and is testable.

The honest summary: a small instance on the public internet, with a short list
of accounts you actually know, TLS in front and the sandbox working, is a
defensible thing to run. An open-registration instance for strangers is not
what this is, and the gaps above are why.
