# Harnesses

A Harness is the agent program a Thread runs in: Claude Code, pi, or Codex. You pick one per Thread with `--harness`, or let the Thread's Role or Project pick it. A Thread keeps its Harness for life.

Each Harness runs as itself, with its own tools and settings. regent adds messaging, delegation, and the handoff between Headless and Attached. Some of what you see depends on the Harness.

## What each Harness can do

All three run Headless and Attach to their native TUI. They differ in the rest:

|                                                                | Claude Code                           | pi                                       | Codex                                      |
| -------------------------------------------------------------- | ------------------------------------- | ---------------------------------------- | ------------------------------------------ |
| Attach cuts off a running turn, which resumes in the TUI       | Yes                                   | Yes                                      | No: the TUI joins the running process      |
| A new session is born                                          | In a hidden TUI (default) or Headless | Headless                                 | Headless                                   |
| Opens in its TUI before its first turn (`regent new --attach`) | Yes: born in that TUI                 | No: send it a first Message, then Attach | Yes: starts Headless, and the TUI joins it |
| Enforces Permission modes                                      | Yes                                   | No: pi records the mode only             | Yes                                        |
| Asks for Approvals while Headless                              | Yes                                   | No                                       | Yes                                        |
| `regent set --model` while Headless                            | Applies at once                       | After an idle restart                    | After an idle restart                      |
| `regent set --permission-mode` while Headless                  | Applies at once                       | Recorded only                            | After an idle restart                      |
| `steer` and `interrupt` while Attached                         | Queued for the next turn              | Yes                                      | Yes                                        |

An idle restart happens on its own the next time the Thread is idle. While a Thread is Attached, its TUI asks you for permission natively, so regent raises Approvals only for Headless Threads.

## Claude Code is born in a hidden TUI

By default, a Claude Code session starts in a TUI you never see, which runs its first turn. The Thread then continues Headless. A session born this way keeps Claude Code's interactive prompt and tools, so it behaves like your own session when you Attach it. Set `born = "headless"` in a Role, or pass `--born headless`, to skip the hidden TUI.

If the hidden TUI can't run, for example because Claude Code wants you to trust the Project's directory first, the Thread is born Headless instead and you get an [Attention item](./attention-and-inbox.md).

## Codex shares one process across Modes

A Codex Thread's Headless process keeps running while you're Attached, and the TUI is a second client of it. To set a Codex model's reasoning effort, add it after `@` in the model name, such as `--model <model>@low`.

## pi has no permission prompts

pi never asks before it acts, so a pi Thread's Permission mode has no effect. regent records the mode, and `regent set` tells you it isn't enforced.

## Why regent drives each Harness this way

An Attached TUI gets Messages through regent's Adapter, loaded inside the Harness, never through typed keystrokes, which would corrupt what you type ([ADR-0002](https://github.com/bswan0002/regent/blob/main/docs/adr/0002-in-harness-adapters-not-keystroke-injection.md)). Claude models run only in Claude Code, because a Claude subscription may be used only in Anthropic's own apps ([ADR-0004](https://github.com/bswan0002/regent/blob/main/docs/adr/0004-claude-runs-only-in-claude-code.md)). Codex shares its process because its app-server accepts the TUI as a second client ([ADR-0012](https://github.com/bswan0002/regent/blob/main/docs/adr/0012-codex-shares-one-app-server-across-modes.md)).

## What you can do

| To                                  | Run                                        |
| ----------------------------------- | ------------------------------------------ |
| Check each Harness and its Adapter  | `regent doctor`                            |
| Choose a Harness for a new Thread   | `regent new --harness <claude\|pi\|codex>` |
| Choose how a Claude session is born | `regent new --born <tui\|headless>`        |
