# Roles

A Role is a named preset that a new Thread starts from. It captures how you want a kind of agent to work, such as a reviewer on a cheap model in a read-only mode, so that you and your agents don't repeat the same flags every time.

## What a Role sets

Each field is optional:

| Field             | What it sets                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `description`     | One line that tells you and your agents what the Role is for                              |
| `harness`         | Claude Code, pi, or Codex                                                                 |
| `model`           | The model the Harness runs                                                                |
| `permission_mode` | What the Thread may do without asking                                                     |
| `born`            | Whether a new session starts in a hidden TUI or Headless. See [Harnesses](./harnesses.md) |
| `isolation`       | Whether a Child shares its Parent's Workspace or gets its own                             |
| `layout`          | The command that places the Thread's TUI in Rex when you Attach it                        |
| `instructions`    | Standing instructions the Thread gets before its first Message                            |
| `overridable`     | Which of these fields an agent may change when it Delegates with this Role                |
| `[launch]`        | Extra arguments and environment for the Harness itself                                    |

When a Role leaves out the Harness, model, or Permission mode, the new Thread takes them from the Thread that creates it. Then the Project's defaults apply, then regent's own.

Flags on `regent new` and `regent delegate` override the Role's fields. An agent that Delegates may change only the fields the Role lists as `overridable`. You may change any of them.

## The built-in Role is `general`

regent ships one Role, `general`. A Thread made from it uses its creator's Harness, model, and Permission mode, and works in its creator's Workspace. `general` is the default when you name no Role. A Project can choose a different default for Delegates with `default_role`.

## Role files come from two places

- **Global**. One file per Role, at `roles/<name>.toml` in regent's config directory (`~/.config/regent` by default). Every Project sees it.
- **Project**. A `[roles.<name>]` table in the Project's file. It overrides the global Role of the same name key by key, or defines a Role only that Project has.

When both set a field, the Project's value wins. `[launch]` is the exception to key-by-key merging: a Project that sets it replaces the global table whole. A global `general.toml` replaces the built-in `general`.

regent reads Role files every time it uses them, so an edit takes effect on the next command. A Role with a mistake is disabled on its own, and other Roles keep working.

## What you'll see

`regent roles` lists the Roles a Project's Threads can start from. For each field, it shows where the value came from: built in, a global Role file, or the Project file. A disabled Role is listed with the file, the key, and the problem, so you can fix it.

## What you can do

| To                                           | Run                                        |
| -------------------------------------------- | ------------------------------------------ |
| See the Roles and where each field came from | `regent roles`                             |
| Start a Thread from a Role                   | `regent new --role <name>`                 |
| Delegate to a Child with a Role              | `regent delegate --role <name> <task>`     |
| Override one field for one Thread            | `regent new --role <name> --model <model>` |

To write your own, see [Write a Role](../guides/write-a-role.md).
