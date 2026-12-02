# Deployment

Two supported shapes: a **container**, or a **systemd service** on a host.
Both run the same single process — UI, REST `/api`, MCP `/mcp` and Yjs sync
on one port. This page is the operational how-to; the reasoning behind the
defaults is in [Security & deployment](security-deployment.md).

Read [the sandbox constraint](#the-sandbox-constraint) before choosing. It is
the one thing about deploying TexFleet that is not routine.

## The sandbox constraint

Every compile runs inside **bubblewrap**, and that is not a hardening extra.
Without a mount namespace, `\input{../other-project/draft.tex}` reads another
project, and `\input{/etc/…}` reads the host — anything the server process
can see, typeset into a PDF the requester downloads. On a single instance
every project shares one filesystem with the database and `secret.key`, so
the per-compile namespace is what separates tenants, and no amount of
container isolation substitutes for it: it is *inside* the container that the
separation has to happen.

TexFleet will not paper over a missing sandbox. A LaTeX compile on a
network-reachable instance is **refused**, and a [Markdown](markdown.md) or
[Typst](typst.md) root is refused even with `TEXFLEET_SANDBOX=0` — for
[two different reasons](security-deployment.md#the-compile-sandbox), neither
of them optional. So a misconfigured deployment fails loudly on the first
compile rather than quietly reading files.

bubblewrap needs an unprivileged user namespace, and needs to be allowed to
*use* it. **Docker denies that three separate ways**, which is why the
container needs the three `security_opt` lines below. Most hosts allow it;
**Ubuntu 24.04 and later do not** — there
`kernel.apparmor_restrict_unprivileged_userns=1` is the default and the
`apparmor` package ships no profile for `/usr/bin/bwrap`, so the namespace is
created and every mount inside it is denied. Check on the host before you
deploy:

```bash
bwrap --unshare-all --ro-bind / / --proc /proc --dev /dev true && echo ok
```

That is the probe the server itself runs at boot. If it fails, either load an
AppArmor profile granting `userns` to `/usr/bin/bwrap`, or lift the
restriction — `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`,
made permanent under `/etc/sysctl.d/`, which is what this repository's CI does
on its Ubuntu 24.04 runners.

## Docker

```bash
git clone https://github.com/umatter/texfleet && cd texfleet
docker compose up -d --build
docker compose exec -it texfleet node server/bin/texfleet-register.mjs you@example.org "Your Name"
```

Then open <http://localhost:3000>. The build pulls TeX Live and takes a few
minutes the first time; the image is about 1.3 GB.

### Why the first account needs a command

Registration on a fresh instance is allowed only for a request made on the
server's own machine — otherwise the first stranger to reach a new instance
claims it. The server checks four things: the connection comes from loopback,
the `Host` header names loopback (`localhost`, `127.x.x.x` or `[::1]`), an
`Origin`, if sent, names loopback too, and the request carries no proxy header
(`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
`X-Real-IP`, `Via`).

A request through a published port arrives from the Docker bridge, not from
`127.0.0.1`, so the browser cannot claim the instance and there is no local
shell to `curl` from. A request through Caddy or nginx on the same host does
arrive from `127.0.0.1`, but with the public hostname in `Host` and the proxy's
`X-Forwarded-For`, so it is refused too — that is what keeps a fresh host
install behind a proxy from being claimed by whoever finds the URL first.
`texfleet-register.mjs` is the local request: it runs on the server's machine
(*inside* the container, for Docker) and posts to `127.0.0.1` with none of
those headers. It is a client, not a back door — the password minimum, any
`TEXFLEET_INVITE_CODE`, the rate limit and the audit row all still apply.

Do not reach for `TEXFLEET_OPEN_REGISTRATION=1` instead. It works, and it
opens the front door to everyone who can reach the port for as long as it is
set.

The same script works on a host install (`sudo -u texfleet node
/opt/texfleet/server/bin/texfleet-register.mjs …`), `TEXFLEET_TRUST_PROXY`
or not. A browser on the machine itself at `http://localhost:3000` works as
well; the same browser reaching the instance through its public URL does not.

A proxy that rewrites `Host` to `127.0.0.1:3000` and adds no forwarding header
would make every visitor look local. Neither shipped example does that (both
must preserve `Host` for the cross-origin check anyway), but if yours might,
create the first account before you start the proxy.

### The three security options

`docker-compose.yml` sets these, and all three are required. Each was
measured to be load-bearing on its own — with any one missing, bubblewrap
fails at a different stage:

| Option | What denies the sandbox without it |
|---|---|
| `seccomp=unconfined` | The default seccomp profile blocks the namespace-creating `clone()` outright. |
| `apparmor=unconfined` | The `docker-default` AppArmor profile denies the mount operations bwrap performs inside its namespace. |
| `systempaths=unconfined` | Docker masks paths under `/proc`; a fresh `procfs` cannot be mounted over masked entries. |

**State the trade plainly:** this gives up the container's own confinement in
order to get the per-compile sandbox. That is the right way round for this
application — the compile is the untrusted thing, and it is inside the
container — but it does mean the container is not doing much to contain
TexFleet itself. Treat the container as a packaging and dependency mechanism
here, not as the security boundary.

It is still well short of `privileged: true`, which you should not use: **no
capabilities are added**, so the container has no `CAP_SYS_ADMIN`, no device
access and no host mounts. Run it on a machine whose other workloads you
would be comfortable running TexFleet beside.

If you drop the options, nothing silently degrades. The image sets
`TEXFLEET_SANDBOX=1`, so the first compile fails with a message naming
bubblewrap. Fix the run flags rather than unsetting that variable.

Podman running rootless does not need any of this — it gives the container a
user namespace to begin with — but it is not what has been tested here.

### Behind TLS

Publish on loopback (the default in `docker-compose.yml`) and put Caddy or
nginx in front. See [`deploy/Caddyfile.example`](https://github.com/umatter/texfleet/blob/master/deploy/Caddyfile.example)
and [`deploy/nginx.conf.example`](https://github.com/umatter/texfleet/blob/master/deploy/nginx.conf.example), then
uncomment in the compose file:

```yaml
TEXFLEET_SECURE_COOKIES: "1"
TEXFLEET_TRUST_PROXY: "1"
```

`TEXFLEET_TRUST_PROXY` is a **hop count**, not a boolean. `1` means exactly
one proxy in front of this process. Both nginx's
`$proxy_add_x_forwarded_for` and Caddy's default *append* to
`X-Forwarded-For` rather than replacing it, so every hop you trust past the
number you actually run is one a client can forge — and rate limits then key
on a forged address.

Three things the proxy has to get right: the **WebSocket upgrade** (without
it live collaboration silently never connects and a second person sees a
read-only editor), a **read timeout above 90 s** (TexFleet's own compile
limit), and a **body size in the tens of MB** (a zip import of a real
paper's repository). The example configs set all three.

Also get the **`Host` header** right: it must carry the port a non-default
deployment is actually reached on (`proxy_set_header Host $http_host;`, not
`$host`, which strips it). `originAllowed` compares the browser's `Origin`
against this header, so a stripped port 403s every cookie-authenticated
mutation while GETs and login keep working — the app looks mysteriously
broken rather than refusing outright.

If a client genuinely needs to reach TexFleet from a **different** origin
than the one it's served from (a separate frontend origin, a browser
extension), set `TEXFLEET_ORIGIN` to a comma-separated allowlist of the
origins to accept; unset, cross-origin state changes are refused with no
escape hatch.

### TeX Live size

The default package set is chosen to compile a real paper —
`texlive-latex-extra` for what journal templates actually load,
`texlive-science` for the maths, `biber` and `texlive-bibtex-extra` for
bibliographies. It measures 1.31 GB. For something much smaller, override
the build argument:

```bash
docker compose build --build-arg TEXLIVE_PACKAGES="texlive-latex-base \
  texlive-latex-recommended texlive-fonts-recommended lmodern latexmk"
```

`lmodern` is not optional at any tier: pandoc's default LaTeX template loads
it unguarded, so every Markdown project fails without it.

**typst is not part of `TEXLIVE_PACKAGES` and is not affected by the tier.**
It is not an apt package at all — the image builds it in its own stage from
`scripts/install-typst.sh`, the single place its version and per-architecture
sha256 live, and copies the binary to `/usr/local/bin/typst`. That adds about
53 MiB to whichever tier you build, unconditionally, and it has nothing to do
with TeX Live: typst embeds its own fonts and reads no texmf tree. See
[Typst projects → installing typst](typst.md#installing-typst).

### Third-party software in the image

The image is TexFleet (AGPL-3.0-or-later) plus a good deal of software that is
not, each under its own license:

| Component | Where it comes from | License, in general terms |
|---|---|---|
| Node.js and the Debian base system | the `node:22-trixie-slim` base image | MIT for Node; Debian packages under their own free licenses |
| TeX Live (`latexmk`, `pdflatex`, `biber`, the packages) | Debian packages | mixed: mostly the LaTeX Project Public License, with GPL, BSD and others |
| pandoc | Debian package | GPL-2.0-or-later |
| poppler-utils (`pdftoppm`, `pdfinfo`) | Debian package | GPL-2.0 or GPL-3.0 |
| bubblewrap | Debian package | LGPL-2.0-or-later |
| git, openssh-client | Debian packages | GPL-2.0, and BSD-style for OpenSSH |
| typst | the pinned upstream release binary | Apache-2.0, with its embedded fonts under their own open font licenses |
| the server's and the UI's npm dependencies | `pnpm-lock.yaml` | almost all MIT, ISC, BSD or Apache-2.0; the LaTeX editor mode, `codemirror-lang-latex`, is AGPL-3.0-or-later |
| the UI's fonts (Archivo, Archivo Black, IBM Plex Mono) | `web/public/fonts` | SIL Open Font License 1.1, texts beside the files |

Building and running the image yourself owes nobody anything. **Publishing
the built image** (to a registry, or handing it to someone) makes you a
distributor of those binaries, and the GPL-family ones then come with
obligations: a copy of their licenses and an offer of their source. The
Dockerfile removes `/usr/share/doc` to save space, and that is where Debian
keeps each package's copyright file, so before publishing an image, drop that
`rm` (or copy the `copyright` files somewhere the image keeps) and say where
the corresponding source can be had; for Debian packages, the Debian archive
at the versions installed. TexFleet's own source is this repository, which the
AGPL asks you to offer to the users of a modified instance.

### Data and upgrades

Everything lives in the `texfleet-data` volume: the SQLite database, every
project's files, snapshot blobs, and `secret.key` (which decrypts stored git
credentials). Back up the volume as a unit — a database restored without its
blobs has every snapshot row and no content, which `restoreSnapshot` reports
rather than pretending to succeed.

That cold copy is still the simplest thing that works:

```bash
docker compose down
docker run --rm -v texfleet_texfleet-data:/data -v "$PWD":/backup debian:trixie-slim \
  tar czf /backup/texfleet-$(date +%F).tar.gz -C /data .
docker compose up -d
```

**Do not do the same thing without stopping the server.** SQLite runs in WAL
mode, so recent transactions live in `texfleet.db-wal` until a checkpoint folds
them in, and a plain file copy taken during writes is not a stale backup — it is
a broken one. Measured under a sustained writer: 8 of 10 copies came back
malformed, and 7 of 10 held torn transactions, rows that still read but disagree
with the journal. Copying all three files together is not a fix (1 in 6 was still
malformed). An idle instance copies fine, which is the trap: the nightly backup
looks perfect until the night someone was typing.

### Backing up without stopping

```bash
# The destination must be a path the container can WRITE and that you can reach
# from the host, so it needs its own mount — the compose file ships only
# texfleet-data:/data. Add one, e.g.:
#     volumes: [ "texfleet-data:/data", "/srv/backups/texfleet:/backup" ]
# and chown it to 10001 (the image's uid) before the first run. Do not work
# around it with `-u root`: the tool refuses to run as root, because the archive
# would land root-owned over files that belong to the server's uid.
docker compose exec texfleet node server/bin/texfleet-backup.mjs /backup
```

It writes two files — `texfleet-<date>.db` and `texfleet-<date>-files.tar.gz` —
and both are mode 0600, because between them they hold password hashes, session
ids, encrypted git credentials and every project's full text.

The database half uses SQLite's own `VACUUM INTO`, which produces a
transactionally consistent copy of a live database in a single file with no
`-wal`/`-shm` siblings to forget. Measured: 20 of 20 copies taken while a writer
committed 30–200 transactions a second passed `integrity_check` with no torn
rows, and the server kept answering throughout. The copy is verified before the
tool claims anything — an out-of-disk run leaves a file that opens perfectly and
holds nothing.

The files half carries `projects/<id>/files` (the working tree),
`projects/<id>/blobs` (**the only copy of every binary any snapshot holds** — the
database restores all of a snapshot's text and none of its figures),
`projects/<id>/ydoc` and `git-home/` (whose `known_hosts` is the git bridge's
only host-key pin). It prints what it excludes and why: compile output and the
bridge working tree, both of which regenerate.

It refuses rather than half-succeeding: a destination inside the data directory
(each backup would contain the last, on the volume the live database needs), an
existing backup without `--force`, a `TEXFLEET_DATA` that does not exist, and
`DATABASE_URL` being set — with Postgres the database is not in the data
directory at all, so run `pg_dump -Fc` for that half and keep the two together.

**If you set `TEXFLEET_SECRET`, the key is not in the backup.** With it set, no
`secret.key` is ever written, and the variable lives in your env file *outside*
the data directory — so back that file up too, or every stored git credential is
undecryptable after a restore. The tool says so when it applies.

### Restoring

Both halves, together, into an empty data directory, with the server stopped:

```bash
docker compose down
docker volume rm texfleet_texfleet-data && docker volume create texfleet_texfleet-data
docker run --rm -v texfleet_texfleet-data:/data -v /backup/dir:/b debian:trixie-slim sh -c '
  cp /b/texfleet-<date>.db /data/texfleet.db &&
  chown 10001:10001 /data/texfleet.db &&
  tar xzf /b/texfleet-<date>-files.tar.gz -C /data'
docker compose up -d
```

`cp` leaves `texfleet.db` `root:root` (this runs as root in the restore
container), while the `tar` half restores its members to uid 10001 straight
from the archive (it was written `--numeric-owner` by the backup script,
which runs as the container's own user). The `chown` is required, or the
server — which runs as uid 10001 (`Dockerfile`) — cannot open its own
database and restart-loops, right when a restore is what you needed to work.

Restore into a **stopped** instance. A restore under a running server is worse
than useless: the live process holds its own connection and its own in-memory
documents, and will write its pre-restore state back over yours.

If your instance uses `secret.key`, it comes back inside the archive. If it uses
`TEXFLEET_SECRET`, put the variable back in the env file before starting.

**Rehearse it before you need it.** Restore into a scratch directory, start a
server on a spare port, and check the four things that matter. Note what is and
is not automated here: `#BK1` in the regression suite covers the **backup** half
— it takes one against a live server and checks the copy's integrity, its row
counts, the absence of `-wal`/`-shm` siblings, the 0600 modes, the archive
contents and the four refusals. Nothing restores an archive in CI. The restore
below was walked end to end by hand, and is yours to rehearse:

```bash
TEXFLEET_DATA=/tmp/rehearsal PORT=3999 node server/src/index.js
# then: log in with a pre-backup password, open a project, restore a snapshot
# (it must report skipped: 0 — a non-zero count means the blobs did not travel),
# and compile it.
```

To upgrade: `git pull && docker compose up -d --build`. Schema migrations run
on boot. `stop_grace_period: 30s` is set because the server drains in a fixed
order on `SIGTERM` — it flushes every open editor document *before* anything
that can block, so a restart does not drop the last 400 ms of everyone's
typing. Docker's default 10 s is not enough to also let an in-flight compile
land.

## systemd on a host

Preferable if you already run TeX Live, or want the compile sandbox without
unconfining a container. bubblewrap needs no privileges here, only a kernel
that lets it unshare — on Ubuntu 24.04 and later, run
[the check above](#the-sandbox-constraint) first.

```bash
# Node >= 22.13 is in no Debian or Ubuntu stable release — see below.
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install nodejs texlive-latex-recommended texlive-latex-extra \
                 lmodern latexmk poppler-utils pandoc bubblewrap git
sudo npm install -g pnpm@10
sudo useradd --system --home-dir /var/lib/texfleet --shell /usr/sbin/nologin texfleet
sudo git clone https://github.com/umatter/texfleet /opt/texfleet
cd /opt/texfleet && sudo pnpm install && sudo pnpm --filter @texfleet/web build
sudo scripts/install-typst.sh   # only for Typst projects — there is no apt package

sudo install -d -m 0750 -o root -g texfleet /etc/texfleet
sudo install -m 0640 -o root -g texfleet deploy/texfleet.env.example /etc/texfleet/texfleet.env
sudo cp deploy/texfleet.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now texfleet

sudo -u texfleet node /opt/texfleet/server/bin/texfleet-register.mjs you@example.org "Your Name"
```

Node must be **≥ 22.13** — the default SQLite storage is the built-in
`node:sqlite`, which 22.5 to 22.12 keep behind `--experimental-sqlite`. On
anything older the unit dies at boot with
`ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite`, before it
binds a port. (`DATABASE_URL` pointed at Postgres never reaches that import,
but nothing here is run below 22, so do not lean on it.)

**Your distribution's `nodejs` package is not that Node**: Ubuntu 24.04 ships
18.19, Debian trixie 20.19, bookworm 18.20 — only sid carries 22.x. Hence the
NodeSource line above, which puts a 22.x at `/usr/bin/node`, where the unit's
`ExecStart` expects it. pnpm is not packaged either, by apt or by `nodejs`,
which is why the recipe installs it globally; `corepack enable` does as well.

With nvm or a tarball, node is somewhere else, and systemd reads no shell
profile, so nvm's `PATH` never applies: check `command -v node`, confirm
`node -v` reports 22.13 or newer, and edit `ExecStart` to that absolute path.
`sudo pnpm install` has the same problem one step earlier — under nvm, root's
`PATH` has no pnpm.

git should be **git 2.37 or later**. Older git still clones, pulls and pushes,
but it silently ignores the setting that makes an `https://` remote connect to
the addresses the server checked, so the
[DNS-rebinding protection](security-deployment.md#network-egress) is off for
https remotes (ssh remotes keep it). The server says so at boot with a
`[warn] git 2.34.1 is older than 2.37` line. Debian bookworm (2.39), trixie and
Ubuntu 24.04 are fine; Ubuntu 22.04's apt git is 2.34 — install a newer one
(the git-core PPA) or run the [Docker image](#docker), which ships 2.47.

### Hardening that breaks the sandbox

[`deploy/texfleet.service`](https://github.com/umatter/texfleet/blob/master/deploy/texfleet.service) is hardened, but two
of the usual lines forbid exactly what bubblewrap does. Both were measured
against a live unit rather than reasoned about:

- **`SystemCallFilter=@system-service` alone breaks every compile.** `@mount`
  is not part of `@system-service`, and bwrap needs `mount()`, `umount2()`
  and `pivot_root()`. The unit sets `@system-service @mount`.
- **`RestrictNamespaces=` must be an allow-list including `user`.** A `~user`
  denial fails with *"No permissions to create new namespace"*. The unit
  allows `user mnt pid net ipc uts cgroup`.

`NoNewPrivileges=yes` is safe because Debian and Ubuntu ship bwrap *without*
the setuid bit. If your distribution ships a setuid `/usr/bin/bwrap` — check
with `ls -l $(command -v bwrap)` — drop that line.

`PrivateUsers=yes` is deliberately not set: it remaps uids under the service,
bwrap nests its own user namespace inside, and ownership in `TEXFLEET_DATA`
stops matching.

### Data and backups

`/var/lib/texfleet`, created by `StateDirectory=` at mode 0700. Same
contents and the same "back it up as a unit" rule as the Docker volume
above. With `DATABASE_URL` set to Postgres, the database moves out but the
project files, snapshot blobs and `secret.key` stay here — you need both.

`texfleet-backup.mjs` works the same way here, and must run as the service's
own user rather than as root — it refuses root, because the archive would land
root-owned around files that belong to someone else:

```bash
sudo -u texfleet TEXFLEET_DATA=/var/lib/texfleet \
  node /opt/texfleet/server/bin/texfleet-backup.mjs /var/backups/texfleet
```

## Verifying a deployment

`scripts/docker-smoke.sh` builds the image and asserts end to end that a
container can register an account, compile LaTeX **and** compile Markdown —
the last one being the strongest single check available, because a Markdown
root is refused outright unless bubblewrap is genuinely working. It also
runs the negative control: the same image *without* the security options
must refuse to compile rather than degrade. Ahead of both it checks that the
image's `typst` runs and reports the version `scripts/install-typst.sh`
pins — a fetch that silently produced the wrong architecture is otherwise
invisible until someone's first Typst compile.

By hand, the startup line is the quick answer:

```
compile sandbox: bubblewrap
```

It reports a real probe — the server asks `bwrap --version` and then actually
creates a throwaway namespace at boot, rather than stopping at the version
check the way it once did. That
distinction is what separates "not installed" from "installed and not
permitted to unshare", which is the container run without its security options
and equally the host that restricts unprivileged user namespaces. Either way
the boot line names the cause:

```
compile sandbox: NONE — bwrap cannot create a namespace, TEXFLEET_SANDBOX=1; all compiles are REFUSED
```

and the compile refusal names the remedy for both: the three `--security-opt`
flags in a container, and the user-namespace check on a host.

The strongest confirmation is still **compiling a Markdown project**, which
succeeds only when bubblewrap genuinely works end to end.

The boot log has no line about git when git is new enough to pin `https://`
remotes; a `[warn] git … is older than 2.37` (or `could not read git's
version`) line means it is not — see [the host install](#systemd-on-a-host).

`GET /healthz` answers `{"ok":true}` and deliberately does not touch the
database; it is a liveness probe for a single-event-loop process, not a
readiness check, and it says nothing about the sandbox.

## Administration

The **first account created is the instance administrator**. It can list users,
mint a one-time password reset, grant or revoke admin, and deactivate an account
— and cannot demote or deactivate the last administrator, nor deactivate the
only active owner of a project. It is not a super-user over projects: there is
no admin bypass of the membership check.

It is still a **trusted** role, and
[Security](security-deployment.md#access-control) explains exactly why: with no
mailer the reset token is handed to the administrator, who can redeem it and log
in as that person. That path is loud — the account is locked out and both steps
are audited — but it exists, and it is the reason to choose administrators
carefully rather than to treat the role as harmless.

There is no mailer, so password recovery is out of band: an admin mints a
token and hands it over, and the holder redeems it at `POST /api/auth/reset`.
If *nobody* can log in:

```bash
docker compose exec texfleet node server/bin/texfleet-admin.mjs list
docker compose exec texfleet node server/bin/texfleet-admin.mjs reset you@example.org
# host install: sudo -u texfleet node /opt/texfleet/server/bin/texfleet-admin.mjs …
```

That is deliberately not a network endpoint — running it already requires
the access needed to read the database directly.

## Before the public internet

If this instance will be reachable from outside your network, read
[Security → Before you put it on the public internet](security-deployment.md#before-you-put-it-on-the-public-internet)
first. It lists the six things to do and, more usefully, the four that are not built —
no email verification, no second factor, no alerting on the events the server
now emits, and no containment for a compromised account beyond its memberships.
None of them is hidden behind a flag; they simply do not exist yet.

## What this does not give you

- **One process, one machine.** The live CRDT documents, the per-project
  compile locks and the rate-limit counters are all in memory. You cannot run
  two replicas behind a load balancer, and there is no rolling restart —
  a deploy is a brief drop, which is why the shutdown path flushes documents
  first. Capacity is one box.
- **No tenant isolation beyond membership checks and the compile sandbox.**
- **No durability guarantee on the audit log** — those writes are
  fire-and-forget.
- **Rate limits are in memory** and reset when the process does.

It is built for a research group, not a public service.
