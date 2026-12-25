# Harnesses

A harness is the agent program a [Thread](../reference/glossary.md#thread) runs in: Claude Code, pi, Codex, or OpenCode. You pick one per Thread with `--harness`, or let the Thread's [role](../reference/glossary.md#role) or [project](../reference/glossary.md#project) pick it. A Thread can also run a [command of yours](../reference/cli/create.md).

Each harness runs as itself, with its own tools and settings. Regent adds messaging, creating Threads, and the handoff between [headless](../reference/glossary.md#headless) and [attached](../reference/glossary.md#attached).

## What each harness can do

All four run headless and [attach](../reference/glossary.md#attach) to their native TUI. They differ in the rest:

|                                                                        | Claude Code              | pi                            | Codex                   | OpenCode                  |
| ---------------------------------------------------------------------- | ------------------------ | ----------------------------- | ----------------------- | ------------------------- |
| Attach cuts off a running turn, which resumes in the TUI               | Yes                      | Yes                           | No                      | No                        |
| Enforces [permission modes](../reference/glossary.md#permission-mode)  | Yes                      | No (pi records the mode only) | Yes                     | Yes                       |
| Asks for [approvals](../reference/glossary.md#approval) while headless | Yes                      | No                            | Yes                     | Yes                       |
| `regent set --model` while headless                                    | Applies at once          | When it is next idle          | When it is next idle    | Applies at once           |
| `regent set --permission-mode` while headless                          | Applies at once          | Recorded only                 | When it is next idle    | Applies at once           |
| `regent set --effort` while headless                                   | Applies at once          | Applies at once               | From its next turn      | Applies at once           |
| Effort levels                                                          | `low` to `max`           | `off` to `max`                | Any level its model has | Any variant its model has |
| `steer` and `interrupt` while attached                                 | Queued for the next turn | Yes                           | Yes                     | Yes                       |
| Warns when something outside Regent wrote to the session               | Yes                      | Yes                           | No                      | No                        |

"When it is next idle" means Regent restarts the Thread's process with the new setting once the Thread is idle.

## A new session starts headless

Every new [harness session](../reference/glossary.md#harness-session) is [born](../reference/glossary.md#born) headless, unless its TUI opens before its first turn: with `regent create --attach`, or a `pre-start` [hook](../reference/glossary.md#hook) that attaches it.

## Codex and OpenCode share one process across modes

A Codex or OpenCode Thread's headless process keeps running while you're attached, and the TUI joins it. An OpenCode model is `provider/model`, and its effort is the model's variant.

## Claude Code lists a Thread's children

An attached Claude Code Thread lists its live [children](../reference/glossary.md#child), and theirs, above the prompt: name, harness, turn state, the [Request](../reference/glossary.md#request) it works on, and its open [attention items](../reference/glossary.md#attention-item). Click a line to attach that child. For other harnesses, `regent tui` shows the same tree.

## Change a Thread's harness

`regent set <thread> --harness pi --model <model>` changes the harness of an idle, headless Thread. It keeps its name, children, Requests, and [inbox](../reference/glossary.md#inbox), and starts a new session without the earlier conversation. Add `--brief` to have its agent brief the next one first. If the new harness can't start, the Thread goes back and Regent flags you.

## pi has no permission prompts

pi never asks before it acts, so a pi Thread's permission mode has no effect.

## Why each harness works this way

Regent talks to an attached TUI through the harness's own interfaces, never through typed keystrokes. Claude models run only in Claude Code, because Anthropic's terms allow a Claude subscription only there.

Choose a harness for a new Thread with `regent create --harness <claude|pi|codex|opencode>`. `regent doctor` checks that each one is installed and that its adapter works.
