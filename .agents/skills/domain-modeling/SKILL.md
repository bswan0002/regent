---
name: domain-modeling
description: "Sharpen this project's terms and keep docs/glossary.md current. Use when a change adds, renames or blurs a concept, when people or code use one word for two things, or when you edit the glossary."
---

[docs/glossary.md](../../../docs/glossary.md) is the one list of this project's terms. It lives: change it in the same change as the behaviour, the moment that a term settles.

**While you design**

- When someone uses a word against its entry, say so and ask which is meant: "The glossary's Waiting is a Request whose agent ended its turn. Do you mean Queued?"
- When a word is vague, propose one exact term. "Session" may mean the harness's record, a Rex session or a login.
- Probe a relationship with an edge case: does a Reply still reach a parent that was archived?
- Compare what is said with what the code does, and raise a contradiction.

**An entry**

- One or two sentences that say what the thing is, in the words of someone who uses Regent. How it works belongs in the code or in docs/design.md.
- Only terms with a meaning of their own here. A timeout is a timeout.
- Pick one word. Name the ones to avoid as `Not: …`, where people really mix them up.
- The heading is a link target, so search for its anchor before you rename it.

After a rename, search the source, the help, the prompts, the tests and docs/user for the old word. The rename is done when only history still has it. docs/user/reference/glossary.md is a short subset for the public site: update a term there when it has one.
