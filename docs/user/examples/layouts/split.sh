#!/bin/sh
# A layout: open the Thread's TUI in a split to the right of the origin.
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
origin=$(printf '%s' "$request" | jq -er '.origin.block') || {
  echo "No origin: run regent attach in a Rex tab, or pass --rex-block." >&2
  exit 1
}
eval "set -- $(get '.command | @sh')"
rex split -s "$origin" -b "$origin" --split=right --ratio 40 --label "$(get .thread.name)" \
  -c "$(get .cwd)" --focus="$(get .focus)" -- "$@" >/dev/null
