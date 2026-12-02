# TexFleet — one process serving the UI, REST /api, MCP /mcp and Yjs sync.
#
# The awkward part of packaging this is the compile sandbox. TexFleet runs
# every LaTeX compile inside bubblewrap, and that is not a nicety: without a
# mount namespace a project can \input any file the server process can read,
# which on a shared instance means every OTHER project under TEXFLEET_DATA,
# the database and secret.key. A Markdown or Typst root is refused outright
# when the sandbox is not in use (docs/security-deployment.md explains why).
#
# bubblewrap needs an unprivileged user namespace, and Docker's defaults deny
# one three separate ways. The container therefore has to be run with three
# --security-opt relaxations; docker-compose.yml sets them and
# docs/deployment.md explains exactly what each one gives up. Running WITHOUT
# them is safe but useless: TEXFLEET_SANDBOX=1 below turns the missing sandbox
# into a loud refusal on the first compile rather than a silent downgrade.

# ---------------------------------------------------------------- web assets
FROM node:22-trixie-slim AS web
WORKDIR /app
RUN npm install -g pnpm@10 --no-fund --no-audit
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile
COPY web/ web/
COPY docs/ docs/
RUN pnpm --filter @texfleet/web build

# ------------------------------------------------------- server dependencies
# Separate from the stage above so the runtime image gets production
# dependencies only — no vite, no playwright, no CodeMirror sources.
FROM node:22-trixie-slim AS deps
WORKDIR /app
RUN npm install -g pnpm@10 --no-fund --no-audit
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --prod --filter @texfleet/server

# --------------------------------------------------------------------- typst
# The third compile toolchain, and the only one with no apt line: typst is not
# packaged for Debian or Ubuntu, so it arrives as a single static-musl release
# binary that has to be fetched and unpacked. Doing that in the runtime stage
# would mean carrying curl and xz-utils in the shipped image for one download
# — node:22-trixie-slim has tar and sha256sum and neither of those — so it
# happens here instead, in a stage that is thrown away with them still in it.
#
# The base is node:22-trixie-slim rather than debian:trixie-slim only because
# the build has already pulled that layer twice above.
#
# scripts/install-typst.sh holds the version and the per-architecture sha256,
# and .github/workflows/ci.yml runs the same script — an image and a CI run on
# different typst versions is a difference nothing would report, and it is the
# whole reason this is a script rather than a RUN line. TARGETARCH is what
# keeps an arm64 build (`docker compose up --build` on Apple Silicon) off a
# hardcoded x86_64 URL; buildx sets it, and the script falls back to uname.
FROM node:22-trixie-slim AS typst
ARG TARGETARCH
RUN apt-get update -q \
 && apt-get install -y -q --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
COPY scripts/install-typst.sh /tmp/install-typst.sh
RUN /tmp/install-typst.sh /usr/local/bin

# ------------------------------------------------------------------- runtime
FROM node:22-trixie-slim AS runtime

# What the server shells out to. Keep this list in step with APT_PKGS in
# .github/workflows/ci.yml — CI is what proves the set is sufficient.
#
# TEXLIVE_PACKAGES is a build argument because the right answer depends on
# what you write. The default is chosen to compile a real paper: -extra
# carries the packages a journal template actually loads, -science the maths,
# and biber/bibtex-extra the bibliography styles. Measured: 1.31 GB.
# For a smaller image, override it with CI's much thinner set:
#
#   docker build --build-arg TEXLIVE_PACKAGES="texlive-latex-base \
#     texlive-latex-recommended texlive-fonts-recommended lmodern latexmk" .
#
# lmodern is not optional at any tier: pandoc's default LaTeX template loads
# it UNGUARDED, so every Markdown project fails without it, and it is only a
# Recommends of texlive-latex-recommended (this install uses
# --no-install-recommends).
ARG TEXLIVE_PACKAGES="texlive-latex-base texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended texlive-plain-generic texlive-science texlive-bibtex-extra lmodern latexmk biber"

RUN apt-get update -q \
 && apt-get install -y -q --no-install-recommends \
      $TEXLIVE_PACKAGES \
      poppler-utils \
      pandoc \
      bubblewrap \
      git \
      openssh-client \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/share/doc /usr/share/man /usr/share/locale

# typst, from the stage above. /usr/local/bin because compile/sandbox.js binds
# /usr read-only into the compile namespace, so a binary there is executable
# inside the sandbox with no change to that file at all (compile/typst.js's
# extra read-only bind and TEXFLEET_TYPST_BIN cover a binary that is NOT under
# /usr; that is the escape hatch, not this).
#
# Deliberately NOT part of TEXLIVE_PACKAGES, even though it looks like another
# entry in the same list: CI overrides that argument to build a thin image, so
# a Typst root would compile in the shipped image and fail in CI. It also has
# nothing to do with TeX Live — it embeds its own four font families and needs
# no texmf tree, which is why a Typst-only instance wants only poppler-utils
# out of everything installed above. ~53 MiB (amd64) on top of whichever tier
# was built, unconditionally.
COPY --from=typst /usr/local/bin/typst /usr/local/bin/typst

# A dedicated unprivileged account. The compile sandbox binds /etc/passwd
# read-only because latexmk's perl calls getpwuid(), so this user has to
# resolve inside the namespace too.
RUN useradd --create-home --uid 10001 --user-group texfleet \
 && mkdir -p /data \
 && chown texfleet:texfleet /data

WORKDIR /app
COPY --from=deps  /app/node_modules        ./node_modules
COPY --from=deps  /app/server/node_modules ./server/node_modules
COPY --from=web   /app/web/dist            ./web/dist
COPY package.json pnpm-workspace.yaml ./
COPY server/package.json ./server/
COPY server/src/ ./server/src/
COPY server/bin/ ./server/bin/
COPY docs/ ./docs/

# What build this image is. The source tree is copied without .git, so the
# server cannot work it out for itself in a container — this is the only way a
# running container can answer "which commit am I". Pass it at build time:
#   docker build --build-arg TEXFLEET_BUILD=$(git rev-parse --short=12 HEAD) .
# Unset, the server falls back to the package version and says so.
ARG TEXFLEET_BUILD=""

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TEXFLEET_BUILD=${TEXFLEET_BUILD} \
    TEXFLEET_DATA=/data \
    TEXFLEET_SANDBOX=1

# HOST=0.0.0.0 is required for the port publish to reach anything, and it is
# also what tells TexFleet the instance is not a laptop. TEXFLEET_SANDBOX=1
# then makes a missing sandbox a refusal rather than a downgrade — see the
# header. Do not unset it to "get compiles working"; fix the run flags.

USER texfleet
VOLUME ["/data"]
EXPOSE 3000

# /healthz deliberately does not touch the database: the question that matters
# for a single-event-loop process is whether it is still answering.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The server installs its own SIGTERM/SIGINT handler and drains in a fixed
# order (flush every open Y.Doc, drop sockets, stop accepting, let compiles
# land, close the database). Run it with an init so that PID 1 reaps the
# latexmk and git children it spawns: `docker run --init`, or `init: true` in
# compose, which docker-compose.yml sets.
STOPSIGNAL SIGTERM
CMD ["node", "server/src/index.js"]
