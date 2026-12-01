/**
 * Plays a regent Daemon the CLI cannot talk to. Its path ends in `daemon/main.ts`, so the CLI
 * takes it for a Daemon when it reads its pid from `daemon.json`. It prints `ready` once set up.
 *
 * Modes, from argv:
 * - `silent`: accepts connections on the socket and never writes a byte.
 * - `stubborn`: as `silent`, and ignores SIGTERM, so only SIGKILL stops it.
 * - `no-socket`: records its pid but does not listen, as a Daemon whose socket file was removed.
 * - `unrecorded`: as `silent`, with no `daemon.json`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A bare stand-in process, with no Effect runtime to stop.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

const mode = process.argv[2] ?? "silent";
const stateDir = process.env.REGENT_STATE_DIR;
if (stateDir === undefined) throw new Error("REGENT_STATE_DIR is not set");

const sockets: Array<NodeNet.Socket> = [];
if (mode === "stubborn") process.on("SIGTERM", () => {});

const record = () => {
  if (mode === "unrecorded") return;
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "daemon.json"),
    JSON.stringify({ pid: process.pid, build: "mute@0", protocol: 0, startedAt: 0 }),
  );
};

if (mode === "no-socket") {
  record();
  process.stdout.write("ready\n");
  // @effect-diagnostics-next-line globalTimers:off -- Keeps the bare process alive until it is signalled.
  setInterval(() => {}, 60_000);
} else {
  const server = NodeNet.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
  });
  server.listen(NodePath.join(stateDir, "daemon.sock"), () => {
    record();
    process.stdout.write("ready\n");
  });
}
