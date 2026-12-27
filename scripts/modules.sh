#!/bin/sh
# Puts the Claude Agent SDK and the typechecker of package-lock.json in node_modules, once for each lock.
# npm keeps the downloads for every worktree. Claude Code comes from PATH, so the SDK's copy stays out.
set -eu
cd "$(dirname "$0")/.."
stamp=node_modules/.regent-lock
if cmp -s package-lock.json "$stamp"; then exit; fi
npm ci --ignore-scripts --legacy-peer-deps --omit=optional --no-audit --no-fund --loglevel=error
cp package-lock.json "$stamp"
