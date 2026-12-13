#!/usr/bin/env bash
# Runs the browser tests against a fresh LiveKit and PlainCall on this
# machine, then stops both. Arguments go to Playwright, for example:
#
#   scripts/e2e.sh --project=chromium tests/chat.spec.ts
#
# Ports are set by LIVEKIT_PORT (default 7880, plus the next two for media)
# and PLAINCALL_PORT (default 8080). Set SKIP_BUILD=1 to use bin/plaincall
# as it is.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/local-livekit.sh
source scripts/local-livekit.sh

PLAINCALL_PORT="${PLAINCALL_PORT:-8080}"
export PLAINCALL_ADDR="127.0.0.1:${PLAINCALL_PORT}"
export PLAINCALL_URL="http://${PLAINCALL_ADDR}"
PLAINCALL_KEY="e2e$(openssl rand -hex 16)"
export PLAINCALL_KEY
export PLAINCALL_KEYS="test:${PLAINCALL_KEY}"

if [ -z "${SKIP_BUILD:-}" ]; then make build; fi

work="$(mktemp -d)"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT INT TERM

require_free_port "$PLAINCALL_PORT"
start_livekit "$work"
pids+=("$LIVEKIT_PID")

./bin/plaincall >"$work/plaincall.log" 2>&1 &
pids+=($!)
wait_for "${PLAINCALL_URL}/healthz" "PlainCall"

if ! (cd e2e && npx playwright test "$@"); then
  echo "--- PlainCall log (last 40 lines) ---"
  tail -n 40 "$work/plaincall.log"
  false
fi
