#!/bin/sh
# Waits for CI on a pull request's head and squash-merges that commit. Safe to run again.
#   scripts/land.sh PR [COMMIT]            exits 0 only when GitHub says it is merged
#   scripts/land.sh --check PR [COMMIT]    stops when CI has passed, and merges nothing
# With COMMIT, a full hash, it refuses any other head: name the one you tested.
# After `merged SHA` it names the open pull requests that change the same files. That changes no exit status.
#
# It reads this pull request's newest CI run of that commit, whose last job, Check, needs all the others.
# The list of checks would not do: it keeps an old pass until a rerun reports, and a branch may require none.
set -u
only=; [ "${1:-}" != --check ] || { only=1; shift; }
pr=${1:-}
case $pr in "" | *[!0-9]*) echo "usage: scripts/land.sh [--check] PR [COMMIT], with the pull request's number" >&2; exit 2 ;; esac
commit=${2:-}
stop() { echo "#$pr $*"; exit 1; }

# What gh prints, or a failure after 10 seconds: a merge that is done must not wait for a notice.
soon() { python3 -c 'import subprocess, sys; subprocess.run(["gh", *sys.argv[1:]], timeout=10, check=True)' "$@" 2> /dev/null; }
# A renamed file counts under its old name too. GitHub lists only 100 files of each open pull request here.
overlaps() {
  mine=$(soon api --paginate "repos/{owner}/{repo}/pulls/$pr/files" -q '.[] | .filename, .previous_filename // empty') &&
    found=$(export pr mine; soon pr list --state open --limit 100 --json number,headRefName,changedFiles,files -q '
      ($ENV.mine | split("\n")) as $mine | .[] | select("\(.number)" != $ENV.pr)
      | [.files[].path | select(IN($mine[]))] as $both | (.files | length) as $seen
      | select($both != [] or .changedFiles > $seen)
      | "  #\(.number) \(.headRefName): \($both[:5] | join(", "))"
        + if ($both | length) > 5 then " and \(($both | length) - 5) more" else "" end
        + if .changedFiles > $seen then " (looked at \($seen) of its \(.changedFiles) files)" else "" end') ||
    { echo "could not look for open pull requests that change the same files"; return; }
  [ -z "$found" ] || printf 'open pull requests that change the same files:\n%s\n' "$found"
}

began=$(date +%s) waited=0 asked=
while [ $waited -lt 1800 ]; do
  if seen=$(gh pr view "$pr" --json number,state,headRefOid,mergeCommit -q '[.number, .state, .headRefOid, .mergeCommit.oid // ""] | join(" ")' 2> /dev/null); then
    read -r number state head squashed <<END
$seen
END
    commit=${commit:-$head}
    [ "$head" = "$commit" ] || stop "is at $head, not $commit"
    if [ -z "$only" ]; then
      case $state in
        MERGED) [ -n "$squashed" ] || stop "has no merge commit yet: run this again"; echo "merged $squashed"; overlaps; exit 0 ;;
        CLOSED) stop "is closed" ;;
      esac
    fi
    if [ -z "$asked" ]; then
      run=$(gh api "repos/{owner}/{repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$commit" -q "
        [.workflow_runs[] | select(any(.pull_requests[]; .number == $number))][0] // empty
        | if .status == \"completed\" then .conclusion else \"busy\" end") || run=busy
      case $run in
        busy) ;;
        "") [ $waited -lt 300 ] || stop "has no CI run. Does it conflict with its base?" ;;
        success)
          [ -z "$only" ] || { echo "Check passed on $commit"; exit; }
          # Not --delete-branch: the branch belongs to a worktree that someone may still be in.
          gh pr merge "$pr" --squash --match-head-commit "$commit" || exit 1
          asked=1
          continue ;;
        *) stop "is red ($run): gh run view --log-failed" ;;
      esac
    fi
  elif [ -z "$commit" ]; then
    stop "cannot be read: gh pr view $pr"
  fi
  sleep 10
  waited=$(($(date +%s) - began))
done
stop "is not done after 30 minutes"
