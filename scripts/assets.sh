#!/bin/sh
# Puts what regent needs beside its program into DIR: adapters, the Claude plugin and the Agent SDK.
# Claude Code comes from PATH, so the SDK's optional platform binaries do not belong here.
set -eu
out=$(cd "${1:?usage: scripts/assets.sh DIR}" && pwd)
cd "$(dirname "$0")/.."
cp -R adapters .claude-plugin "$out/"
mkdir -p "$out/plugins/regent/.claude-plugin"
cp plugins/regent/.mcp.json "$out/plugins/regent/"
cp plugins/regent/.claude-plugin/plugin.json "$out/plugins/regent/.claude-plugin/"
cp -R plugins/regent/hooks "$out/plugins/regent/"
cp package.json package-lock.json "$out/"
cd "$out"
npm ci --ignore-scripts --legacy-peer-deps --omit=dev --omit=optional --no-audit --no-fund
node --input-type=module -e 'import {query} from "@anthropic-ai/claude-agent-sdk"; if(typeof query !== "function") process.exit(1)'
