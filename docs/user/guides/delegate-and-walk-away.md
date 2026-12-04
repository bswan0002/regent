# Delegate and walk away

Hand a task to a new Thread, leave, and come back to its answer in your [inbox](../reference/glossary.md#inbox). This guide assumes you have a [project](../reference/glossary.md#project), as in [Your first Thread](../get-started/first-thread.md). [Messages, Requests, and delegation](../concepts/messages-and-delegation.md) explains the terms.

## 1. Pick a role

From the project's directory, list the [roles](../reference/glossary.md#role) you can start from:

```sh
regent roles
```

Pick one whose [permission mode](../reference/glossary.md#permission-mode) lets the task run without you. A Thread in a narrower mode stops at each call outside it and waits for your [approval](../reference/glossary.md#approval). The built-in `general` role takes the project's defaults, which allow most work. To make your own, see [Write a role](./write-a-role.md).

## 2. Delegate the task

The [child](../reference/glossary.md#child) starts with only the task text, so put everything it needs in it. If the task edits files, give the child its own workspace so that its edits don't collide with yours:

```sh
regent delegate --isolation isolated "Add tests for the date parser in src/dates.ts. Commit them on your branch."
```

```text
Delegated Request request-… to demo/general-1 (…), from role general: claude, model sonnet, permission mode auto.
Workspace: /Users/you/code/demo.regent-general-1 (isolated, branch regent/general-1).
Its Reply comes to your inbox (`regent inbox`). `regent requests` lists open Requests.
```

Add `--role <name>` to start from another role. For a read-only task, leave out `--isolation`, and the child works in the project's directory. [Projects and workspaces](../concepts/projects-and-workspaces.md) explains the difference.

To hand out several tasks at once, give each its own argument. They start as one [batch](../reference/glossary.md#batch), with a child per task, sharing the flags:

```sh
regent delegate --isolation isolated "Fix the flaky date test." "Speed up the CSV import."
```

The Replies come to your inbox together, as one Message, once every child has ended. Add `--wake each` to get each Reply as it comes. To give the tasks different roles or models, list them in a JSON file and pass `--targets <file>`, as [`regent delegate`](../reference/cli/delegate.md) describes.

## 3. Check on it

Each of these is read-only, so look as often as you like:

- `regent peek general-1` follows the Thread's turns and tool calls live. Press Ctrl-C to stop.
- `regent requests` shows the open Request and how long ago you sent it. For a batch, `regent requests <batch>` shows every Request in it.
- `regent tui` shows the project's Threads as a live tree. See [Watch the fleet](./watch-the-fleet.md).

## 4. Walk away

Close the terminal. The child keeps working [headless](../reference/glossary.md#headless). If it needs you, it raises an [attention item](../concepts/attention-and-inbox.md), such as an approval or a [question](../reference/glossary.md#question), and waits for you. To get a notification when that happens, add a `post-attention` [hook](../reference/config.md#hooks) to `config.toml`.

## 5. Read the Reply

When the child finishes, its final message comes to your inbox as its Reply:

```sh
regent inbox
```

```text
2026-12-01 14:32:10  from demo/general-1
  Reply to Request request-… ("Add tests for the date parser in src/dates.ts. Commit them on your branch."):

  Added 14 tests in src/dates.test.ts and committed them on regent/general-1. All pass.
```

If it couldn't finish, the inbox says that instead, with the reason. When you come back to several Threads at once, start with [Triage after being away](./triage.md).

To block a script until the Replies arrive instead, pass the Request or batch id to `regent wait`:

```sh
batch=$(regent delegate --json "Fix the flaky date test." "Speed up the CSV import." | jq -r .batchId)
regent wait "$batch" --timeout 2h
```

It prints each Reply, or why a Request failed, as it ends. It exits 0 once every Request has ended, and 2 if the timeout passes first. An agent doesn't need it: its Replies arrive as Messages that wake it.

## 6. Follow up or finish

- To ask for more, run `regent send general-1 "<text>"`. The child keeps everything from its earlier turns.
- To review its work in person, run `regent attach general-1`.
- To set it aside until its branch is merged, run `regent settle general-1`. `regent list` leaves it out, and it keeps its workspace. A Message you send brings it back. A role can settle each child once it replies: see [Settle a worker when it replies](../concepts/hooks.md#settle-a-worker-when-it-replies).
- When you've merged its branch, run `regent archive general-1`. Regent removes the isolated workspace if no work would be lost.
