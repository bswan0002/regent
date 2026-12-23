#!/bin/sh
# The marketplace cache may have no Regent binary. Only the attaching wrapper
# supplies all four values. Never fall back to a different Regent on PATH.
if [ "$REGENT_ATTACHED" = 1 ] && [ -n "$REGENT_THREAD_ID" ] && [ -n "$REGENT_RUN" ] && [ -x "$REGENT_CLI" ]; then
  if [ "$1" = channel ]; then
    if [ "$REGENT_CLAUDE_WAKE" = hook ]; then exec "$REGENT_CLI" _tools; fi
    exec "$REGENT_CLI" _channel
  fi
  "$REGENT_CLI" _hook "$1" || :
elif [ "$1" = channel ]; then
  exec node "${CLAUDE_PLUGIN_ROOT}/hooks/disabled.mjs"
fi
