# Coding standards

Read during review. These are judgement calls; mechanical rules live in the linter (`oxlint-plugin-regent`, `vite.config.ts`), which already covers `Effect.fn`, test timing, polling and wall-clock waits, and suppression reasons. Adapted from t3code's AGENTS.md "Taste" and "Documentation".

## Design

- **Complexity belongs at the Adapter boundary.** Harness quirks (Claude, pi, Codex) stay inside their Adapter and Driver. The engine and read models stay pure; the socket and CLI handlers stay thin and call services.
- **Every way in needs a way out, and a way to see it.** Attach has Detach, archive has its counterpart, a Lease taken is released or expires, and `regent show` reveals the state. A one-way state is a bug.
- **The smallest model that makes the correct behaviour unsurprising.** Don't keep complexity because it exists, or add machinery because it looks architectural.

## Code

- **Inferred types over annotations.** Annotate exported signatures and where inference widens; `any` needs a reason beside it.
- **Default to no comment.** Write one only for a constraint, external quirk, or invariant the code can't show, in 1–4 lines.

## Docs

- When behaviour changes, rewrite or remove the affected text; don't append another account of the new behaviour.
- Don't document what the code, types, or tests already record: field lists, control flow, timeouts. Docs carry decisions (ADRs), vocabulary (`GLOSSARY.md`), and traps the code can't show.
