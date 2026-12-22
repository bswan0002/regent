/**
 * Layouts as commands and `regent attach --here` (#157, ADR-0013), at the daemon socket: the
 * layout request a layout command gets, `--here` claiming the attach a layout started or
 * starting its own, and how a layout's failure ends the attach. The fake layout records each
 * request, and `here` plays `regent attach --here` through its real client half. The default
 * layout (#159) runs inside it against a fake `rex`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Names this checkout's CLI script, which the layout request's command runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { AgentCredentials } from "../src/adapters/agentIdentity.ts";
import { makeRexLayout } from "../src/attach/Layout.ts";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import * as Verbs from "../src/client/Verbs.ts";
import { setupAttach, tuiCommand } from "./attachFixture.ts";
import * as Deferred from "effect/Deferred";
import { FAKE_CLIENTS } from "./defaultLayoutCases.ts";
import { fakeRex } from "./fakeRex.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { single } from "./createFixture.ts";

const runnerPid = process.env.REGENT_TEST_RUNNER_PID;
const REGENT_BIN = NodePath.resolve(import.meta.dirname, "..", "bin", "regent.ts");

/**
 * The verbs as an attached agent, with the credentials its TUI's adapter presents: the attach's
 * launch has its own token, so `verbs.of` the Thread's old headless process would not do.
 */
const asAttached = (client: DaemonClient, from: AgentCredentials) =>
  Verbs.make({ kind: "agent", threadId: from.threadId, credentials: () => from }, () =>
    Effect.succeed(client),
  );

describe("the layout request", () => {
  it.effect(
    "tells the layout the Thread, its project, the origin, the parent's block, who asked, focus, and the command",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          fake,
          idleThread,
          attachRunning,
          world: { layout, regent, verbs, client, drain },
        } = fixture;
        const { thread: parent } = yield* idleThread;
        const { wrapper, tui } = yield* attachRunning(parent.id);
        const child = single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Review it.",
            role: "general",
            parent: { ref: parent.id },
          }),
        );
        yield* drain();
        const process = fake.processes.find((p) => p.spec.threadId === child.thread.id)!;
        yield* process.startTurn;
        yield* process.endTurn("completed", "Reviewed.");
        yield* process.handled;

        // The attached parent's agent opens its child beside itself: its own block is the
        // origin, whatever block its shell names.
        const asAgent = asAttached(client, {
          threadId: parent.id,
          token: wrapper.env.REGENT_TOKEN,
          session: tui.args[1]!,
        });
        yield* asAgent.attach({ thread: { ref: child.thread.id }, origin: "block:elsewhere" });
        yield* layout.opened(2);
        const { request, layout: command } = layout.opens[1]!;
        expect(command).toBeUndefined();
        expect(request).toEqual({
          version: 1,
          thread: { id: child.thread.id, name: child.thread.name },
          project: { name: "alpha", root: expect.any(String), rexSession: "alpha-rex" },
          harness: "pi",
          cwd: expect.any(String),
          origin: { block: "block:test" },
          parent: { id: parent.id, name: parent.name, block: "block:test" },
          requestedBy: "agent",
          focus: false,
          command: [
            "/usr/bin/env",
            `REGENT_STATE_DIR=${fixture.world.stateDir}`,
            `REGENT_CONFIG_DIR=${fixture.world.configDir}`,
            `REGENT_TEST_RUNNER_PID=${runnerPid}`,
            globalThis.process.execPath,
            REGENT_BIN,
            "attach",
            child.thread.id,
            "--here",
          ],
        });

        // Running the command claims the attach; its token never reached the layout.
        const childWrapper = fixture.wrapperFor(request);
        yield* childWrapper.ready("block:child");
        yield* childWrapper.started;
        expect(JSON.stringify(request)).not.toContain(childWrapper.env.REGENT_TOKEN);
        expect((yield* regent.show(child.thread.id)).attach).toMatchObject({
          status: "running",
          block: "block:child",
          requestedBy: "agent",
          origin: "block:test",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("tells a the user's attach to take focus, and names no parent or origin it lacks", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, regent, verbs },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      expect(layout.opens[0]!.request).toMatchObject({
        origin: null,
        parent: null,
        requestedBy: "human",
        focus: true,
      });
      void regent;
    }).pipe(Effect.scoped),
  );

  it.effect("runs a role's layout command, an argv", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        projectToml: `[roles.floater]\nlayout = ["rex-float", "--minimized"]\n`,
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, role: "floater" }))
        .thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      expect(fake.latest.spec.threadId).toBe(thread.id);
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn("completed", "Done.");
      yield* fake.latest.handled;
      expect((yield* regent.show(thread.id)).layout).toEqual(["rex-float", "--minimized"]);
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      expect(layout.opens[0]!.layout).toEqual(["rex-float", "--minimized"]);
    }).pipe(Effect.scoped),
  );
});

