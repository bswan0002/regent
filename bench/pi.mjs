#!/usr/bin/env node
// `pi -p --mode json` with no model: the counterpart of the Node regent's bench/rex-hooks/fake-pi.ts,
// with the same runtime, the same 5 ms of work and the same answer, so the harness costs both alike.
import { readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
if (/^hang$/m.test(prompt)) await new Promise((resolve) => setTimeout(resolve, 60_000));
await new Promise((resolve) => setTimeout(resolve, 5));
const content = [{ type: "text", text: `echo: ${prompt}` }];
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } }));
console.log(JSON.stringify({ type: "agent_settled" }));
