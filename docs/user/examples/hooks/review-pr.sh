#!/bin/sh
# Role hook (post-pr-change): start a reviewer when the Thread's branch first has
# an open pull request. A draft waits until it is marked ready. The reviewer is
# the Thread's child, so the Reply goes to the Thread.
set -eu
input=$(cat)
get() { printf '%s' "$input" | jq -r "$1"; }
ready=$(get '.pullRequest | .state == "open" and (.previousState == null or .previousState == "draft")')
[ "$ready" = true ] || exit 0
name=$(get '"\(.thread.name)-review-\(.pullRequest.repo | split("/")[1])-\(.pullRequest.number)"')
# A hook can run twice for one event: this pull request already has its reviewer.
! regent show "$(get .thread.project):$name" >/dev/null 2>&1 || exit 0
task=$(get '.pullRequest | "Review pull request \(.url). Its branch is \(.headBranch); compare it with \(.baseBranch)."')
regent create --role reviewer --parent "$(get .thread.id)" --name "$name" "$task"