describe("a named layout (#782)", () => {
  it.effect("opens one attach through --layout: float, tab, or a [layouts] entry", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { layout, verbs, drain },
      } = yield* setupAttach({
        config: `[layouts]\nside = ["rex-side", "--right"]\n`,
        projectKeys: `layout = ["rex-project"]\n`,
      });
      const { thread } = yield* idleThread;
      const attachThrough = (name: string, count: number) =>
        Effect.gen(function* () {
          yield* verbs.human.attach({ thread: { ref: thread.id }, layout: name });
          yield* layout.opened(count);
          const wrapper = here(thread.id);
          yield* wrapper.ready(`block:${name}`);
          yield* wrapper.started;
          yield* wrapper.exited();
          yield* drain();
          return layout.opens[count - 1]!.layout;
        });
      expect(yield* attachThrough("float", 1)).toBe("float");
      // tab is the default layout, over the project's own.
      expect(yield* attachThrough("tab", 2)).toBeUndefined();
      expect(yield* attachThrough("side", 3)).toEqual(["rex-side", "--right"]);
      // Without --layout, the project's layout again.
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(4);
      expect(layout.opens[3]!.layout).toEqual(["rex-project"]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets a [layouts] entry replace a built-in of its name", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, verbs },
      } = yield* setupAttach({ config: `[layouts]\nfloat = ["my-float"]\n` });
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id }, layout: "float" });
      yield* layout.opened(1);
      expect(layout.opens[0]!.layout).toEqual(["my-float"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a name that names no layout, listing those that do, and --here with one", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, verbs, drain },
      } = yield* setupAttach({ config: `[layouts]\nside = ["rex-side"]\n` });
      const { thread } = yield* idleThread;
      const unknown = yield* Effect.flip(
        verbs.human.attach({ thread: { ref: thread.id }, layout: "sidecar" }),
      );
      expect(unknown.message).toContain(
        'No layout is named "sidecar". The layouts are tab, float, side',
      );
      const withHere = yield* Effect.flip(
        verbs.human.attach({ thread: { ref: thread.id }, layout: "float", here: true }),
      );
      expect(withHere.message).toContain("Leave out --layout");
      yield* drain();
      expect(layout.opens).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets a role's layout name one, read at each attach", () =>
    Effect.gen(function* () {
      const {
        fake,
        world: { layout, regent, verbs, drain, query },
      } = yield* setupAttach({ projectToml: `[roles.floater]\nlayout = "float"\n` });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, role: "floater" }))
        .thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn("completed", "Done.");
      yield* fake.latest.handled;
      expect((yield* regent.show(thread.id)).layout).toBe("float");
      expect((yield* query("attach.dry-run", { threadId: thread.id })).layout).toEqual({
        kind: "named",
        name: "float",
        from: "thread",
        role: "floater",
      });
      expect(
        (yield* query("attach.dry-run", { threadId: thread.id, layout: "tab" })).layout,
      ).toEqual({ kind: "named", name: "tab", from: "attach" });
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      expect(layout.opens[0]!.layout).toBe("float");
    }).pipe(Effect.scoped),
  );
});

