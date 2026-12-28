#!/usr/bin/env bash
# Runs the same black-box session against the Node server and the Rust server, then compares.
# Usage (from the repo root): bash rust/golden/run-e2e.sh [debug|release] [e2e|e2e-features]
set -u
PROFILE="${1:-debug}"
SESSION="${2:-e2e}"
ROOT="$(pwd)"
WORK="$(mktemp -d)"
BIN="$ROOT/rust/target/$PROFILE/cricstudio"
# separate ports, so both sessions can run at once
[ "$SESSION" = e2e ] && P=1880 R=1935 || { P=1881 R=1936; }
common=(STREAM_KEY_SECRET=e2e-secret DEMO_BALL_MS=3600000 LOG_LEVEL=error HOST=127.0.0.1)

wait_up() { for _ in $(seq 1 150); do curl -fs "http://127.0.0.1:$1/api/health" >/dev/null 2>&1 && return 0; sleep 0.2; done; echo "server on :$1 did not start"; return 1; }
kill_port() { powershell.exe -NoProfile -Command "Get-NetTCPConnection -LocalPort $1 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force -ErrorAction SilentlyContinue }" >/dev/null 2>&1; }
session() { # name port rtmp-port command...
  local name=$1 port=$2 rtmp=$3; shift 3
  env "${common[@]}" PORT="$port" DATA_DIR="$WORK/$name" "$@" >"$WORK/$name.log" 2>&1 &
  if wait_up "$port"; then node "rust/golden/$SESSION.mjs" "http://127.0.0.1:$port" "$WORK/$name.json" "$rtmp" 2>&1 | sed "s/^/$name: /"; else tail -20 "$WORK/$name.log"; fi
  kill_port "$port"
}

session node "${P}1" "${R}1" npx tsx apps/server/src/index.ts &
one=$!
session rust "${P}2" "${R}2" "$BIN" &
two=$!
wait $one $two

node rust/golden/compare.mjs "$WORK/node.json" "$WORK/rust.json"
status=$?
echo "transcripts and logs: $WORK"
exit $status
