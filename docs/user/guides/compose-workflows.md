# Compose workflows

Build five workflows from Roles, [Hooks](../concepts/hooks.md), Layouts, and Rex:

- an implementor whose pull requests a reviewer on another Harness reviews, in a minimized pane beside the implementor while you work with it
- a Claude Code implementor that hands UI checks to several Headless Codex Threads at once
- a skill that has Claude Code, Codex, and pi review the same pull request, then merges what they find
- an Advisor that floats over whichever Rex tab you're in, talks through next steps with you, and is archived when you close it
- an implementor that hands work in another Project to that Project's orchestrator
- a Hook that nudges a stalled Thread once, then tells its Parent

regent supplies the pieces and you own the result, so change any of it. The example files are in [regent's repository](https://github.com/bswan0002/regent/tree/main/docs/user/examples), under `docs/user/examples`. They use `jq`.

## 1. Install the examples

Download the examples into the current directory, then copy the Layouts and Hook scripts to regent's config directory:

```sh
curl -fsSL https://github.com/bswan0002/regent/archive/main.tar.gz |
  tar -xz --strip-components=1 regent-main/docs/user/examples
mkdir -p ~/.config/regent/layouts ~/.config/regent/hooks ~/.config/regent/roles
cp docs/user/examples/layouts/*.sh ~/.config/regent/layouts/
cp docs/user/examples/hooks/*.sh ~/.config/regent/hooks/
```

The Hook scripts run with the Daemon's PATH, so `regent` and `jq` must be on the PATH of the shell you first run regent from. Each Role or skill below names a model in angle brackets, such as `"<your reviewer model>"`. Replace it with a model your Harness takes, and put any other setting in `[launch]`, as [Write a Role](./write-a-role.md#_2-pass-your-harness-s-own-settings) explains.

## 2. A reviewer that follows its implementor

The implementor is any Claude Code Thread. A skill tells it to Delegate each review. Save this as `~/.claude/skills/request-review/SKILL.md`:

<<< @/examples/skills/request-review/SKILL.md{md}

The reviewer Role runs on Codex and opens with the minimized float Layout. It works the same on pi or Claude Code: change its `harness` and `model`. Copy `docs/user/examples/roles/reviewer.toml` to `~/.config/regent/roles/`:

<<< @/examples/roles/reviewer.toml

Its four Hooks run one script, which makes the reviewer follow its Parent:

<<< @/examples/hooks/follow-parent.sh{sh}

- **`pre-start`** opens a new reviewer beside its Parent, if you're working with the Parent. Its first turn then runs in that pane.
- **`post-parent-attach`** opens it when you open the Parent, if it still works on its Request.
- **`post-parent-detach`** closes it when you close the Parent. It keeps working Headless.
- **`post-request-end`** closes it once it has Replied.

The script passes the Parent's block as the Origin, so the Layout places the reviewer in the Parent's tab. It accepts exit code 2 from `regent detach`, which means you opened or typed in that pane, so regent left it open.

To see what a Hook would get without waiting for its event, run `regent hooks test pre-start <thread>`.

## 3. Fan out UI checks to Codex

Copy `docs/user/examples/roles/ui-check.toml` to `~/.config/regent/roles/`:

<<< @/examples/roles/ui-check.toml

A Codex Thread starts Headless, so the checks run without a pane each. Delegate several tasks at once, from the implementor or your own shell:

```sh
regent delegate --role ui-check "Check the new login form at http://localhost:3000/login." "Check the settings page at http://localhost:3000/settings."
```

Each task gets its own Child, and their Replies come back together. An agent does the same with the `regent_delegate` tool. To watch one, Peek at it from `regent tui`.

A script that builds a long task, such as a Markdown checklist, can pipe it in and give `-` as the only task: `make-checklist | regent delegate --role ui-check -`. `regent new`, `regent send` and `regent answer` read a `-` from stdin the same way.

## 4. An ensemble of reviewers

Section 3 splits the work: each Child gets its own piece. An ensemble gives several Children the same task, each on a different Harness or model, and compares their Replies. Split the work when it divides into parts that no two Children share. Use an ensemble when one model's blind spot could hide a problem, as in a review or a diagnosis. It costs a Child per opinion, so keep it for work where a miss costs more.

Copy `docs/user/examples/roles/ensemble-reviewer.toml` to `~/.config/regent/roles/`. It names no Harness and lets an agent choose one, so one Role serves every reviewer:

<<< @/examples/roles/ensemble-reviewer.toml

Save this skill as `~/.claude/skills/ensemble-review/SKILL.md`, and replace its three models. Keep all three: a Child given another Harness but no model can get a model that Harness doesn't take.

<<< @/examples/skills/ensemble-review/SKILL.md{md}

A reviewer that fails still ends its Request, so it doesn't hold up the others' Replies.

## 5. The Advisor

The Advisor is a Claude Code Thread that floats over your current tab. Copy `docs/user/examples/roles/advisor.toml` to `~/.config/regent/roles/`:

<<< @/examples/roles/advisor.toml

Its `post-detach` Hook archives it when you close it, unless it still has work:

<<< @/examples/hooks/archive-when-closed.sh{sh}

`regent advisor` starts one. regent runs any `regent-<name>` on your PATH as `regent <name>`, so copy `docs/user/examples/bin/regent-advisor` to a directory on your PATH:

<<< @/examples/bin/regent-advisor{sh}

Run `regent advisor` in a Rex tab to try it. To open it with a key, add a Rex action to `~/.config/rex/init.lua`, then fill in the two paths at the top:

<<< @/examples/rex/advisor.lua{lua}

Press Cmd-Shift-A in any tab. The Advisor joins the Project whose directory holds that pane's working directory.

## 6. Work in another Project

An implementor sometimes finds work that belongs to another Project. The work should answer to that Project's orchestrator, not to the implementor. The convention here is that a Project's orchestrator is the Thread named `<project>-main`. Change it to suit your own.

Copy `docs/user/examples/roles/implementor.toml` to `~/.config/regent/roles/`. Its instructions tell the agent where such work goes:

<<< @/examples/roles/implementor.toml

`regent delegate-to` finds the Project's orchestrator, creates it if there is none, and Delegates with it as the [Parent](../concepts/messages-and-delegation.md#a-child-can-answer-to-another-thread). Copy `docs/user/examples/bin/regent-delegate-to` to a directory on the PATH of the shell you first run regent from, so your agents find it too:

<<< @/examples/bin/regent-delegate-to{sh}

A Codex agent's sandbox keeps the `regent` command from reaching the Daemon, so a Codex implementor needs `bypassPermissions`, or your approval when it asks to run the script outside the sandbox. A pi agent runs it with pi's own bash tool: a pi package whose shell tool replaces it must, as pi's does, drop the `PI_SESSION_FILE` it inherited and set its own session's, or `regent` refuses. An orchestrator the script creates gets its Project's defaults, and a Permission mode no broader than the agent's. To give it a Role, add `--role` to the script's `regent new`.

The Child's Reply Wakes the orchestrator, which also gets a notice of who created the Child. Any flag after the task goes to `regent delegate`, such as `--role`. To try it yourself, run `regent delegate-to <project> "<task>"`.

## 6. Nudge a stalled Request

When a Thread stops working on a Request without Replying, or its turn serving the Request goes quiet, regent raises a `request-stalled` or `turn-silent` Attention item. This Hook nudges the Thread once, without resending the task. If the same Request stalls again, it tells the Thread's Parent instead, then leaves the Request to you. Add it to `~/.config/regent/config.toml`:

```toml
[hooks.post-attention]
nudge = "hooks/nudge-stalled.sh"
```

<<< @/examples/hooks/nudge-stalled.sh{sh}

It records what it did for each Request under `~/.local/state/regent-examples/`, or under `$XDG_STATE_HOME` if you set it. Its Messages use up the receiving Thread's [Wake budget](../concepts/hooks.md#a-hook-acts-as-itself).

## Example Layouts

A Layout gets the Layout request on stdin and starts its `command` in a Rex block, as [Config files](../reference/config.md#layouts) describes. Set one as a Role's or Project's `layout`, such as `layout = "~/.config/regent/layouts/split.sh"`. Each example places the TUI beside the Origin, the block the Attach was asked from, and fails with a reason when there is none.

A floating pane over the Origin's tab:

<<< @/examples/layouts/float.sh{sh}

A minimized floating pane, which waits in the Origin's tab until you open it:

<<< @/examples/layouts/float-minimized.sh{sh}

A new tab right after the Origin's tab, in the Origin's Rex session:

<<< @/examples/layouts/tab-after-origin.sh{sh}

A split to the right of the Origin:

<<< @/examples/layouts/split.sh{sh}
