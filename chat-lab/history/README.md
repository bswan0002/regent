# Native history benchmark

From this lab checkout, point the script at a trusted production checkout with the Chat readers and its dependencies installed with `vp i`. Node 24.23.0 ran this sample.

```sh
node chat-lab/history/bench.mjs /path/to/regent-with-chat
```

The script creates generated sessions in one new temporary directory and removes it on exit. No credentials, real session files, server, harness CLI, renderer or network are needed. It imports the production harness registry entries and calls each entry's `history` function directly. It writes JSON to stdout.

Each fixture has 10,000 alternating user and assistant messages with the same Unicode body and unique sequence number. Claude and pi have linear parent chains. Codex and OpenCode use the minimal tables and indexes from the adapter tests. The OpenCode fixture also includes a hidden reasoning part per assistant message. The script checks every text, timestamp, role and position as it walks backwards through 157 pages per harness. Missing, duplicate and reordered messages fail this check.

## Sample results

Native reader commits `17336228` and `d1c8f71d`, Apple silicon, macOS, Node 24.23.0. All times are milliseconds. [Raw samples in execution order](results.json) include file sizes.

| Reader      | First call | Warm p50 | Warm p95 | Warm max | Mean CPU per warm call |
| ----------- | ---------: | -------: | -------: | -------: | ---------------------: |
| Claude Code |      5.764 |    0.905 |    1.229 |    2.989 |                  1.423 |
| pi          |      1.919 |    0.855 |    1.966 |    3.020 |                  1.889 |
| Codex       |      3.023 |    0.634 |    0.776 |    1.795 |                  0.731 |
| OpenCode    |      2.293 |    0.837 |    0.992 |    1.459 |                  0.876 |

The first call includes any lazy module load after importing all four registry entries into the same process. The harnesses run serially in table order and can reuse shared modules. Five warmups precede 100 timed reads of each newest 64-item page. Percentiles use nearest rank. Process CPU includes all Node threads, including I/O workers and garbage collection. The comparison excludes fixture creation and full traversal. Newly generated data is likely in filesystem cache. These timings measure only the reader. They exclude process startup, Daemon transport, reconciliation, terminal writes and visible frames.

## Separate compatibility probes

These were run in a disposable environment with synthetic inputs. They are outside this benchmark and need no live agent run.

- Claude Agent SDK 0.3.332 `getSessionMessages` selected the same branch from generated JSONL as the adapter.
- pi 1.10.0 `SessionManager` wrote a branched transcript. The reader retained the selected user prompt, tool name, compaction marker and assistant reply. The discarded answer, thinking, tool arguments and result stayed hidden.
- Codex CLI 0.177.3 `app-server` indexed a synthetic rollout in a scratch home. Listing and reading it did not populate a projection for a thread never written by a live recorder. The JSONL fallback returned both visible messages. Separately, generated rows in the installed binary's migrated `thread_items` schema passed the same full traversal.
- OpenCode 2.4.6 `debug paths` confirmed the storage location in an isolated home. Synthetic sessions using the release's `packages/core/src/database/schema.gen.ts` tables and indexes passed the full traversal.

For negative cases including active WAL reads, hidden messages, appends between pages, reverts and missing transcripts, run `vp test run test/nativeHistory.test.ts` in the production checkout. The probes do not exercise paid turns, a live account, all possible legacy schemas, or concurrent live rendering.
