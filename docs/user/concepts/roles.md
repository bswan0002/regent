# Roles

A role is a named preset that a new [Thread](../reference/glossary.md#thread) starts from. It captures how a kind of agent works, such as a read-only reviewer.

## What a role sets

Each field is optional:

| Field             | What it sets                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `description`     | One line that tells you and your agents what the role is for                                                                       |
| `harness`         | The [harness](../reference/glossary.md#harness): Claude Code, pi, Codex, or OpenCode                                               |
| `model`           | The model the harness runs                                                                                                         |
| `effort`          | How hard the model thinks, in the harness's own words                                                                              |
| `permission_mode` | The [permission mode](../reference/glossary.md#permission-mode): what the Thread may do without asking                             |
| `isolation`       | Whether a [child](../reference/glossary.md#child) shares its [parent](../reference/glossary.md#parent)'s workspace or gets its own |
| `layout`          | The command that places the Thread's TUI in Rex when you [attach](../reference/glossary.md#attach) it                              |
| `instructions`    | Standing instructions the Thread gets with its first prompt, typed or a [Message](../reference/glossary.md#message)                |
| `attach`          | Whether a new Thread opens straight in its TUI                                                                                     |
| `parent`          | Whether an agent becomes its new Thread's parent                                                                                   |
| `reply`           | Who gets a child's [Reply](../reference/glossary.md#reply) when the [create](../reference/glossary.md#create) doesn't say          |
| `[launch]`        | Extra arguments and environment for the harness itself                                                                             |
| `[hooks]`         | [Hooks](../reference/glossary.md#hook) that run only for Threads started from this role                                            |

When a role leaves out the harness, model, effort, or permission mode, the new Thread usually takes the creating Thread's. Then come the [project](../reference/glossary.md#project)'s defaults, then Regent's and the harness's own.

These are defaults. A create can override all but the description, `[hooks]`, and launch environment, whether you or an agent runs it. A role's model and effort suit its own harness, so give both when you change the harness.

## The built-in role is `general`

Regent ships one role, `general`. It sets no harness, model, effort, or permission mode, and shares its parent's workspace. It's the default when you name no role, unless a project sets `default_role`.

## Role files come from two places

- **Global**. One file per role, at `roles/<name>.toml` in Regent's config directory (`~/.config/regent` by default). Every project sees it.
- **Project**. A `[roles.<name>]` table in the project's file. It overrides the global role of the same name key by key, or defines a role only that project has.

When both set a field, the project's value wins. A global `general.toml` replaces the built-in `general`. A role's instructions can be in [a file of their own](../reference/config.md#instructions-file).

An edit applies at the next command. A mistake disables only its role.

## A role's hooks shape how its Threads behave

A role's `[hooks]` run for its Threads only, after global and project hooks: a reviewer role's hooks can open each reviewer beside its parent. See [Compose workflows](../guides/compose-workflows.md).

## Check where a field came from

`regent roles` lists the roles a project's Threads can start from. Each field shows its source: built in, a global role file, or the project file. `regent hooks` shows where hooks come from. A disabled role is listed with the file, the key, and the problem.

## What you can do

| To                                           | Run                                           |
| -------------------------------------------- | --------------------------------------------- |
| See the roles and where each field came from | `regent roles`                                |
| Start a Thread from a role                   | `regent create --role <name>`                 |
| Hand a task to a Thread with a role          | `regent create --role <name> <task>`          |
| Override one field for one Thread            | `regent create --role <name> --model <model>` |

To write your own, see [Write a role](../guides/write-a-role.md).
