# Delegate and walk away

Hand a task to a new Thread, leave, and come back to its answer in your Inbox. This guide assumes you have a Project, as in [Your first Thread](../get-started/first-thread.md). [Messages, Requests, and delegation](../concepts/messages-and-delegation.md) explains the terms.

## 1. Pick a Role

From the Project's directory, list the Roles you can start from:

```sh
regent roles
```

Pick one whose Permission mode lets the task run without you. A Thread in a narrower mode stops at each call outside it and waits for your Approval. The built-in `general` Role takes the Project's defaults, which allow most work. To make your own, see [Write a Role](./write-a-role.md).

## 2. Delegate the task

The Child starts with only the task text, so put everything it needs in it. If the task edits files, give the Child its own Workspace so that its edits don't collide with yours:

```sh
regent delegate --isolation isolated "Add tests for the date parser in src/dates.ts. Commit them on your branch."
```

```text
Delegated Request request-… to demo/general-1 (…), from Role general: claude, model sonnet, Permission mode auto.
Workspace: /Users/you/code/demo.regent-general-1 (isolated, branch regent/general-1).
Its Reply comes to your Inbox (`regent inbox`). `regent requests` lists open Requests.
```

Add `--role <name>` to start from another Role. For a read-only task, leave out `--isolation`, and the Child works in the Project's directory. [Projects and Workspaces](../concepts/projects-and-workspaces.md) explains the difference.

To hand out several tasks at once, give each its own argument. They start as one Batch, with a Child per task, sharing the flags:

```sh
regent delegate --isolation isolated "Fix the flaky date test." "Speed up the CSV import."
```

The Replies come to your Inbox together, as one Message, once every Child has ended. Add `--wake each` to get each Reply as it comes. To give the tasks different Roles or models, list them in a JSON file and pass `--targets <file>`, as [`regent delegate`](../reference/cli/delegate.md) describes.

## 3. Check on it

Each of these is read-only, so look as often as you like:

- `regent peek general-1` follows the Thread's turns and tool calls live. Press Ctrl-C to stop.
- `regent requests` shows the open Request and how long ago you sent it. For a Batch, `regent requests <batch>` shows every Request in it.
- `regent tui` shows the Project's Threads as a live tree. See [Watch the fleet](./watch-the-fleet.md).

## 4. Walk away

Close the terminal. The Child keeps working Headless. If it needs you, it raises an [Attention item](../concepts/attention-and-inbox.md), such as an Approval or a Question, and waits for you. To get a notification when that happens, add a `post-attention` [Hook](../reference/config.md#hooks) to `config.toml`.

## 5. Read the Reply

When the Child finishes, its final message comes to your Inbox as its Reply:

```sh
regent inbox
```

```text
2026-12-01T14:32:10.000Z  from demo/general-1
  Reply to Request request-… ("Add tests for the date parser in src/dates.ts. Commit them on your branch."):

  Added 14 tests in src/dates.test.ts and committed them on regent/general-1. All pass.
```

If it couldn't finish, the Inbox says that instead, with the reason. When you come back to several Threads at once, start with [Triage after being away](./triage.md).

To block a script until the Replies arrive instead, pass the Request or Batch id to `regent wait`:

```sh
batch=$(regent delegate --json "Fix the flaky date test." "Speed up the CSV import." | jq -r .batchId)
regent wait "$batch" --timeout 2h
```

It prints each Reply, or why a Request failed, as it ends. It exits 0 once every Request has ended, and 2 if the timeout passes first. An agent doesn't need it: its Replies arrive as Messages that Wake it.

## 6. Follow up or finish

- To ask for more, run `regent send general-1 "<text>"`. The Child keeps everything from its earlier turns.
- To review its work in person, run `regent attach general-1`.
- When you've merged its branch, run `regent archive general-1`. Regent removes the isolated Workspace if no work would be lost.
