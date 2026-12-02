# Write a Role

Capture how a kind of agent should work, so that you and your agents can start one by name. This guide writes a `reviewer` Role that reads code and reports problems without editing anything. [Roles](../concepts/roles.md) lists every field.

## 1. Create the Role file

A global Role is one file in the `roles` directory of regent's config directory. Every Project sees it. Create `~/.config/regent/roles/reviewer.toml`:

```toml
description = "Reviews a change and reports problems. Edits nothing."
harness = "claude"
model = "opus"
permission_mode = "manual"
isolation = "shared"
overridable = ["model"]
instructions = """
Review the change you are given. Read the code and run the tests, but don't edit files.
Reply with a list of problems, most severe first, each with its file and line.
If you find nothing wrong, say so in one line.
"""
```

The file name is the Role's name. The fields in this example do the following:

- `permission_mode = "manual"` makes the reviewer ask for an Approval before it edits a file or runs a command.
- `isolation = "shared"` runs it in its Parent's Workspace, so it sees the change it reviews.
- `overridable = ["model"]` lets an agent that Delegates pick a cheaper or stronger model. It can't change anything else.
- `instructions` reach the Thread ahead of its first Message.

[Config files](../reference/config.md#roles-name-toml) gives what each field falls back to when you leave it out.

## 2. Pass your Harness's own settings

regent passes `model` to the Harness unchanged. Write it as your Harness takes it, with any provider prefix or reasoning suffix your setup uses. Put every other Harness setting in a `[launch]` table, shaped like this:

```toml
[launch]
args = ["--some-flag", "some-value"]
env = { SOME_VARIABLE = "1" }
```

- `args` adds flags to the Harness's command line. regent refuses a flag it sets itself, such as the model or the session, and a value with no flag before it.
- `env` adds environment variables. regent refuses names that start with `REGENT_`.

So a provider, a reasoning level, or an extension's switch reaches the Harness without regent knowing about it. Your Harness's own docs list its flags and variables.

## 3. React to events with Hooks

A `[hooks]` table runs [Hooks](../concepts/hooks.md) for this Role's Threads only. For example, this runs the `archive-when-closed.sh` script from [Compose workflows](./compose-workflows.md#_4-the-advisor) when you close a Thread's TUI, to archive the Thread unless it still has work:

```toml
[hooks.post-detach]
archive = "hooks/archive-when-closed.sh"
```

A script path is relative to regent's config directory. Compose workflows also builds a reviewer whose Hooks open it beside its Parent.

## 4. Check it

From a Project's directory, run:

```sh
regent roles
```

```text
Roles in Project demo:

general (default): The Creator's Harness, model, and Permission mode, in the Creator's Workspace. The default Role.
  …

reviewer: Reviews a change and reports problems. Edits nothing.
  harness          claude                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  model            opus                                                                                        global (/Users/you/.config/regent/roles/reviewer.toml)
  permission_mode  manual                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  isolation        shared                                                                                      global (/Users/you/.config/regent/roles/reviewer.toml)
  instructions     "Review the change you are given. Read the code and run the tests, but don't edit files."…  global (/Users/you/.config/regent/roles/reviewer.toml)
  overridable      ["model"]                                                                                   global (/Users/you/.config/regent/roles/reviewer.toml)
  born             (the Harness's default)                                                                     -
  layout           (the Project's)                                                                             -
```

Each line shows a field, its value, and the file it came from. A field in parentheses is one the Role leaves out.

If the Role has a mistake, `regent roles` lists it under **Disabled** with the file, the key, and the problem. Other Roles keep working:

```text
Disabled:
  reviewer: /Users/you/.config/regent/roles/reviewer.toml: permission_mode: Expected "manual" | "acceptEdits" | "auto" | "plan" | "dontAsk" | "bypassPermissions"
```

Fix the file and run `regent roles` again. regent reads Role files on every use, so you never restart anything.

## 5. Change it for one Project

To change a field for one Project only, add a `[roles.reviewer]` table to that Project's file, `~/.config/regent/projects/<name>.toml`:

```toml
[roles.reviewer]
model = "sonnet"
```

In that Project, `regent roles` now shows `model  sonnet  project (…)`. The other fields still come from the global file. A table for a name with no global file defines a Role that only this Project has.

## 6. Use it

```sh
regent delegate --role reviewer "Review the changes on branch fix-login against main"
regent new --role reviewer --model sonnet "Review the last three commits"
```

Your flags override any field. To make Delegates that name no Role start from this one, set `default_role = "reviewer"` in the Project's file.
