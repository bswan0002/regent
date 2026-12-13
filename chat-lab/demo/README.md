# Try Regent Chat offline

This runs the production `tui` command and a separate in-process Daemon on a temporary Unix socket. Both load the **product checkout** passed to the script. Use a trusted local checkout of the Chat PR with Node 24.15 or newer, after `vp i` there. From the lab checkout, with the product checkout at `../product`, run

```sh
node chat-lab/demo/main.mjs ../product
```

Use synthetic prompts. Each run owns an empty temporary home, config, project and state. The TUI launcher cannot start or stop a Daemon. Layouts, waits, notifications, hooks, GitHub and all four harness processes are test doubles. The launcher discards the caller's environment, including Rex, credentials and API settings. Its PATH contains only failing stubs for `rex`, `gh` and `git`. No model calls run. A normal exit removes the disposable directory.

The optional `--rapid` flag sends a much longer reply in twelve-character pieces with a four-millisecond wait between pieces. The [stress check](../measure/rapid.py) uses this mode. Keep the default for interactive review.

## Try it

- Press Enter on **atlas**. Page up into the 10,000-entry pi session. Paste multiple lines or insert a newline with Ctrl+J. Enter sends your Message to a scripted Driver. The tool event, streaming Markdown and final all travel through the real Daemon. Escape returns to Fleet.
- Press **i**. Open **editor** to handle a Claude approval. The simulated write records your decision and never creates the file.
- Open **brief** to answer a Codex Question. A real answer resumes the scripted child. Open **scout** to read a Message from an OpenCode Thread.
- Press **q** from Fleet to exit. Start a new demo to reset the Inbox.

Only atlas has a native transcript. The production pi reader pages through synthetic JSONL with parent links, tool calls and compaction markers. The other three Threads deliberately have no native history. Use their Regent Messages, finals and open requests to check the fallback. The script sends synthetic Claude hook reports directly under the fake lease. `--ascii` changes pull request glyphs only.

## Reproduce the socket checks

```sh
node chat-lab/demo/main.mjs ../product --check --rows 100000
```

This checks the recorded, live and native pages, the seam into older native entries, a Question answer, an approval denial, running and finished tool activity, streaming updates and the durable final. The update count can vary because the Daemon coalesces notifications.

## Drive a PTY

```sh
node chat-lab/demo/main.mjs ../product --serve --rows 10000
```

Keep stdin open. The first stdout line is JSON. Spawn its `argv` in a PTY using exactly its `cwd` and `env`, without merging the host environment. The command uses the no-start CLI adapter in `tui.mjs`. The fixture stays warm between clients. Close all clients before closing the server. Avoid publishing the ready line, which includes local paths.

Send one command per line. Each command except `quit` returns a JSON summary with attention kinds, approval decisions and per-Thread prompt counts. Responses take about five seconds. Wait for the terminal event you are measuring before inspecting the outcome.

| Command       | Effect                                                                          |
| ------------- | ------------------------------------------------------------------------------- |
| `stream`      | Send a fixed prompt to atlas, triggering another tool call and scripted stream. |
| `answer`      | Answer the open Question outside the TUI to exercise a stale selection.         |
| `withdraw`    | Withdraw the pending approval, leaving an expired-approval notice.              |
| `status`      | Inspect synthetic state without changing it.                                    |
| `quit` or EOF | Release the fixture and remove its temporary state.                             |
