#!/bin/sh
# Puts the Claude Agent SDK of package-lock.json in node_modules, once for each lock. npm keeps the
# downloads for every worktree. Claude Code comes from PATH, so the SDK's copy stays out.
#   scripts/modules.sh          what a build needs to run
#   scripts/modules.sh --dev    the typechecker too
set -eu
needs=node_modules/@anthropic-ai/claude-agent-sdk
case ${1:-} in
  "") omit=--omit=dev ;;
  --dev) omit='' needs="$needs node_modules/typescript node_modules/@types/node" ;;
  *) echo "usage: scripts/modules.sh [--dev]" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
stamp=node_modules/.regent-lock
if ls -d $needs > /dev/null 2>&1 && cat package.json package-lock.json | cmp -s - "$stamp"; then exit; fi
npm ci --ignore-scripts --legacy-peer-deps --omit=optional $omit --no-audit --no-fund --loglevel=error
cat package.json package-lock.json > "$stamp"
