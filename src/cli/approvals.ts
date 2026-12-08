/**
 * `regent approve <id>` and `regent deny <id> [reason]`: answers a pending approval (#12).
 *
 * Each looks the approval up, then dispatches the answer to its Thread, so the daemon decides it
 * in order with the turn end or exit that would expire it. The user or any agent may answer
 * (ADR-0020); a hook may not (ADR-0015).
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
import type { PayloadOf } from "../engine/Operation.ts";
import { jsonFlag, printJson } from "./output.ts";
import { daemonClient, refuseInHookShell } from "./CliHost.ts";
import { shellVerbs } from "./threads.ts";

const idArgument = Argument.String("id").pipe(
  Argument.withDescription("The approval's id, as `regent attention` shows it."),
);

const answer = Effect.fn("cli/approvals.answer")(function* (
  approvalId: string,
  payload: Omit<PayloadOf<typeof ApprovalAnswer>, "approvalId" | "from">,
) {
  yield* refuseInHookShell("answer an approval");
  const daemon = yield* daemonClient;
  const approval = yield* daemon.query(ApprovalGet, { approvalId });
  // As this shell's speaker, so an agent's answer records its Thread (#765).
  const verbs = yield* shellVerbs;
  const { result } = yield* verbs.command(
    ApprovalAnswer,
    { approvalId: approval.id, ...payload },
    { to: { threadId: approval.threadId } },
  );
  return result;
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
  Command.withDescription("Approve a pending approval: the Thread's tool call runs."),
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
    "Deny a pending approval: the Thread's tool call does not run, and the agent hears why.",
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
