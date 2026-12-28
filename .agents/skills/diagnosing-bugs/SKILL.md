---
name: diagnosing-bugs
description: "Find the cause of a bug through a reproduction that goes red. Use when something is broken, failing, flaky, hanging or slow and the cause is not obvious."
---

## 1. Get a red loop

Before any theory, find **one command that goes red on this bug**, and run it. It shows the symptom that was reported, not a nearby one, gives the same verdict each time, and takes seconds. With it, the cause is a search. Without it, reading code is guessing. In rough order:

1. A test: `scripts/test.sh NAME`, for a unit or an end-to-end test.
2. The built `regent` in a scratch `REGENT_HOME`, with a stand-in harness from `tests/`.
3. For message order and crashes, random workflows: `$(scripts/blood.sh) test --seeds 3000 -k "after a crash"`.
4. The same input to an old build and a new one, or `git bisect run`.
5. A real harness in a scratch home, as `tests/live.py` starts it.

If the bug is intermittent, raise its rate: run copies of its test side by side with `scripts/test.sh --repeat 30 NAME`, widen the window with a sleep. One failure in two is enough to work with, and one in a hundred is not.

If you cannot get one, say what you tried and ask for the smallest thing that is missing, such as one log. The owner's state is private: read it only when you are allowed to, work on a copy, and keep secrets and message text out of what you show.

## 2. Shrink it

Remove one input, step or setting at a time and run the loop after each. Stop when removing anything more turns it green.

## 3. Explain it

Write down the likely causes and not only the first one, each with a prediction: "if X, then changing Y makes it pass". Test one prediction at a time. Use a debugger or a targeted log line with a tag that you can search for, such as `[dbg-7f]`. For something slow, measure a baseline first, then bisect.

## 4. Fix it

Turn the shrunk case into a test at the seam where the bug really happens, and see it fail. Fix the cause, see it pass, then run the original loop again. If no seam can hold the test, that is a finding too: say so in the pull request.

Remove the tagged lines and the scratch homes. Say the true cause in the pull request.
