# Writing the user docs

This directory is the public site at <https://regent.benswanson.dev>. It's for people who use Regent. ADRs, research, and agent guides stay in the rest of `docs/` and are never published. `srcExclude` in `.vitepress/config.ts` keeps this note out of the build.

## The content rule

Document what a user notices or decides, not how it works underneath.

- Every concept page answers three questions: what it is, what you'll see, and what you can do.
- Name a specific number or internal term (Lease, Turn ledger, AdapterHub) only when it shows up in Regent's output or the user can configure it. Write "Regent retries a few times, then flags you," not "3 in 5 minutes."
- Leave anything deeper to the reader's own agent. The Under the hood page says so and gives a prompt for it.
- Use the terms Regent prints (Thread, Mode, Inbox, Attention item), as `GLOSSARY.md` defines them, but don't copy its entries. The site's own glossary is a short subset, in user terms.
- Write Regent, capitalized, when you name the product in prose. Keep `regent` lowercase in commands, paths, and URLs.
- Write about the design as specified, in the present tense, even where the code hasn't caught up. When behavior changes, rewrite the affected text.

## Word limits

- A concept page has at most 600 words.
- The whole site stays around 5,000–6,000 words, not counting the generated CLI reference.

If a page needs more than its budget, cut mechanics instead of raising the budget.

## Build and preview

```sh
vp run docs:build    # builds into docs/user/.vitepress/dist; fails on a dead internal link
vp run docs:preview  # serves that build locally
vp run docs:dev      # live-reloading dev server while you write
```

A new page needs a sidebar entry in `.vitepress/config.ts`. CLI pages are the exception: the generator lists them.

## The CLI reference

`reference/cli/` is generated from `regent --help` and every subcommand's `--help`. Don't edit it: change the command's description or flags in `src/cli/`, then run `vp run docs:cli` and commit the pages it writes. CI's `Check` fails while they differ from the CLI.
