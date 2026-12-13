# shellcheck shell=bash
# Shared by dev.sh and e2e.sh: runs a local LiveKit configured like the
# deployed one. Source it, then call start_livekit.
#
# Settings, all optional:
#   LIVEKIT_PORT       signalling port (default 7880); media uses the next two
#   LIVEKIT_NODE_IP    address advertised to browsers (default: this machine's
#                      LAN address; Firefox will not use a loopback address)

LIVEKIT_PORT="${LIVEKIT_PORT:-7880}"
export LIVEKIT_API_KEY="${LIVEKIT_API_KEY:-devkey}"
export LIVEKIT_API_SECRET="${LIVEKIT_API_SECRET:-devsecretdevsecretdevsecretdevsecret}"
export LIVEKIT_URL="ws://127.0.0.1:${LIVEKIT_PORT}"
export LIVEKIT_API_URL="http://127.0.0.1:${LIVEKIT_PORT}"

lan_address() {
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") print $(i + 1)}'
}

# start_livekit DIR: writes the config into DIR, starts LiveKit in the
# background with its log in DIR/livekit.log, and sets LIVEKIT_PID for the
# caller to stop it.
start_livekit() {
  local dir="$1"
  local node_ip="${LIVEKIT_NODE_IP:-$(lan_address)}"
  if [ -z "$node_ip" ]; then
    echo "Could not find this machine's network address. Set LIVEKIT_NODE_IP." >&2
    return 1
  fi
  if ! command -v livekit-server >/dev/null 2>&1; then
    echo "livekit-server was not found on PATH." >&2
    echo "Install it from https://docs.livekit.io/home/self-hosting/local/ and try again." >&2
    return 1
  fi

  cat >"$dir/livekit.yaml" <<EOF
port: ${LIVEKIT_PORT}
rtc:
  tcp_port: $((LIVEKIT_PORT + 1))
  udp_port: $((LIVEKIT_PORT + 2))
  use_external_ip: false
  node_ip: ${node_ip}
room:
  auto_create: false
  empty_timeout: 30
  departure_timeout: 10
keys:
  ${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}
logging:
  level: warn
EOF
  livekit-server --config "$dir/livekit.yaml" >"$dir/livekit.log" 2>&1 &
  export LIVEKIT_PID=$!
  wait_for "${LIVEKIT_API_URL}" "LiveKit"
}

# wait_for URL NAME: waits up to ten seconds for URL to answer.
wait_for() {
  local _
  for _ in $(seq 1 100); do
    if curl -fs -o /dev/null "$1" 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  echo "$2 did not start at $1." >&2
  return 1
}
