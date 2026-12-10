# Writing the user docs

This directory is the public site at <https://regent.benswanson.dev>. It's for people who use Regent. ADRs, research, and agent guides stay in the rest of `docs/` and are never published. `srcExclude` in `.vitepress/config.ts` keeps this note out of the build.

## The content rule

Document what a user notices or decides, not how it works underneath.

- Every concept page answers three questions: what it is, what you'll see, and what you can do.
- Name a specific number or internal term (lease, turn ledger, AdapterHub) only when it shows up in Regent's output or the user can configure it. Write "Regent retries a few times, then flags you," not "3 in 5 minutes."
- Leave anything deeper to the reader's own agent. The Under the hood page says so and gives a prompt for it.
- Use the terms Regent prints (Thread, mode, inbox, attention item), as `GLOSSARY.md` defines them, but don't copy its entries. The site's own glossary is a short subset, in user terms.
- Capitalize only the terms that clash with an everyday word and name a Regent object: Thread, Message, Request, Reply, and Wake budget. Wake as a verb stays lowercase: "a Message wakes the Thread".
- Write every other term in lowercase: mode, headless, attached, attach, detach, peek, create, parent, child, harness, harness session, role, hook, project, workspace, layout, batch, question, approval, inbox, attention item, permission mode, origin, lease, repo, adapter, daemon, and account. A heading or sentence still starts with a capital.
- Mark a term's first use on a page with a link to its entry in the [glossary](./reference/glossary.md), not with a capital. Skip the term on the page that explains it.
- Write Regent, capitalized, when you name the product in prose. Keep `regent` lowercase in commands, paths, and URLs.
- Write about the design as specified, in the present tense, even where the code hasn't caught up. When behavior changes, rewrite the affected text.

## Word limits

- A concept page has at most 600 words.
- Count words with `wc -w` on the whole Markdown file, tables and code included.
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
