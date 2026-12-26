# Writing the user docs

This directory is the public site at <https://regent.benswanson.dev>. It's for people who use Regent. The design notes, the parity ledger, and agent guides stay in the rest of `docs/`. Only `docs/commands.md` is published, as [the CLI reference](#the-cli-reference). `srcExclude` in `.vitepress/config.ts` keeps this note out of the build.

## The content rule

Document what a user notices or decides, not how it works underneath.

- Every concept page answers three questions: what it is, what you'll see, and what you can do.
- Name a specific number or internal term (lease, launch token, host) only when it shows up in Regent's output or the user can configure it. Write "Regent retries a few times, then flags you," not "3 in 5 minutes."
- Leave anything deeper to the reader's own agent. The Under the hood page says so and gives a prompt for it.
- Use the terms Regent prints (Thread, mode, inbox, attention item), as `docs/glossary.md` defines them, but don't copy its entries. The site's own glossary is a short subset, in user terms.
- Capitalize only the terms that clash with an everyday word and name a Regent object: Thread, Message, Request, Reply, and Wake budget. Wake as a verb stays lowercase: "a Message wakes the Thread".
- Write every other term in lowercase: mode, headless, attached, attach, detach, peek, create, parent, child, harness, harness session, role, hook, project, workspace, layout, batch, question, approval, inbox, attention item, permission mode, origin, lease, repo, adapter, daemon, and account. A heading or sentence still starts with a capital.
- Mark a term's first use on a page with a link to its entry in the [glossary](./reference/glossary.md), not with a capital. Skip the term on the page that explains it.
- The language Regent is written in is an implementation detail. Name it only inside a literal path or URL.
- Write Regent, capitalized, when you name the product in prose. Keep `regent` lowercase in commands, paths, and URLs.
- Write about the design as specified, in the present tense, even where the code hasn't caught up. When behavior changes, rewrite the affected text.

## Word limits

- A concept page has at most 600 words.
- Count words with `wc -w` on the whole Markdown file, tables and code included.
- The whole site stays around 5,000–6,000 words, not counting the generated CLI reference.

If a page needs more than its budget, cut mechanics instead of raising the budget.

## Build and preview

The site is its own npm project, apart from Regent's own dependencies. It needs Node 22.12 or later. In `docs/user`:

```sh
npm ci            # once
npm run build     # builds into .vitepress/dist; fails on a dead internal link or anchor
npm run preview   # serves that build locally
npm run dev       # live-reloading dev server while you write
```

`.github/workflows/docs.yml` runs the build for each pull request that changes the site, and deploys it on a push to `main`.

A new page needs a sidebar entry in `.vitepress/config.ts`. CLI pages are the exception: the generator lists them.

## The CLI reference

`npm run build` and `npm run dev` write `reference/cli/` from `docs/commands.md`, one page for each command. The pages aren't committed. To change one, edit `docs/commands.md`. `tests/docs.py`, which CI runs, fails while that file differs from `regent --help`.
