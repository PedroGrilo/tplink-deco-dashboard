#!/usr/bin/env python3
"""Wire up the agent 404 guard, the MCP build/run scripts and .gitignore entries."""
from pathlib import Path
import sys

AGENT = Path("server/agent-api.ts")
PKG = Path("package.json")
GIT = Path(".gitignore")

OLD_TAIL = '''  app.get("/", (c) =>
    c.json({ api: "deco-agent", spec: "/api/v1/openapi.json", health: "/api/v1/health" }),
  )

  return app'''

NEW_TAIL = '''  app.get("/", (c) =>
    c.json({ api: "deco-agent", spec: "/api/v1/openapi.json", health: "/api/v1/health" }),
  )

  // Answer unknown paths here rather than falling through to the dashboard's
  // session middleware, which would reply 401 and confuse API clients.
  app.all("*", (c) => c.json({ error: "Unknown endpoint", key: "not_found" }, 404))

  return app'''

OLD_BUILD = '"build": "tsc -b && vite build && npm run build:server",'
NEW_BUILD = '"build": "tsc -b && vite build && npm run build:server && npm run build:mcp",'

OLD_SERVER = '"build:server": "esbuild server/index.ts --bundle --platform=node --format=esm --target=node20 --packages=external --outfile=dist-server/index.js",'
NEW_SERVER = OLD_SERVER + '''
    "build:mcp": "esbuild server/mcp.ts --bundle --platform=node --format=esm --target=node20 --packages=external --outfile=dist-mcp/index.js",
    "mcp": "node --env-file-if-exists=.env.local dist-mcp/index.js",
    "agent:check": "bash tools/test-agent-api.sh",'''

GIT_ADD = """
# local secrets / generated output
.env.local
logs/
dist-mcp/
"""

problems: list[str] = []
text = AGENT.read_text(encoding="utf-8")
if OLD_TAIL not in text:
    problems.append("agent-api: tail anchor not found")
else:
    AGENT.write_text(text.replace(OLD_TAIL, NEW_TAIL, 1), encoding="utf-8")
    print("  applied  agent-api: 404 guard")

pkg = PKG.read_text(encoding="utf-8")
if OLD_BUILD in pkg:
    pkg = pkg.replace(OLD_BUILD, NEW_BUILD, 1)
    print("  applied  package.json: build includes mcp")
else:
    problems.append("package.json: build anchor not found")
if OLD_SERVER in pkg:
    pkg = pkg.replace(OLD_SERVER, NEW_SERVER, 1)
    print("  applied  package.json: mcp scripts")
else:
    problems.append("package.json: build:server anchor not found")
PKG.write_text(pkg, encoding="utf-8")

git = GIT.read_text(encoding="utf-8")
if ".env.local" not in git:
    GIT.write_text(git.rstrip() + "\n" + GIT_ADD, encoding="utf-8")
    print("  applied  .gitignore")
else:
    print("  skip     .gitignore already has .env.local")

print()
if problems:
    print("PROBLEMS:")
    for p in problems:
        print("  -", p)
    sys.exit(1)
print("all good")
