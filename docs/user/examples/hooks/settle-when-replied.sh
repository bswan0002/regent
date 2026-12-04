#!/bin/sh
# Role hook (post-request-end): settle the Thread once it has replied. A failed
# or cancelled Request leaves it live, so you see it. Exit 2: it still has work,
# so regent left it live. A follow-up Message wakes it and puts it back in play.
set -eu
input=$(cat)
state=$(printf '%s' "$input" | jq -r .request.state)
[ "$state" = replied ] || exit 0
id=$(printf '%s' "$input" | jq -r .thread.id)
regent settle --if-idle "$id" || [ $? -eq 2 ]
