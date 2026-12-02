# Packaging: Docker, systemd and the sandbox

Engineering rationale for the container image, the systemd unit, per-host compose files and why the compile sandbox needs what it needs from each, moved out of the root `CLAUDE.md` so that file stays a map. Nothing here is a summary: each paragraph records a decision, the bug or measurement that forced it, and what would reopen it. Keep that shape when adding — a claim marked *measured* was measured before the fix it justifies.

Two shapes, both landing the same single process: `Dockerfile` +
`docker-compose.yml`, and `deploy/texfleet.service` for a host install
(`deploy/` also carries `texfleet.env.example` and Caddy/nginx examples).
`docs/deployment.md` is the operator-facing page; `docs/security-deployment.md`
keeps the *why* and links across. All of the difficulty is the compile sandbox.

**A compose file for one particular host is an alternative to
`docker-compose.yml`, never a layer over it.** Compose merges list fields
additively, so `-f docker-compose.yml -f <your-override>.yml` that repeats the
sandbox options fails loudly on duplicated `security_opt` entries, and behind
that failure the base file's `127.0.0.1:3000` port publish survives the merge
silently — which is exactly wrong for a deployment that sits behind a reverse
proxy on a shared Docker network and is meant to publish no host ports at all.
Copy the base file and edit the copy. If that copy bind-mounts a host
directory at `/data` instead of using the named volume, the directory must be
`chown 10001:10001` before first boot: a bind mount keeps the host's
ownership, unlike a named volume, which inherits the image's, so the
Dockerfile's own `chown texfleet /data` is overridden and the server dies on
boot with `unable to open database file` — an `ERR_SQLITE_ERROR` that reads
like a corrupt database rather than a permission problem (*measured*). Two
more things are true of any such deployment behind a proxy that routes by
path: route the MCP endpoint as exact paths (`/mcp`, plus whatever public
prefix maps onto it), never as a prefix, because this server's root is the
whole editor and a prefix match would republish a cookie-authenticated app
under a second origin; and a file-level backup of the data directory is a copy
of a live WAL-mode SQLite database, which is why `texfleet-backup.mjs` uses
`VACUUM INTO` instead (`storage.md`).

**bubblewrap inside Docker needs three `--security-opt` relaxations**, and
each was measured to fail at a different stage on its own:
`seccomp=unconfined` (the default profile blocks the namespace-creating
`clone()`), `apparmor=unconfined` ("Failed to make / slave"), and
`systempaths=unconfined` (Docker masks `/proc/*`, and a fresh procfs will not
mount over masked entries). `--cap-add SYS_ADMIN` substitutes for none of
them. In `docker-compose.yml` they must be written with `=` — the daemon
rejects `systempaths:unconfined`, because `systempaths` is a CLI-side
translation to `MaskedPaths`/`ReadonlyPaths` rather than a real `SecurityOpt`.
This is a real trade (the container's own confinement, for the per-compile
sandbox that actually separates projects) and the docs state it as one; it is
still short of `privileged`, since no capabilities are added.

The image sets **`TEXFLEET_SANDBOX=1`** so a container run without those
options refuses on the first compile instead of running unsandboxed. Packaging
is also what forced `sandboxAvailable()` to stop trusting `bwrap --version` alone
(it still runs it first, to tell `not-installed` apart): that answers "is it installed", which on a host is the same question and in a
container is not — the image has bubblewrap and no permission to unshare, so
the server printed `compile sandbox: bubblewrap` at boot and then failed
compiles with an empty log. It now runs a real throwaway namespace
(`--unshare-all --ro-bind / / --proc /proc --dev /dev true`, memoised, one fork
per process) and `sandboxReason()` carries `off` / `not-installed` /
`cannot-unshare` into the startup line and into `sandboxDecision`'s new
optional `cause`. `cause` DEFAULTS to `not-installed` precisely so every
existing message stays byte-identical — `#MD12` pins several of them word for
word. The probe treats a failure as conclusive only when the *namespace* is
what failed: `true` resolves through PATH inside the sandbox, so a host lacking
it fails at `execvp` having already built the namespace, and calling that
`cannot-unshare` would refuse compiles on a machine where they always worked.

**A container could not create its first account.** Registration on a fresh
instance is loopback-only, and a request through a published port comes from
the Docker bridge. `server/bin/texfleet-register.mjs` is the fix: a *client*
that runs inside the container and posts to `127.0.0.1`, reading the password
from a TTY without echo. It holds no database credentials — every gate
(password minimum, invite code, rate limit, audit row) still applies. Do not
confuse it with `texfleet-admin.mjs` beside it, which does talk to the
database and exists only for "nobody can log in at all".

**systemd hardening that breaks compiles**, measured against live transient
units: `SystemCallFilter=@system-service` alone fails every compile (`@mount`
is not in it; bwrap needs `mount`/`umount2`/`pivot_root`), and
`RestrictNamespaces` must be an allow-list containing `user`. The unit ships
`@system-service @mount` and `user mnt pid net ipc uts cgroup`, and spells out
the directives that must not be added (`PrivateUsers`, a `~user` denial).
`NoNewPrivileges=yes` is safe only because Debian/Ubuntu ship bwrap without
the setuid bit.

`scripts/docker-smoke.sh` (`pnpm test:docker`) + `e2e-docker.mjs` assert the
packaging in **both** directions — a container without the options must refuse
and name bubblewrap; one with them must compile Markdown, compile LaTeX and
rasterize a page. CI runs it as the `image` job at the slim TeX Live tier, so
"the default package set suffices for a real paper" is not a CI-checked claim.
`TEXLIVE_PACKAGES` is a build arg (default 1.31 GB image); `lmodern` is
mandatory at every tier.

Typst cannot ride on `TEXLIVE_PACKAGES` — there is no apt package to add, and
CI overrides that arg anyway — so it gets its own build stage that runs
`scripts/install-typst.sh`, the single place its version and per-architecture
sha256 live. CI calls the same script, which is what stops the image, CI and a
host install drifting onto different typst versions; upstream publishes no
checksums or signatures of its own, so a hand-pinned digest is the only
verification available and the script hard-fails on a mismatch. The fetch
tooling (`curl`, `xz-utils`) stays in the discarded stage. It lands at
`/usr/local/bin`, inside the sandbox's `/usr` bind, so no sandbox change is
needed. Cost is one static binary, +55.7 MB — measured at +4.3% on the default
tier and +6.6% on CI's slim one — and it is unconditional, because a Typst root
is refused outright rather than degraded when the binary is missing.
