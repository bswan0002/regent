---
name: tdd
description: "Write the failing test first, then the code. Use when you add behaviour or fix a bug, or when you judge whether a test is worth keeping."
---

Prefer this for any change in behaviour. Skip it for prose, layout and code that you will throw away.

**The loop.** Write one test and see it fail for the reason you expect. Write only enough code to pass it. Repeat. Each test answers what the last one taught you, so do not write them all first. Clean up when it is green.

**Where the test goes.** At the highest seam that shows the behaviour quickly:

| Behaviour | Test |
| --- | --- |
| what happens to a message, or another pure decision | `src/*_tests.blood` |
| a key, click, paste or resize in the TUI | `src/*_tests.blood` that sends the input and reads the next frame, as `src/overlay_tests.blood` does |
| processes, files, the CLI, a harness's protocol | a case in `tests/e2e.sh`, with a stand-in harness |
| what a real harness does | `tests/live*.py` |

Set a view's state by hand only to check a drawing: a state that no input reaches proves nothing about input. Keep a test in a real terminal for what the terminal itself does.

If none fits, the interface may be wrong: see `codebase-design`.

**A test worth keeping**

- Says what a user or caller sees: "a Reply reaches the parent after a restart". It survives a rewrite of what is inside.
- Checks through the same interface that callers use, and not through a table or a private function.
- Has an expected value from outside the code: a literal, a worked example, a captured record. One that repeats the calculation can never fail.
- Replaces only what we do not control: the harness, GitHub, the clock. Our own modules are real.
- Names its case when it loops over many: `std.test.assert_eq("$cols x $rows, $threads Threads", got, want)`. A bare `assert` prints only the line and the values.
- Puts another client's change between the look and the call, with `relay` of `tests/scratch.py`, when a client decides from what it last saw. A change made earlier is caught by the client's own refresh.
- Waits for a condition with a limit, and never for a fixed time. To show that something did not happen, wait for a later event that would follow it.
