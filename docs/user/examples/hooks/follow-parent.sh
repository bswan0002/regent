#!/bin/sh
# Role hooks: a child follows its parent. It opens beside the parent while the
# parent is attached, and closes when the parent closes or its Request ends.
set -eu
input=$(cat)
get() { printf '%s' "$input" | jq -r "$1"; }
id=$(get .thread.id)
case $(get .event) in
pre-start)
  block=$(get '.parent.attach | select(.status == "running") | .block // empty')
  [ -z "$block" ] || regent attach "$id" --rex-block "$block"
  ;;
post-parent-attach)
  # Only while it still works on its Request.
  block=$(get 'select(.thread.servedRequest != null) | .attach.block // empty')
  [ -z "$block" ] || regent attach "$id" --rex-block "$block"
  ;;
post-parent-detach | post-request-end)
  # Exit 2: you opened or typed in its TUI, so regent left it open.
  regent detach "$id" || [ $? -eq 2 ]
  ;;
esac
