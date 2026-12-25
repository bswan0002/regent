# Evaluation of the version without a daemon

> [!IMPORTANT]
> This is a historical record from 2026-12-22. It describes an earlier version of the rewrite that had no daemon, kept JSON files, and started the harness again on every turn. That version no longer exists on this branch. No number, gap, or judgment below describes the current build. For the current architecture, read [design.md](design.md). For what has been verified, read [parity.md](parity.md).

It was written for the question: should Regent move to Blood? It compares that version with the Node Regent, `main` at 83eeed60. "Now" and "this branch" in the text mean 2026-12-22.

## Decision

Ben decided on 2026-12-22 to go on in Blood, to every feature that `main` has, with a daemon. The numbers below are for the version without a daemon. [Pull request 964](https://github.com/bswan0002/regent/pull/964) has the architecture that was chosen next.

## What worked on 2026-12-22

Each was run on real Claude Code, pi, Codex and OpenCode unless it says otherwise.

- One agent asking others, across harnesses, and answering once when all have replied. A Claude agent made a pi and a Codex agent itself, and used two turns.
- Resuming a session on each turn, for all four.
- Attaching: Claude Code and pi receive messages in their own TUI, tell them from what the user types, delegate, and go on headless when the TUI is closed mid-turn (tried with Claude Code).
- A Codex agent in its sandbox asking a pi agent outside it.
- With a stand-in for the harness, in CI: interrupting, cancelling a tree of work, questions to the human, roles, workspace commands, 25 senders at once, and killing the runner at a bad moment.

## What was missing on 2026-12-22

The current build has since added most of this list. These were the gaps that someone who uses the Node Regent all day would have noticed, worst first:

1. No Fleet TUI. `regent ls` in a loop shows state, and nothing can be clicked.
2. Codex and OpenCode take no messages while attached.
3. Claude Code asks about development channels at every attach.
4. A turn that hits a usage limit fails. Nothing pauses and resumes it.
5. No approval prompts, pull request badges, notifications or layouts.
6. A running turn cannot be steered, only interrupted.
7. Nothing starts again after a reboot until `regent up`.

## Historical measurements

Measured on 2026-12-22 with the version without a daemon. `bench/run.py`, 10 rounds, taking turns, medians with the range. MacBook with M1 Pro, macOS 15.7. The Mac was busy with other work (load about 10), so compare the columns and not the absolute numbers. Raw samples are in [`bench/results/2026-12-22.json`](../bench/results/2026-12-22.json). The script that made them is `git show 3788a383:bench/run.py`. Later versions of the script measure the daemon build and cannot reproduce this table. The idle memory of 0 holds only without a daemon.

| | Blood, no daemon | Node |
| --- | ---: | ---: |
| List 40 agents, ms | 8.8 [6.6–24] | 82 [80–110] |
| Show one, ms | 4.4 [3.8–9.5] | 82 [77–96] |
| Change one, ms | 10.9 [8.4–17] | 97 [91–146] |
| New agent, question, answer, ms | 152 [147–253] | 243 [222–270] |
| The same for 20 at once, ms | 1,540 [1,510–1,600] | 2,280 [2,120–2,320] |
| Memory when idle, MB | 0 | 96 |
| Memory with 20 agents working, MB | 31, in 20 processes | 126, in one |

Both ran a stand-in for pi with the same runtime and the same 5 ms of work. What the table does not show:

- **The harness starts again on every turn.** In one try, Claude Code took 2.1 s for a turn that it timed at 0.8 s. The Node Regent keeps some harnesses running and does not pay that each time. In turns of minutes it hardly matters. In quick exchanges the Node Regent can be faster, and this was not measured.
- The Node Regent does more in each of these commands.
- A runner that waits for its harness looks at its files 10 times a second, which took 0.2% of one core.
- With 5,000 finished messages, `ls` was as fast as with none.

| | Blood, no daemon | Node |
| --- | ---: | ---: |
| Source, lines | 2,344 | 85,188 |
| Tests, lines | 778 | about 95,700 |
| Packages it depends on | 0 | 11 direct, about 350 in all to build |
| Download, MB | 0.5 | 5.0, and Node |
| Installed, MB | 1.1 | 19, and Node |
| CI | 34 s | 150–219 s |

The lines are not a fair race: most of the difference is features left out.

The Bun experiment (#962) measured `list --json` at 78.5 ms on Node, 34.3 on Bun with bytecode and 23.5 compiled ahead of time, on the same model of Mac when it was quieter. It kept the whole product, with a daemon of 39 to 57 MB. It is the way to a faster Regent as it is. This is the way to a smaller one.

## Working in Blood, as of 2026-12-22

What helped:

- `blood check` takes under half a second and a build one to four. Errors name the fix, and usually the right one.
- Effects are in the types. A file system that dies at the Nth write took 15 lines, and it found two ways to lose a request that review by eye had missed.
- Values that must be used once caught every unclosed file and unreaped child at compile time.
- One static program, 5 ms to start, the same source on macOS and Linux. The Linux build passed at the first try.

What hurt:

- Traps in the library that only show when run. `argv_command` drops the child's output, as its documentation says, and that quietly turned off the check before killing a leftover process until a test caught it. `MergeStdout` on the wrong stream is an unexplained "invalid argument".
- No way to hand a child an open file, so a lock cannot pass to it. Regent records the child's pid through a shell line instead.
- Process times and signals to a group need C bindings. Regent runs `ps` and `kill`.
- Friction that has to be learnt: one `try` for one error type, no closures in variables, cleanup of values that also move elsewhere.
- Its skill, pinned to the same version, still tells you in one place to install 0.0.18.
- Few people and no model know it well yet. This was written with its skill and its source open.

## Was it ready for production

This was the answer for the version without a daemon:

No. It has run for hours, not weeks. Review found 21 correctness problems in the first version, among them two harnesses in one session and lost wake-ups, after its own tests had passed. Those are fixed or documented. Most have a test; the installer was only tried by hand. Nobody has reviewed the fixes. Expect more of that kind. What limits the harm: the store is plain files, nothing is deleted from it, and it shares nothing with the Node Regent.
