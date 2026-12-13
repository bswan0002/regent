# Write a role

Capture how a kind of agent should work, so that you and your agents can start one by name. This guide writes a `reviewer` [role](../reference/glossary.md#role) that reads code and reports problems without editing anything. [Roles](../concepts/roles.md) lists every field.

## 1. Create the role file

A global role is one file in the `roles` directory of Regent's config directory. Every [project](../reference/glossary.md#project) sees it. Create `~/.config/regent/roles/reviewer.toml`:

```toml
description = "Reviews a change and reports problems. Edits nothing."
harness = "claude"
model = "opus"
effort = "high"
permission_mode = "manual"
isolation = "shared"
instructions = """
Review the change you are given. Read the code and run the tests, but don't edit files.
Reply with a list of problems, most severe first, each with its file and line.
If you find nothing wrong, say so in one line.
"""
```

The file name is the role's name. The fields in this example do the following:

- `permission_mode = "manual"` makes the reviewer ask for an [approval](../reference/glossary.md#approval) before it edits a file or runs a command.
- `isolation = "shared"` runs it in its [parent](../reference/glossary.md#parent)'s workspace, so it sees the change it reviews.
- `model` and `effort` are defaults. You, or an agent that [creates](../reference/glossary.md#create) a Thread from it, can pick others for one Thread.
- `instructions` reach the Thread with its first prompt, whether that is a [Message](../reference/glossary.md#message) or one you type in its TUI.

[Config files](../reference/config.md#roles-name-toml) gives what each field falls back to when you leave it out.

## 2. Pass your harness's own settings

Regent passes `model` to the [harness](../reference/glossary.md#harness) unchanged. Write it as your harness takes it, with any provider prefix your setup uses. Set how hard the model reasons with `effort`, in the harness's own words. Put every other harness setting in a `[launch]` table, shaped like this:

```toml
[launch]
args = ["--some-flag", "some-value"]
env = { SOME_VARIABLE = "1" }
```

- `args` adds flags to the harness's command line. Regent refuses a flag it sets itself, such as the model or the session, and a value with no flag before it. It also refuses Claude Code's `--effort` or pi's `--thinking` on a Thread with an effort, so the effort has one source.
- `env` adds environment variables, headless and attached alike. A `PATH` goes before your login shell's PATH. Regent refuses names that start with `REGENT_`. The role's existing Threads pick up an edit at their next launch.

So a provider or an extension's switch reaches the harness without Regent knowing about it. Your harness's own docs list its flags and variables.

## 3. React to events with hooks

A `[hooks]` table runs [hooks](../concepts/hooks.md) for this role's Threads only. For example, this runs the `archive-when-closed.sh` script from [Compose workflows](./compose-workflows.md#_5-the-advisor) when you close a Thread's TUI, to archive the Thread unless it still has work:

```toml
[hooks.post-detach]
archive = "hooks/archive-when-closed.sh"
```

A script path is relative to Regent's config directory. Compose workflows also builds a reviewer whose [hooks](../reference/glossary.md#hook) open it beside its parent.

## 4. Check it

From a project's directory, run:

```sh
regent roles
```

```text
Roles in project demo:

general (default): The creator's harness, model, effort, and permission mode in its own project, else the project's, in a shared workspace. The default role.
  …

reviewer: Reviews a change and reports problems. Edits nothing.
  harness          claude                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  model            opus                                                                                        global (/Users/you/.config/regent/roles/reviewer.toml)
  effort           high                                                                                        global (/Users/you/.config/regent/roles/reviewer.toml)
  permission_mode  manual                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  isolation        shared                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  instructions     "Review the change you are given. Read the code and run the tests, but don't edit files."…  global (/Users/you/.config/regent/roles/reviewer.toml)
  layout           (the project's)                                                                             -
```

Each line shows a field, its value, and the file it came from. A field in parentheses is one the role leaves out.

If the role has a mistake, `regent roles` lists it under **Disabled** with the file, the key, and the problem. Other roles keep working:

```text
Disabled:
  reviewer: /Users/you/.config/regent/roles/reviewer.toml: permission_mode: Expected "manual" | "acceptEdits" | "auto" | "plan" | "dontAsk" | "bypassPermissions"
```

Fix the file and run `regent roles` again. Regent reads role files on every use, so you never restart anything.

## 5. Change it for one project

To change a field for one project only, add a `[roles.reviewer]` table to that project's file, `~/.config/regent/projects/<name>.toml`:

```toml
[roles.reviewer]
model = "sonnet"
```

In that project, `regent roles` now shows `model  sonnet  project (…)`. The other fields still come from the global file. A table for a name with no global file defines a role that only this project has.

## 6. Use it

```sh
regent create --role reviewer "Review the changes on branch fix-login against main"
regent create --role reviewer --model sonnet --effort medium "Review the last three commits"
```

Your flags override the role's fields, and an agent's create can override the same ones. To make creates that name no role start from this one, set `default_role = "reviewer"` in the project's file.
