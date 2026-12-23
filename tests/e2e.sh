#!/bin/sh
# Drives a built regent through whole workflows, in a store of its own.
#   tests/e2e.sh [PATH_TO_REGENT [TEST...]]
set -u
here=$(cd "$(dirname "$0")" && pwd)
R=${1:-$here/../build/regent}; [ $# -gt 0 ] && shift
R=$(cd "$(dirname "$R")" && pwd)/$(basename "$R")
root=$(mktemp -d "${TMPDIR:-/tmp}/regent-e2e.XXXXXX")
root=$(cd "$root" && pwd -P)
export R PATH="$here/bin:$PATH"
unset REGENT_AGENT
failures=0

fail() { echo "  FAILED: $*"; failures=$((failures + 1)); }
is() { [ "$2" = "$3" ] || fail "$1: expected [$3], got [$2]"; }
has() { case $2 in *"$3"*) ;; *) fail "$1: expected [$3] in [$2]" ;; esac; }
hasnt() { case $2 in *"$3"*) fail "$1: did not expect [$3] in [$2]" ;; esac; }
# until_ok SECONDS COMMAND...: waits for the command to succeed.
until_ok() {
  n=$(($1 * 10)); shift
  while ! "$@" > /dev/null 2>&1; do
    n=$((n - 1)); [ $n -gt 0 ] || { fail "timed out waiting for: $*"; return 1; }
    sleep 0.1
  done
}
field() { "$R" show "$1" | sed -n "s/^  \"$2\": \"\{0,1\}\([^\",]*\).*/\1/p"; }
state_is() { [ "$(field "$1" state)" = "$2" ]; }
ls_state() { "$R" ls --json | tr '{' '\n' | grep "\"name\":\"$1\"" | sed 's/.*"state":"\([a-z]*\)".*/\1/'; }
agent_is() { [ "$(ls_state "$1")" = "$2" ]; }
turns() { wc -l < "$REGENT_HOME/turns-$1" | tr -d ' '; }

test_command_agent() {
  $R new up -- tr a-z A-Z > /dev/null
  is "answer" "$($R send up hello --wait)" HELLO
  is "stdin" "$(echo piped | $R send up - --wait)" PIPED
  $R new bad -- sh -c 'echo partly; echo why >&2; exit 3' > /dev/null
  out=$($R send bad x --wait); is "exit status" $? 1
  has "output" "$out" partly; has "stderr" "$out" why; has "code" "$out" 3
  $R new ghost -- /no/such/program > /dev/null
  has "missing program" "$($R send ghost x --wait)" "cannot start"
}

test_session_resumes() {
  $R new bot > /dev/null
  has "first" "$($R send bot one --wait)" "from human] one"
  has "second" "$($R send bot two --wait)" "from human] two"
  is "turns" "$(turns bot)" 2
  out=$($R send bot "sh: die" --wait); is "failed turn" $? 1; has "reason" "$out" "model refused"
}

test_fan_out_answers_once() {
  $R new boss > /dev/null; $R new a > /dev/null; $R new b -- sh -c 'sleep 1; echo bee' > /dev/null
  id=$($R send boss "sh: $R send a hi --join; $R send b hi --join")
  until_ok 10 state_is "$id" Waiting
  has "answer" "$($R wait "$id")" "heard:"
  is "one turn to send, one for both answers" "$(turns boss)" 2
  prompt=$(cat "$REGENT_HOME/prompts-boss")
  has "first reply" "$prompt" "from a]"; has "second reply" "$prompt" "bee"
  has "told it is the last" "$prompt" "Nothing else is outstanding"
}

test_nested_delegation() {
  $R new top > /dev/null; $R new mid > /dev/null; $R new leaf -- cat > /dev/null
  id=$($R send top "sh: $R send mid 'sh: $R send leaf deep'")
  has "it comes all the way up" "$($R wait "$id" --timeout 20)" "deep"
  is "nothing left" "$(ls "$REGENT_HOME/open")" ""
}

