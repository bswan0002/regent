---
name: grilling
description: "Interview the user about a plan until every decision in it is settled. Use when the user wants a plan or idea grilled or stress-tested, or before building something whose decisions are still open."
---

Treat the plan as a **design tree**: each decision opens the decisions that hang off it. The **frontier** is every decision that you can ask about now, because nothing that it depends on is still open.

Work in rounds. Ask the whole frontier at once, then wait for the answers:

```
**Q1 - <title>**: <the question, with its choices>
→ <your recommendation, and why>
```

- Word each question so that "yes" accepts your recommendation.
- Find facts yourself, in the code, the docs or a scratch run. Ask the user only for decisions.
- Test an answer with a concrete case, such as a crash between two steps or two Threads at once. Ask again when it does not hold.
- A question that depends on another one in this round belongs to the next round.
- When an answer settles or changes a term, follow `domain-modeling`.

In a Thread with nobody at its terminal, put the whole round in one `regent_ask`. Say that the decisions are the human's, so that a parent passes them on, and end your turn.

You are done when the frontier is empty. Say back in a few lines what was decided, and build after the user confirms it. The conversation is the record: write a document only if the user asks for one.
