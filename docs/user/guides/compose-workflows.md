# Compose workflows

Build seven workflows from [roles](../reference/glossary.md#role), [hooks](../concepts/hooks.md), [layouts](../reference/glossary.md#layout), and Rex:

- an implementor whose pull requests a reviewer on another [harness](../reference/glossary.md#harness) reviews, in a minimized pane beside the implementor while you work with it
- a Claude Code implementor that hands UI checks to several [headless](../reference/glossary.md#headless) Codex Threads at once
- a skill that has Claude Code, Codex, and pi review the same pull request, then merges what they find
- an Advisor that floats over whichever Rex tab you're in, talks through next steps with you, and is archived when you close it
- an implementor that hands work in another [project](../reference/glossary.md#project) to that project's orchestrator
- a [hook](../reference/glossary.md#hook) that nudges a stalled Thread once, then tells its [parent](../reference/glossary.md#parent)
- a hook that has a small model sum up each new Thread's task, for `regent tui` to show

Regent supplies the pieces and you own the result, so change any of it. The example files are in [Regent's repository](https://github.com/bswan0002/regent/tree/main/docs/user/examples), under `docs/user/examples`, with a [README](https://github.com/bswan0002/regent/blob/main/docs/user/examples/README.md) that lists the files of each workflow. They use `jq`.

## 1. Install the examples

Download the examples into the current directory, then copy the layouts and hook scripts to Regent's config directory:

```sh
curl -fsSL https://github.com/bswan0002/regent/archive/main.tar.gz |
  tar -xz --strip-components=1 regent-main/docs/user/examples
mkdir -p ~/.config/regent-blood/layouts ~/.config/regent-blood/hooks ~/.config/regent-blood/roles
cp docs/user/examples/layouts/*.sh ~/.config/regent-blood/layouts/
cp docs/user/examples/hooks/*.sh ~/.config/regent-blood/hooks/
```

The hook scripts need `regent` and `jq` on the PATH your shell profile sets. Each role or skill below names a model in angle brackets, such as `"<your reviewer model>"`. Replace it with a model your harness takes, and put any other setting in `[launch]`, as [Write a role](./write-a-role.md#_2-pass-your-harness-s-own-settings) explains.

## 2. A reviewer that follows its implementor

The implementor is any Claude Code Thread. A skill tells it to [create](../reference/glossary.md#create) a Thread for each review. Save this as `~/.claude/skills/request-review/SKILL.md`:

<<< @/examples/skills/request-review/SKILL.md{md}

The reviewer role runs on Codex and opens with the minimized float layout. It works the same on pi or Claude Code: change its `harness` and `model`. Copy `docs/user/examples/roles/reviewer.toml` to `~/.config/regent-blood/roles/`:

<<< @/examples/roles/reviewer.toml

### Start the reviewer from a hook

The skill is a step the implementor can skip. A [role](../reference/glossary.md#role)'s `post-pr-change` hook starts the reviewer instead, once, when the pull request opens or a draft is marked ready. The implementor needs its own [workspace](../reference/glossary.md#workspace), so this one is `isolated`. Copy `docs/user/examples/roles/worker.toml` to `~/.config/regent-blood/roles/`, and leave out the skill:

<<< @/examples/roles/worker.toml

<<< @/examples/hooks/review-pr.sh{sh}

The script names the worker as the reviewer's parent, so the [Reply](../reference/glossary.md#reply) wakes the worker. Regent looks for the pull request when the worker's turn ends. The worker ends it with `regent_wait` watching the checks, which holds the worker's own Reply while the reviewer starts, and the open review holds it from then on. A worker that ends its turn with nothing pending sends its Reply first, and the review wakes it afterwards.

### Follow the implementor

The reviewer role's first four hooks run one script, which makes the reviewer follow its parent:

<<< @/examples/hooks/follow-parent.sh{sh}

- **`pre-start`** opens a new reviewer beside its parent, if you're working with the parent. Its first turn then runs in that pane.
- **`post-parent-attach`** opens it when you open the parent, if it still works on its Request.
- **`post-parent-detach`** closes it when you close the parent. It keeps working headless.
- **`post-request-end`** closes it once it has Replied.

The script passes the parent's block as the [origin](../reference/glossary.md#origin), so the layout places the reviewer in the parent's tab. It accepts exit code 2 from `regent detach`, which means you opened or typed in that pane, so Regent left it open.

### Show the pull request it reviews

A reviewer in a shared workspace has no branch of its own, so `regent tui` shows it no pull request badge. Its fifth hook, `post-request-start`, links it to the first pull request URL in its task:

<<< @/examples/hooks/link-pr.sh{sh}

The badge is the reviewer's alone: the worker keeps its branch's, and two reviewers in one workspace each show their own. Regent keeps it fresh as it does a workspace's. Linking checks nothing out and writes nothing to GitHub. `regent pr link <thread> <url>` does the same by hand, and `regent pr unlink <thread>` removes it.

To see what a hook would get without waiting for its event, run `regent hooks test pre-start <thread>`.

## 3. Fan out UI checks to Codex

Copy `docs/user/examples/roles/ui-check.toml` to `~/.config/regent-blood/roles/`:

<<< @/examples/roles/ui-check.toml

A Codex Thread starts headless, so the checks run without a pane each. Hand out several tasks at once, from the implementor or your own shell:

```sh
regent create --role ui-check "Check the new login form at http://localhost:3000/login." "Check the settings page at http://localhost:3000/settings."
```

Each task gets its own [child](../reference/glossary.md#child), and their Replies come back together. An agent does the same with the `regent_create` tool. To watch one, [peek](../reference/glossary.md#peek) at it with `regent peek <thread>`.

A script that builds a long task, such as a Markdown checklist, can pipe it in and give `-` as the only task: `make-checklist | regent create --role ui-check -`. `regent send` and `regent answer` read a `-` from stdin the same way.

## 4. An ensemble of reviewers

Section 3 splits the work: each child gets its own piece. An ensemble gives several children the same task, each on a different harness or model, and compares their Replies. Split the work when it divides into parts that no two children share. Use an ensemble when one model's blind spot could hide a problem, as in a review or a diagnosis. It costs a child per opinion, so keep it for work where a miss costs more.

Copy `docs/user/examples/roles/ensemble-reviewer.toml` to `~/.config/regent-blood/roles/`. It names no harness and lets an agent choose one, so one role serves every reviewer:

<<< @/examples/roles/ensemble-reviewer.toml

Save this skill as `~/.claude/skills/ensemble-review/SKILL.md`, and replace its three models. Keep all three: a child given another harness but no model can get a model that harness doesn't take.

<<< @/examples/skills/ensemble-review/SKILL.md{md}

A reviewer that fails still ends its Request, so it doesn't hold up the others' Replies.

## 5. The Advisor

The Advisor is a Claude Code Thread that floats over your current tab. Copy `docs/user/examples/roles/advisor.toml` to `~/.config/regent-blood/roles/`:

<<< @/examples/roles/advisor.toml

Its `post-detach` hook archives it when you close it, unless it still has work:

<<< @/examples/hooks/archive-when-closed.sh{sh}

`regent advisor` starts one. Regent runs any `regent-<name>` on your PATH as `regent <name>`, so copy `docs/user/examples/bin/regent-advisor` to a directory on your PATH:

<<< @/examples/bin/regent-advisor{sh}

Run `regent advisor` in a Rex tab to try it. To open it with a key, add a Rex action to `~/.config/rex/init.lua`, then fill in the two paths at the top:

<<< @/examples/rex/advisor.lua{lua}

Press Cmd-Shift-A in any tab. The Advisor joins the project whose directory holds that pane's working directory.

## 6. Work in another project

An implementor sometimes finds work that belongs to another project. The work should answer to that project's orchestrator, not to the implementor. The convention here is that a project's orchestrator is the Thread named `<project>-main`. Change it to suit your own.

Copy `docs/user/examples/roles/implementor.toml` to `~/.config/regent-blood/roles/`. Its instructions tell the agent where such work goes:

<<< @/examples/roles/implementor.toml

`regent create-in` finds the project's orchestrator, creates it if there is none, and creates a Thread with it as the [parent](../concepts/creating-threads.md#a-child-can-answer-to-another-thread). Copy `docs/user/examples/bin/regent-create-in` to a directory on the PATH your shell profile sets, so your agents find it too:

<<< @/examples/bin/regent-create-in{sh}

A Codex agent's sandbox keeps the `regent` command from reaching the [daemon](../reference/glossary.md#daemon), so a Codex implementor needs `bypassPermissions`, or your [approval](../reference/glossary.md#approval) when it asks to run the script outside the sandbox. An orchestrator the script creates gets its own project's defaults, so its [permission mode](../reference/glossary.md#permission-mode) can be broader than the agent's. To give it a role, add `--role` to the script's first `regent create`.

The child's Reply wakes the orchestrator, which also gets a notice of who created the child. Any flag after the task goes to `regent create`, such as `--role`. To try it yourself, run `regent create-in <project> "<task>"`.

Archive the implementor after you merge its branch. Until then, a follow-up [Message](../reference/glossary.md#message) wakes it.

## 7. Nudge a stalled Request

When a Thread stops working on a Request without Replying, or its turn serving the Request goes quiet, Regent raises a `request-stalled` or `turn-silent` [attention item](../reference/glossary.md#attention-item). This hook nudges the Thread once, without resending the task. If the same Request stalls again, it tells the Thread's parent instead, then leaves the Request to you. Add it to `~/.config/regent-blood/config.toml`:

```toml
[hooks.post-attention]
nudge = "hooks/nudge-stalled.sh"
```

<<< @/examples/hooks/nudge-stalled.sh{sh}

It records what it did for each Request under `~/.local/state/regent-examples/`, or under `$XDG_STATE_HOME` if you set it. Its Messages use up the receiving Thread's [Wake budget](../concepts/hooks.md#a-hook-acts-as-itself).

## 8. Summarize each task

`regent tui` shows the first line of the [Request](../reference/glossary.md#request) a Thread serves, which often holds context rather than the task. A Request can have a summary to show instead. Whoever creates the Thread can give one, with `--summary` or the `summary` of `regent_create`, and `regent summarize <request> "<summary>"` sets one later. A summary is written once: the first one stays.

This hook has Claude Haiku write the missing ones, for the tasks Threads are created with. It skips [questions](../reference/glossary.md#question). **It sends the start of each task's text, up to 8,000 characters, to the provider your `claude` command uses: Anthropic, unless you set up another.** Leave it out of projects whose tasks must not go there. Add it to `~/.config/regent-blood/config.toml`, or to a project's file for that project only:

```toml
[hooks.post-request-start]
summarize = "hooks/summarize-request.sh"
```

<<< @/examples/hooks/summarize-request.sh{sh}

The Thread starts its turn without waiting for the summary. Until the hook is done, or if it fails, the first line shows. Each summary is a model call on your account.

## Example layouts

A layout gets the layout request on stdin and starts its `command` in a Rex block, as [Config files](../reference/config.md#layouts) describes. Set one as a role's or project's `layout`, such as `layout = "~/.config/regent-blood/layouts/split.sh"`. Each example places the TUI beside the origin, the block the [attach](../reference/glossary.md#attach) was asked from, and fails with a reason when there is none. Each passes the request to one Lua script that `rex do` runs, which opens the pane sooner than a separate `rex` command for each step.

A floating pane over the origin's tab:

<<< @/examples/layouts/float.sh{sh}

A minimized floating pane, which waits in the origin's tab until you open it:

<<< @/examples/layouts/float-minimized.sh{sh}

A new tab right after the origin's tab, in the origin's Rex session:

<<< @/examples/layouts/tab-after-origin.sh{sh}

A split to the right of the origin:

<<< @/examples/layouts/split.sh{sh}
