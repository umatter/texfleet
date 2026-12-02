#!/usr/bin/env bash
# The full end-to-end matrix: thirteen browser/MCP suites, in the order they
# depend on each other, against ONE fresh server on :3000 with the mock
# assistant. Needs a built web bundle and Playwright's Chromium.
#
#   PW_CHROMIUM=/path/to/chrome scripts/e2e-matrix.sh
#
# Without PW_CHROMIUM it asks playwright for its installed Chromium.
#
# Toolchains are NOT checked here, deliberately: the suites that need one say
# so themselves and exit 2 naming it (pandoc for e2e-mdview, `typst` — on PATH
# or at TEXFLEET_TYPST_BIN — for e2e-typst). What this script aborts on is
# narrower and different in kind: the conditions under which it would test the
# WRONG server, or no UI at all.
set -u
cd "$(dirname "$0")/.."
# The suites default to :3000; TF_URL below points them wherever PORT says, so
# the matrix can run beside a dev server that already owns 3000.
PORT="${PORT:-3000}"
# OUT holds the suite .out files and server.log — for most of these suites
# (CLAUDE.md: they print observations and exit 0) that IS the result of a
# passing run, so it must survive regardless of what happens to the server's
# own data below. Kept separate from SRV_DATA for exactly that reason: the two
# used to be the same directory, and cleaning up a passing run's server data
# deleted the only artifact a green matrix produces.
OUT="${OUT:-$(mktemp -d -t tf-matrix-out-XXXXXX)}"
mkdir -p "$OUT"
# The server's own project/db data — safe to delete once every suite passed.
SRV_DATA="$(mktemp -d -t tf-matrix-data-XXXXXX)"

if ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  echo "ABORT: port $PORT is already in use — the matrix would test the wrong server"
  echo "       (set PORT=<free port> to run the matrix beside whatever owns it)"; exit 2
fi
if [ -z "${PW_CHROMIUM:-}" ]; then
  PW_CHROMIUM="$(node -e "console.log(require('playwright').chromium.executablePath())" 2>/dev/null || true)"
fi
export PW_CHROMIUM
[ -x "$PW_CHROMIUM" ] || { echo "ABORT: no Chromium at '$PW_CHROMIUM' — run: pnpm exec playwright install chromium"; exit 2; }
[ -f web/dist/index.html ] || { echo "ABORT: web/dist missing — run: pnpm --filter @texfleet/web build"; exit 2; }

TEXFLEET_ASSISTANT=mock TEXFLEET_OPEN_REGISTRATION=1 TEXFLEET_ALLOW_FILE_IMPORT=1 \
  TEXFLEET_COMPILE_QUOTA=600 TEXFLEET_DATA="$SRV_DATA" PORT="$PORT" \
  node server/src/index.js > "$OUT/server.log" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null' EXIT
for _ in $(seq 1 80); do curl -sf -o /dev/null "http://localhost:$PORT/api/auth/me" 2>/dev/null; [ $? -eq 22 ] && break; sleep 0.25; done

# Order matters: v03 registers the users; hunk-comments takes the FIRST
# project and needs its root to be main.tex, so it runs before v08 imports
# newer ones; gitbridge needs v08's "Cloned Article". e2e-mdview is
# self-provisioning (its own user, its own two projects) and genuinely
# asserts rather than just printing observations, so it is order-independent
# and placed last — nothing above it depends on it, and it does not disturb
# anything above it. e2e-account is the same shape: its own user, and it
# CHANGES that user's password, which is precisely why it must own the
# account it touches rather than borrow e2e-v03's. e2e-typst is the third of
# that kind and sits beside e2e-mdview, the other format suite. It is
# order-independent for the same reasons — but it must stay BELOW
# e2e-hunk-comments either way, because it creates a project whose root is
# main.typ, and hunk-comments assumes the newest project's root is main.tex.
# e2e-undo is the fifth self-provisioning suite: its own two users, its own
# project, and two browser contexts on one document — the only asserting
# coverage of collaborative undo, which cannot live in e2e-regressions.mjs
# because that suite is browser-free by construction.
# e2e-suggest is the sixth: its own two users (a suggester and a reviewer,
# which is what a change-set needs), its own two projects, and the only
# coverage of inline tracked changes — decorations over the live text, which
# exist nowhere but a browser.
# e2e-projects goes LAST for a
# stronger reason than courtesy: it DELETES projects, and it must only ever
# reach its own. Its user is registered by itself and is a member of nothing
# else, so the PROJECTS panel it drives cannot list, let alone delete, a
# project any suite above it created.
rc=0
for s in e2e-v03 e2e-proposals e2e-comments e2e-hunk-comments e2e-v08 e2e-gitbridge e2e-assistant e2e-mdview e2e-typst e2e-account e2e-undo e2e-suggest e2e-projects; do
  echo "=== $s ==="
  TF_URL="http://localhost:$PORT" node "$s.mjs" > "$OUT/$s.out" 2>&1
  code=$?
  grep -E 'DONE|FAIL|Error|error' "$OUT/$s.out" | tail -5
  echo "[exit $code] $s"
  if [ $code -ne 0 ]; then rc=1; echo "--- $s output (tail) ---"; tail -30 "$OUT/$s.out"; fi
done
echo "=== matrix rc=$rc ==="
if [ $rc -eq 0 ]; then
  # Stop the server — and wait for its own SIGTERM flush to finish — before
  # removing the directory it has been writing to; otherwise its shutdown
  # path (Y.Doc flush, WAL checkpoint) races a directory that no longer
  # exists. The EXIT trap below would do this too, but only after this rm.
  kill $SRV 2>/dev/null; wait $SRV 2>/dev/null
  rm -rf "$SRV_DATA"   # server data dir; OUT (the suites' own output) is untouched
fi
exit $rc
