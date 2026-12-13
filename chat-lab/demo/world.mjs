import * as NodeFS from "node:fs";

const question = "Should the station list start with the last stop or the closest one?";
const approval = {
  requestId: "toolu_fixture",
  tool: "Write",
  title: "Save the station list",
  input: { file_path: "docs/stations.md", content: "# Stations\n\n- 京都\n- 東京\n" },
};
const intro = "What's left on the station search?";
const answer =
  "The index is ready. **24 checks passed**, including 京都 and café.\n\n- Keep the station names in their original script.\n- Normalize only the search key.\n\nTry `src/stations.ts` next.";
const response = [
  "## Station search",
  "",
  "**24 checks passed** on the local fixture. Punctuation and accents no longer change the results.",
  "",
  "1. 東京 still matches the original label.",
  "2. Both café and cafe return the same stop.",
  "3. Queens Plaza stays above Queensboro Plaza.",
  "",
  "```ts",
  'const key = label.normalize("NFKC");',
  "return index.find(key);",
  "```",
  "",
  "The test uses a synthetic timetable. No online service or real station lookup was involved.",
].join("\n");

// A real pi-shaped transcript. Write a chunk at a time, including native tool calls and
// compaction checkpoints. Let the production reader seek it just as it seeks an older session.
function transcript(home, cwd, count) {
  const path = home + "/atlas.jsonl";
  const end = Date.now() - 60000;
  let last = null,
    sequence = 0,
    buffer = "";
  const flush = () => {
    NodeFS.appendFileSync(path, buffer);
    buffer = "";
  };
  const start = end - count * 3000;
  const header = {
    type: "session",
    version: 3,
    id: "station-demo",
    timestamp: new Date(start).toISOString(),
    cwd,
  };
  buffer = JSON.stringify(header) + "\n";
  function item(role, content, at = Date.now()) {
    const id = (++sequence).toString(16).padStart(8, "0");
    const type = role === "compaction" ? "compaction" : "message";
    const row = { type, id, parentId: last, timestamp: new Date(at).toISOString() };
    if (type === "compaction") row.summary = "Synthetic checkpoint";
    else row.message = { role, content, timestamp: at };
    buffer += JSON.stringify(row) + "\n";
    last = id;
    if (sequence % 1000 === 0) flush();
  }
  for (let i = 0; i < count; i++) {
    const number = String(i - (i % 4) + 4).padStart(5, "0");
    const at = start + i * 3000;
    if (i % 4 === 0) item("user", "Check route " + number + " against the updated timetable.", at);
    else if (i % 4 === 1)
      item(
        "assistant",
        [
          {
            type: "toolCall",
            id: "lookup-" + number,
            name: "read",
            arguments: { path: "stations.json" },
          },
        ],
        at,
      );
    else if (i % 4 === 2)
      item(
        "assistant",
        [{ type: "toolCall", id: "test-" + number, name: "test", arguments: {} }],
        at,
      );
    else if (i % 1000 === 999 && i < count - 64) item("compaction", null, at);
    else
      item(
        "assistant",
        [
          {
            type: "text",
            text:
              "Route " +
              number +
              " matches.\n\n**3 stops** · 京都 → 名古屋 → 東京\n\nNo missed connections on the evening service.",
          },
        ],
        at,
      );
  }
  flush();
  return {
    path,
    tool(id) {
      item("assistant", [{ type: "toolCall", name: "read", id, arguments: {} }]);
      flush();
    },
    reply(text) {
      item("assistant", [{ type: "text", text }]);
      flush();
    },
  };
}

