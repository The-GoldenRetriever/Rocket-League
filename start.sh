#!/usr/bin/env bash
# Starts the Booster Ball server. Uses the portable Node in ~/.local/node if node isn't on PATH.
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || export PATH="$HOME/.local/node/bin:$PATH"
[ -d node_modules ] || npm install
exec node server/server.js
