#!/usr/bin/env bash
# Start deco-webapp and exercise the agent API against the live mesh.
set -uo pipefail

D="$(cd "$(dirname "$0")/.." && pwd)"
cd "$D" || exit 1
mkdir -p "$D/logs"
set -a
# shellcheck disable=SC1091
. "$D/.env.local"
set +a

pkill -f 'dist-server/index.js' 2>/dev/null || true
sleep 1

LOCK_HOST=true ALLOW_DEMO=false nohup node --env-file-if-exists=.env.local dist-server/index.js > "$D/logs/server.log" 2>&1 &
echo "server pid $! on :${PORT}"
sleep 14

echo
echo "===== server log ====="
grep -E 'listening|watch' "$D/logs/server.log" | tail -5

echo
python3 "$D/tools/check-agent-api.py"