export function fixture({ makeWorld, Effect, home, cwd, rows, looseCommand, rapid }) {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    let ready = false;
    let atlasRef;
    const history = transcript(home, cwd, rows);
    let responses = 0;
    // Generate the same two Claude reports the real plugin sends through the Daemon.
    // Only this synthetic token from a fresh fake lease is used.
    const hook = (proc, event, extra) =>
      world.dispatch(
        looseCommand("claude.hook"),
        {
          token: proc.spec.env.REGENT_TOKEN,
          event,
          input: {
            session_id: proc.sessionRef,
            prompt_id: proc.promptRefs.at(-1),
            hook_event_name: event,
            ...extra,
          },
        },
        proc.spec.threadId,
      );
    const start = (proc) => hook(proc, "UserPromptSubmit", { prompt: proc.prompts.at(-1) });
    const respond = (proc, { started = false, decision } = {}) =>
      Effect.gen(function* () {
        const number = ++responses;
        const id = "fixture-" + number;
        // These sleeps are the agent simulation's cadence. Daemon work is always drained.
        yield* Effect.sleep(90);
        if (proc.exited) return;
        if (!started) yield* proc.startTurn;
        else if (!decision) yield* start(proc);
        yield* proc.handled;
        yield* world.drain();
        const tool = { tool: "read", toolId: "call-" + number };
        yield* proc.activity({ kind: "tool-started", ...tool, summary: "stations.json" });
        yield* proc.handled;
        yield* world.drain();
        yield* Effect.sleep(400);
        if (proc.exited) return;
        if (proc.sessionRef === atlasRef && proc.spec.threadId === atlas.id)
          history.tool(tool.toolId);
        yield* proc.activity({ kind: "tool-ended", ...tool, isError: false });
        const text = decision
          ? decision === "allow"
            ? "Approval received. No file was written in the demo."
            : "I left the draft untouched."
          : (rapid
              ? Array.from({ length: 30 }, (_, i) =>
                  response.replace("Station search", "Station search " + (i + 1)),
                ).join("\n\n")
              : response) +
            "\n\n*Fixture reply " +
            number +
            "*";
        for (const part of text.match(rapid ? /[\s\S]{1,12}/g : /.{1,5}|\n/g)) {
          if (proc.exited) return;
          yield* proc.delta(id, part);
          yield* Effect.sleep(rapid ? 4 : 45);
        }
        if (proc.exited) return;
        if (proc.sessionRef === atlasRef && proc.spec.threadId === atlas.id) history.reply(text);
        yield* proc.activity({ kind: "text", textId: id, text });
        if (started)
          yield* hook(proc, "Stop", { last_assistant_message: text, stop_hook_active: false });
        yield* proc.endTurn("completed", text);
        yield* proc.handled;
        yield* world.drain();
      });
    // Start the simulation on a successful fake write. The real Message and
    // approval commands, accepted queue and hook attribution remain in use.
    function scripted(name, fake) {
      return {
        start: (spec) =>
          fake.driver.start(spec).pipe(
            Effect.map((driver) => {
              const proc = fake.processes.findLast((p) => p.spec.threadId === spec.threadId);
              return {
                ...driver,
                prompt: (input) =>
                  driver
                    .prompt(input)
                    .pipe(
                      Effect.tap(() =>
                        ready
                          ? respond(proc, { started: name === "claude" }).pipe(Effect.forkIn(scope))
                          : Effect.void,
                      ),
                    ),
                answerApproval: (id, value) =>
                  driver
                    .answerApproval(id, value)
                    .pipe(
                      Effect.tap((ok) =>
                        ok
                          ? respond(proc, { started: true, decision: value.decision }).pipe(
                              Effect.forkIn(scope),
                            )
                          : Effect.void,
                      ),
                    ),
              };
            }),
          ),
      };
    }
    const world = yield* makeWorld({
      root: home,
      stateDir: home + "/state",
      projects: { orchard: '[defaults]\nharness = "pi"\nmodel = "demo/stations"\n' },
      drivers: (fakes) =>
        Object.fromEntries(
          Object.entries(fakes).map(([name, fake]) => [name, scripted(name, fake)]),
        ),
      definitions: (definitions) =>
        definitions.map((def) => ({
          ...def,
          history:
            def.name === "pi"
              ? (spec, before) =>
                  spec.sessionRef === atlasRef
                    ? def.history({ ...spec, sessionRef: history.path }, before)
                    : Effect.succeed({ items: [] })
              : undefined,
        })),
    });
    const create = (name, harness, model, body) =>
      Effect.gen(function* () {
        const { thread } = yield* world.dispatch("thread.create", {
          project: "orchard",
          name,
          overrides: { harness, model },
        });
        yield* world.drain();
        const proc = yield* world.wake(world[harness], thread.id, body);
        if (harness !== "claude") {
          yield* proc.startTurn;
          yield* proc.handled;
          yield* world.drain();
        }
        return { id: thread.id, proc };
      });
    const finish = (proc, text) =>
      Effect.gen(function* () {
        yield* proc.endTurn("completed", text);
        yield* proc.handled;
        yield* world.drain();
      });

    const atlas = yield* create("atlas", "pi", "demo/stations", intro);
    atlasRef = atlas.proc.sessionRef;
    history.reply(answer);
    yield* finish(atlas.proc, answer);
    const brief = yield* create("brief", "codex", "gpt-5.4", "Set the default station order.");
    const ask = yield* world.linkOf(brief.proc, { harness: "codex" });
    const asked = yield* ask.ask({ question });
    const questionId = asked.text.match(/^question_id: (.*)$/m)?.[1];
    if (!questionId) throw new Error("The demo did not open a Question");
    yield* finish(brief.proc, "I need your choice before I can sort the list.");
    const editor = yield* create("editor", "claude", "sonnet", "Save a draft of the station list.");
    yield* start(editor.proc);
    yield* editor.proc.requestApproval(approval);
    yield* editor.proc.handled;
    yield* world.drain();
    const scout = yield* create("scout", "opencode", "demo/reviewer", "Check the map labels.");
    const send = yield* world.linkOf(scout.proc, { harness: "opencode" });
    const sent = yield* send.send({
      to: "human",
      body: "The route map is ready for review.\n\nAll nine labels fit at 36 columns.",
    });
    if (sent.isError) throw new Error("The demo did not send an Inbox Message");
    yield* finish(scout.proc, "No clipped station names.");
    ready = true;
    const run = (command) =>
      Effect.gen(function* () {
        if (command === "stream")
          yield* world.verbs.human.send({
            to: { ref: atlas.id },
            body: "Run the station checks again.",
          });
        else if (command === "withdraw") {
          yield* editor.proc.withdrawApproval(approval.requestId);
          yield* editor.proc.handled;
        } else if (command === "answer") {
          yield* world.dispatch(
            "question.answer",
            { questionId, answer: "Closest first." },
            brief.id,
          );
        } else if (command !== "status") return { error: "Unknown demo command" };
        yield* world.drain();
        const attention = yield* world.regent.attention();
        return {
          attention: attention.map((i) => i.kind),
          approvals: editor.proc.answers.map((a) => ({
            decision: a.answer.decision,
            scope: a.answer.scope,
          })),
          prompts: {
            atlas: atlas.proc.prompts.length,
            brief: brief.proc.prompts.length,
            editor: editor.proc.prompts.length,
            scout: scout.proc.prompts.length,
          },
          responses,
        };
      });
    return { world, atlas, brief, editor, scout, run };
  });
}
