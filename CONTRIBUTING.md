# Contributing to TexFleet

Thanks for wanting to help. Bug reports, documentation fixes and pull requests
are all welcome. This page covers how to get a working checkout, what has to
pass before a change can merge, and the few conventions the codebase relies
on. [Development & CI](docs/development.md) has the longer version of the test
and CI material.

For a security problem, do not open an issue: see [SECURITY.md](SECURITY.md).
Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Setting up

You need:

- **Node 22.13 or newer.** `.nvmrc` names a known-good release for
  development (`nvm use`); CI and the Docker image run the newest Node 22.x
  instead, so a change has to work on any 22.x from 22.13 on. Older 22.x
  releases keep the built-in `node:sqlite` behind a flag, and the server will
  not start.
- **pnpm 10.** `corepack enable` gives you the exact version `package.json`
  pins in `packageManager`.
- **The toolchain the server shells out to**: TeX Live (`latexmk`,
  `pdflatex`, `synctex`), poppler-utils (`pdftoppm`), bubblewrap (`bwrap`),
  pandoc installed under `/usr`, and typst
  (`sudo scripts/install-typst.sh` fetches the pinned release; there is no
  apt package). On Debian or Ubuntu:
  `sudo apt install texlive-latex-recommended texlive-latex-extra lmodern latexmk poppler-utils bubblewrap pandoc git`.
  On Ubuntu 24.04 and later, bubblewrap also needs unprivileged user
  namespaces: see [Deployment](docs/deployment.md#the-sandbox-constraint).

Then:

```bash
pnpm install
pnpm --filter @texfleet/web build   # the UI, into web/dist
node server/src/index.js            # UI + REST + MCP + sync on http://localhost:3000
```

For UI work, `pnpm --filter @texfleet/web dev` runs Vite on :5173 and proxies
`/api`, `/mcp` and `/sync` to the server on :3000.

## Tests

There is no unit-test runner; the suites drive a real server. Each wrapper
starts its own throwaway server on its own port, sets the `TEXFLEET_*`
variables it needs (open registration, `file://` imports, the mock assistant,
lowered quotas), and **refuses to run if that port is taken**, so it can never
test your dev instance by mistake. Every wrapper takes a `PORT=` override.

| Command | Port | What it needs beyond the toolchain above |
|---|---|---|
| `pnpm test` | 3998 | **Outbound DNS**: about fifteen checks resolve real hostnames to exercise the SSRF gate, and fail offline looking like security regressions. Typst checks skip when `typst` is missing. |
| `pnpm test:e2e` | 3000 | `web/dist` built, and Playwright's Chromium: `pnpm exec playwright install chromium`, or point `PW_CHROMIUM` at a Chrome or Chromium binary. |
| `pnpm test:sandbox-off` | 3999 | Nothing more; it boots a server with `TEXFLEET_SANDBOX=0`. |
| `pnpm test:docker` | 3997 | Docker. |

`DATABASE_URL=postgres://… pnpm test` runs the regressions against Postgres.
There is no way to run a single check: the regressions take a minute or two,
so run the whole file and search the output for `FAIL`.

**Before opening a pull request, `pnpm test` should pass.** If your change
touches the UI, run `pnpm test:e2e` too. CI runs all four wrappers, the
regressions on both SQLite and Postgres.

### Where a new test goes

Add a regression to `e2e-regressions.mjs` as a new `group('#XX…')`. That
suite is self-provisioning, order-independent and browser-free, and it fails
on every check, so a regression there actually guards something. Only add to
a browser suite when the behaviour exists nowhere but in the browser. A bug
fix should come with the check that would have caught it, ideally written
first and seen to fail.

## Changing the code

- **Read the map first.** [CLAUDE.md](CLAUDE.md) is the architecture map:
  what each part of the server does, the invariant it enforces, and the trap
  most likely to bite. It is written for AI coding agents and is equally the
  quickest orientation for a person.
- **Read the rationale before changing a subsystem.**
  [docs/internals/](docs/internals/README.md) has one page per subsystem, and
  each paragraph there records a decision, the bug or measurement that forced
  it, and what would reopen it. When you change a behaviour described there,
  change the paragraph. When you fix a bug a future reader could reintroduce,
  add one.
- **User docs change with the code.** The pages in `docs/*.md` are bundled
  into the app as its help. When a feature changes, its page changes in the
  same commit.
- **The core invariants hold everywhere.** Every action an agent can take is
  attributed in the audit log, every destructive path takes a snapshot first,
  and REST and MCP expose the same operations. Project files are written
  through the document layer (`ydocs.js`), never directly to disk.
- **UI conventions.** The interface uses one fixed design system
  (`web/src/style.css`): use the colour tokens, never a hardcoded colour
  (that is almost always a dark-mode bug), and use the in-app dialogs in
  `web/src/Dialog.jsx` instead of `window.prompt`, `alert` or `confirm`.
  [docs/internals/ui.md](docs/internals/ui.md) has the details.

## Pull requests

- Branch from `master` and open the pull request against `master`. Keep a
  pull request to one change; a stack of dependent pull requests gets no CI
  until its base merges.
- Commit messages are a plain sentence describing the outcome a user would
  notice ("A long paper no longer exhausts the page-render quota"), with a
  body explaining why when the reason is not obvious.
- `master` requires the regression and matrix jobs to pass and the branch to
  be up to date before merging.

## License

TexFleet is licensed under the [GNU Affero General Public License v3.0 or
later](LICENSE). By submitting a contribution you agree that it is licensed
under the same terms (inbound = outbound). There is no separate contributor
license agreement and no sign-off requirement.
