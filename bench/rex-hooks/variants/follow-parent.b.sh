#!/bin/sh
# Variant B of docs/user/examples/hooks/follow-parent.sh: one jq extraction per payload.
set -eu
eval "$(jq -r '@sh "id=\(.thread.id) event=\(.event) parent_block=\((.parent.attach | select(.status == "running") | .block) // "") attach_block=\((select(.thread.servedRequest != null) | .attach.block) // "")"')"
case $event in
pre-start) [ -z "$parent_block" ] || regent attach "$id" --rex-block "$parent_block" ;;
post-parent-attach) [ -z "$attach_block" ] || regent attach "$id" --rex-block "$attach_block" ;;
post-parent-detach | post-request-end) regent detach "$id" || [ $? -eq 2 ] ;;
esac
