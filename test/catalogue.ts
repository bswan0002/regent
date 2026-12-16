/**
 * The operations clients call, by name: every operation in an `operations.ts` beside a module, and
 * the adapter event report. Commands only the daemon's own effects and hooks send are declared
 * beside their handlers and are not listed.
 */
import * as AdapterEvents from "../src/adapters/adapterEvent.ts";
import * as Approvals from "../src/approvals/operations.ts";
import * as Attach from "../src/attach/operations.ts";
import * as Attention from "../src/attention/operations.ts";
import * as Chat from "../src/chat/operations.ts";
import type { CommandOperation, QueryOperation, StreamOperation } from "../src/engine/Operation.ts";
import * as Headless from "../src/headless/operations.ts";
import * as Hooks from "../src/hooks/operations.ts";
import * as Projects from "../src/projects/operations.ts";
import * as PullRequests from "../src/pullRequests/operations.ts";
import * as Requests from "../src/requests/operations.ts";
import * as Threads from "../src/threads/operations.ts";
import * as Waits from "../src/waits/operations.ts";
import * as Workspaces from "../src/workspaces/operations.ts";

const operations = [
  Approvals.ApprovalAnswer,
  Approvals.ApprovalGet,
  Attach.ThreadAttach,
  Attach.AttachWrapperReady,
  Attach.AttachStarted,
  Attach.AttachExited,
  Attach.AttachClaimable,
  Attach.AttachOpened,
  Attach.AttachHurry,
  Attach.AttachCancel,
  Attach.ThreadDetach,
  Attach.AttachInstructions,
  Attach.AdapterDeliveries,
  Attach.AttachDryRun,
  Attach.AttachLaunchEnv,
  Attention.HumanReceive,
  Attention.HumanInboxRead,
  Attention.AttentionList,
  Attention.AttentionSee,
  Attention.HumanInbox,
  Attention.LegacyHumanReceive,
  Attention.LegacyHumanInboxRead,
  Attention.LegacyHumanInbox,
  Headless.MessageSend,
  Headless.WakeBudgetReset,
  AdapterEvents.AdapterEventReport,
  Headless.ThreadPeek,
  Chat.ThreadChat,
  Chat.ChatReceipts,
  Headless.DeliveriesStuck,
  Headless.DeliveriesSettleStuck,
  Hooks.HookList,
  Hooks.HookTest,
  Projects.ProjectRename,
  Projects.ProjectRemove,
  Requests.ThreadStop,
  Requests.RequestCancel,
  Requests.RequestFail,
  Requests.QuestionAsk,
  Requests.QuestionAnswer,
  Requests.RequestGet,
  Requests.RequestList,
  Requests.RequestSummarize,
  Requests.RequestContext,
  Requests.RequestWait,
  Threads.ThreadCreate,
  Threads.ThreadRename,
  Threads.ThreadSet,
  Threads.ThreadArchive,
  Threads.ThreadUnarchive,
  Threads.ThreadList,
  Threads.ThreadResolve,
  Threads.ThreadShow,
  Threads.ThreadSkills,
  Threads.RoleList,
  Threads.Fleet,
  Workspaces.WorkspaceRemove,
  Workspaces.WorkspaceFind,
  Workspaces.WorkspacePaths,
  Workspaces.WorkspaceSettled,
  Waits.WaitStart,
  Waits.WaitCancel,
  PullRequests.PullRequestsRefresh,
  PullRequests.PullRequestsLink,
] as const;

type Operations = (typeof operations)[number];
type Named<K extends Operations["kind"]> = {
  readonly [Op in Extract<Operations, { readonly kind: K }> as Op["name"]]: Op;
};

export const catalogue = {
  operations: operations as ReadonlyArray<CommandOperation | QueryOperation | StreamOperation>,
  commands: Object.fromEntries(
    operations.filter((op) => op.kind === "command").map((op) => [op.name, op]),
  ) as Named<"command">,
  queries: Object.fromEntries(
    operations.filter((op) => op.kind === "query").map((op) => [op.name, op]),
  ) as Named<"query">,
  streams: Object.fromEntries(
    operations.filter((op) => op.kind === "stream").map((op) => [op.name, op]),
  ) as Named<"stream">,
};
