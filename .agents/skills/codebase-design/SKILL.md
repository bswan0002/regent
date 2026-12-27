---
name: codebase-design
description: "Design a deep module: its interface, its seam and how it is tested. Use when you design or reshape an interface, decide where a seam goes, or something is hard to test."
---

## Words

- **Module**: anything with an interface and an implementation, from a function to a process.
- **Interface**: everything a caller must know: types, and also order, errors, limits and cost.
- **Depth**: how much behaviour a caller gets for each thing it must learn. A **shallow** module's interface is nearly as complex as what it hides.
- **Seam**: the place where a module's interface lives, and where you can change behaviour without editing the caller.
- **Adapter**: one of the things that can fill a seam. Regent's drivers, and the stand-ins in `tests/`, are adapters at the harness seam.
- **Leverage** is what callers gain from depth, and **locality** is what maintainers gain.

## Rules

- **The deletion test.** Imagine the module gone. If its complexity vanishes, it was a pass-through: delete it. If the complexity returns in every caller, it earns its place.
- **One adapter is a hypothetical seam, two are a real one.** Add a seam when something varies across it.
- **The interface is the test surface.** If a test must reach past it, the module has the wrong shape. A private seam that a module's own tests use stays private.
- **Decide without acting.** A module that takes values and returns a decision needs no process to test. `src/inbox.blood` returns what should happen, and the daemon does it.
- **Replace, don't layer.** When tests at the deeper interface exist, delete those of the shallow parts.

What a module depends on decides how you test it:

| It depends on | Test it with |
| --- | --- |
| nothing outside memory | its interface, directly |
| files, SQLite, Git, a socket | the real thing, in a scratch directory |
| a harness, Rex, GitHub | a stand-in at the seam, and a live test for what the stand-in assumes |

## Design it twice

When an interface matters and its shape is not obvious, make at least three designs that differ in kind before you choose. Give each to a fresh agent with the same facts and a different aim: the fewest entry points, the most common caller made trivial, the most flexible. Each returns the interface, a caller's code, what it hides, and where it is weak.

Compare them on depth, locality and where the seam sits. Recommend one, or a mix.
