/**
 * `daemon.json`: who the running Daemon is. Published once it is ready and removed on exit,
 * as t3code's `server-runtime.json` (`apps/server/src/serverRuntimeState.ts`). The CLI reads
 * it to stop a Daemon it cannot handshake with, such as one on another protocol version.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The runtime record is written and read synchronously, by the Daemon and by a CLI that may not reach it.
import * as NodeFS from "node:fs";
import * as Schema from "effect/Schema";

export const RuntimeRecord = Schema.Struct({
  pid: Schema.Number,
  build: Schema.String,
  protocol: Schema.Number,
  startedAt: Schema.Number,
});
export type RuntimeRecord = typeof RuntimeRecord.Type;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(RuntimeRecord));

export const write = (path: string, record: RuntimeRecord): void => {
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, JSON.stringify(record));
  NodeFS.renameSync(temporary, path);
};

export const read = (path: string): RuntimeRecord | undefined => {
  try {
    const decoded = decode(NodeFS.readFileSync(path, "utf8"));
    return decoded._tag === "Some" ? decoded.value : undefined;
  } catch {
    return undefined;
  }
};
