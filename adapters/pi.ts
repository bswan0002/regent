import { spawn, execFileSync } from "node:child_process";
const cli = process.env.REGENT_CLI;

export default function (pi) {
  if (!cli) return;
  const { tools } = JSON.parse(execFileSync(cli, ["_catalog"], { encoding: "utf8" }));
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name, label: tool.name, description: tool.description,
      parameters: tool.inputSchema, exposure: "direct",
      async execute(id, args, signal) {
        const body = { ...args };
        if (tool.inputSchema.properties.client_request_id && !body.client_request_id) body.client_request_id = id;
        const child = spawn(cli, ["_tool", tool.name], { stdio: "pipe", signal });
        let out = "", error = "";
        child.stdout.setEncoding("utf8").on("data", s => { out += s });
        child.stderr.setEncoding("utf8").on("data", s => { error += s });
        child.stdin.on("error", () => {});
        const status = new Promise((resolve, reject) => {
          child.on("error", reject);
          child.on("close", resolve);
        });
        child.stdin.end(JSON.stringify(body));
        if (await status !== 0) throw new Error(error || "Regent command failed");
        return { content: [{ type: "text", text: out.trim() }], details: {} };
      },
    });
  }
  if (!process.env.REGENT_ATTACHED) return;
  let waiting, said = "", error = "";
  // Runs regent and resolves to its output.
  const regent = (args, input = "") => {
    const child = spawn(cli, args, { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const done = new Promise((resolve) => {
      child.on("error", () => resolve(""));
      child.on("close", () => resolve(out));
    });
    return { child, done };
  };
  const report = (event, ctx, more) =>
    regent(["_hook", event], JSON.stringify({ session_id: ctx.sessionManager.getSessionId(), ...more })).done;

  const deliver = async (mine, ctx) => {
    while (waiting === mine) {
      const next = regent(["_deliver"]);
      mine.child = next.child;
      const out = await next.done;
      if (waiting !== mine) return;
      // Nothing: the TUI is closing, or regent could not run. Either way, do not spin.
      if (out.trim() === "") await new Promise((resolve) => setTimeout(resolve, 500));
      else pi.sendUserMessage(JSON.parse(out).prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    }
  };
  const restore = async (ctx, source) => {
    const raw = await report("SessionStart", ctx, { source });
    if (!raw.trim()) return;
    const content = JSON.parse(raw).hookSpecificOutput?.additionalContext;
    if (content) pi.sendMessage({ customType: "regent-context", content, display: false }, { triggerTurn: false });
  };
  pi.on("session_compact", (_event, ctx) => restore(ctx, "compact"));
  pi.on("session_start", (event, ctx) => {
    if (event.reason === "new") void restore(ctx, "new");
    // Not awaited: pi finishes starting only when this handler returns.
    void deliver((waiting = {}), ctx);
  });
  pi.on("session_shutdown", () => {
    waiting?.child?.kill();
    waiting = undefined;
  });
  pi.on("before_agent_start", async (event, ctx) => {
    said = error = "";
    const context = await report("UserPromptSubmit", ctx, { prompt: event.prompt });
    if (context.trim()) {
      const content = JSON.parse(context).hookSpecificOutput?.additionalContext;
      if (content) return { message: { customType: "regent", content, display: true } };
    }
  });
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    error = event.message.errorMessage || "";
    const text = event.message.content.filter((part) => part.type === "text").map((part) => part.text);
    if (text.length > 0) said = text.join("\n\n");
  });
  pi.on("agent_settled", async (event, ctx) => {
    await report(event.aborted ? "Interrupt" : error ? "StopFailure" : "Stop", ctx, { last_assistant_message: said, error });
  });
}
