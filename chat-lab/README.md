# Regent Chat lab

This branch holds the runnable experiments and evidence for [built-in Chat](https://github.com/bswan0002/regent/tree/codex/builtin-chat). The production change is independent. Please keep this branch out of main.

**Start with the [isolated demo](demo/README.md), [screenshots](results/screens) or [measurements](results/README.md).** The demo runs the real TUI against a disposable Daemon. The other programs below are small comparison apps. All use generated data.

## Try the integrated Chat

From a parent directory holding the two checkouts as `lab` and `product`, with Node 24.23 and Vite+ installed, run

```sh
(cd product && vp i)
node lab/chat-lab/demo/main.mjs product
```

Use Enter on atlas, Page Up, Ctrl+J for a new line, Enter to send, Esc to return, then `i` for pending work. Ctrl+O shows the Chat keys. Press `q` from Fleet to quit. This launcher uses a new home and scratch socket. It has no live harnesses. Use synthetic text. For the automated version run

```sh
node lab/chat-lab/demo/main.mjs product --check --rows 100000
```

## Compare the prototypes

From the same parent directory, enter the lab checkout and install each isolated package once. The Ink spike uses Regent's existing dependencies.

```sh
cd lab
vp i
(cd chat-lab/pi && vp i)
(cd chat-lab/vercel && vp i --prod --ignore-scripts)
(cd chat-lab/opentui && vp i)
(cd chat-lab/measure && vp i)
```

Run one program at a time and press Ctrl+C to quit each.

```sh
node chat-lab/ink/main.mjs
node chat-lab/pi/main.mjs
node chat-lab/vercel/app.ts
bun chat-lab/opentui/main.mjs
```

The last program also runs with Node 26.15 using `node --experimental-ffi chat-lab/opentui/main.mjs`. See the [OpenTUI probe](opentui/README.md), [pi editor tests](pi/README.md) and [Vercel Node and native instructions](vercel/README.md). The Vercel native build is optional and needs the development dependencies. No native binaries are checked in.

Press `i`, ↓ and Enter. Type while the tool and reply update. Paste two lines with `東京 café`. Use Page Up and Page Down, widen and narrow, send with Enter and return with Esc twice. Prefix any command with `LAB_ROWS=100000` for a larger history. Each renderer uses [the same scenario](scenario.mjs), including wrapping, a small editor, the visible window and a 50 ms clock. Comparing single libraries' bundled editor and Markdown widgets requires the separate probes. These miniature programs send nothing outside their own process.

## Decision

Use the existing Ink host. The production TUI owns a single alternate screen and input stream. A Chat visit preserves Fleet and Inbox state. Node, the package installer and the Ink testing stack all stay the same. The benchmarks show the cost of this choice. There are faster renderers, especially for typing and scrolling. The production path caches unchanged transcript rows and writes one styled viewport, and meets the warm opening goal in the tested scenario.

- [Ink 8](https://github.com/vadimdemedes/ink) provides the existing hooks for raw input, bracketed paste, dimensions, cursor position and render flush. The spike uses a Text tree. Production reuses Regent's line and mouse handling, and avoids laying out a tree per styled Markdown fragment. Review the installed `ink/build/ink.js`, `hooks/use-input.js` and `log-update.js` for the scheduling and rendering paths.
- [pi-tui](pi/README.md) was the strongest alternative on the supported Node runtime. It has a rich editor and a testable terminal. A migration still needs new ownership of input, scroll anchoring, clipboard and exit behavior. The editor probe documents paste and prepend differences.
- [OpenTUI](opentui/README.md) had strong selection, layout and native controls. The supported Node 24 runtime could not initialize its FFI layer. Bun or newer Node plus a native platform library changes distribution and maintenance.
- [Vercel tui](vercel/README.md) was particularly responsive in Node and the native executable started very quickly. The compile experiment covers a standalone app. The Regent projection probe exposed dependencies outside the compiler's portable subset. The stock editor's wide-character behavior and the SDK's experimental status need further work before migration.

The wire model, session boundaries, cursor paging and conversation reconciliation are renderer independent. [Native history evidence](history/README.md) includes full walks through all four generated stores.

![Streaming in a wide terminal](results/screens/10-stream.png)