test_failure_reaches_the_sender() {
  $R new boss > /dev/null
  id=$($R send boss "sh: $R run -- sh -c 'echo broke; exit 4'")
  has "answer" "$($R wait "$id" --timeout 20)" "failed] broke"
  hasnt "the one-off is gone" "$($R ls)" run-
}

test_recipients_run_outside_the_senders_shell() {
  # What a harness's shell sets, or forbids, must not reach the agents that it wakes.
  $R new boss > /dev/null; $R new kid -- sh -c 'cat > /dev/null; echo "marked=$MARK"' > /dev/null
  has "send" "$($R send boss "sh: MARK=shell $R send kid go" --wait)" "marked="
  hasnt "send" "$(cat "$REGENT_HOME/prompts-boss")" "marked=shell"
  $R send boss "sh: MARK=shell $R run -- sh -c 'echo job=\$MARK'" --wait > /dev/null
  prompts=$(cat "$REGENT_HOME/prompts-boss")
  has "run" "$prompts" "job="; hasnt "run" "$prompts" "job=shell"
}

test_cancel_takes_the_tree() {
  $R new boss > /dev/null; $R new slow -- sh -c 'echo $$ > '"$REGENT_HOME/slow-pid"'; sleep 60' > /dev/null
  id=$($R send boss "sh: $R send slow go")
  until_ok 10 test -s "$REGENT_HOME/slow-pid"; pid=$(cat "$REGENT_HOME/slow-pid")
  until_ok 10 state_is "$id" Waiting
  $R cancel "$id"
  until_ok 10 agent_is slow idle
  kill -0 "$pid" 2> /dev/null && fail "the command still runs"
  is "request" "$(field "$id" state)" Cancelled
  is "nothing left" "$(ls "$REGENT_HOME/open")" ""
  is "boss was not woken" "$(turns boss)" 1
}

test_now_interrupts() {
  $R new bot > /dev/null
  slow=$($R send bot "sh: if [ -e $REGENT_HOME/once ]; then echo finished; else touch $REGENT_HOME/once; sleep 60; fi")
  until_ok 10 test -e "$REGENT_HOME/once"
  has "urgent" "$($R send bot urgent --now --wait)" "urgent"
  has "the first one is picked up again" "$($R wait "$slow" --timeout 20)" finished
  has "and told so" "$(cat "$REGENT_HOME/prompts-bot")" "cut off"
}

test_runner_crash() {
  $R new bot > /dev/null
  id=$($R send bot "sh: echo \$PPID >> $REGENT_HOME/tries; sleep 60")
  for try in 1 2 3; do
    until_ok 20 sh -c "[ \$(wc -l < $REGENT_HOME/tries) -eq $try ]"
    until_ok 5 sh -c "$R show bot | grep -q '\"pid\": [1-9]'"
    harness=$(field bot pid)
    runner=$(ps -o ppid= -p "$harness" | tr -d ' ')
    # Only ever a process this test started: the parent of the harness that this store names.
    has "it is our runner" "$(ps -o command= -p "$runner")" "$R _run bot"
    kill -9 "$runner"
    until_ok 5 agent_is bot stalled
    $R up
  done
  until_ok 20 state_is "$id" Failed
  has "reason" "$($R wait "$id")" "died 3 times"
  kill -0 "$harness" 2> /dev/null && fail "the orphaned harness still runs"
}

test_many_senders() {
  $R new one -- sh -c "mkdir $REGENT_HOME/busy || echo OVERLAP; cat; rmdir $REGENT_HOME/busy" > /dev/null
  pids=
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do
    $R send one "n$i" --wait > "$REGENT_HOME/out-$i" & pids="$pids $!"
  done
  for p in $pids; do wait "$p"; done
  for i in 1 13 25; do is "sender $i" "$(cat "$REGENT_HOME/out-$i")" "n$i"; done
  is "every answer, none twice" "$(cat "$REGENT_HOME"/out-* | sort -u | wc -l | tr -d ' ')" 25
  is "nothing left" "$(ls "$REGENT_HOME/open")" ""
}

