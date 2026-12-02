# TexFleet

[![CI](https://github.com/umatter/texfleet/actions/workflows/ci.yml/badge.svg)](https://github.com/umatter/texfleet/actions/workflows/ci.yml)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)

An online editor for typeset documents in which humans and AI agents are
peers. Everything a person can do in the browser — read, write, compile, look
at the typeset page — an agent can do over [MCP](docs/agents-mcp.md), and every
action by either is attributed and revertible.

![The TexFleet editor: the file rail, a LaTeX source in the editor, and its compiled PDF beside it](docs/images/editor.png)

A project's root can be **LaTeX**, [**Markdown**](docs/markdown.md) (through
pandoc) or [**Typst**](docs/typst.md). The format is read off the root file's
extension, so repointing the root switches toolchains with nothing stored to
fall out of sync.

A paper's repository is not only `.tex`. The Makefile and the R or Python
that generate its tables are sources too: editable, searchable, readable by
agents, never executed. That is what lets the built-in assistant run
[`/check_method`](docs/assistant.md#slash-commands) — read the prose and the
pipeline and report where they disagree.

**Documentation:** [docs/](docs/README.md) — also served inside the app
(**docs** in the header, or **Alt+/**).

## Run it

### With Docker

```bash
git clone https://github.com/umatter/texfleet && cd texfleet
docker compose up -d --build
docker compose exec -it texfleet node server/bin/texfleet-register.mjs you@example.org "Your Name"
```

The first build pulls TeX Live and takes a few minutes. The last command
creates the first account, the instance's administrator, and asks for its
password. Then open <http://localhost:3000> and **log in** with that email and
password. Signing up in the browser does not work here: a fresh instance
accepts its first account only from the machine itself, and a request through
Docker's published port does not count as that
([why](docs/deployment.md#why-the-first-account-needs-a-command)). On Ubuntu
24.04 and later, check
[the sandbox constraint](docs/deployment.md#the-sandbox-constraint) before the
first compile.

### From source

Prerequisites:

- **Node 22.13 or newer**. The built-in `node:sqlite` needs a flag before
  22.13.
- **pnpm 10**. `corepack enable` provides the version `package.json` pins.
- **poppler-utils** (`pdftoppm`), for page images.
- **bubblewrap** (`bwrap`), the compile sandbox. A Markdown or Typst root
  **requires** it and will not compile without it; see
  [Security](docs/security-deployment.md#the-compile-sandbox).
- Whichever toolchains you compile with: TeX Live (`latexmk`, `pdflatex`,
  `synctex`) for LaTeX, pandoc for Markdown, and `typst` for Typst. typst is
  not apt-installable, so `scripts/install-typst.sh` fetches the pinned
  release.

```bash
pnpm install
pnpm --filter @texfleet/web build
node server/src/index.js        # UI + REST /api + MCP /mcp + sync, on :3000
```

Open <http://localhost:3000> on the same machine and sign up. The first
account is yours, and registration closes behind it. See
[Getting started](docs/getting-started.md), and
[Deployment](docs/deployment.md) for running it for other people.

## What is in the box

- **Editor** — CodeMirror 6, live collaboration (Yjs), per-language
  highlighting for the code files beside the paper, PDF↔source sync both ways,
  line and passage comments, resizable numbered grid, light and dark themes
  (it follows the system until you choose), everything on a
  [keyboard shortcut](docs/shortcuts.md).
- **Compile** — `latexmk`, pandoc or `typst` in a bubblewrap sandbox, chosen by
  the root file's extension; structured, clickable errors; page images.
- **Assistant** — a built-in agent with [slash commands](docs/assistant.md#slash-commands):
  `/fix_build`, `/check_grammar`, `/check_refs`, `/check_method`, `/tighten`.
  Any Anthropic-Messages-compatible model; measured recommendations included.
- **Agents & MCP** — project-scoped tokens with `read` / `write` / `compile` /
  `propose` / `git` scopes; 28 tools; edits appear live in open editors as
  `agent:<name>`. Tokens expire and are **rotated in place**, which keeps a
  token's name, its rate-limit budget and any proposal it has open.
- **Proposals** — an agent's change as hunks a human accepts or rejects one by
  one, with per-hunk discussion. Switch a project to proposals-by-default and
  *every* agent write becomes a review.
- **History** — a snapshot before every destructive step; one-click revert;
  a git bridge that pushes as `user:<name> via TexFleet` — the namespace stays
  on the commit, so a reader can tell a person from an agent — refuses to
  clobber work the remote has moved, and pulls three-way through the live
  documents.
- **Security** — closed registration, loopback bind, sandboxed compiles, rate
  limits, SSRF guard, CSP, and no third-party requests from the browser.
  Access is revocable: removing a member also
  revokes the agent tokens that answer to them, deactivating an account
  suspends the ones answering to it everywhere, ownership transfers, and
  you can see and end your own sessions. Cross-origin state changes are
  refused, size ceilings bound every write surface, and refusals at the
  edges are emitted as machine-readable events.
  [Details](docs/security-deployment.md), including a table of what is
  deliberately **not** built.

## Layout

```
server/src/
  index.js          Fastify: REST /api, MCP /mcp, y-websocket /sync, static UI
  api.js  mcp.js    the same operations, two surfaces
  assistant/        the built-in agent: loop, tools, slash commands
  ydocs.js          one Y.Doc per text file — the single write path
  compile/          latexmk runner, bwrap sandbox, log parser, SyncTeX
  syncws.js         the y-websocket surface: rooms, membership, size guard
  auth.js           sessions, membership, the login lockout, the Origin check
  proposals.js  comments.js  history.js  gitbridge.js  importer.js
  db.js  store.js   SQLite/Postgres adapter; disk mirror of the Y.Docs
  events.js  version.js   machine-readable refusals; which build this is
web/src/            React + CodeMirror; Docs.jsx serves docs/ in-app
docs/               the documentation, rendered here and in the app
docs/internals/     why each subsystem is the way it is
scripts/            e2e-regressions.sh, e2e-matrix.sh — what `pnpm test` and CI run
e2e-*.mjs           end-to-end suites (see docs/development.md)
```

## Status

TexFleet is young software. It holds real papers, and the
editing, compiling and agent paths are covered by an end-to-end suite of
more than two thousand checks that CI runs on SQLite and Postgres, but it
has far less field mileage than its test count suggests, and its interfaces
may still change between releases. It is built for a research group or a
team that knows its members, not for a public sign-up service: read
[Security & deployment](docs/security-deployment.md) before exposing an
instance, in particular its list of what is not built.
[CHANGELOG.md](CHANGELOG.md) records what each release changes.

## Contributing

Bug reports, documentation fixes and pull requests are welcome.
[CONTRIBUTING.md](CONTRIBUTING.md) covers the setup, the test suites and the
conventions; [CLAUDE.md](CLAUDE.md) is the architecture map, written for AI
coding agents and just as useful to people. Please follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

**Security issues:** please do not open a public issue. Report them privately
as described in [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Ulrich Matter and the TexFleet contributors.

TexFleet is free software under the
[GNU Affero General Public License v3.0 or later](LICENSE). If you run a
modified version for other people over a network, the AGPL asks you to offer
them its source. The bundled fonts are under the SIL Open Font License 1.1
(`web/public/fonts`), and the Docker image carries third-party software under
its own licenses; see
[Deployment](docs/deployment.md#third-party-software-in-the-image).
