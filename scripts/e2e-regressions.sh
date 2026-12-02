#!/usr/bin/env bash
# Start a throwaway server and run the self-provisioning regression suite
# against it. Works locally and in CI; SQLite by default, Postgres when
# DATABASE_URL is set. Exit code is the suite's.
set -u
cd "$(dirname "$0")/.."
PORT="${PORT:-3998}"
DATA="$(mktemp -d -t tf-reg-XXXXXX)"
LOG="${LOG:-$DATA/server.log}"

if ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  echo "ABORT: port $PORT is already in use — would test the wrong server"; exit 2
fi

# A stand-in for git.overleaf.com: a directory of bare repos named as 24-hex
# project ids. TEXFLEET_OVERLEAF_GIT_BASE is operator-set and never
# request-supplied, so pointing it at file:// here exercises the real route
# without reaching Overleaf. TEXFLEET_ALLOW_FILE_IMPORT=1 is already set below,
# which is what lets a file:// remote past gitUrlRefusal.
OLREPOS="$DATA/overleaf"
mkdir -p "$OLREPOS"

TEXFLEET_OPEN_REGISTRATION=1 TEXFLEET_ALLOW_FILE_IMPORT=1 TEXFLEET_ASSISTANT=mock \
  TEXFLEET_COMPILE_QUOTA=12 TEXFLEET_IMPORT_QUOTA=40 TEXFLEET_AUTH_RATE=300 TEXFLEET_OVERLEAF_GIT_BASE="file://$OLREPOS" \
  TEXFLEET_SUGGEST_QUOTA=8 TEXFLEET_RESOLVE_QUOTA=12 TEXFLEET_COMPILE_BUILD_MAX_MB=32 \
  TEXFLEET_COMMENT_QUOTA=20 TEXFLEET_AGENT_COMMENT_CHARS=100000 \
  TEXFLEET_DATA="$DATA" PORT="$PORT" \
  node server/src/index.js > "$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null' EXIT
for _ in $(seq 1 80); do curl -sf -o /dev/null "http://localhost:$PORT/api/auth/me" 2>/dev/null; [ $? -eq 22 ] && break; sleep 0.25; done
grep -E "compile sandbox|db:" "$LOG" || true

# The server above was spawned with DATABASE_URL already in its environment
# (the pg CI leg's whole point). Do not let the SAME variable reach the suite
# process below: db.js imported inside e2e-regressions.mjs would then open its
# own pool on the server's own live database and INSERT/mutate it directly
# from a second process, defeating TEXFLEET_DATA's isolation on sqlite and
# giving none on pg. #BK1 still needs to know it is on the pg leg, so record
# that as TF_SERVER_PG before dropping DATABASE_URL from this shell.
TF_SERVER_PG=0
[ -n "${DATABASE_URL:-}" ] && TF_SERVER_PG=1
unset DATABASE_URL

# The suite imports server modules (db.js, store.js, ydocs.js, history.js) into
# its OWN process to test them directly. Those resolve TEXFLEET_DATA at import
# time, and with it unset they initialised against the developer's real
# server/data — reading it, and writing test projects into it. Give the suite
# its own throwaway directory: the SERVER under test has a separate one above,
# and every behavioural check goes over HTTP to that server regardless.
SUITE_DATA="$(mktemp -d)"
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null; rm -rf "$SUITE_DATA"' EXIT

# TF_SERVER_DATA is the SERVER's directory, not the suite's — #BK1 needs it to
# take a backup of a database that is genuinely being written to, which is the
# whole claim texfleet-backup.mjs makes. Everything else must keep using
# TEXFLEET_DATA above, for the reason in the paragraph above it.
# The two track-changes budgets are lowered on the server above and told to the
# suite here, exactly like TF_COMPILE_QUOTA: at their real defaults (240 and
# 120) exhausting them would take hundreds of requests, and #TC7's own earlier
# checks spend a few of the resolve budget before its loop starts — hence 12
# rather than 8 for that one. The agent comment total is lowered for the same
# reason: at 2,000,000 characters #OSM5 would need 100 comments from one token,
# five times the lowered comment budget; at 100,000 it needs five.
TF_URL="http://localhost:$PORT" TEXFLEET_DATA="$SUITE_DATA" TF_SERVER_DATA="$DATA" TF_SERVER_LOG="$LOG" TF_SERVER_PG="$TF_SERVER_PG" TF_COMPILE_QUOTA=12 TF_IMPORT_QUOTA=40 TF_SUGGEST_QUOTA=8 TF_RESOLVE_QUOTA=12 TF_BUILD_MAX_MB=32 TF_COMMENT_QUOTA=20 TF_AGENT_COMMENT_CHARS=100000 TF_OVERLEAF_REPOS="$OLREPOS" node e2e-regressions.mjs
rc=$?
if [ $rc -ne 0 ]; then
  echo "--- server log (tail) ---"; tail -40 "$LOG"
else
  # Stop the server — and wait for its own SIGTERM flush to finish — before
  # removing the directory it has been writing to; otherwise its shutdown
  # path (Y.Doc flush, WAL checkpoint) races a directory that no longer
  # exists. The EXIT trap below would do this too, but only after this rm.
  kill $SRV 2>/dev/null; wait $SRV 2>/dev/null
  rm -rf "$DATA"   # server data dir: test projects, compiled PDFs, the log — only once the suite passed
fi
exit $rc
