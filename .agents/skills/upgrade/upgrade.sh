#!/bin/sh
# upgrade.sh [<commit>]: move Ben's packaged regent install to <commit> (default: the latest main)
# with `regent upgrade` (#555), which restarts the Daemon onto it without waiting for Threads to go
# idle, then wait for the Daemon to report the new build.
# upgrade.sh --check: only that wait, for when the restart cut off the turn that ran the upgrade.
# Exit codes:
#   0 the Daemon runs the build of the CLI on PATH; prints it
#   1 `regent upgrade` failed; prints its reason
#   2 the Daemon does not report that build when the wait (UPGRADE_WAIT seconds, default 120)
#     runs out; prints what it does report
set -u

# Run as Ben, not as the agent: regent refuses `daemon restart` from an agent's shell, and Ben
# lets the lead run any regent command with REGENT_* unset.
for var in $(env | sed -n 's/^\(REGENT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$var"; done

if [ "${1:-}" != --check ]; then
  if ! out=$(regent upgrade "$@" 2>&1); then
    printf 'regent upgrade failed:\n%s\n' "$out"
    exit 1
  fi
  printf '%s\n' "$out"
fi

# The CLI on PATH runs the live install, so after an upgrade it names the build to expect.
if ! want=$(regent --version 2>&1) || [ -z "${want#regent v}" ]; then
  printf 'cannot read the CLI'"'"'s version: %s\n' "$want"
  exit 2
fi
want=${want#regent v}
deadline=$(($(date +%s) + ${UPGRADE_WAIT:-120}))
while :; do
  build=
  status=$(regent daemon status --json 2>&1) &&
    build=$(printf '%s\n' "$status" | sed -n 's/.*"build":"\([^"]*\)".*/\1/p')
  if [ -n "$build" ] && [ "$build" = "$want" ]; then
    printf 'the Daemon runs %s, the build of the CLI on PATH\n' "$build"
    exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    printf 'the CLI on PATH is %s, but after %ss the Daemon reports: %s\n' "$want" "${UPGRADE_WAIT:-120}" "$status"
    exit 2
  fi
  sleep 5
done
