# Roles

A role is a named preset that a new Thread starts from. It captures how a kind of agent works, such as a reviewer on a cheap model in a read-only mode, so that nobody repeats its flags.

## What a role sets

Each field is optional:

| Field             | What it sets                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `description`     | One line that tells you and your agents what the role is for                                                                       |
| `harness`         | Claude Code, pi, or Codex                                                                                                          |
| `model`           | The model the [harness](../reference/glossary.md#harness) runs                                                                     |
| `effort`          | How hard the model thinks, in the harness's own words, such as `high`                                                              |
| `permission_mode` | What the Thread may do without asking                                                                                              |
| `isolation`       | Whether a [child](../reference/glossary.md#child) shares its [parent](../reference/glossary.md#parent)'s workspace or gets its own |
| `layout`          | The command that places the Thread's TUI in Rex when you [attach](../reference/glossary.md#attach) it                              |
| `instructions`    | Standing instructions the Thread gets before its first Message                                                                     |
| `overridable`     | Which of these fields an agent may change when it [delegates](../reference/glossary.md#delegate) with this role                    |
| `reply`           | Who gets a child's Reply when the delegate doesn't say: any of `parent`, `creator`, and `human`, or `[]` for nobody                |
| `[launch]`        | Extra arguments and environment for the harness itself                                                                             |
| `[hooks]`         | [Hooks](./hooks.md) that run only for Threads started from this role                                                               |

When a role leaves out the harness, model, effort, or permission mode, the new Thread takes them from the Thread that creates it, unless that Thread creates it in another [project](../reference/glossary.md#project) or under another parent. A child on another harness doesn't take its creator's model or effort. Then the project's defaults apply. Last come Regent's own harness and permission mode, and the harness's own default model and effort.

Flags on `regent new` and `regent delegate` override the role's fields. An agent that delegates may change only the fields the role lists as `overridable`. You may change any of them. Anyone may choose the parent and the `reply`, whatever `overridable` lists.

## The built-in role is `general`

Regent ships one role, `general`. It sets no harness, model, effort, or permission mode, so a Thread made from it gets them as above, in a shared workspace. `general` is the default when you name no role. A project can choose a different default for delegates with `default_role`.

## Role files come from two places

- **Global**. One file per role, at `roles/<name>.toml` in Regent's config directory (`~/.config/regent` by default). Every project sees it.
- **Project**. A `[roles.<name>]` table in the project's file. It overrides the global role of the same name key by key, or defines a role only that project has.

When both set a field, the project's value wins. A project's `[launch]` replaces the global table whole, and its entry for a [hook](../reference/glossary.md#hook) event replaces the global role's entry for that event. A global `general.toml` replaces the built-in `general`.

Regent reads role files on every use, so an edit takes effect on the next command. A role with a mistake is disabled on its own, and other roles keep working.

## A role's hooks shape how its Threads behave

A role's `[hooks]` run for its Threads only, after global and project hooks. For example, a reviewer role's hooks can open each reviewer beside its parent. See [Compose workflows](../guides/compose-workflows.md).

## Check where a field came from

`regent roles` lists the roles a project's Threads can start from. For each field, it shows where the value came from: built in, a global role file, or the project file. A disabled role is listed with the file, the key, and the problem, so you can fix it.

## What you can do

| To                                           | Run                                        |
| -------------------------------------------- | ------------------------------------------ |
| See the roles and where each field came from | `regent roles`                             |
| Start a Thread from a role                   | `regent new --role <name>`                 |
| Delegate to a child with a role              | `regent delegate --role <name> <task>`     |
| Override one field for one Thread            | `regent new --role <name> --model <model>` |

To write your own, see [Write a role](../guides/write-a-role.md).