describe("the default layout", () => {
  /**
   * An attach fixture whose fake layout runs the real default layout against a fake `rex`.
   * `laidOut` resolves once the first open has run its `rex` calls.
   */
  const setupDefault = (blocks: Parameters<typeof fakeRex>[2]) =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const rex = fakeRex(yield* tempStateDir, ["alpha-rex"], blocks, { clients: FAKE_CLIENTS });
      const laidOut = yield* Deferred.make<void>();
      fixture.world.layout.whileOpen = (request) =>
        makeRexLayout({ rex: rex.path, apps: true })
          .open(request, undefined)
          .pipe(Effect.orDie, Effect.ensuring(Deferred.succeed(laidOut, undefined)));
      return { ...fixture, rex, laidOut: Deferred.await(laidOut) };
    });

  it.effect("opens the user's attach in a tab right after the origin's, shown in the Rex app", () =>
    Effect.gen(function* () {
      const {
        rex,
        idleThread,
        laidOut,
        world: { layout, verbs },
      } = yield* setupDefault({
        "block:orchestrator": { session: "alpha-rex", window: "window:orchestrator" },
      });
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id }, origin: "block:orchestrator" });
      yield* laidOut;
      expect(layout.opens[0]!.layout).toBeUndefined();
      const calls = rex.calls();
      expect(calls.find((call) => call.startsWith("window new"))).toMatch(
        new RegExp(
          `^window new -s session:alpha-rex ${thread.name} -c \\S+ --focus=true --json -- .* attach ${thread.id} --here$`,
        ),
      );
      expect(calls.slice(-3)).toEqual([
        "window move -s session:alpha-rex window:new --after window:orchestrator",
        "client ls --json",
        "-C client:mac do session.select session_id=session:alpha-rex window_id=window:new",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("appends an unfocused tab when the origin is in another session", () =>
    Effect.gen(function* () {
      const {
        rex,
        idleThread,
        laidOut,
        world: { verbs },
      } = yield* setupDefault({
        "block:elsewhere": { session: "other", window: "window:elsewhere" },
      });
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({
        thread: { ref: thread.id },
        origin: "block:elsewhere",
        focus: false,
      });
      yield* laidOut;
      expect(rex.calls().find((call) => call.startsWith("window new"))).toContain("--focus=false");
      expect(rex.calls().some((call) => call.startsWith("window move"))).toBe(false);
      expect(rex.calls().some((call) => call.startsWith("client") || call.startsWith("-C"))).toBe(
        false,
      );
    }).pipe(Effect.scoped),
  );
});

describe("the attach of a Thread outside any project (#241)", () => {
  /** An idle pi Thread made outside every project's directories, and that directory. */
  const looseThread = (fixture: Effect.Success<ReturnType<typeof setupAttach>>) =>
    Effect.gen(function* () {
      const scratch = NodePath.join(fixture.world.root, "scratch");
      NodeFS.mkdirSync(scratch, { recursive: true });
      const cwd = NodeFS.realpathSync(scratch);
      const { thread } = yield* fixture.world.verbs.human.create({
        where: { cwd },
        overrides: { harness: "pi", model: "openai-codex/scratch-model" },
      });
      expect(thread.project).toBe("~");
      yield* fixture.world.verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* fixture.world.drain();
      expect(fixture.fake.latest.spec.threadId).toBe(thread.id);
      yield* fixture.fake.latest.startTurn;
      yield* fixture.fake.latest.endTurn("completed", "Did it.");
      yield* fixture.fake.latest.handled;
      return { thread, cwd };
    });

  it.effect("tells the layout no project, and the Thread's directory as cwd", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread, cwd } = yield* looseThread(fixture);
      const result = (yield* fixture.world.verbs.human.attach({
        thread: { ref: thread.id },
        origin: "block:origin",
      })).attached;
      expect(result).toMatchObject({ outcome: "attaching", thread: `:${thread.name}` });
      expect(result.rexSession).toBeNull();
      yield* fixture.world.layout.opened(1);
      const { request, layout } = fixture.world.layout.opens[0]!;
      expect(layout).toBeUndefined();
      expect(request).toMatchObject({
        thread: { id: thread.id, name: thread.name },
        project: null,
        cwd,
        origin: { block: "block:origin" },
      });
      const wrapper = fixture.wrapperFor(request);
      yield* wrapper.ready("block:tui");
      yield* wrapper.started;
      expect((yield* fixture.world.regent.show(thread.id)).attach).toMatchObject({
        status: "running",
        block: "block:tui",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names the Rex session regent when there is no origin", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* looseThread(fixture);
      const result = (yield* fixture.world.verbs.human.attach({ thread: { ref: thread.id } }))
        .attached;
      expect(result.rexSession).toBe("regent");
    }).pipe(Effect.scoped),
  );

  it.effect("shows the same request in a dry run", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread, cwd } = yield* looseThread(fixture);
      const dryRun = yield* fixture.world.query("attach.dry-run", { threadId: thread.id });
      expect(dryRun).toMatchObject({
        thread: `:${thread.name}`,
        layout: { kind: "default" },
        request: { project: null, cwd, origin: null },
      });
    }).pipe(Effect.scoped),
  );
});

