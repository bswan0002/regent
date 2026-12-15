#!/bin/sh
# Variant B of docs/user/examples/layouts/split.sh: one jq extraction, the rex CLI.
set -eu
eval "$(jq -r '@sh "origin=\(.origin.block // "") name=\(.thread.name) focus=\(.focus) cwd=\(.cwd)", "set -- \(.command | @sh)"')"
[ -n "$origin" ] || { echo "No origin" >&2; exit 1; }
rex --autostart=false split -s "$origin" -b "$origin" --split=right --ratio 40 --label "$name" \
  --focus="$focus" -c "$cwd" --shell=none -- "$@" >/dev/null
