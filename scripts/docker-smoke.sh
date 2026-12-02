#!/usr/bin/env bash
# Build the image and prove the PACKAGED thing works — not just that the
# Dockerfile parses.
#
# Two containers, in order:
#
#   1. WITHOUT the three --security-opt relaxations. bubblewrap cannot create
#      a namespace, and because the image sets TEXFLEET_SANDBOX=1 the compile
#      must be REFUSED. This is the negative control, and it is the half that
#      catches a regression nobody would otherwise notice: an image that
#      quietly compiles unsandboxed passes every positive check there is.
#   2. WITH them. LaTeX compiles, Markdown and Typst compile (which they only
#      can when bubblewrap genuinely works, neither having a degradation path),
#      and a page of each rasterizes.
#
# Ahead of both, a pre-flight check that the image's typst runs. It is the one
# toolchain that is copied in from a build stage rather than named in an apt
# line, so it is the one that can go missing while the Dockerfile still looks
# entirely correct. It only answers "the binary is there and executes"; whether
# the sandbox can reach and run it is the Typst leg of e2e-docker.mjs, and the
# two questions have different answers whenever a binary lands outside the host
# paths compile/sandbox.js binds.
#
# Both register the first account through `docker exec`, which is the only way
# in — a request through the published port arrives from the Docker bridge,
# never 127.0.0.1, so the first-account gate refuses it. That path is itself
# part of what is being tested.
#
#   scripts/docker-smoke.sh              build and run everything
#   SKIP_BUILD=1 scripts/docker-smoke.sh use the existing image
#   PORT=3997 IMAGE=texfleet:smoke       overrides
set -u
cd "$(dirname "$0")/.."

PORT="${PORT:-3997}"
IMAGE="${IMAGE:-texfleet:smoke}"
NAME="tf-smoke-$$"
EMAIL="smoke-$$@example.com"
PASSWORD="texfleet-smoke-pw-1"

if ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  echo "ABORT: port $PORT is already in use — would test the wrong server"; exit 2
fi
command -v docker >/dev/null || { echo "ABORT: docker not found"; exit 2; }

cleanup() { docker rm -fv "$NAME" >/dev/null 2>&1 || true; }  # -v: Dockerfile declares VOLUME ["/data"]; without it every run leaks an anonymous volume
trap cleanup EXIT

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  echo "### building $IMAGE (TeX Live; several minutes on a cold cache)"
  docker build -t "$IMAGE" . || { echo "ABORT: build failed"; exit 1; }
fi
echo "### image size: $(docker images "$IMAGE" --format '{{.Size}}')"

# The one typst claim that is about PACKAGING rather than about compiling: the
# pinned binary is in the image and it runs. It is worth a line of its own
# because typst is the only toolchain here that is not an apt package — it is
# copied in from a build stage, per-architecture — and the two ways that goes
# wrong both look like something else downstream. A COPY that landed the wrong
# architecture, or a stage that silently produced nothing, surfaces as "typst
# not found" from a compile, which reads like a server bug. The version match
# is against scripts/install-typst.sh, which is the only place a version is
# written; it fails when the image is a stale one reused with SKIP_BUILD=1.
want_typst="$(sed -n 's/^TYPST_VERSION=//p' scripts/install-typst.sh)"
got_typst="$(docker run --rm "$IMAGE" typst --version 2>&1)" || {
  echo "ABORT: typst does not run in $IMAGE: $got_typst"; exit 1; }
case "$got_typst" in
  "typst $want_typst"*) echo "### typst in image: $got_typst" ;;
  *) echo "ABORT: image reports '$got_typst'; scripts/install-typst.sh pins $want_typst"; exit 1 ;;
esac

# Boot a container, wait for the health endpoint, register the first account.
# $1 = human label, remaining args = extra `docker run` flags.
start_container() {
  local label="$1"; shift
  cleanup
  echo
  echo "======================================================================"
  echo "### $label"
  echo "======================================================================"
  docker run -d --name "$NAME" --init -p "127.0.0.1:$PORT:3000" "$@" "$IMAGE" >/dev/null \
    || { echo "ABORT: docker run failed"; return 1; }

  local i
  for i in $(seq 1 120); do
    if curl -sf -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then break; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != "true" ]; then
      echo "ABORT: container exited during startup"; docker logs "$NAME" 2>&1 | tail -30; return 1
    fi
    sleep 0.5
  done

  docker logs "$NAME" 2>&1 | grep -E "compile sandbox|texfleet server|db:|\[warn\]" || true

  # The loopback registration path, exercised for real.
  printf '%s\n' "$PASSWORD" | docker exec -i -e PORT=3000 "$NAME" \
    node server/bin/texfleet-register.mjs "$EMAIL" "Smoke Test" \
    || { echo "ABORT: could not create the first account inside the container"; return 1; }
}

rc=0

# ---------------------------------------------------- 1. negative control
if start_container "negative control: no security options, compiles must be REFUSED" \
     -e TEXFLEET_OPEN_REGISTRATION=0; then
  TF_URL="http://127.0.0.1:$PORT" TF_EMAIL="$EMAIL" TF_PASSWORD="$PASSWORD" \
    TF_EXPECT_SANDBOX=0 node e2e-docker.mjs || rc=1
else
  rc=1
fi

# ---------------------------------------------------- 2. the real thing
if start_container "sandboxed: the three security options docker-compose.yml sets" \
     --security-opt seccomp=unconfined \
     --security-opt apparmor=unconfined \
     --security-opt systempaths=unconfined; then
  TF_URL="http://127.0.0.1:$PORT" TF_EMAIL="$EMAIL" TF_PASSWORD="$PASSWORD" \
    TF_EXPECT_SANDBOX=1 node e2e-docker.mjs || rc=1
else
  rc=1
fi

if [ $rc -ne 0 ]; then
  echo
  echo "--- container log (tail) ---"
  docker logs "$NAME" 2>&1 | tail -40
fi
echo
echo "DOCKER SMOKE: $([ $rc -eq 0 ] && echo PASS || echo FAIL)"
exit $rc
