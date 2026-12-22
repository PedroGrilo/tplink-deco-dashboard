#!/usr/bin/env bash
# Start deco-webapp, then drive the MCP server over stdio.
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
echo "dashboard pid $! on :${PORT}; waiting for the pinned login..."
sleep 15
grep -E 'listening|watch' "$D/logs/server.log" | tail -3

echo
echo "===== MCP stdio session ====="
{
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":" Okt"}}}'
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  printf '%s\n' '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"deco_qos","arguments":{}}}'
  printf '%s\n' '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"deco_nodes","arguments":{}}}'
  printf '%s\n' '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"deco_nope","arguments":{}}}'
  sleep 110
} | node --env-file-if-exists=.env.local dist-mcp/index.js > "$D/logs/mcp-out.jsonl" 2> "$D/logs/mcp-err.txt"

echo "--- stderr ---"
cat "$D/logs/mcp-err.txt"
echo
echo "--- responses ---"
python3 - "$D/logs/mcp-out.jsonl" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    line = line.strip()
    if not line:
        continue
    m = json.loads(line)
    i = m.get("id")
    if m.get("error"):
        print(f"[{i}] ERROR {m['error']}")
        continue
    r = m.get("result", {})
    if i == 2:
        tools = r.get("tools", [])
        print(f"[2] tools/list -> {len(tools)} tools: {', '.join(t['name'] for t in tools[:6])} ...")
    elif "content" in r:
        txt = r["content"][0]["text"]
        print(f"[{i}] tools/call -> isError={r.get('isError')}  {txt[:220].replace(chr(10), ' ')}")
    else:
        print(f"[{i}] {json.dumps(r)[:200]}")
PY
