# Getting started

## Requirements

- **Node ≥ 22.13** (the built-in `node:sqlite` is used, and before 22.13 it
  needs a flag the start script does not pass)
- **pnpm 10** — `corepack enable` picks up the version `package.json` pins
- **TeX Live** — `latexmk`, `pdflatex`, `synctex`. Needed for `.tex` and
  `.md` roots; a Typst-only instance does not use TeX at all
- **poppler-utils** — `pdftoppm`, for page images
- **pandoc**, installed under `/usr` — only needed for
  [Markdown projects](markdown.md#installing-pandoc); a `.tex`-only instance
  works without it
- **typst** — only needed for [Typst projects](typst.md). **Not an apt
  package**: Debian and Ubuntu carry pandoc's `haskell-typst` libraries, not
  the CLI. Install the pinned release binary with
  `sudo scripts/install-typst.sh`, which puts it in `/usr/local/bin` where
  the compile sandbox can already see it — see
  [Typst projects → installing typst](typst.md#installing-typst)
- **bubblewrap** (`bwrap`) — the compile sandbox. Optional for a LaTeX-only
  instance on a laptop; required before letting anyone else compile on your
  machine, and required for [Markdown](markdown.md) and [Typst](typst.md)
  projects anywhere (see
  [Security](security-deployment.md#the-compile-sandbox))

On Debian/Ubuntu: `apt install texlive-full poppler-utils bubblewrap pandoc`,
then `sudo scripts/install-typst.sh` if you want Typst.

Only the root document's format decides which of these a project uses. An
instance that compiles nothing but Typst needs `typst`, `bubblewrap` and
`poppler-utils` — no TeX Live, no pandoc, and no fonts installed, since the
typst binary embeds its own.

## Run it

```bash
pnpm install
pnpm --filter @texfleet/web build     # builds the UI into web/dist
node server/src/index.js              # UI + REST + MCP + sync, on :3000
```

Open <http://localhost:3000>. One process serves everything.

## First account

Registration is **closed by default** after the first account, and the first
account can only be created from the machine itself: a browser on that machine
at `http://localhost:3000` (or `127.0.0.1`), with no proxy in between. So: open
the app locally, register, and you own the instance. To let others register later,
either set `TEXFLEET_INVITE_CODE=<code>` and hand out the code, or set
`TEXFLEET_OPEN_REGISTRATION=1`.

In a container, or behind a reverse proxy, the first account needs a command
rather than the browser: a request through a published port does not arrive
from loopback, and one through a proxy carries the proxy's headers, so the
sign-up form is refused. Run
`docker compose exec -it texfleet node server/bin/texfleet-register.mjs you@example.org "Your Name"`
— see [Deployment](deployment.md#why-the-first-account-needs-a-command).

## Your account

Click **your name** in the header. The panel shows the email you are signed in
as and whether you are the instance administrator, and lets you change your
password.

Changing it **signs out every other session you have** — deliberately, since
the usual reason to change a password is that someone else may know the old
one. The session you changed it from is re-issued, so you stay signed in where
you are and are signed out everywhere else.

If you have *forgotten* it there is no self-service path and no mailer: an
administrator mints a one-time token and hands it to you out of band, and you
redeem it at `POST /api/auth/reset`. See
[Security & deployment → Access control](security-deployment.md#access-control).

## First project

- **+ project** in the header creates an empty project; its FORMAT choice
  picks between a `main.tex` seed (LaTeX, the default), a `main.md` seed
  ([Markdown](markdown.md)) and a `main.typ` seed ([Typst](typst.md)) — see
  [Markdown projects → starting one](markdown.md#starting-one) and
  [Typst projects → starting one](typst.md#starting-one) for the other ways
  to get each.
- **import zip** uploads an archive; **import git** clones a repository
  (`https://` or `git@` URLs, private ones too — the dialog takes an access
  token or an ssh key); **import overleaf** migrates one or many
  Overleaf projects at once — see [Coming from Overleaf](overleaf.md). The
  root file is detected automatically, whether it is LaTeX,
  [Markdown](markdown.md) or [Typst](typst.md).
  Imported projects start with
  [proposals-by-default](proposals-comments.md#proposals-by-default)
  switched on, because content from elsewhere is content you have not read.

Press **Alt+Enter** to compile. The PDF appears on the right; errors appear in
the **08 LOG** tab and are clickable.

## Managing projects

**projects** in the header opens the list of everything you are a member of —
filter it by name or by root file, and switch to one by clicking its name.

- **rename** is available to every member of a project. It is reversible and
  both spellings land in the audit log, so a project can still be followed
  across the change.
- **delete** is owner-only, and it is the one action in TexFleet nothing can
  undo: the files, the whole snapshot history, the comment threads and the
  agent tokens all go with the project. You have to type the project's name
  to confirm it.

Deleting is not how you stop sharing a project. Access is revocable on its own
— `DELETE /api/projects/:id/members/:uid`, owner-only — and that has no button
yet. Removing someone also revokes the agent tokens that answer to them on
that project — a token answers to whoever minted it, until somebody else
rotates it — and closes any proposal still open in one of those agents' names;
the response tells you what is still authorized afterwards, including tokens
answering to somebody else and the project's git credential.

## Handing a project over

Every member's role shows beside their name in the file rail. An owner can
click an editor's role to **make them an owner** — the first thing in TexFleet
that could not be done at all before, and the reason it matters is what happens
without it: `share` adds editors, so a project's creator was its owner forever,
and a project whose owner left the group could never again be shared, have a
member removed, or be deleted by anyone.

The server refuses to demote or remove the last owner who can actually log in,
so a project cannot be left unadministered. If the owner is already gone and
nobody else can act, the exit is on the host rather than over the network:

```bash
node server/bin/texfleet-admin.mjs owner someone@example.org           # every project
node server/bin/texfleet-admin.mjs owner someone@example.org <project-id>
```

## Deactivating an account

There is no way to delete a user, and that is deliberate: an account's name is
attached to everything it wrote in the audit log, and deleting it would make
the history unreadable. Instead an administrator deactivates it — `POST
/api/admin/users/:id/disable` — which refuses the login, drops the sessions
immediately, and suspends, in every project, every agent token that answers to
that account — a token answers to whoever minted it, until somebody else
rotates it. It is a flag, not a deletion: turning it off restores all of it.

`GET /api/admin/users` shows which projects each person is the only active owner
of, because deactivating such an account is refused until somebody else there is
an owner. `texfleet-admin.mjs list` shows the same thing from the host.

## Where things are stored

Zero configuration: SQLite plus project files under `server/data/`. Change the
directory with `TEXFLEET_DATA`, or point `DATABASE_URL` at Postgres — the
schema is created on boot and every feature behaves identically.

## Environment reference

| Variable | Default | Effect |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. `0.0.0.0` exposes the server to the network. |
| `PORT` | `3000` | |
| `TEXFLEET_DATA` | `server/data/` | SQLite database and project files |
| `DATABASE_URL` | unset | `postgres://…` switches the database to Postgres |
| `TEXFLEET_OPEN_REGISTRATION` | unset | `1` allows anyone to register |
| `TEXFLEET_INVITE_CODE` | unset | Registration accepts a matching `invite` field |
| `TEXFLEET_SECURE_COOKIES` | unset | `1` marks the session cookie `Secure` and switches on HSTS — set it behind TLS |
| `TEXFLEET_TRUST_PROXY` | unset | A **hop count** — `1` means one proxy in front. Not a boolean: trusting more hops than you run lets a client forge its own address. Setting either of these two to anything but `0`/`false` also tells the compile sandbox this instance is reachable, so `auto` requires `bwrap` instead of degrading |
| `TEXFLEET_ORIGIN` | unset | Comma-separated origins allowed cross-origin; unset = none |
| `TEXFLEET_SANDBOX` | `auto` | Compile sandbox. `auto`: use `bwrap`; without it, degrade on loopback, refuse on a network bind. `1` required, `0` off. A [Markdown](markdown.md) or [Typst](typst.md) root is refused whenever the sandbox is not in use, `0` included |
| `TEXFLEET_TYPST_BIN` | unset | Absolute path to the `typst` binary. Unset = the first `typst` on `PATH`. A binary outside `/usr` is bound into the compile sandbox for the call — see [Typst projects](typst.md#installing-typst) |
| `TEXFLEET_COMPILE_QUOTA` | `60` | Compiles per 10 minutes, counted per agent token and, separately, per user for the browser and the assistant — not one pooled budget |
| `TEXFLEET_ASSISTANT_QUOTA` | `30` | Assistant runs per user per 10 minutes. A run drives a paid model and writes a snapshot |
| `TEXFLEET_COMPILE_PDF_KEEP` | `50` | Per-compile PDFs kept on disk per project; older ones are deleted after each build and their compile rows stop naming a file that is gone. `0` keeps every one, which grows the data directory by a PDF per compile forever. The PDF the app serves (`latest.pdf`) is never pruned |
| `TEXFLEET_COMPILE_BUILD_MAX_MB` | `1024` | Ceiling on one project's build directory (`.texfleet`), the one place a compile writes. A build that passes it is stopped and reported as failed, and the directory is cleared, so the next compile starts from scratch. More than 10,000 files there counts as passing it too. `0` disables the ceiling |
| `TEXFLEET_BUILD` | unset | The build identifier this instance reports at `GET /api/version` and at startup. A container cannot derive it (the image has no `.git`), so pass it at build time |
| `TEXFLEET_EVENT_LOG` | `1` | One JSON object per line on stdout for refusals at the edges — failed logins, lockouts, cross-origin refusals, suspended or expired tokens, size limits. `0` silences them |
| `TEXFLEET_DOC_MAX_CHARS` | `5000000` | Ceiling on one document's size, enforced on the editing socket before an update is merged: its characters, plus one for each stretch of deleted text the document still remembers. Grow-only: deleting from an over-size document is always accepted. Lower it to lower the memory one file can take |
| `TEXFLEET_TOKEN_DAYS` | `90` | Default lifetime of a newly minted agent token, in days. `0` = no expiry. Existing tokens are unaffected; an expiring one is **rotated** in place rather than replaced |
| `TEXFLEET_GIT_QUOTA` | `60` | Git-bridge calls per agent token per 10 minutes. A member's own push or pull is not metered |
| `TEXFLEET_LOGIN_MAX_FAILURES` | `5` | Failed logins before a 15-minute lockout, counted per (account, source address) **pair** — so a guesser locks out themselves, not the account. The same knob scales the looser per-IP (×10) and per-account (×20) ceilings; see [rate limits](security-deployment.md#rate-limits) |
| `TEXFLEET_SECRET` | unset | Key for encrypting stored git credentials. Unset = a `secret.key` generated once in the data dir |
| `TEXFLEET_ALLOW_FILE_IMPORT` | unset | `1` permits `file://` git URLs (reads the host filesystem) |
| `TEXFLEET_ALLOW_PRIVATE_GIT` | unset | `1` permits git hosts on private networks (a LAN GitLab) |
| `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` | unset | Selects the [assistant's model provider](assistant.md#choosing-a-model) |
| `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL` | provider default | Override the model or endpoint |
| `TEXFLEET_ASSISTANT` | unset | `mock` pins a deterministic assistant (for tests) |
| `TEXFLEET_ASSISTANT_MAX_TURNS` | `20` | Model turns per assistant run. One turn can carry several tool calls, so this is not a cap on tool calls |
| `TEXFLEET_ASSISTANT_MAX_MS` | `900000` | Wall-clock ceiling on one assistant run |
| `TEXFLEET_ASSISTANT_MAX_TOKENS` | `1000000` | Token ceiling on one run. A provider that reports no usage disables it and says so |
| `TEXFLEET_AUTH_RATE` | `30` | Requests per minute per IP to `/api/auth/*`. Raise it for a workshop signing up a room of people |
| `TEXFLEET_SESSION_DAYS` | `30` | How long a session cookie stays valid. You can see and end your own sessions in the ACCOUNT panel |
