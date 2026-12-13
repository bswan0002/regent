# Chat evidence

[Try the apps](../README.md) · [Production screenshots](screens) · [Scratch Rex captures](rex) · [Native readers](../history/README.md)

## Renderer comparison

Each pair is p50 / p95, nearest rank. Times are milliseconds. CPU is total user plus system time for the child across the same scripted session. Peak resident memory is in MiB. [Samples](contenders.json) also cover paste, send, back, reopen, return to Fleet and terminal output in KiB.

macOS arm64, Node 24.23.0 unless listed, Node 26.15.0 for FFI, Bun 1.4.5, Ink 8.0.0, OpenTUI Core 0.9.17, pi-tui 1.10.0, tui 0.5.0 and scriptc 0.5.2. Ten serial rounds, rotating runtime order, two sizes per runtime. All 120 child sessions met the screen checks. Per runtime and size, 10 cold starts, 10 first opens, 70 typed keys, 40 scrolls and 20 resizes. Small-sample p95 for 10 measurements equals their maximum. Process-cold runs can have a warm filesystem cache.

The PTY clock starts before fork. Each action starts just before input or a resize ioctl. The reader samples monotonic time at received byte chunks. The offline xterm replay finds the first chunk where the resulting cells meet the condition, such as the right Thread, newest sample and visible caret. The first Fleet requires real rows. The simulated stream advances every 50 ms. The resize path is 48×22 → 114×31 → 42×20. We measure when terminal output suffices to reconstruct content. This cannot establish physical display time, GPU paint, monitor refresh or compositor latency. A process writing a control sequence alone does not satisfy a content check.

### 10,000 records

| Renderer             |   First Fleet |        Open |        Type |      Scroll |      Resize |             CPU |      Peak MiB |
| -------------------- | ------------: | ----------: | ----------: | ----------: | ----------: | --------------: | ------------: |
| Ink 8, Node 24       | 224.5 / 234.6 | 17.7 / 29.8 | 14.5 / 27.8 | 14.7 / 37.2 | 24.3 / 50.0 | 1083.4 / 1190.9 | 124.5 / 127.8 |
| OpenTUI, Bun         |   88.8 / 99.0 | 12.9 / 17.7 |  7.9 / 21.4 |  4.7 / 18.1 | 10.4 / 20.6 |   489.6 / 523.2 |   87.6 / 88.8 |
| OpenTUI, Node 26 FFI | 145.0 / 154.8 |  6.0 / 13.1 |  4.7 / 17.6 |  5.7 / 11.6 |  8.8 / 20.4 |   420.4 / 452.7 | 123.3 / 127.3 |
| pi-tui, Node 24      | 125.7 / 144.9 |  8.7 / 14.5 |   3.2 / 6.1 |   3.6 / 6.1 |  5.2 / 17.9 |   360.1 / 381.6 |   79.2 / 81.1 |
| Vercel, Node 24      | 146.9 / 151.9 |  8.1 / 13.0 |   2.6 / 5.9 |   3.2 / 5.2 |   4.5 / 8.5 |   405.9 / 431.3 |  99.9 / 103.1 |
| Vercel, native       |   35.6 / 42.4 | 19.6 / 24.0 | 13.3 / 34.4 | 22.2 / 32.2 | 13.2 / 32.5 |   802.9 / 851.9 |     9.5 / 9.8 |

### 100,000 records

