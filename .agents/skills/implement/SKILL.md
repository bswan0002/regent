---
name: implement
description: "Implement a ticket or spec end to end: test-first, typecheck, review, commit. Use when asked to implement a ticket, issue, or spec."
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking and the test files your change touches regularly. Which tests to run before you finish, and whether the full suite is yours or CI's, is set by the repo's AGENTS.md: follow it.

When you shorten a verification command's output, keep its exit status and its full log. A pipe into `tail`, `head` or `grep` reports the filter's exit status, so a failing run reads as a pass. Send the output to a file, keep the command's status, then shorten from the file:

```sh
log=$(mktemp); vp test run <files> >"$log" 2>&1; rc=$?; tail -40 "$log"; echo "exit $rc, full log: $log"; exit $rc
```

A nonzero exit is a failure even when the shortened output shows none: read the full log at the printed path. zsh reserves `status`, so name the variable `rc`.

Once done, call the Skill tool with "code-review" to review the work.

Commit your work to the current branch.
