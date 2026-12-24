#!/bin/sh
# Hook (post-request-start): link the Thread to the first GitHub pull request URL
# in the task it is sent, so `regent tui` shows that pull request's badge on this
# Thread, even in a workspace whose branch is another's. A task with no such URL,
# and a question, leave the link as it is.
set -eu
input=$(cat)
url=$(printf '%s' "$input" | jq -r '
  .request | select(.kind != "question") | .task
  | first(match("https://[^\\s/]+/[^\\s/]+/[^\\s/]+/pull/[0-9]+").string) // empty')
[ -n "$url" ] || exit 0
regent pr link "$(printf '%s' "$input" | jq -r '.thread.id')" "$url" >/dev/null
