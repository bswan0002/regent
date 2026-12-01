/**
 * `regent approve <id>` and `regent deny <id> [reason]`: Ben answers a pending Approval (#12).
 *
 * Each looks the Approval up, then dispatches the answer to its Thread, so the Daemon decides it
 * in order with the turn end or exit that would expire it. Only Ben may answer: the CLI refuses
 * in an agent's shell, and the Daemon refuses the answer from any client but the CLI.
 *
 * t3code's counterpart is its approval card, answered with `accept`, `acceptForSession`, or
 * `decline` (`apps/server/src/orchestration-v2/RuntimeRequestService.ts:66-142`, commit
 * 73c1866). `--session` is `acceptForSession`.
 */
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  APPROVAL_ANSWER,
  APPROVAL_GET,
  type ApprovalAnswerResult,
} from "../approvals/ApprovalCommands.ts";
import type { ApprovalView } from "../approvals/approvals.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import type { DispatchResult } from "../engine/Engine.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { jsonFlag, printJson } from "./output.ts";
import { AgentShellRefused, benOnly } from "./shellIdentity.ts";

const idArgument = Argument.String("id").pipe(
  Argument.withDescription("The Approval's id, as `regent attention` shows it."),
);

const answer = Effect.fn("cli/approvals.answer")(function* (
  approvalId: string,
  payload: Record<string, unknown>,
) {
  const refused = benOnly(process.env, "answer an Approval");
  if (refused !== undefined) return yield* new AgentShellRefused({ reason: refused });
  const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
  const approval = (yield* connection.call({
    type: "query",
    name: APPROVAL_GET,
    input: { approvalId },
  })) as ApprovalView;
  const reply = (yield* connection.call({
    type: "dispatch",
    command: {
      commandId: SecureRandom.uuidV4Unsafe(),
      type: APPROVAL_ANSWER,
      threadId: approval.threadId,
      payload: { approvalId: approval.id, ...payload },
    },
  })) as DispatchResult;
  return reply.result as ApprovalAnswerResult;
}, Effect.scoped);

const approveCommand = Command.make("approve", {
  id: idArgument,
  session: Flag.Boolean("session").pipe(
    Flag.withDescription("Also allow the same call for the rest of the Thread's session."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Approve a pending Approval: the Thread's tool call runs. Only Ben can run it.",
  ),
  Command.withHandler(({ id, session, json }) =>
    Effect.gen(function* () {
      const result = yield* answer(id, {
        decision: "allow",
        scope: session ? "session" : "once",
      });
      yield* json
        ? printJson(result)
        : Console.log(
            `Approved ${result.approvalId}: ${result.thread} runs ${result.call}${session ? ", and may again this session" : ""}.`,
          );
    }),
  ),
);

const denyCommand = Command.make("deny", {
  id: idArgument,
  reason: Argument.String("reason").pipe(
    Argument.withDescription("Why, told to the agent."),
    Argument.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Deny a pending Approval: the Thread's tool call does not run, and the agent hears why. Only Ben can run it.",
  ),
  Command.withHandler(({ id, reason, json }) =>
    Effect.gen(function* () {
      const result = yield* answer(id, {
        decision: "deny",
        ...Option.match(reason, { onNone: () => ({}), onSome: (text) => ({ reason: text }) }),
      });
      yield* json
        ? printJson(result)
        : Console.log(`Denied ${result.approvalId}: ${result.thread} will not run ${result.call}.`);
    }),
  ),
);

export const approvalCommands = [approveCommand, denyCommand] as const;
