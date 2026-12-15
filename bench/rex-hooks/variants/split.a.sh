#!/bin/sh
# Variant A of docs/user/examples/layouts/split.sh: one jq call per field, the rex CLI.
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
origin=$(get '.origin.block // empty')
[ -n "$origin" ] || { echo "No origin" >&2; exit 1; }
name=$(get .thread.name)
focus=$(get .focus)
cwd=$(get .cwd)
eval "set -- $(get '.command | @sh')"
rex --autostart=false split -s "$origin" -b "$origin" --split=right --ratio 40 --label "$name" \
  --focus="$focus" -c "$cwd" --shell=none -- "$@" >/dev/null
