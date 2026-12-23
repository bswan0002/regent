#!/bin/sh
# Make a self-contained build in a NEW staging directory. No symlinks into
# the checkout or the developer's node_modules. The launch chooses Claude
# Code from PATH, so its optional platform binaries do not belong here.
set -eu
out=${1:?usage: scripts/package.sh ABSOLUTE_OUTPUT_DIRECTORY}
case $out in /*) ;; *) echo "expected an absolute output directory" >&2; exit 2;; esac
mkdir -m 700 "$out"
cd "$(dirname "$0")/.."
scripts/dependencies.sh
scripts/build.sh
cp build/regent build/regent.version package.json package-lock.json "$out/"
cp -R adapters .claude-plugin "$out/"
mkdir -p "$out/plugins/regent/.claude-plugin"
cp plugins/regent/.mcp.json "$out/plugins/regent/"
cp plugins/regent/.claude-plugin/plugin.json "$out/plugins/regent/.claude-plugin/"
cp -R plugins/regent/hooks "$out/plugins/regent/"
cd "$out"
npm ci --ignore-scripts --legacy-peer-deps --omit=dev --omit=optional --no-audit --no-fund
node --input-type=module -e 'import {query} from "@anthropic-ai/claude-agent-sdk"; if(typeof query !== "function") process.exit(1)'
./regent --version
