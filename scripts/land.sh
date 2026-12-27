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

# A notice about a merge that is done, so nothing in it fails or holds up the landing.
overlaps() {
  trap '' PIPE
  python3 - "$pr" <<'END' || echo "could not look for open pull requests that change the same files"
import json, os, signal, subprocess, sys

def gh(*args):
    # In a group of its own, as a child that outlives gh would hold the pipe open.
    with subprocess.Popen(["gh", *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, start_new_session=True) as run:
        try:
            out = run.communicate(timeout=10)[0]
        except BaseException:
            os.killpg(run.pid, signal.SIGKILL)
            raise
    return json.loads(out) if run.returncode == 0 else sys.exit(1)

pr = sys.argv[1]
pages = gh("api", "--paginate", "--slurp", f"repos/{{owner}}/{{repo}}/pulls/{pr}/files")
# A renamed file counts under its old name too.
mine = {file.get(name) for page in pages for file in page for name in ("filename", "previous_filename")}
same, unsure = [], []
for other in gh("pr", "list", "--state", "open", "--limit", "1000", "--json", "number,headRefName,changedFiles,files"):
    name, paths = f"  #{other['number']} {other['headRefName']}: ", [file["path"] for file in other["files"]]
    both = [path if path.isprintable() else json.dumps(path) for path in paths if path in mine]
    if str(other["number"]) == pr:
        continue
    if both:
        same.append(name + ", ".join(both[:5]) + (f" and {len(both) - 5} more" if len(both) > 5 else ""))
    elif other["changedFiles"] > len(paths):  # GitHub lists only the first 100 here.
        unsure.append(name + f"none of the first {len(paths)} of {other['changedFiles']} files")
if same:
    print("open pull requests that change the same files:", *same, sep="\n")
if unsure:
    print("open pull requests too large to compare in full:", *unsure, sep="\n")
END
} 2> /dev/null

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
