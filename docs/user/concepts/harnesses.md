# Harnesses

A harness is the agent program a Thread runs in: Claude Code, pi, Codex, or OpenCode. You pick one per Thread with `--harness`, or let the Thread's [role](../reference/glossary.md#role) or [project](../reference/glossary.md#project) pick it. A Thread keeps its harness for life.

Each harness runs as itself, with its own tools and settings. Regent adds messaging, creating Threads for each other, and the handoff between [headless](../reference/glossary.md#headless) and [attached](../reference/glossary.md#attached).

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
| `regent set --clear-effort` while headless                             | When it is next idle     | Applies at once               | When it is next idle    | Applies at once           |
| Effort levels                                                          | `low` to `max`           | `off` to `max`                | Any level its model has | Any variant its model has |
| `steer` and `interrupt` while attached                                 | Queued for the next turn | Yes                           | Yes                     | Yes                       |
| Warns when something outside Regent wrote to the session               | Yes                      | Yes                           | No                      | No                        |

"When it is next idle" means Regent restarts the Thread's process with the new setting once the Thread is idle. A Claude Code Thread whose role sets `CLAUDE_CODE_EFFORT_LEVEL` in its `[launch]` env takes a new effort when it is next idle, too.

## A new session starts headless

Every new session is born headless, unless its TUI opens before its first turn: with `regent create --attach`, or a `pre-start` [hook](../reference/glossary.md#hook) that attaches it. A Claude Code session born headless gets Claude Code's interactive tools, such as Claude in Chrome, whenever you attach it.

## Codex and OpenCode share one process across modes

A Codex or OpenCode Thread's headless process keeps running while you're attached, and the TUI is a second client of it, so `regent create --attach` starts the Thread headless and its TUI joins. An OpenCode model is `provider/model`, and its effort is the model's variant; with no model, OpenCode's own default runs.

## Claude Code lists a Thread's children

An attached Claude Code Thread lists its live [children](../reference/glossary.md#child), and theirs, above the prompt, one line each: name, harness, turn state, the [Request](../reference/glossary.md#request) it works on and how long ago it arrived, and `!2` for two open [attention items](../reference/glossary.md#attention-item). Click a line to attach that child, or to focus its TUI. The list needs a Claude Code with plugin mods. Settled and archived children drop out. For other harnesses, `regent tui` shows the same tree, with settled children folded.

## pi has no permission prompts

pi never asks before it acts, so a pi Thread's permission mode has no effect. `regent set` says so when you give a pi Thread one.

## Why each harness works this way

Regent runs each harness as itself and talks to an attached TUI through its adapter, never through typed keystrokes. Claude models run only in Claude Code, because Anthropic's terms allow a Claude subscription only there. Codex and OpenCode let a TUI join a running process, so Regent uses that instead of a handoff.

Choose a harness for a new Thread with `regent create --harness <claude|pi|codex|opencode>`. `regent doctor` checks that each one is installed and that its adapter works.
