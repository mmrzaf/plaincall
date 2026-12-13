#!/usr/bin/env bash
# Runs everything needed for local development: LiveKit configured like the
# deployed one, the Go server, and the Vite dev server with hot reload.
#
# Needs livekit-server on PATH (https://docs.livekit.io/home/self-hosting/local/),
# Go, and Node. Open http://localhost:5173 and join with the key printed below.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/local-livekit.sh
source scripts/local-livekit.sh

export PLAINCALL_ADDR="127.0.0.1:8080"
export PLAINCALL_KEYS="dev:devdevdevdevdevdev"

work="$(mktemp -d)"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT INT TERM

start_livekit "$work"
pids+=("$LIVEKIT_PID")

go run ./cmd/plaincall &
pids+=($!)

echo
echo "Host key for local testing: devdevdevdevdevdev"
echo "Open http://localhost:5173"
echo

(cd web && npm run dev)
