# Harnesses are a built-in registry, not a closed set

Each Harness is one entry in a static, built-in list. The entry bundles everything regent needs to know about that Harness: its Headless Driver, which `born` modes it supports, whether it enforces Permission modes, its native subagent tool, how it re-injects context after compaction, its Role launch settings, and its doctor checks. Code that used to branch on `"claude" | "pi"` reads the entry, and the database no longer hard-codes the set. Step 4 adds several Harness-specific places (Role validation, Delegate guidance, the `AskUserQuestion` denial, context re-injection), and Codex (spike #38) and agy are expected next, so one entry per Harness is cheaper now than a third branch everywhere later. This follows t3code's `BUILT_IN_DRIVERS` (`apps/server/src/provider/builtInDrivers.ts`, commit 73c1866).

## Amendment: every static fact is on the entry, and the Driver only runs a process (ticket #100)

The Driver had kept seven optional members: the birth and Attach commands, the Attach style, the Turn ledger source, and the transcript readers. They now sit on the entry (`birthCommand`, `attach`, `turnLedger`, `transcript`), so a Harness has one fact sheet. The Driver is only `start`, and a test fake replaces the process and nothing else. Each entry is built by a per-Harness factory whose options say where the Harness is on the machine (how `claude` is found on PATH, where transcripts are), so the test world builds the test machine's entries with real fact code. This matches t3code's split between a driver's static `metadata` and its `create`.

## Amendment: no `born` modes or birth command (ticket #208)

Every Thread is born Headless now (ADR-0007's #208 amendment), so the entry has no `born` modes and no `birthCommand`.

## Considered Options

- **Keep the closed literal**, as the step-3 vocabulary deliberately did: rejected. Every new Harness would touch a SQL `CHECK` (a table-rebuild migration), the Adapter types, creation defaults, and each new step-4 branch.
- **Runtime-loaded Harness plugins**: rejected. A Harness also needs an Adapter inside the Harness and doctor checks, so a third party can't add one with config alone. Nobody else is writing Harnesses for regent.
