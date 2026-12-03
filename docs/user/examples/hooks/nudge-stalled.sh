#!/bin/sh
# Hook (post-attention): nudge a stalled responder once. If its Request stalls
# again, tell the responder's Parent, then leave that Request alone. A silent
# turn serving a Request counts as a stall of that Request.
set -eu
input=$(cat)
get() { printf '%s' "$input" | jq -r "$1"; }
case $(get .attention.kind) in
request-stalled) why="you're idle and haven't Replied" ;;
turn-silent) why="your turn has gone quiet" ;;
*) exit 0 ;;
esac
request=$(get '.request.id // empty')
[ -n "$request" ] || exit 0
id=$(get .thread.id)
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
  regent send "$id" "Request $request has stalled: $why. Carry on, or say what blocks you."
else
  parent=$(get '.parent.id // empty')
  [ -z "$parent" ] || regent send "$parent" "Your Child $(get .thread.name) stalled again on Request $request after a nudge. Run regent show $id to see where it stopped."
fi
printf '%s %s\n' "$step" "$item" >"$dir/$request"
