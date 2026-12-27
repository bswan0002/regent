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
| processes, files, the CLI, a harness's protocol | a case in `tests/e2e.sh`, with a stand-in harness |
| what a real harness does | `tests/live*.py` |

If none fits, the interface may be wrong: see `codebase-design`.

**A test worth keeping**

- Says what a user or caller sees: "a Reply reaches the parent after a restart". It survives a rewrite of what is inside.
- Checks through the same interface that callers use, and not through a table or a private function.
- Has an expected value from outside the code: a literal, a worked example, a captured record. One that repeats the calculation can never fail.
- Replaces only what we do not control: the harness, GitHub, the clock. Our own modules are real.
- Waits for a condition with a limit, and never for a fixed time. To show that something did not happen, wait for a later event that would follow it.
