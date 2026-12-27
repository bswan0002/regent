#!/bin/sh
# Waits for a pull request's Check and squash-merges the commit it passed on. Safe to run again.
#   scripts/land.sh PR [COMMIT]            exits 0 only when GitHub says it is merged
#   scripts/land.sh --check PR [COMMIT]    stops when Check has passed, and merges nothing
# With COMMIT, a full hash, it refuses any other head: name the one you tested.
# It asks for Check by name, as not every branch has protection that requires it.
set -u
only=; [ "${1:-}" != --check ] || { only=1; shift; }
pr=${1:?usage: scripts/land.sh [--check] PR [COMMIT]}
view() { gh pr view "$pr" --json "$1" -q ".$1"; }
merged() { [ "$(view state)" = MERGED ] && echo "merged $(gh pr view "$pr" --json mergeCommit -q .mergeCommit.oid)"; }
case $(view state) in OPEN) ;; MERGED) merged; exit ;; *) echo "#$pr is not open"; exit 1 ;; esac
head=$(view headRefOid) && [ -n "$head" ] || exit 1
[ "$head" = "${2:-$head}" ] || { echo "#$pr is at $head, not $2"; exit 1; }

# GitHub lists Check only when the jobs it waits for have ended, so "nothing is pending" is not enough.
quiet=0
while :; do
  case $(gh pr checks "$pr" --json name,bucket,event,workflow -q '
    if any(.[]; .bucket == "fail" or .bucket == "cancel") then "red"
    elif any(.[]; .bucket == "pending") then "pending"
    elif any(.[]; .name == "Check" and .workflow == "CI" and .event == "pull_request" and .bucket == "pass") then "green"
    else "" end' 2> /dev/null) in
    green) break ;;
    red) echo "#$pr is red: gh run view --log-failed"; exit 1 ;;
    pending) quiet=0 ;;
    *) quiet=$((quiet + 1)); [ $quiet -lt 30 ] || { echo "no Check on #$pr. Does it conflict with its base?"; exit 1; } ;;
  esac
  sleep 10
done
now=$(view headRefOid)
[ "$now" = "$head" ] || { echo "#$pr moved from $head to $now while its checks ran: run this again"; exit 1; }
[ -z "$only" ] || { echo "Check passed on $head"; exit; }
# Not --delete-branch: the branch belongs to a worktree that someone may still be in.
gh pr merge "$pr" --squash --match-head-commit "$head" || exit 1
merged
