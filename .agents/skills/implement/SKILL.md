---
name: implement
description: "Implement a ticket or spec end to end: test-first, typecheck, review, commit. Use when asked to implement a ticket, issue, or spec."
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking and the test files your change touches regularly. Which tests to run before you finish, and whether the full suite is yours or CI's, is set by the repo's AGENTS.md: follow it.

Once done, call the Skill tool with "code-review" to review the work.

Commit your work to the current branch.
