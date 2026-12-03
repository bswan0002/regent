#!/bin/sh
# Hook (post-attention): nudge a stalled responder once. If its Request stalls
# again, tell the responder's Parent, then leave that Request alone.
# Once regent raises turn-silent items, this Hook will handle them the same way.
set -eu
input=$(cat)
get() { printf '%s' "$input" | jq -r "$1"; }
[ "$(get .attention.kind)" = request-stalled ] || exit 0
id=$(get .thread.id)
request=$(get .request.id)
item=$(get .attention.id)
dir=${XDG_STATE_HOME:-$HOME/.local/state}/regent-examples/nudge-stalled
mkdir -p "$dir"
# What this Hook last did for the Request, and for which item.
last=$(cat "$dir/$request" 2>/dev/null || true)
case $last in
"") step=nudge ;;
*" $item") exit 0 ;; # Already done for this item.
nudge*) step=escalate ;;
*) exit 0 ;;
esac
if [ "$step" = nudge ]; then
  regent send "$id" "Request $request has stalled: you're idle and haven't Replied. Carry on, or say what blocks you."
else
  parent=$(get '.parent.id // empty')
  [ -z "$parent" ] || regent send "$parent" "Your Child $(get .thread.name) stalled again on Request $request after a nudge. Run regent show $id to see where it stopped."
fi
printf '%s %s\n' "$step" "$item" >"$dir/$request"
