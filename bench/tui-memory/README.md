# TUI memory and Chat latency (#929)

Does a long-lived `regent tui` grow in memory, or open Chats more slowly, as it visits Threads
with long transcripts? #924 saw the TUI's RSS rise from 208 to 315 MiB over ~315 Chat visits,
with flat latency. This benchmark separates retained heap from RSS, and empty from populated
histories.

## What it does

- A real `regent tui` (from source) runs in a dedicated Rex session, started with
  `node --inspect=127.0.0.1:<free port>`. The run connects to the inspector to force full GCs and
  read `process.memoryUsage()`, and with `--snapshot` to take heap snapshots.
- It drives the TUI by keys (`rex send-key`). A visit selects a Thread in the Fleet, opens its Chat
  (`enter`), and leaves (`escape`). The timings run from the key to the screen
  (`rex capture`) showing the Chat's newest line, and back to the Fleet. The `scroll` phase also
  pages back eight times in each visit, which loads older history pages.
- Each phase starts a fresh TUI, does 10 warmup visits, then visits its Threads round-robin. Every
  `--every` visits it records memory as found, then after two forced GCs. With `--passive`, it
  records memory as found and never forces a GC.
- `tui.chat_enter` and `tui.chat_leave` run `sh -c 'cat >/dev/null'`, so every visit spawns two
  children, as #924's chat-zoom runs did. `--no-hooks` turns them off.

Phases (`--only` names):

| phase       | Threads                                                                           |
| ----------- | --------------------------------------------------------------------------------- |
| `empty`     | A pi session with no turns, and one Request with its reply                        |
| `populated` | 400 synthetic turns (~2.8 MB of session file) and 10 Regent Messages with replies |
| `scroll`    | The same as `populated`, and each visit pages back 8 times                        |

## Fixtures and privacy

`fixture.ts` writes pi session files from a fixed vocabulary and seeded PRNG. A turn is a prompt,
1–3 bash tool calls with their results, and a Markdown answer (paragraphs, a list, a code fence).
Nothing is read from a real transcript. The fake pi is `../rex-hooks/fake-pi.ts`: with
`FAKE_PI_SESSION_DIR` set it reports `$FAKE_PI_SESSION_DIR/$REGENT_THREAD.jsonl` as its session
file, and the run writes the fixture there after the Thread's first turn.

Isolation and cleanup are as in `../rex-hooks`: a fresh `REGENT_STATE_DIR` and
`REGENT_CONFIG_DIR`, its own Daemon, `SHELL=/usr/bin/true` so the fake pi wins, and a Rex session
`bench929-<pid>` that the run kills on exit, SIGINT, or SIGTERM. `leftovers.json` records what was
left. Heap snapshots stay in the temp dir (`--keep`), never in `results/`.

## Run it

Needs macOS, a running Rex server (`rex whoami`), and `vp i` done in the checkout.

```sh
node bench/tui-memory/run.ts --out /tmp/tui-929                # 3 phases × 600 visits, ~16 min
node bench/tui-memory/run.ts --only populated --passive --visits 1000 --every 50 --out /tmp/tui-929-passive
node bench/tui-memory/run.ts --quick --out /tmp/tui-929-q      # a few minutes, for a smoke test
node bench/tui-memory/run.ts --only populated --snapshot --keep  # start and end heap snapshots
node bench/tui-memory/report.ts /tmp/tui-929 > report.md
```

`--explore` creates the Threads, opens the TUI, and prints its Rex block, for poking by hand. It
ends when you kill its Rex session.

## Limits

- The inspector is attached for the whole run. Forced GCs every `--every` visits change when V8
  collects; `--passive` shows the uncollected curve.
- The timings include one `rex capture` poll, about ±12 ms.
- A snapshot inflates RSS for the rest of the process's life. Don't read RSS from a `--snapshot`
  run.
- The fake pi is idle during visits, so no live streaming events reach an open Chat.
