/**
 * Adapter handshakes (ticket #6; #1 story 57, amendment 14). Every Adapter opens its connection
 * with a `hello` that carries its protocol and build versions and its identity. When either
 * version differs from the Daemon's, the socket refuses it, the Adapter goes inert, and this
 * module raises an Attention item naming the fix. A later Adapter for the Thread that matches
 * resolves the item: its cause has cleared.
 *
 * t3code refuses an incompatible client with a structured `orchestration_protocol_incompatible`
 * error (`apps/server/src/environment.ts:13-23`, commit 73c1866) and has no Attention model.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { combine, openAttention, resolveAttention } from "../attention/attention.ts";
import { command, CommandRejected, type ModuleFactory } from "../engine/Module.ts";
import { hashToken } from "../headless/launchToken.ts";
import type { AdapterIdentity, Hello } from "../protocol.ts";
import { authenticateAgent } from "./agentIdentity.ts";

const ADAPTER_CONNECTED = "adapter.connected";
const ADAPTER_MISMATCH = "adapter.mismatch";

const adapterMismatchCause = (threadId: string) => `adapter-mismatch:${threadId}`;

const ConnectedPayload = Schema.Struct({
  token: Schema.String,
  session: Schema.String,
});
const MismatchPayload = Schema.Struct({
  token: Schema.String,
  harness: Schema.String,
  adapterProtocol: Schema.Number,
  adapterBuild: Schema.String,
  daemonProtocol: Schema.Number,
  daemonBuild: Schema.String,
});

/** The command a handshake becomes, for an Adapter `hello` that names its Thread. */
export const handshakeCommand = (
  connectionId: string,
  hello: Hello & { readonly adapter: AdapterIdentity },
  daemon: { readonly protocol: number; readonly build: string },
) => {
  const matches = hello.protocol === daemon.protocol && hello.build === daemon.build;
  const { threadId, token, session, harness } = hello.adapter;
  return {
    commandId: `adapter:${threadId}:${connectionId}`,
    threadId,
    ...(matches
      ? { type: ADAPTER_CONNECTED, payload: { token, session } }
      : {
          type: ADAPTER_MISMATCH,
          payload: {
            token,
            harness,
            adapterProtocol: hello.protocol,
            adapterBuild: hello.build,
            daemonProtocol: daemon.protocol,
            daemonBuild: daemon.build,
          },
        }),
  };
};

export const makeAdapterModule: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    name: "adapter",
    commands: {
      [ADAPTER_CONNECTED]: command(ConnectedPayload, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          yield* authenticateAgent(sql, { threadId, ...payload });
          return {
            events: yield* resolveAttention(
              sql,
              { threadId, kinds: ["adapter-mismatch"] },
              "An Adapter with matching versions connected.",
            ),
          };
        }),
      ),
      // Only the token is checked: a refused Adapter may be too old to report its session.
      [ADAPTER_MISMATCH]: command(MismatchPayload, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const lease = (yield* sql<{ readonly token_hash: string | null }>`
            SELECT token_hash FROM leases WHERE thread_id = ${threadId}
          `)[0];
          if (lease?.token_hash == null || lease.token_hash !== hashToken(payload.token)) {
            return yield* new CommandRejected({
              reason: "The Adapter's token does not belong to the Thread's Lease holder.",
            });
          }
          const thread = (yield* sql<{ readonly project: string; readonly name: string }>`
            SELECT project, name FROM threads WHERE thread_id = ${threadId}
          `)[0];
          const label = thread === undefined ? threadId : `${thread.project}/${thread.name}`;
          return combine(
            yield* openAttention(sql, commandId, now, {
              kind: "adapter-mismatch",
              threadId,
              causeKey: adapterMismatchCause(threadId),
              summary: `${label}'s ${payload.harness} Adapter runs protocol ${payload.adapterProtocol}, build ${payload.adapterBuild}; the Daemon runs protocol ${payload.daemonProtocol}, build ${payload.daemonBuild}. The Adapter is inert, so the agent cannot use regent_send or regent_threads.`,
              hint: "Run `regent daemon stop` so the next command starts a Daemon from the current checkout, and load regent's Claude plugin and pi extension from that checkout. The item clears when a matching Adapter connects.",
            }),
          );
        }),
      ),
    },
  };
});
