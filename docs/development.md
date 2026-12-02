# Development & CI

## Running from source

```bash
pnpm install
pnpm --filter @texfleet/web dev      # Vite on :5173, proxying /api, /mcp, /sync to :3000
node server/src/index.js             # the server, on :3000
```

The server is plain ESM JavaScript with no build step; the web app is React
+ Vite. `pnpm --filter @texfleet/web build` writes `web/dist`, which the
server serves when it exists. `CLAUDE.md` at the repository root is the
architecture map, and `docs/internals/` holds the reasoning behind each
subsystem — read the page for a subsystem before changing it in `server/src`.

## Tests

There is no separate unit-test runner: everything lives in the e2e scripts. A
good part of `e2e-regressions.mjs` is nevertheless pure in-process testing with
no HTTP at all — it imports `store.js`, `compile/sandbox.js`, `frontmatter.js`,
`redact.js`, `docformat.js` and even a few `web/src` modules and calls them
directly, which is how the branches a live server cannot reach get covered.

| Command | What it runs | Needs |
|---|---|---|
| `pnpm test` | `e2e-regressions.mjs` — 2,000+ self-provisioning checks in some 250 groups: authorization, sandbox, rate limits, git credentials, … | TeX Live, poppler, bubblewrap, pandoc; [typst](typst.md#installing-typst) for the `#TY` groups; **outbound DNS** |
| `pnpm test:e2e` | the thirteen browser/MCP suites in dependency order | the above + `web/dist` + Playwright's Chromium (`pnpm exec playwright install chromium`) |
| `pnpm test:sandbox-off` | `e2e-sandbox-off.mjs` on a second server booted with `TEXFLEET_SANDBOX=0` — the Markdown *and* Typst compile refusals the other suites cannot reach | as `pnpm test`, minus typst and the DNS — the refusal is decided before the binary is looked for, and this suite talks to no host but its own |
| `pnpm test:docker` | `scripts/docker-smoke.sh` — builds the image, checks the packaged `typst` runs and matches the pinned version, then asserts the container refuses to compile without its security options and compiles Markdown with them | Docker |
| `pnpm test:all` | the first three | |

Each of the four starts a server of its own — on `:3998`, `:3000`, `:3999`
and, for the container, `:3997` — and **refuses to run if its port is taken**,
so none of them can test your running instance by mistake. The first three run
that server on a temporary data directory; the docker one runs a container
instead, and leaves behind only the image it built. `pnpm test`, `pnpm
test:e2e` and `pnpm test:sandbox-off` all remove that directory only if the
run passed, so a failed run leaves it to look at — with the server log inside
it for `pnpm test` and `pnpm test:sandbox-off`, whose logs live there; the
matrix keeps its log elsewhere, below. The matrix's suite output
(`<suite>.out`, `server.log`) lives in a *separate* temporary directory that
is never removed, because for the suites that only print observations that
output is the result. All four accept a `PORT` override, so you can run them
beside a dev server that already owns the default:

```bash
PORT=3010 pnpm test:e2e     # the matrix, next to your :3000 instance
```

Set `DATABASE_URL` to run the regressions against Postgres.

The regressions also need **outbound DNS**, and fail badly without it. The
SSRF gate and the clear-the-credential-when-the-remote-leaves-its-origin rule
both resolve a host and then classify the address, so the checks that exercise
them resolve `github.com` and `gitlab.com` for real — an IP literal would skip
the resolve that *is* the gate. Measured on one machine, same suite, DNS the
only difference: 1074 passed / 0 failed with it, 1055 passed / 19 failed
without, across seven groups (`#V13`, `#V14`, `#V22`, `#M2b`, `#M5`, `#S2`,
`#S4`). Every one of those nineteen reads as a security regression — *still
allows a real public host*, *a credential set against a known remote records
its origin* — so on an offline or firewalled machine, read the detail line:
`does not resolve` in a failure means the network, not the gate.

One caveat worth knowing: half the matrix suites print their observations and
exit 0, so a green matrix partly means "nothing threw" rather than "everything
was as expected" — read their output, and put new checks in the regressions.
Seven of the thirteen do genuinely assert and fail the run: `e2e-assistant.mjs`,
`e2e-mdview.mjs`, `e2e-typst.mjs`, `e2e-account.mjs`, `e2e-projects.mjs`,
`e2e-undo.mjs` and `e2e-suggest.mjs`, each because it is the only coverage its
feature has in a browser. The other six — `e2e-v03`, `e2e-proposals`, `e2e-comments`,
`e2e-hunk-comments`, `e2e-v08`, `e2e-gitbridge` — contain no assertion that can
fail the run.

`e2e-typst.mjs` is the odd one in *how* it asserts. The bug it locks down —
`locate in PDF` and click-to-source enabled on a [Typst](typst.md) project,
which can only 404 — is invisible to a screenshot and to any suite that reads
the DOM: the request goes out, fails, and nothing on screen changes. So it
asserts at the network level, and pairs every "no `/synctex` request was
issued" with a positive control on a LaTeX project in the same run — without
that half, the negative passes just as well when the editor never mounted.

The regressions' `#TY` groups **skip rather than fail** when `typst` is not
installed, and say which of the two reasons applies (no typst, or no
bubblewrap). `e2e-typst.mjs` needs a real `typst` on `PATH` or at
`TEXFLEET_TYPST_BIN`; `scripts/e2e-matrix.sh` does not check for one, on
purpose — the suites that need a toolchain say so themselves.

Two suites are deliberately not part of any of this: `e2e-assistant-live.mjs`
and `e2e-checkmethod-live.mjs` drive a real model and print a verdict; they
measure model quality, not code, and need an API key.

Add a regression to `e2e-regressions.mjs` (it is order-independent) rather
than to a version suite.

## CI

`.github/workflows/ci.yml` runs on every push and pull request to `master`:

- **dependency audit** — `pnpm audit`, printed in full and failing on high or
  critical. The August 2026 security review read versions off the manifests
  and consulted no advisory database, which is how `@fastify/static` sat on
  four unpatched advisories in the component that serves the UI.
- **regressions (sqlite)** and **regressions (postgres)** — the regression
  suite on both backends, Postgres 16 as a service container. The sqlite leg
  also runs the sandbox-off check, which needs a differently-configured
  server and says nothing about the database.
- **container image** — builds the `Dockerfile` at a slim TeX Live tier and
  runs the smoke test both ways: without the security options the compile must
  be refused *and must say the namespace failed rather than that `bwrap` is
  missing*, with them a Markdown project must produce a PDF. The startup line
  can tell those two apart on its own — `sandboxAvailable()` asks `bwrap
  --version` and then creates a real throwaway namespace, which is what
  separates a missing binary from one that cannot unshare, so an image run
  without the options boots as `compile sandbox: NONE — bwrap cannot create a
  namespace` — but that probe is a permissive `--ro-bind / /`, not the
  invocation a compile issues. The Markdown PDF is the end-to-end proof,
  because a Markdown root is refused whenever the sandbox is not genuinely in
  use.
- **e2e matrix** — the thirteen suites on a built bundle, with Chromium. On
  failure the per-suite output and the server log are uploaded as an
  artifact.

The runner enables unprivileged user namespaces (`sysctl
kernel.apparmor_restrict_unprivileged_userns=0`) so bubblewrap works and the
sandbox checks are real, not skipped. A newer push to a pull request cancels
the run it supersedes; a run on `master` is never cancelled, so every merged
commit gets a finished run even when two merges land back to back.

The workflow's token is read-only (`permissions: contents: read`), checkout
does not leave it in `.git/config`, and the one third-party action,
`pnpm/action-setup`, is pinned by commit. `.github/dependabot.yml` proposes
action and npm updates weekly, grouped into one pull request per ecosystem.

Everything the server shells out to is an apt line except one:
[typst](typst.md#installing-typst) is not packaged for Ubuntu, so CI runs
`scripts/install-typst.sh` — the same script the Dockerfile's typst stage
runs. That is the point of it being a script: an image and a CI run on
different typst versions is a difference nothing would otherwise report.

`master` is protected: no force-pushes, and a pull request must be up to date
and green before it merges. Only three of the five jobs are actually *required*
though — `regressions (sqlite)`, `regressions (postgres)` and `e2e matrix`. The
`dependency audit` and `container image` jobs run on every push and report, but
a red one does not block a merge, so read them rather than assuming the gate
did. The repository owner can
still push directly.

## Conventions

- Every agent-visible action is attributed in the audit log and every
  destructive path snapshots first — that parity is the product's core
  invariant. Do not write project files to disk directly; go through the
  Y.Doc (`ydocs.js`).
- The UI is a fixed design system (Archivo / IBM Plex Mono, paper and ink,
  one red, hairlines, square corners, numbered zones). New UI stays inside it.
- When a feature changes, its page under `docs/` changes in the same commit —
  the app bundles those files, so they are the product's help, not an
  afterthought.
- When a fix closes a bug a later change could reintroduce, the reason goes
  into the matching page under `docs/internals/`, together with the id of the
  regression group that pins it.
