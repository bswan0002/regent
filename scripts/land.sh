#!/bin/sh
# Waits for a pull request's checks and squash-merges the commit they passed on. Safe to run again.
#   scripts/land.sh PR     exits 0 only when GitHub says it is merged
set -u
pr=${1:?usage: scripts/land.sh PR}
view() { gh pr view "$pr" --json "$1" -q ".$1"; }
[ "$(view state)" = OPEN ] || { echo "#$pr is $(view state)"; [ "$(view state)" = MERGED ]; exit; }
head=$(view headRefOid) || exit 1
# The checks take a moment to appear after a push.
tries=0
until gh pr checks "$pr" --required > /dev/null 2>&1 || [ $? -eq 8 ]; do
  gh pr checks "$pr" --required 2>&1 | grep -q 'no .*checks reported' || break
  tries=$((tries + 1)); [ $tries -lt 30 ] || { echo "no checks on #$pr"; exit 1; }
  sleep 10
done
gh pr checks "$pr" --required --watch --fail-fast || { echo "#$pr is red: gh run view --log-failed"; exit 1; }
# Not --delete-branch: the branch belongs to a worktree that someone may still be in.
gh pr merge "$pr" --squash --match-head-commit "$head" || exit 1
[ "$(view state)" = MERGED ] && echo "merged $(gh pr view "$pr" --json mergeCommit -q .mergeCommit.oid)"
