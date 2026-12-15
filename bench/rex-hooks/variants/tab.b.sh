#!/bin/sh
# Variant B of docs/user/examples/layouts/tab-after-origin.sh: one jq extraction, the rex CLI.
set -eu
eval "$(jq -r '@sh "origin=\(.origin.block // "") name=\(.thread.name) focus=\(.focus) cwd=\(.cwd)", "set -- \(.command | @sh)"')"
[ -n "$origin" ] || { echo "No origin" >&2; exit 1; }
after=$(rex --autostart=false block inspect "$origin" --json | jq -r .block.window_id)
created=$(rex --autostart=false window new "$name" -s "$origin" -c "$cwd" --focus="$focus" --shell=none --json -- "$@" |
  jq -r .window_id)
rex --autostart=false window move -s "$origin" "$created" --after "$after" >/dev/null
