/**
 * The handshake as Daemons of other versions answer it. A client must read the welcome and the
 * hello error from every version, because that is where it learns a Daemon is stale (#25). Each
 * case replays a frame an older Daemon really sends, from a stand-in socket.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A stand-in Daemon socket that answers with a recorded frame.
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Connection from "../src/client/Connection.ts";
import { tempStateDir } from "./harness.ts";

/** A socket that answers any hello with `frame`, for the scope. */
const daemonAnswering = (frame: unknown) =>
  Effect.gen(function* () {
    const socketPath = NodePath.join(yield* tempStateDir, "daemon.sock");
    yield* Effect.acquireRelease(
      Effect.callback<NodeNet.Server>((resume) => {
        const server = NodeNet.createServer((socket) => {
          socket.on("error", () => {});
          socket.once("data", () => socket.write(`${JSON.stringify(frame)}\n`));
        });
        server.listen(socketPath, () => {
          resume(Effect.succeed(server));
        });
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
    );
    return socketPath;
  });

const welcome = { type: "welcome", protocol: 2, build: "aaaaaaa@1000", pid: 4242 };

describe("a handshake with a Daemon of another version", () => {
  it.effect("reads activity without `background` from a Daemon built before #5 as none", () =>
    Effect.gen(function* () {
      const socketPath = yield* daemonAnswering({
        ...welcome,
        activity: { turns: 1, attached: 0 },
      });
      const connection = yield* Connection.connect(socketPath, { client: "cli" });
      expect(connection.welcome).toEqual({
        protocol: 2,
        build: "aaaaaaa@1000",
        pid: 4242,
        activity: { turns: 1, attached: 0, background: 0 },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads a welcome with no activity, from a Daemon built before #25", () =>
    Effect.gen(function* () {
      const socketPath = yield* daemonAnswering({ ...welcome, build: "0.0.0" });
      const connection = yield* Connection.connect(socketPath, { client: "cli" });
      expect(connection.welcome).toEqual({ protocol: 2, build: "0.0.0", pid: 4242 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "treats activity it cannot read as unknown, and fields it does not know as absent",
    () =>
      Effect.gen(function* () {
        const socketPath = yield* daemonAnswering({
          ...welcome,
          activity: { turns: "many" },
          uptime: 12,
        });
        const connection = yield* Connection.connect(socketPath, { client: "cli" });
        expect(connection.welcome).toEqual({ protocol: 2, build: "aaaaaaa@1000", pid: 4242 });
      }).pipe(Effect.scoped),
  );

  it.effect("reads the Daemon's report from a hello error, with lenient activity", () =>
    Effect.gen(function* () {
      const socketPath = yield* daemonAnswering({
        type: "error",
        error: { code: "protocol_mismatch", message: "The Daemon speaks protocol 1." },
        protocol: 1,
        build: "aaaaaaa@1000",
        activity: { turns: 0, attached: 0 },
      });
      const rejected = yield* Effect.flip(Connection.connect(socketPath, { client: "cli" }));
      expect(rejected).toMatchObject({
        _tag: "HandshakeRejected",
        daemon: {
          protocol: 1,
          build: "aaaaaaa@1000",
          activity: { turns: 0, attached: 0, background: 0 },
        },
      });
    }).pipe(Effect.scoped),
  );
});
