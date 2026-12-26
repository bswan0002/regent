#!/bin/sh
# The marketplace cache may have no Regent binary. Only the attaching wrapper
# supplies all five values. Never fall back to a different Regent on PATH.
# REGENT_CLAUDE_WAKE is set for a Claude Thread alone: a claude started from an
# attached pi's shell must not report its own turns as pi's.
if [ "$REGENT_ATTACHED" = 1 ] && [ -n "$REGENT_CLAUDE_WAKE" ] && [ -n "$REGENT_THREAD_ID" ] && [ -n "$REGENT_RUN" ] && [ -x "$REGENT_CLI" ]; then
  if [ "$1" = channel ]; then
    if [ "$REGENT_CLAUDE_WAKE" = hook ]; then exec "$REGENT_CLI" _tools "$PPID"; fi
    exec "$REGENT_CLI" _channel "$PPID"
  fi
  "$REGENT_CLI" _hook "$1" || :
elif [ "$1" = channel ]; then
  exec perl "${CLAUDE_PLUGIN_ROOT}/hooks/disabled.pl"
fi