describe("an agent's attach (#160)", () => {
  /** A Fixture whose `lead` Thread has a child, `kid`, and a grandchild, `grandkid`, all idle. */
  const family = Effect.gen(function* () {
    const fixture = yield* setupAttach();
    const {
      fake,
      idleThread,
      world: { verbs, drain },
    } = fixture;
    const { thread: lead, process: leadProcess } = yield* idleThread;
    const idleChild = (parentId: string, name: string) =>
      Effect.gen(function* () {
        const child = single(
          yield* verbs.human.create({
            where: { project: "alpha" },
            task: "Look into it.",
            name,
            parent: { ref: parentId },
          }),
        );
        yield* drain();
        const process = fake.processes.find((p) => p.spec.threadId === child.thread.id)!;
        yield* process.startTurn;
        yield* process.endTurn("completed", "Looked.");
        yield* process.handled;
        return { thread: child.thread, process };
      });
    const kid = yield* idleChild(lead.id, "kid");
    const grandkid = yield* idleChild(kid.thread.id, "grandkid");
    return { ...fixture, lead, leadProcess, kid, grandkid };
  });

  it.effect("opens an attached agent's deeper descendant, with the agent's block as origin", () =>
    Effect.gen(function* () {
      const {
        lead,
        grandkid,
        attachRunning,
        world: { layout, client },
      } = yield* family;
      const { wrapper, tui } = yield* attachRunning(lead.id);
      const asLead = asAttached(client, {
        threadId: lead.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      const result = (yield* asLead.attach({ thread: { ref: grandkid.thread.id } })).attached;
      expect(result.outcome).toBe("attaching");
      yield* layout.opened(2);
      expect(layout.opens[1]!.request).toMatchObject({
        thread: { id: grandkid.thread.id },
        origin: { block: "block:test" },
        requestedBy: "agent",
        focus: false,
      });
    }).pipe(Effect.scoped),
  );

  // ADR-0020: an agent has the user's reach, so it attaches any Thread.
  it.effect("opens a stranger and the agent's parent, beside the agent's block", () =>
    Effect.gen(function* () {
      const {
        lead,
        kid,
        idleThread,
        attachRunning,
        world: { layout, client },
      } = yield* family;
      const { thread: stranger } = yield* idleThread;
      const { wrapper, tui } = yield* attachRunning(kid.thread.id);
      const asKid = asAttached(client, {
        threadId: kid.thread.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      for (const [index, target] of [stranger.id, lead.id].entries()) {
        expect((yield* asKid.attach({ thread: { ref: target } })).attached.outcome).toBe(
          "attaching",
        );
        yield* layout.opened(index + 2);
        expect(layout.opens[index + 1]!.request).toMatchObject({
          thread: { id: target },
          origin: { block: "block:test" },
          requestedBy: "agent",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("opens a headless agent's attach as the user's would, with no origin", () =>
    Effect.gen(function* () {
      const {
        leadProcess,
        kid,
        world: { layout, verbs },
      } = yield* family;
      const result = yield* verbs.of(leadProcess).attach({ thread: { ref: kid.thread.id } });
      expect(result.attached.outcome).toBe("attaching");
      yield* layout.opened(1);
      expect(layout.opens[0]!.request).toMatchObject({
        thread: { id: kid.thread.id },
        requestedBy: "agent",
        focus: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("opens a Thread the attached agent creates with --attach, and again later (#593)", () =>
    Effect.gen(function* () {
      const {
        lead,
        attachRunning,
        world: { layout, regent, client },
      } = yield* family;
      const { wrapper, tui } = yield* attachRunning(lead.id);
      const asLead = asAttached(client, {
        threadId: lead.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      const created = yield* asLead.create({
        where: { project: "alpha" },
        name: "advise",
        attach: true,
      });
      expect(created.attached?.outcome).toBe("attaching");
      yield* layout.opened(2);
      expect(layout.opens[1]!.request).toMatchObject({
        thread: { id: created.thread.id },
        origin: { block: "block:test" },
        requestedBy: "agent",
      });
      // The rule is that the agent created it, not that it just did: `regent attach` passes too.
      const again = yield* asLead.attach({ thread: { ref: created.thread.id } });
      expect(again.attached.thread).toBe(`alpha:advise`);
      // An agent's create makes its child (#830).
      expect((yield* regent.show(created.thread.id)).parent).toBe(lead.id);
    }).pipe(Effect.scoped),
  );

  it.effect("creates and opens a Thread for a headless agent's create with --attach", () =>
    Effect.gen(function* () {
      const {
        leadProcess,
        world: { layout, verbs },
      } = yield* family;
      const created = yield* verbs
        .of(leadProcess)
        .create({ where: { project: "alpha" }, name: "advise", attach: true });
      expect(created.attached?.outcome).toBe("attaching");
      yield* layout.opened(1);
      expect(layout.opens[0]!.request).toMatchObject({
        thread: { id: created.thread.id },
        requestedBy: "agent",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the user's attach of any Thread unrestricted", () =>
    Effect.gen(function* () {
      const {
        kid,
        world: { layout, verbs },
      } = yield* family;
      yield* verbs.human.attach({ thread: { ref: kid.thread.id } });
      yield* layout.opened(1);
      expect(layout.opens[0]!.request).toMatchObject({ requestedBy: "human", focus: true });
    }).pipe(Effect.scoped),
  );
});

describe("a layout that fails", () => {
  it.effect("fails the attach with its error and raises an attention item", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      layout.failWith = "float.sh exited with code 1: no block named block:gone";
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      const items = yield* regent.attention();
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item).toMatchObject({ kind: "attach-failed", threadId: thread.id });
      expect(item!.summary).toMatch(/TUI did not open: .*no block named block:gone/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toBeNull();

      // Once the layout is fixed, the next attach opens, which resolves the item.
      layout.failWith = undefined;
      yield* attachRunning(thread.id);
      yield* drain();
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces its attention item when it fails again, with the new error", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      layout.failWith = "float.sh exited with code 1: no block named block:gone";
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      const firstItems = yield* regent.attention();
      expect(firstItems).toHaveLength(1);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");

      layout.failWith = "float.sh exited with code 2: rex is not running";
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      const items = yield* regent.attention();
      expect(items).toHaveLength(1);
      const [second] = items;
      expect(second!.id).not.toBe(firstItems[0]!.id);
      expect(second!.summary).toMatch(/TUI did not open: .*rex is not running/);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the TUI running when it fails after starting the command", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, dispatch, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      // The command joins the attach while the layout runs, which runs before the handoff (#501),
      // so the command claims the attach once the layout has failed.
      layout.whileOpen = (request) =>
        dispatch("thread.attach", { here: true }, request.thread.id).pipe(
          Effect.asVoid,
          Effect.orDie,
        );
      layout.failWith = "float.sh exited with code 1: rex window move failed";
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      expect(layout.opens).toHaveLength(1);
      expect((yield* regent.show(thread.id)).attach?.block).toBe("block:test");
      yield* wrapper.started;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toMatchObject({ status: "running" });
      expect(detail.lease).toMatchObject({ holder: "attached" });
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the attach after the open timeout when it never starts the command", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      // The layout returns at once and starts no command.
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      yield* drain();
      expect(yield* regent.attention()).toEqual([]);
      yield* drain({ advance: true });
      const items = yield* regent.attention();
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item!.summary).toMatch(/the layout did not start the TUI within 1m/);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );
});

describe("regent attach --here", () => {
  it.effect("starts its own attach when no layout started one, and opens no layout", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { layout, regent, drain },
      } = yield* setupAttach();
      const { thread, process } = yield* idleThread;
      const terminal = here(thread.id, { origin: "block:typed" });
      expect(yield* terminal.ready("block:typed")).toMatchObject({
        command: tuiCommand("pi"),
        args: ["--session", process.sessionRef, "--model", process.spec.model],
      });
      yield* terminal.started;
      expect(layout.opens).toHaveLength(0);
      expect((yield* regent.show(thread.id)).attach).toMatchObject({
        status: "running",
        block: "block:typed",
        requestedBy: "human",
        origin: "block:typed",
      });

      yield* terminal.exited();
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a mid-turn Thread's tool boundary, then continues the turn in the TUI", () =>
    Effect.gen(function* () {
      const {
        fake,
        here,
        loadExtension,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        driver: {
          holdInterrupts: true,
        },
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      expect(process.prompts).toHaveLength(1);
      yield* process.startTurn;
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      const seen = yield* Queue.unbounded<PeekEvent>();
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Queue.offer(seen, event)),
        Effect.forkScoped,
      );
      // The peek's first event shows it is subscribed.
      yield* Queue.take(seen);
      const terminal = here(thread.id);
      const claiming = yield* terminal.ready().pipe(Effect.forkScoped);
      yield* Stream.fromQueue(seen).pipe(
        Stream.filter((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
        Stream.runHead,
      );
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      const tui = yield* Fiber.join(claiming);
      yield* terminal.started;
      expect(layout.opens).toHaveLength(0);

      const pi = loadExtension(terminal.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* drain();
      yield* waitOutsideDaemon(
        "the pi extension receives the continued turn",
        () => pi.sent.length === 1,
      );
      expect(pi.sent[0]!.content).toMatch(/The human attached to this session/);
      expect(pi.sent[0]!.content).toMatch(/Halfway through\./);
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the block of a Thread already attached elsewhere, and claims nothing", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        here,
        world: { layout, regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      expect(yield* here(thread.id).claim).toMatchObject({
        _tag: "Elsewhere",
        attach: { outcome: "focused", block: "block:test" },
      });
      yield* drain();
      expect(layout.focuses).toEqual(["block:test"]);
      expect((yield* regent.show(thread.id)).attach?.block).toBe("block:test");
    }).pipe(Effect.scoped),
  );

  it.effect("records a hook's attach as hook:<name>, and does not take focus", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ config: '[hooks.post-create]\nopen = ["open"]' });
      const gate = yield* Deferred.make<void>();
      fixture.world.hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* Deferred.await(gate);
            yield* fixture.world.verbs
              .hook(run.credential)
              .attach({ thread: { ref: run.payload.thread!.id } });
            return { ok: true } as const;
          }),
        ).pipe(Effect.orDie),
      );
      const { thread } = yield* fixture.idleThread;
      yield* Deferred.succeed(gate, undefined);
      yield* fixture.world.layout.opened(1);
      expect(fixture.world.layout.opens[0]!.request).toMatchObject({
        thread: { id: thread.id },
        requestedBy: "hook:open",
        focus: false,
      });
    }).pipe(Effect.scoped),
  );

  // ADR-0020: an agent may run a TUI in its own terminal, as the user may.
  it.effect("is not refused for an agent", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { verbs },
      } = yield* setupAttach();
      const { thread, process } = yield* idleThread;
      const { thread: other } = yield* idleThread;
      const result = yield* verbs.of(process).attach({ thread: { ref: other.id }, here: true });
      expect(result.attached).toMatchObject({ thread: `alpha:${other.name}` });
      expect(thread.id).not.toBe(other.id);
    }).pipe(Effect.scoped),
  );
});

describe("a layout command's focused attach (#783)", () => {
  const attachThrough = (layoutName: string, focus: boolean | undefined) =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { layout, verbs, drain },
      } = yield* setupAttach({ config: `[layouts]\nside = ["rex-side", "--right"]\n` });
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({
        thread: { ref: thread.id },
        layout: layoutName,
        ...(focus === undefined ? {} : { focus }),
      });
      yield* layout.opened(1);
      const wrapper = here(thread.id);
      yield* wrapper.ready("block:side");
      yield* drain();
      // Not before the TUI starts.
      expect(layout.shows).toEqual([]);
      yield* wrapper.started;
      yield* drain();
      return layout.shows;
    });

  it.effect("has the Rex apps show the TUI's block once it starts", () =>
    Effect.gen(function* () {
      expect(yield* attachThrough("side", undefined)).toEqual(["block:side"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows nothing for an attach that asks for no focus", () =>
    Effect.gen(function* () {
      expect(yield* attachThrough("side", false)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the built-in layouts to show their own tab", () =>
    Effect.gen(function* () {
      expect(yield* attachThrough("tab", undefined)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
