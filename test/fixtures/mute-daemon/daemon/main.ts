/**
 * Plays a regent daemon the CLI cannot talk to. Its path ends in `daemon/main.ts`, so the CLI
 * takes it for a daemon when it reads its pid from `daemon.json`. It prints `ready` once set up.
 *
 * Modes, from argv:
 * - `silent`: accepts connections on the socket and never writes a byte.
 * - `deaf`: welcomes the client, then never answers its calls, `stop` included.
 * - `mismatch`: refuses every handshake as a daemon on another protocol version would.
 * - `stubborn`: as `silent`, and ignores SIGTERM, so only SIGKILL stops it.
 * - `no-socket`: records its pid but does not listen, as a daemon whose socket file was removed.
 * - `unrecorded`: as `silent`, with no `daemon.json`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A bare stand-in process, with no Effect runtime to stop.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

const MODES = ["silent", "deaf", "mismatch", "stubborn", "no-socket", "unrecorded"] as const;
export type Mode = (typeof MODES)[number];

const mode = process.argv[2] as Mode;
if (!MODES.includes(mode)) throw new Error(`unknown mode: ${process.argv[2]}`);
const stateDir = process.env.REGENT_STATE_DIR;
if (stateDir === undefined) throw new Error("REGENT_STATE_DIR is not set");

if (mode === "stubborn") process.on("SIGTERM", () => {});

const record = () => {
  if (mode === "unrecorded") return;
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "daemon.json"),
    JSON.stringify({ pid: process.pid, build: "mute@0", protocol: 0, startedAt: 0 }),
  );
};

/** Answers the client's `hello`, if this mode answers it at all. */
const answerHello = (socket: NodeNet.Socket) => {
  if (mode === "deaf") {
    socket.write(
      `${JSON.stringify({ type: "welcome", protocol: 0, build: "mute@0", pid: process.pid })}\n`,
    );
  } else if (mode === "mismatch") {
    socket.end(
      `${JSON.stringify({
        type: "error",
        error: { code: "protocol_mismatch", message: "The daemon speaks protocol 0." },
        protocol: 0,
        build: "mute@0",
      })}\n`,
    );
  }
};

if (mode === "no-socket") {
  record();
  process.stdout.write("ready\n");
  // @effect-diagnostics-next-line globalTimers:off -- Keeps the bare process alive until it is signalled.
  setInterval(() => {}, 60_000);
} else {
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => answerHello(socket));
  });
  server.listen(NodePath.join(stateDir, "daemon.sock"), () => {
    record();
    process.stdout.write("ready\n");
  });
}
