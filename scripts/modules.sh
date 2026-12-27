#!/bin/sh
# Puts the Claude Agent SDK of package-lock.json in node_modules, once for each lock. npm keeps the
# downloads for every worktree. Claude Code comes from PATH, so the SDK's copy stays out.
#   scripts/modules.sh          what a build needs to run
#   scripts/modules.sh --dev    the typechecker too
set -eu
case ${1:-} in "") omit=--omit=dev tool=. ;; --dev) omit= tool=node_modules/.bin/tsc ;; *) echo "usage: scripts/modules.sh [--dev]" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
stamp=node_modules/.regent-lock
if [ -d node_modules/@anthropic-ai/claude-agent-sdk ] && [ -e "$tool" ] &&
  cat package.json package-lock.json | cmp -s - "$stamp"; then exit; fi
npm ci --ignore-scripts --legacy-peer-deps --omit=optional $omit --no-audit --no-fund --loglevel=error
cat package.json package-lock.json > "$stamp"
