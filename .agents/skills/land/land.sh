#!/bin/sh
# land.sh [--no-merge] <pr>: wait for the PR's checks to pass, squash-merge it, and read back that
# it MERGED. With --no-merge it stops at green: it exits 0 and prints the head it found green.
# Safe to run again at any point. Exit codes (the land skill's SKILL.md says what each asks of you):
#   0 merged     gh reports the PR MERGED; prints the merge commit (--no-merge: every check passed)
#   1 red        a check failed; prints each failed check and its log URL
#   2 gh error   a gh read failed, or gh refused the merge, or the merge did not read back MERGED
#   3 conflict   the PR conflicts with its base
#   4 closed     the PR was closed without merging
#   64 usage     no PR number given
#   75 pending   checks still running when the wait ran out, or a gh call did not answer in time
# LAND_WAIT (seconds, default 6600) bounds the wait and LAND_GH_TIMEOUT (seconds, default 45) each
# gh call, so the script ends within LAND_WAIT + LAND_GH_TIMEOUT + 2s: by default, inside a Regent
# wait's 2-hour timeout, so it reports 75 itself rather than being killed. LAND_POLL (seconds,
# default 30) is the time between reads.
set -u

merge=yes
if [ "${1:-}" = --no-merge ]; then
  merge=
  shift
fi
pr=${1:-}
case "$pr" in
  '' | *[!0-9]*)
    echo "usage: land.sh [--no-merge] <pr-number>" >&2
    exit 64
    ;;
esac
wait=${LAND_WAIT:-6600}
poll=${LAND_POLL:-30}
gh_limit=${LAND_GH_TIMEOUT:-45}

# One line per fact: "state S", "mergeable M", "head SHA", "commit SHA", and per check
# "check <pass|fail|pending> <url or -> <name>". A check counts as passed only when it completed
# SUCCESS, SKIPPED, or NEUTRAL (or a status is SUCCESS); anything still running is pending.
fields='"state \(.state)", "mergeable \(.mergeable)", "head \(.headRefOid)", "commit \(.mergeCommit.oid // "-")",
(.statusCheckRollup[]? |
  if .__typename == "StatusContext" then
    "check \(if .state == "SUCCESS" then "pass" elif .state == "PENDING" or .state == "EXPECTED" then "pending" else "fail" end) \(.targetUrl // "-" | if . == "" then "-" else . end) \(.context)"
  else
    "check \(if .status != "COMPLETED" then "pending" elif .conclusion == "SUCCESS" or .conclusion == "SKIPPED" or .conclusion == "NEUTRAL" then "pass" else "fail" end) \(.detailsUrl // "-" | if . == "" then "-" else . end) \(.name)"
  end)'

# bounded <args>: run gh <args>, its output (stdout and stderr) in $answer; returns gh's status, or
# 124 when gh ran out of time: LAND_GH_TIMEOUT, or the script's end if that comes first. gh writes
# to a file, not a pipe, so nothing it leaves running can hold this script open. The watchdog marks
# the timeout in a file because its own exit status races the kill below; a gh that ignores TERM
# gets KILL 2s later. Every kill names a pid captured when it was spawned.
bounded() {
  answer=
  limit=$((stop - $(date +%s)))
  [ "$limit" -gt "$gh_limit" ] && limit=$gh_limit
  [ "$limit" -lt 1 ] && return 124
  rm -f "$work/fired"
  gh "$@" >"$work/out" 2>&1 &
  gh_pid=$!
  (
    nap=
    trap 'kill "$nap" 2>/dev/null; exit 0' TERM
    sleep "$limit" &
    nap=$!
    wait "$nap"
    : >"$work/fired"
    kill "$gh_pid" 2>/dev/null
    sleep 2 &
    nap=$!
    wait "$nap"
    kill -KILL "$gh_pid" 2>/dev/null
  ) >/dev/null 2>&1 &
  watchdog=$!
  wait "$gh_pid"
  status=$?
  kill "$watchdog" 2>/dev/null
  wait "$watchdog"
  answer=$(cat "$work/out")
  [ -e "$work/fired" ] && return 124
  return "$status"
}
# hung <what>: the end for a gh call that did not answer; running land again is safe.
hung() {
  printf 'pending: gh did not answer in time %s #%s; run land again\n' "$1" "$pr"
  exit 75
}

