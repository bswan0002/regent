/**
 * Synthetic pi session files for #929: long, realistic in shape, with no real content. Every word
 * comes from the fixed vocabulary below, picked by a seeded PRNG, so the same arguments give the
 * same bytes. A turn is a user prompt, assistant text with Markdown (paragraphs, a list, a code
 * fence), 1-3 tool calls, and their results (which pi saves and Regent's reader skips).
 *
 * Usage: node bench/tui-memory/fixture.ts <file> <cwd> <turns> [seed]
 */
import * as NodeFS from "node:fs";

const WORDS = (
  "agent thread daemon request reply message layout pane window session hook role branch " +
  "worktree review test build check merge commit config state queue event stream page cursor " +
  "history transcript render frame width line wrap scroll focus key chat inbox fleet status " +
  "the a of to and in for with on from by when then after before each every one two three " +
  "reads writes keeps drops opens closes starts stops waits runs sends gets sets moves shows"
).split(" ");
const CODE = [
  "const page = yield* read(cursor);",
  "if (!row) return undefined;",
  "for (const item of items) out.push(item);",
  "export const make = (options: Options) => ({ ...options });",
  "await Promise.all(tasks.map((task) => task.run()));",
  "return lines.slice(-height);",
];

export const prng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
};

export const sessionLines = (cwd: string, turns: number, seed = 929): Array<string> => {
  const r = prng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const words = (n: number) => Array.from({ length: n }, () => WORDS[int(0, WORDS.length - 1)]);
  const sentence = () => {
    const w = words(int(6, 18));
    return `${w[0]![0]!.toUpperCase()}${w[0]!.slice(1)} ${w.slice(1).join(" ")}.`;
  };
  const paragraph = () => Array.from({ length: int(2, 5) }, sentence).join(" ");
  const markdown = () => {
    const parts = [paragraph()];
    if (r() < 0.6)
      parts.push(Array.from({ length: int(2, 6) }, () => `- ${sentence()}`).join("\n"));
    if (r() < 0.5)
      parts.push(
        "```ts\n" + Array.from({ length: int(3, 14) }, () => CODE[int(0, 5)]).join("\n") + "\n```",
      );
    if (r() < 0.7) parts.push(paragraph());
    return parts.join("\n\n");
  };
  const t0 = Date.UTC(2026, 0, 1);
  let clock = t0;
  const tick = (ms: number) => (clock += ms);
  const iso = () => new Date(clock).toISOString();
  const lines: Array<string> = [];
  let parent: string | null = null;
  let n = 0;
  const entry = (body: Record<string, unknown>) => {
    const id = `e${(n++).toString(36).padStart(6, "0")}`;
    lines.push(JSON.stringify({ ...body, id, parentId: parent, timestamp: iso() }));
    parent = id;
  };
  lines.push(
    JSON.stringify({ type: "session", version: 3, id: `bench-${seed}`, cwd, timestamp: iso() }),
  );
  for (let t = 0; t < turns; t++) {
    tick(int(30_000, 600_000));
    const created = clock;
    tick(50);
    entry({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: paragraph() }],
        timestamp: created,
      },
    });
    const calls = int(1, 3);
    for (let c = 0; c < calls; c++) {
      tick(int(500, 5000));
      const callId = `call_${t}_${c}`;
      entry({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: sentence() },
            {
              type: "toolCall",
              id: callId,
              name: "bash",
              arguments: { command: words(4).join(" ") },
            },
          ],
        },
      });
      tick(int(100, 3000));
      entry({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "bash",
          content: [
            { type: "text", text: Array.from({ length: int(5, 60) }, sentence).join("\n") },
          ],
          isError: false,
        },
      });
    }
    tick(int(1000, 20_000));
    entry({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: markdown() }] },
    });
  }
  return lines;
};

export const writeSession = (file: string, cwd: string, turns: number, seed = 929) =>
  NodeFS.writeFileSync(file, `${sessionLines(cwd, turns, seed).join("\n")}\n`);

if (import.meta.main) {
  const [file, cwd, turns, seed] = process.argv.slice(2);
  if (!file || !cwd || !turns) {
    console.error("usage: fixture.ts <file> <cwd> <turns> [seed]");
    process.exit(2);
  }
  writeSession(file, cwd, Number(turns), seed ? Number(seed) : undefined);
}