| Renderer             |   First Fleet |        Open |        Type |      Scroll |      Resize |             CPU |      Peak MiB |
| -------------------- | ------------: | ----------: | ----------: | ----------: | ----------: | --------------: | ------------: |
| Ink 8, Node 24       | 218.2 / 239.6 | 16.2 / 24.4 | 13.9 / 23.6 | 13.8 / 33.7 | 31.8 / 53.2 | 1114.7 / 1132.2 | 145.8 / 147.9 |
| OpenTUI, Bun         | 108.0 / 119.2 | 10.9 / 15.8 |  5.1 / 16.2 |  5.9 / 18.0 |  7.2 / 16.7 |   493.2 / 553.4 |   96.9 / 98.3 |
| OpenTUI, Node 26 FFI | 145.4 / 163.5 |  7.9 / 11.3 |  5.5 / 19.2 |  4.9 / 11.3 |  8.7 / 22.7 |   446.2 / 461.4 | 137.2 / 142.9 |
| pi-tui, Node 24      | 131.3 / 153.8 |  7.2 / 15.7 |  2.8 / 10.7 |   4.0 / 9.3 |  6.7 / 13.4 |   417.6 / 470.1 | 102.0 / 104.6 |
| Vercel, Node 24      | 149.2 / 159.5 |  9.1 / 15.4 |   2.8 / 5.2 |   3.3 / 5.0 |  5.2 / 15.7 |   435.2 / 449.5 | 114.6 / 121.5 |
| Vercel, native       |   56.5 / 66.2 | 19.8 / 24.0 | 17.9 / 33.8 | 15.6 / 31.8 | 14.0 / 37.9 |   822.9 / 886.6 |   29.4 / 29.7 |

## Integrated Chat

The [demo](../demo/README.md) uses a real socket, four simulated Drivers, Regent Messages and finals, and a pi JSONL file. Each trial starts a fresh UI and a fresh fixture. Fixture creation is outside the timing. The timer for a warm open starts at Enter in an already displayed Fleet. Separate checks identify an editable shell, the Regent reply and the native route. Tests include seven keys under streaming, a two-line bracketed paste, four scrolls, two resizes and returning to the Inbox. CPU and peak memory cover the UI child. The production and miniature workloads are different.

