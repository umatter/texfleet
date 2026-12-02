#!/usr/bin/env bash
# Start a throwaway server with TEXFLEET_SANDBOX=0 and run the self-
# provisioning sandbox-off check against it. Mirrors e2e-regressions.sh's
# shape (fresh TEXFLEET_DATA, a port it checks is free, the data directory
# removed only once the run has passed — after killing the server and
# waiting for its drain, never out from under it), but on a DIFFERENT port
# and a DIFFERENT TEXFLEET_SANDBOX value — this is the one thing
# e2e-regressions.sh's single server cannot exercise: a Markdown compile AND
# a Typst compile refused specifically because the sandbox is off, on a
# machine where bubblewrap is otherwise present and working (proven by the
# LaTeX compile on the same server succeeding). Both formats are checked
# because both refuse here, for different reasons and through different arms
# of sandboxDecision — see the header of e2e-sandbox-off.mjs. Exit code is
# the check's.
set -u
cd "$(dirname "$0")/.."
PORT="${PORT:-3999}"
DATA="$(mktemp -d -t tf-sandboxoff-XXXXXX)"
LOG="${LOG:-$DATA/server.log}"

if ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  echo "ABORT: port $PORT is already in use — would test the wrong server"; exit 2
fi

TEXFLEET_OPEN_REGISTRATION=1 TEXFLEET_SANDBOX=0 TEXFLEET_COMPILE_QUOTA=12 \
  TEXFLEET_DATA="$DATA" PORT="$PORT" \
  node server/src/index.js > "$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null' EXIT
for _ in $(seq 1 80); do curl -sf -o /dev/null "http://localhost:$PORT/api/auth/me" 2>/dev/null; [ $? -eq 22 ] && break; sleep 0.25; done
grep -E "compile sandbox|db:" "$LOG" || true

TF_URL="http://localhost:$PORT" node e2e-sandbox-off.mjs
rc=$?
if [ $rc -ne 0 ]; then
  echo "--- server log (tail) ---"; tail -40 "$LOG"
else
  # Stop the server — and wait for its own SIGTERM flush to finish — before
  # removing the directory it has been writing to; otherwise its shutdown
  # path (Y.Doc flush, WAL checkpoint) races a directory that no longer
  # exists. The EXIT trap above would do this too, but only after this rm.
  kill $SRV 2>/dev/null; wait $SRV 2>/dev/null
  rm -rf "$DATA"   # server data dir: test projects, compiled PDFs, the log — only once the check passed
fi
exit $rc
