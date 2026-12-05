/**
 * Adapter handshakes (ticket #6; #1 story 57, amendment 14). Every adapter opens its connection
 * with a `hello` that carries its protocol and build versions and its identity. When its protocol
 * differs from the daemon's, the socket refuses it, the adapter goes inert, and this module
 * raises an attention item naming the fix. A later adapter for the Thread that matches resolves
 * the item: its cause has cleared.
 *
 * A differing build alone is not refused, only logged once by the socket: the user's installed plugin
 * runs code from their checkout, so every pull would otherwise make new sessions' adapters inert
 * until the daemon restarted, breaking the tools just when they are used.
 *
 * t3code refuses an incompatible client with a structured `orchestration_protocol_incompatible`
 * error (`apps/server/src/environment.ts:13-23`, commit 73c1866) and has no attention model.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import { command, CommandRejected, type ModuleFactory, stage } from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import type { AdapterIdentity, Hello } from "../protocol.ts";
import { authenticateAgent, holdsLeaseToken } from "./agentIdentity.ts";
import { recordModel } from "../threads/modelRecorded.ts";
import { readThread } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

const ADAPTER_CONNECTED = "adapter.connected";
const ADAPTER_MISMATCH = "adapter.mismatch";

const adapterMismatchCause = (threadId: string) => `adapter-mismatch:${threadId}`;

const ConnectedPayload = Schema.Struct({
  token: Schema.String,
  session: Schema.String,
  model: Schema.optionalKey(Schema.String),
});
const MismatchPayload = Schema.Struct({
  token: Schema.String,
  harness: Schema.String,
  adapterProtocol: Schema.Number,
  adapterBuild: Schema.String,
  daemonProtocol: Schema.Number,
  daemonBuild: Schema.String,
});
/** An adapter's handshake, recorded by the socket server: its versions matched, or not. */
const AdapterConnected = commandOperation(ADAPTER_CONNECTED, {
  payload: ConnectedPayload,
  result: NoResult,
});
const AdapterMismatch = commandOperation(ADAPTER_MISMATCH, {
  payload: MismatchPayload,
  result: NoResult,
});

/** The command a handshake becomes, for an adapter `hello` that names its Thread. */
export const handshakeCommand = (
  connectionId: string,
  hello: Hello & { readonly adapter: AdapterIdentity },
  daemon: { readonly protocol: number; readonly build: string },
) => {
  const matches = hello.protocol === daemon.protocol;
  const { threadId, token, session, harness, model } = hello.adapter;
  return {
    commandId: `adapter:${threadId}:${connectionId}`,
    threadId,
    ...(matches
      ? {
          type: ADAPTER_CONNECTED,
          payload: { token, session, ...(model === undefined ? {} : { model }) },
        }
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
      [ADAPTER_CONNECTED]: command(AdapterConnected, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          yield* authenticateAgent(sql, {
            threadId,
            token: payload.token,
            session: payload.session,
          });
          const thread = yield* readThread(sql, threadId);
          yield* stage([
            ...(yield* resolveAttention(
              sql,
              { threadId, kinds: ["adapter-mismatch"] },
              "An adapter with matching versions connected.",
            )),
            ...recordModel(thread, payload.model),
          ]);
          return {};
        }),
      ),
      // Only the token is checked: a refused adapter may be too old to report its session.
      [ADAPTER_MISMATCH]: command(AdapterMismatch, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          if (!(yield* holdsLeaseToken(sql, threadId, payload.token))) {
            return yield* new CommandRejected({
              reason: "The adapter's token does not belong to the Thread's lease holder.",
            });
          }
          const thread = yield* readThread(sql, threadId);
          const label = thread === undefined ? threadId : qualifiedName(thread);
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "adapter-mismatch",
            threadId,
            causeKey: adapterMismatchCause(threadId),
            summary: `${label}'s ${payload.harness} adapter runs protocol ${payload.adapterProtocol}, build ${payload.adapterBuild}; the daemon runs protocol ${payload.daemonProtocol}, build ${payload.daemonBuild}. The adapter is inert, so the agent cannot use regent_send or regent_threads.`,
            hint: "Run `regent daemon stop` so the next command starts a daemon from the current checkout, and load Regent's Claude plugin and pi extension from that checkout. The item clears when an adapter on the daemon's protocol connects.",
          });
          yield* stage(raised.events);
          return {};
        }),
      ),
    },
  };
});
