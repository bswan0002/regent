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
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ApprovalAnswer, ApprovalGet } from "../approvals/operations.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import type { PayloadOf } from "../engine/Operation.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { jsonFlag, printJson } from "./output.ts";
import { AgentShellRefused, benOnly, cliConnectOptions } from "./shellIdentity.ts";

const idArgument = Argument.String("id").pipe(
  Argument.withDescription("The Approval's id, as `regent attention` shows it."),
);

const answer = Effect.fn("cli/approvals.answer")(function* (
  approvalId: string,
  payload: Omit<PayloadOf<typeof ApprovalAnswer>, "approvalId">,
) {
  const refused = benOnly(process.env, "answer an Approval");
  if (refused !== undefined) return yield* new AgentShellRefused({ reason: refused });
  const daemon = yield* connectOrStart(
    statePaths(defaultStateDir()),
    cliConnectOptions(process.env),
  );
  const approval = yield* daemon.query(ApprovalGet, { approvalId });
  return yield* daemon.dispatch(
    ApprovalAnswer,
    { approvalId: approval.id, ...payload },
    { threadId: approval.threadId },
  );
}, Effect.scoped);

const approveCommand = Command.make("approve", {
  id: idArgument,
  session: Flag.Boolean("session").pipe(
    Flag.withDescription(
      "Also allow the same call for the rest of the Thread's session. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Approve a pending Approval: the Thread's tool call runs. Only you can run it, not an agent.",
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
    "Deny a pending Approval: the Thread's tool call does not run, and the agent hears why. Only you can run it, not an agent.",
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