# read_pr: sets $view to the PR's facts, or to gh's reason and returns non-zero; ends the script
# with 75 when gh does not answer.
read_pr() {
  bounded pr view "$pr" --json state,mergeable,headRefOid,mergeCommit,statusCheckRollup --jq "$fields"
  status=$?
  view=$answer
  case $status in
    0) return 0 ;;
    124) hung reading ;;
  esac
  return 1
}
field() { printf '%s\n' "$view" | sed -n "s/^$1 //p" | head -n 1; }
checks() { printf '%s\n' "$view" | sed -n "s/^check $1 //p"; }
merged() {
  printf 'merged #%s %s\n' "$pr" "$(field commit)"
  exit 0
}

work=$(mktemp -d "${TMPDIR:-/tmp}/land.XXXXXX") || exit 2
trap 'rm -rf "$work"' EXIT
deadline=$(($(date +%s) + wait))
stop=$((deadline + gh_limit))
while :; do
  read_pr || {
    printf 'gh error reading #%s: %s\n' "$pr" "$view" >&2
    exit 2
  }
  case "$(field state)" in
    MERGED) merged ;;
    CLOSED)
      printf 'closed: #%s was closed without merging\n' "$pr"
      exit 4
      ;;
  esac
  if [ "$(field mergeable)" = CONFLICTING ]; then
    printf 'conflict: #%s conflicts with its base; merge the base in, resolve, push, and run land again\n' "$pr"
    exit 3
  fi
  failed=$(checks fail)
  if [ -n "$failed" ]; then
    printf 'red: #%s has failed checks (name, then log URL):\n' "$pr"
    printf '%s\n' "$failed" | while read -r url name; do printf '  %s  %s\n' "$name" "$url"; done
    exit 1
  fi
  head=$(field head)
  running=
  # Merge only once checks exist, none is pending, GitHub has worked out mergeability, and every
  # workflow run on the head commit has completed: a job that waits on others (CI's aggregate
  # `Check`) has no check until they finish, so a rollup can read all green without it.
  if [ -n "$(checks pass)" ] && [ -z "$(checks pending)" ] && [ "$(field mergeable)" = MERGEABLE ]; then
    bounded run list --commit "$head" --json status,workflowName --jq '.[] | select(.status != "completed") | .workflowName'
    case $? in
      0) running=$answer ;;
      124) hung 'listing the runs of' ;;
      *)
        printf 'gh error listing the runs of #%s: %s\n' "$pr" "$answer" >&2
        exit 2
        ;;
    esac
    if [ -z "$running" ] && [ -z "$merge" ]; then
      printf 'green #%s %s\n' "$pr" "$head"
      exit 0
    fi
    if [ -z "$running" ]; then
      # --match-head-commit: merge exactly the commit whose checks passed. Never --delete-branch:
      # wt removes the branch with the worktree when the worker is archived.
      bounded pr merge "$pr" --squash --match-head-commit "$head"
      merge_status=$?
      out=$answer
      # Whether a merge that did not answer went through, the next run reads back.
      [ "$merge_status" -eq 124 ] && hung merging
      if [ "$merge_status" -ne 0 ]; then
        read_pr || {
          printf 'gh refused the merge of #%s: %s\nand reading it back failed: %s\n' "$pr" "$out" "$view" >&2
          exit 2
        }
        # Merged by someone else meanwhile (auto-merge, say): still merged.
        [ "$(field state)" = MERGED ] && merged
        printf 'gh refused the merge of #%s: %s\n' "$pr" "$out" >&2
        exit 2
      fi
      read_pr || {
        printf 'gh merged #%s, but reading it back failed: %s\n' "$pr" "$view" >&2
        exit 2
      }
      [ "$(field state)" = MERGED ] && merged
      printf 'gh accepted the merge of #%s, but it reads %s, not MERGED: %s\n' "$pr" "$(field state)" "$out" >&2
      exit 2
    fi
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    pending=$(checks pending | sed 's/^[^ ]* //' | paste -sd, -)
    printf 'pending: #%s checks still running after %ss (%s); run land again\n' "$pr" "$wait" "${pending:-${running:-no checks reported yet}}"
    exit 75
  fi
  # Sleep no later than the deadline, so the last read comes at it.
  nap=$((deadline - $(date +%s)))
  [ "$nap" -gt "$poll" ] && nap=$poll
  [ "$nap" -gt 0 ] && sleep "$nap"
done
