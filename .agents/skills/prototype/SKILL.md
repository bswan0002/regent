---
name: prototype
description: "Build something throwaway to answer one design question. Use when it is unclear whether a state model holds up, or what a screen or command should look like, and trying it is quicker than arguing."
---

Write the question at the top. It decides the shape:

- **Does this logic hold up?** Write the model as a pure function from state and event to state, with a thin shell to drive it: a small Blood program, or one HTML file with a button for each event. Show the whole state after each step. Include the awkward cases: a crash, a repeat, an event that should be refused.
- **What should it look like?** Make about three versions that differ in structure and not only in colour, and one key or flag to switch between them. Put them where the real one would be, with real density. For the Fleet, run them in a real terminal at a narrow and a wide size. For a command, print the transcripts.

Keep it cheap: one command to start it, state in memory or a scratch `REGENT_HOME`, no tests, no polish, and a name that says prototype.

Show it to whoever asked, as their "that should not be possible" is the point. Then keep the answer and not the code: say what was decided, and build the real thing test-first. A prototype that is still worth looking at goes on a branch of its own.
