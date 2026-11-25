#!/bin/sh
# Double-click (macOS) or run (Linux) to start Kobo Tester Desktop. Requires Node.js 18+.
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Node.js is not installed: https://nodejs.org"; exit 1; }
exec node server.cjs
