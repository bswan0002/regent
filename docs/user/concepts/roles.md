# Roles

A role is a named preset that a new Thread starts from. It captures how a kind of agent works, such as a reviewer on a cheap model in a read-only mode, so nobody repeats its flags.

## What a role sets

Each field is optional:

| Field             | What it sets                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `description`     | One line that tells you and your agents what the role is for                                                                       |
| `harness`         | Claude Code, pi, Codex, or OpenCode                                                                                                |
| `model`           | The model the [harness](../reference/glossary.md#harness) runs                                                                     |
| `effort`          | How hard the model thinks, in the harness's own words                                                                              |
| `permission_mode` | What the Thread may do without asking                                                                                              |
| `isolation`       | Whether a [child](../reference/glossary.md#child) shares its [parent](../reference/glossary.md#parent)'s workspace or gets its own |
| `layout`          | The command that places the Thread's TUI in Rex when you [attach](../reference/glossary.md#attach) it                              |
| `instructions`    | Standing instructions the Thread gets before its first Message                                                                     |
| `attach`          | Whether a new Thread opens straight in its TUI                                                                                     |
| `overridable`     | Which of these fields an agent may change when it [creates](../reference/glossary.md#create) a Thread with this role               |
| `reply`           | Who gets a child's Reply when the create doesn't say: any of `parent`, `creator`, and `human`, or `[]` for nobody                  |
| `[launch]`        | Extra arguments and environment for the harness itself                                                                             |
| `[hooks]`         | [Hooks](./hooks.md) that run only for Threads started from this role                                                               |

When a role leaves out the harness, model, effort, or permission mode, the new Thread takes the creating Thread's, unless it is created in another [project](../reference/glossary.md#project), under another parent, or, for model and effort, on another harness. Then come the project's defaults, then Regent's and the harness's own.

Flags on `regent create` override these fields. An agent that creates a Thread may change only the fields the role lists as `overridable`. You may change any of them. Anyone may choose the parent and the `reply`, whatever `overridable` lists.

## The built-in role is `general`

Regent ships one role, `general`. It sets no harness, model, effort, or permission mode, so a Thread made from it takes them as above, in a shared workspace. `general` is the default when you name no role. A project can choose a different default with `default_role`.

## Role files come from two places

- **Global**. One file per role, at `roles/<name>.toml` in Regent's config directory (`~/.config/regent` by default). Every project sees it.
- **Project**. A `[roles.<name>]` table in the project's file. It overrides the global role of the same name key by key, or defines a role only that project has.

When both set a field, the project's value wins. A project's `[launch]` replaces the global table whole, and its entry for a [hook](../reference/glossary.md#hook) event replaces the global role's entry for that event. A global `general.toml` replaces the built-in `general`.

Regent rereads role files on every use, so an edit applies at the next command. A role with a mistake is disabled alone; other roles keep working.

## A role's hooks shape how its Threads behave

A role's `[hooks]` run for its Threads only, after global and project hooks: a reviewer role's hooks can open each reviewer beside its parent. See [Compose workflows](../guides/compose-workflows.md).

## Check where a field came from

`regent roles` lists the roles a project's Threads can start from. Each field shows its source: built in, a global role file, or the project file. Hooks show only their events: `regent hooks` shows their sources. A disabled role is listed with the file, the key, and the problem, so you can fix it.

## What you can do

| To                                           | Run                                           |
| -------------------------------------------- | --------------------------------------------- |
| See the roles and where each field came from | `regent roles`                                |
| Start a Thread from a role                   | `regent create --role <name>`                 |
| Hand a task to a Thread with a role          | `regent create --role <name> <task>`          |
| Override one field for one Thread            | `regent create --role <name> --model <model>` |

To write your own, see [Write a role](../guides/write-a-role.md).
