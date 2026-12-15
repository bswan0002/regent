#!/bin/sh
# Variant A of docs/user/examples/layouts/tab-after-origin.sh: one jq call per field, the rex CLI.
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
origin=$(get '.origin.block // empty')
[ -n "$origin" ] || { echo "No origin" >&2; exit 1; }
name=$(get .thread.name)
focus=$(get .focus)
cwd=$(get .cwd)
eval "set -- $(get '.command | @sh')"
after=$(rex --autostart=false block inspect "$origin" --json | jq -r .block.window_id)
created=$(rex --autostart=false window new "$name" -s "$origin" -c "$cwd" --focus="$focus" --shell=none --json -- "$@" |
  jq -r .window_id)
rex --autostart=false window move -s "$origin" "$created" --after "$after" >/dev/null
