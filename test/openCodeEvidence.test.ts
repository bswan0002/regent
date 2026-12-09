/**
 * OpenCode's evidence reader (ADR-0017, ADR-0022) against the scripted server
 * (`scriptedOpenCode.ts`), whose sessions outlive each server as OpenCode's database does. A case
 * leaves a session as a dead process left it, then reads it on a fresh server.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { EvidenceSpec, SentDelivery } from "../src/harness/HarnessDefinition.ts";
import { openCodeEvidence } from "../src/opencode/evidence.ts";
import { openCodePromptRef } from "../src/opencode/OpenCodeDriver.ts";
import { makeOpenCodeHome, makeScriptedOpenCodeServers, type Reply } from "./scriptedOpenCode.ts";

const SESSION = "ses_0f0000000000BBBBBBBBBBBBBB";

const sent = (deliveryId: string): SentDelivery => ({ deliveryId, text: "", sentAt: 0 });

const spec = (deliveries: ReadonlyArray<SentDelivery>, sessionRef = SESSION): EvidenceSpec => ({
  cwd: "/scripted/cwd",
  sessionRef,
  env: { OPENCODE_CONFIG_CONTENT: '{"theme":"x"}' },
  launchArgs: ["--log-level", "DEBUG"],
  mode: "headless",
  deliveries,
});

const userMessage = (deliveryId: string) => ({
  id: `msg_${deliveryId}`,
  type: "user",
  text: "",
  metadata: { regent: openCodePromptRef(deliveryId) },
});

const inboxItem = (deliveryId: string) => ({
  id: `msg_inbox_${deliveryId}`,
  sessionID: SESSION,
  type: "user" as const,
  payload: { text: "", metadata: { regent: openCodePromptRef(deliveryId) } },
  delivery: "queue" as const,
});

describe("OpenCode's evidence", () => {
  it.effect("reads a delivery the model read, and takes back one still in the inbox", () =>
    Effect.gen(function* () {
      const home = makeOpenCodeHome();
      // More messages than one page, newest last, with another client's among them.
      const messages = [
        ...["d1", "d2", "d3", "d4", "d5"].map(userMessage),
        { id: "msg_tui", type: "user", text: "From the TUI." },
      ];
      home.sessions.set(SESSION, {
        id: SESSION,
        model: undefined,
        permissions: [],
        inbox: [inboxItem("d6"), inboxItem("d7")],
        messages,
      });
      const servers = makeScriptedOpenCodeServers(home);
      const verdicts = yield* openCodeEvidence({ command: "opencode", server: servers.factory })(
        spec([sent("d1"), sent("d5"), sent("d6"), sent("d8")]),
      );
      expect(verdicts).toEqual({ d1: "read", d5: "read", d6: "unread", d8: "unread" });
      // Every regent input left the inbox, not only the one asked about.
      expect(home.sessions.get(SESSION)!.inbox).toEqual([]);
      // The server ran as the Thread's did, with the role's config and args.
      const server = servers.latest;
      expect(server.options).toMatchObject({
        cwd: "/scripted/cwd",
        args: ["--log-level", "DEBUG"],
        config: '{"theme":"x"}',
      });
      // The first page carries the query, each next one only its cursor.
      const pages = server.requests("GET /api/session/:id/message");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0]!.query.get("type")).toBe("user");
      for (const page of pages.slice(1)) expect([...page.query.keys()]).toEqual(["cursor"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads input the model took as its cancel arrived, which OpenCode answers as done",
    () =>
      Effect.gen(function* () {
        const home = makeOpenCodeHome();
        home.sessions.set(SESSION, {
          id: SESSION,
          model: undefined,
          permissions: [],
          inbox: [inboxItem("d1")],
          messages: [],
        });
        const servers = makeScriptedOpenCodeServers(home);
        const evidence = openCodeEvidence({
          command: "opencode",
          server: (options) =>
            servers.factory(options).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  // The model takes it first; OpenCode answers the cancel with success all the same.
                  servers.latest.answer("DELETE /api/session/:id/inbox/:id", () => {
                    const session = home.sessions.get(SESSION)!;
                    session.inbox.splice(0);
                    session.messages.push(userMessage("d1"));
                    return { status: 204 };
                  }),
                ),
              ),
            ),
        });
        expect(yield* evidence(spec([sent("d1")]))).toEqual({ d1: "read" });
      }).pipe(Effect.scoped),
  );

  it.effect("finds every delivery lost when OpenCode has no session", () =>
    Effect.gen(function* () {
      const servers = makeScriptedOpenCodeServers();
      const verdicts = yield* openCodeEvidence({ command: "opencode", server: servers.factory })(
        spec([sent("d1"), sent("d2")]),
      );
      expect(verdicts).toEqual({ d1: "lost", d2: "lost" });
    }).pipe(Effect.scoped),
  );

  it.effect("fails, for the settle to retry, when the server refuses the read", () =>
    Effect.gen(function* () {
      const home = makeOpenCodeHome();
      home.sessions.set(SESSION, {
        id: SESSION,
        model: undefined,
        permissions: [],
        inbox: [],
        messages: [],
      });
      const servers = makeScriptedOpenCodeServers(home);
      /** The reader, on servers that answer the message list this way. */
      const reading = (reply: Reply) =>
        openCodeEvidence({
          command: "opencode",
          server: (options) =>
            servers
              .factory(options)
              .pipe(
                Effect.tap(() =>
                  Effect.sync(() =>
                    servers.latest.answer("GET /api/session/:id/message", () => reply),
                  ),
                ),
              ),
        });
      expect(yield* Effect.flip(reading({ status: 500 })(spec([sent("d1")])))).toMatchObject({
        _tag: "DriverError",
        operation: "read OpenCode's inbox and messages",
      });
      // A page with no message list is no evidence either.
      expect(
        yield* Effect.flip(reading({ status: 200, body: {} })(spec([sent("d1")]))),
      ).toMatchObject({ detail: expect.stringContaining("OpenCode sent no message list") });
    }).pipe(Effect.scoped),
  );
});
