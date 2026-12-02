# Harnesses

A Harness is the agent program a Thread runs in: Claude Code, pi, or Codex. You pick one per Thread with `--harness`, or let the Thread's Role or Project pick it. A Thread keeps its Harness for life.

Each Harness runs as itself, with its own tools and settings. regent adds messaging, delegation, and the handoff between Headless and Attached. Some of what you see depends on the Harness.

## What each Harness can do

All three run Headless and Attach to their native TUI. They differ in the rest:

|                                                                | Claude Code              | pi                                     | Codex                                    |
| -------------------------------------------------------------- | ------------------------ | -------------------------------------- | ---------------------------------------- |
| Attach cuts off a running turn, which resumes in the TUI       | Yes                      | Yes                                    | No (the TUI joins the running process)   |
| Opens in its TUI before its first turn (`regent new --attach`) | Yes (born in that TUI)   | No (send a first Message, then Attach) | Yes (starts Headless, and the TUI joins) |
| Enforces Permission modes                                      | Yes                      | No (pi records the mode only)          | Yes                                      |
| Asks for Approvals while Headless                              | Yes                      | No                                     | Yes                                      |
| `regent set --model` while Headless                            | Applies at once          | When it is next idle                   | When it is next idle                     |
| `regent set --permission-mode` while Headless                  | Applies at once          | Recorded only                          | When it is next idle                     |
| `steer` and `interrupt` while Attached                         | Queued for the next turn | Yes                                    | Yes                                      |
| Warns when something outside regent wrote to the session       | Yes                      | Yes                                    | No                                       |

"When it is next idle" means regent restarts the Thread's process with the new setting once the Thread is idle. You don't need to do anything.

## A new session starts Headless

Every new session is born Headless, unless its TUI opens before its first turn: with `regent new --attach`, or a `pre-start` Hook that Attaches it. A Claude Code session born Headless gets Claude Code's interactive tools, such as Claude in Chrome, whenever you Attach it.

## Codex shares one process across Modes

A Codex Thread's Headless process keeps running while you're Attached, and the TUI is a second client of it. To set a Codex model's reasoning effort, add it after `@` in the model name, such as `--model <model>@low`.

## pi has no permission prompts

pi never asks before it acts, so a pi Thread's Permission mode has no effect.

## Why each Harness works this way

regent runs each Harness as itself and talks to an Attached TUI through its Adapter, a part of regent loaded inside the Harness, never through typed keystrokes ([ADR-0002](https://github.com/bswan0002/regent/blob/main/docs/adr/0002-in-harness-adapters-not-keystroke-injection.md)). Claude models run only in Claude Code, because Anthropic's terms allow a Claude subscription only there ([ADR-0004](https://github.com/bswan0002/regent/blob/main/docs/adr/0004-claude-runs-only-in-claude-code.md)). Codex lets its TUI join a running process, so regent uses that instead of a handoff ([ADR-0012](https://github.com/bswan0002/regent/blob/main/docs/adr/0012-codex-shares-one-app-server-across-modes.md)).

## What you'll see

While a Thread is Attached, its TUI asks you for permission itself, so regent raises Approvals only for Headless Threads. `regent set` tells you when pi records a Permission mode it can't enforce. `regent doctor` checks that each Harness is installed and that its Adapter works.

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Choose a Harness for a new Thread | `regent new --harness <claude\|pi\|codex>` |
| Open a new Thread in its TUI      | `regent new --attach`                      |