test_human_answers() {
  $R new bot > /dev/null
  id=$($R send bot "sh: $R send human 'which one?'")
  until_ok 10 state_is "$id" Waiting
  has "inbox" "$($R inbox)" "which one?"
  q=$($R inbox | sed -n 's/^=== \(m[0-9]*\) from bot.*/\1/p')
  $R reply "$q" the second
  has "answer" "$($R wait "$id" --timeout 20)" "the second"
}

test_roles_and_workspace() {
  mkdir -p "$REGENT_HOME/project/.regent/roles"; cd "$REGENT_HOME/project" || return
  cat > .regent/roles/builder.md <<'ROLE'
---
description: Builds one thing.
model: some-model
workspace: mkdir -p "../ws-$REGENT_NAME" && echo "../ws-$REGENT_NAME"
---
Build it well.
ROLE
  has "listed" "$($R roles)" "builder: Builds one thing."
  $R new b1 -r builder > /dev/null
  has "directory" "$(field b1 dir)" "ws-b1"; is "model" "$(field b1 model)" some-model
  is "instructions" "$(field b1 instructions)" "Build it well."
  $R new b2 -r nope > /dev/null 2>&1 && fail "an unknown role made an agent"
  cd "$here" || return
}

test_custom_adapter() {
  $R new mine -H none > /dev/null
  id=$($R send mine question)
  has "next" "$($R next mine)" "question"
  is "taken once" "$($R next mine)" ""
  echo "by hand" | $R settle mine
  is "answer" "$($R wait "$id")" "by hand"
}

test_attach() {
  $R new bot > /dev/null
  $R send bot first --wait > /dev/null
  $R new gate -- sh -c 'cat > /dev/null' > /dev/null
  # The message waits in the inbox until the TUI is up to take it.
  $R attach bot > /dev/null 2>&1 & tui=$!
  until_ok 10 agent_is bot attached
  is "answered from the TUI, not by what the person typed" "$($R send bot second --wait)" "from the TUI"
  wait $tui
  has "handshake" "$(cat "$REGENT_HOME/tui-hello")" "claude/channel"
  until_ok 10 agent_is bot idle
  has "headless again" "$($R send bot third --wait)" third
}

test_attach_takes_over_a_turn() {
  $R new bot > /dev/null
  id=$($R send bot "sh: touch $REGENT_HOME/started; sleep 60")
  until_ok 10 test -e "$REGENT_HOME/started"
  $R attach bot > /dev/null 2>&1 && fail "attached to a running turn without --now"
  $R attach bot --now > /dev/null 2>&1
  is "the TUI got the cut-off message" "$($R wait "$id" --timeout 20)" "from the TUI"
  has "and was told so" "$(cat "$REGENT_HOME/tui-push")" "cut off"
}

test_refusals() {
  $R new 'a/b' 2> /dev/null && fail "a bad name"
  $R new human 2> /dev/null && fail "the name human"
  $R send nobody hi 2> /dev/null && fail "an unknown agent"
  $R new x -H cobol 2> /dev/null && fail "an unknown harness"
  $R show ../lock 2> /dev/null && fail "a path as an id"
  $R new x > /dev/null; $R new x 2> /dev/null && fail "a taken name"
  is "store is private" "$(ls -ld "$REGENT_HOME" | cut -c1-10)" drwx------
}

tests=${*:-$(sed -n 's/^test_\([a-z_]*\)().*/\1/p' "$0")}
# Each has a store of its own, so they run side by side.
for t in $tests; do
  (
    export REGENT_HOME="$root/$t"
    "test_$t" > "$root/$t.out" 2>&1
    if [ $failures -eq 0 ]; then echo "ok $t"; else echo "not ok $t (store: $REGENT_HOME)"; cat "$root/$t.out"; exit 1; fi
  ) &
  jobs="${jobs:-} $!"
done
status=0
for j in $jobs; do wait "$j" || status=1; done
[ $status -ne 0 ] || rm -rf "$root"
exit $status