All 30 trials on [the production checkout](https://github.com/bswan0002/regent/commit/f0ac1ecd058f742376e4498ee1925e5214125893) passed every screen check. The two history sizes alternated first position over 15 rounds. [Raw measurements](production.json) include paste, send acknowledgement, tool, stream, jump to latest, Inbox switching and byte counts. The demo intentionally delays tools and tokens. The Regent reply appeared before the native marker. Each has a separate timing below.

| Action                          | Samples per size |  10,000 records | 100,000 records |
| ------------------------------- | ---------------: | --------------: | --------------: |
| Cold process to populated Fleet |               15 |   474.5 / 480.4 |   472.6 / 480.8 |
| Enter to editable Chat          |               15 |     13.7 / 14.2 |     13.6 / 14.5 |
| Enter to Regent reply           |               15 |     30.8 / 33.1 |     30.4 / 32.9 |
| Enter to native history         |               15 |     47.7 / 49.8 |     47.2 / 50.1 |
| Keystroke while streaming       |              105 |     10.0 / 20.9 |      9.7 / 21.8 |
| Page Up                         |               60 |      8.9 / 23.4 |      9.3 / 23.5 |
| Resize                          |               30 |     18.7 / 28.1 |     18.9 / 32.0 |
| Escape to Fleet                 |               30 |     39.7 / 49.5 |     38.4 / 46.8 |
| Reopen with draft and history   |               15 |     33.6 / 43.6 |     32.4 / 42.4 |
| Inbox to approval details       |               15 |     28.5 / 39.9 |     28.8 / 35.2 |
| Escape to selected Inbox row    |               15 |     39.0 / 48.1 |     40.7 / 45.1 |
| CPU ms per UI process           |               15 | 2020.2 / 2096.1 | 2057.6 / 2102.1 |
| Peak MiB per UI process         |               15 |   233.0 / 239.7 |   233.2 / 241.6 |

### Typing during fast output

In the [rapid test](../measure/rapid.py), a synthetic Driver streams thirty sections in chunks of up to twelve UTF-16 units with a four-millisecond wait between chunks. The UI starts with 100,000 records in a 114×31 pane. We enter 60 characters at 65 ms intervals while text arrives. We check the entire draft, the last section and exactly one final marker.

Six pairs of runs alternated which build came first. [The earlier build](https://github.com/bswan0002/regent/commit/577bf2c6bd2027c24b2c58de675a31fcdafc8b99) predates pacing stream replacements and raising the input frame limit. [The review build](https://github.com/bswan0002/regent/commit/f0ac1ecd058f742376e4498ee1925e5214125893) also includes subsequent input and Question fixes. These results compare the complete builds. They cannot isolate the effect of one change.

We count distinct draft lengths observed across 360 keys. If the terminal receives more than one character together, each keystroke uses the first chunk that includes it. Keystroke time is p50 / p95 over those 360 measurements. Other pairs cover six processes, so p95 is the maximum. Final time includes the scripted delays.

| Build                               | Draft lengths |      Key ms |       UI CPU ms |      Peak MiB |    Output KiB | Send to final ms |
| ----------------------------------- | ------------: | ----------: | --------------: | ------------: | ------------: | ---------------: |
| [Earlier build](rapid-control.json) |           360 | 17.3 / 23.1 | 4157.4 / 4276.4 | 322.2 / 404.3 | 231.1 / 238.8 |  5222.3 / 5244.9 |
| [Review build](rapid-product.json)  |           360 |  7.6 / 24.3 | 3293.0 / 3399.1 | 249.9 / 259.4 | 160.1 / 162.2 |  5289.2 / 5341.0 |

All 360 individual drafts were visible in each build. Median key latency fell from 17.3 to 7.6 ms and median UI CPU fell 21%. The p95 key time rose from 23.1 to 24.3 ms. Median peak memory fell by 72 MiB. Median time to the last marker rose by 67 ms over the five-second stream. This is a local comparison, and timings vary with scheduling.

### Reading and sustained use

[Deep reading](deepread.json) on `f0ac1ecd` held the first ten visible transcript lines through tool completion, the final answer and a 100×60 → 42×24 → 100×60 resize. Over another 112 Page Ups we saw 453 distinct route replies in order without a missing route, crossing the retained history window and a compaction. Ctrl+L returned to the new final. The two-line Japanese and Latin draft survived the entire visit, Escape and reopening.

[Thirty minutes](soak.json) on development revision `673e5a2c` exercised sixty scripted turns against a 100,000-entry pi file. Each turn included typing during a stream, wheel and Page Up, 42×22 → 114×31 → 42×22 and jumping back to the latest answer. Every fifth turn included Escape and reopening. The checks counted 60 replies, 60 successful edits and resize cycles, twelve restored drafts and a clean exit. The UI child peaked at 237.5 MiB and used 68.4 seconds of CPU over 1,800 seconds including idle waits. Memory rose from 180 MiB after the first turn to 233 MiB after the last. These samples cannot rule out growth over a longer session.

[A second half hour](soak-shipped.json) on the first published revision `2e032b99` passed the same checks. The UI used 63.1 seconds of CPU, peaked at 241.0 MiB and finished at 232.2 MiB. These two endurance runs predate the most recent input and streaming changes.

The socket regression in `test/tui.test.ts` cuts a synthetic Chat connection during a text delta, completes the turn during the outage and checks the recovered view for one answer and an intact draft. The Driver receives no extra prompt.

## Screens and interaction

The [visual walkthrough](screens/README.md) pairs the most useful frames. The PNGs are rendered from PTY cells with a fixed palette. The [narrow draft](screens/03-paste.png) and [caret after Left](screens/04-left.png) cover a multiline paste with Japanese text. Compare [reading](screens/06-scroll.png) with [wide](screens/07-resize.png), then [streaming](screens/10-stream.png), [narrow again](screens/12-resize.png), [completion](screens/13-settle.png), [back](screens/14-back.png) and [reopen](screens/15-reopen.png). A second sequence shows [Inbox](screens/17-inbox.png), [approval](screens/18-approval.png), [confirmation](screens/19-choice.png), [Question](screens/22-question.png), [answer](screens/24-respond.png) and [the remaining Message](screens/26-message.png).

The separate [narrow replay](sidebar.json) covers 36×20, 34×16 and 28×11. It decodes one OSC 52 request. The two lines of TypeScript preserve `"NFKC"` across a soft wrap without gutters. Ctrl+O twice, with a page of help in between, returned to identical transcript and draft cells. One session approval was cancelled. A subsequent choice was withdrawn before Enter. The Driver received zero approval answers. The Question received one answer while the separate Message draft stayed unsent.

An undisplayed scratch Rex session used two blocks. A Fleet click zoomed the correct block, a multiline draft survived Escape and reopening, the next click targeted a different Thread, both visits restored their own zoom, and an already zoomed pane stayed zoomed. The [text captures](rex) retain their 80×24 layout, with trailing padding removed. That harness does not simulate an attached desktop client resizing its pane. The PTY runs cover arbitrary sizes separately. No desktop screenshots, unrelated pane text, live transcripts or model calls are used.

## CLI startup

A separate [20-pair sample](startup.json) alternated checkout order for `bin/regent.ts --version` after one warmup each. It measures fork through process exit. Baseline `e179bded` took 428 ms median and 449 ms p95. The isolated import split `7d75ff7c` took 289 ms median and 311 ms p95. The trace resolves `cli/main → cli/inbox → tui/inbox → tui/line → ink`, plus a second route via the interactive TUI's command helpers. Splitting the pure Inbox model and deferring view imports reduced 932 resolved modules to 383 in that experiment. The integrated version at `f31db87c` resolves 384 and loads no Ink for `--version`. These results concern process launch only.

## Reproduce

From the lab root after the [installs](../README.md), point `product` at a trusted Chat checkout. Run each timing command on a quiet host and wait for it to finish before the next. Use Python 3 on macOS or Linux. The optional Rex script requires Rex already running and `jq` available. It targets a new undisplayed session explicitly.

```sh
product=../product
out=$(mktemp -d)
node --import ./chat-lab/measure/imports.mjs bin/regent.ts --version
python3 chat-lab/measure/startup.py . "$product"
node chat-lab/history/bench.mjs "$product"
SIZES=10000,100000 python3 chat-lab/measure/ptyrun.py 10 ink opentui pi vercel > "$out/spikes.jsonl"
node chat-lab/measure/replay.mjs "$out/spikes.jsonl"
python3 chat-lab/measure/productbench.py "$product" 15 > "$out/product.jsonl"
node chat-lab/measure/productbench.mjs "$out/product.jsonl"
python3 chat-lab/measure/rapid.py "$product" 6 > "$out/rapid.jsonl"
node chat-lab/measure/rapid.mjs "$out/rapid.jsonl"
python3 chat-lab/measure/product.py "$product" > "$out/screens.jsonl"
node chat-lab/measure/screens.mjs "$out/screens.jsonl" "$out/png"
python3 chat-lab/measure/sidebar.py "$product" > "$out/sidebar.json"
node chat-lab/measure/sidebar.mjs "$out/sidebar.json"
node chat-lab/measure/screens.mjs "$out/sidebar.json" "$out/sidebar"
python3 chat-lab/measure/deepread.py "$product" > "$out/deep.json"
node chat-lab/measure/deepread.mjs "$out/deep.json"
python3 chat-lab/measure/soak.py "$product" 60 30 > "$out/soak.jsonl"
node chat-lab/measure/soak.mjs "$out/soak.jsonl"
python3 chat-lab/measure/rex_scratch.py "$product" "$out/rex"
```

For the exact six-way comparison, build [the Vercel binary](../vercel/README.md) first. Set `LAB_NODE26` to the absolute path to Node 26.15.0. Run the following in place of the four-way command, with Bun on PATH.

```sh
LAB_VERCEL_BIN="$PWD/chat-lab/vercel/.build/app" SIZES=10000,100000 \
  python3 chat-lab/measure/ptyrun.py 10 ink opentui pi vercel vercel-native opentui-node > "$out/spikes.jsonl"
node chat-lab/measure/replay.mjs "$out/spikes.jsonl" --json
```

The replay scripts fail on missed markers. Terminal implementations, installed fonts, machine load and runtime versions can change results. Timing samples are generated from synthetic workloads, with no production recordings.
