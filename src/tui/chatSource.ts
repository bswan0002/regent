/**
 * One read connection per visit. The wire protocol closes subscriptions with the socket.
 * Commands use the TUI's existing connection and the same speaker as the Inbox, even
 * after a reconnect. Only the user has a read receipt or local pane commands.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ApprovalAnswer } from "../approvals/operations.ts";
import { HumanInboxRead } from "../attention/operations.ts";
import {
  ChatReceipts,
  type Receipt,
  type ReceiptKey,
  type ChatEvent,
  type PageRequest,
  ThreadChat,
} from "../chat/operations.ts";
import { CallFailed } from "../client/Connection.ts";
import type { DaemonClient } from "../client/DaemonClient.ts";
import * as Verbs from "../client/Verbs.ts";
import { loadSettings, type TuiSettings } from "../config/Config.ts";
import {
  savePreference,
  type SavedPreference,
  type TuiPreferenceKey,
  type TuiPreferences,
} from "../config/editSettings.ts";
import type { Mention } from "../headless/mentions.ts";
import { MessageSend } from "../headless/operations.ts";
import { QuestionAnswer } from "../requests/operations.ts";
import { type ThreadSkill, ThreadSkills } from "../threads/operations.ts";
import { type WorkspacePath, WorkspacePaths } from "../workspaces/operations.ts";
import type { ChatLifecycle } from "./chatLifecycle.ts";
import type { ApprovalChoice } from "./inboxSource.ts";
import { err, ok, type Status } from "./statusLine.ts";

export type Submission =
  | {
      readonly kind: "message";
      readonly body: string;
      readonly mentions?: ReadonlyArray<Mention>;
    }
  | { readonly kind: "question"; readonly questionId: string; readonly answer: string }
  | { readonly kind: "approval"; readonly approvalId: string; readonly choice: ApprovalChoice };

export interface Submitted extends Status {
  readonly uncertain?: boolean;
  /** The Message the Daemon accepted. */
  readonly messageId?: string;
}

export interface ChatConnection {
  readonly stop: () => void;
  readonly receipts: (keys: readonly ReceiptKey[]) => Promise<readonly Receipt[]>;
  readonly page: (request: PageRequest) => Promise<readonly ChatEvent[]>;
}

export interface ChatSource {
  readonly settings: () => TuiSettings | null;
  /** Saves one preference in the user's config (`savePreference`). */
  readonly save?: <K extends TuiPreferenceKey>(
    key: K,
    shown: TuiPreferences[K],
    next: TuiPreferences[K],
  ) => SavedPreference;
  readonly lifecycle?: ChatLifecycle;
  readonly speaker: "human" | "agent" | "unidentified";
  readonly follow: (
    threadId: string,
    event: (event: ChatEvent) => void,
    lost: (reason: string) => void,
  ) => ChatConnection;
  /** A submission is repeatable after an ambiguous failure, with the same command id. */
  readonly prepare: (
    threadId: string,
    input: Submission,
    commandId?: string,
  ) => () => Promise<Submitted>;
  readonly read?: (ids: readonly string[]) => Promise<void>;
  /** What the Thread's own workspace holds that matches. Rejects when it cannot be searched. */
  readonly paths?: (threadId: string, query: string) => Promise<readonly WorkspacePath[]>;
  /** The skills the Thread's harness has there. Rejects when the harness cannot be asked. */
  readonly skills?: (threadId: string) => Promise<readonly ThreadSkill[]>;
}

interface Options {
  readonly configDir: string;
  readonly speaker: Verbs.Speaker;
  readonly lifecycle?: ChatLifecycle;
  readonly connect: Effect.Effect<DaemonClient, { readonly message: string }, Scope.Scope>;
  readonly current: () => DaemonClient;
}

const isFailed = Schema.is(CallFailed);

const followChat =
  (connect: Options["connect"]): ChatSource["follow"] =>
  (threadId, event, lost) => {
    let client: DaemonClient | undefined;
    let closed = false;
    let seconds = 1;
    const once = Effect.scoped(
      Effect.gen(function* () {
        const link = yield* connect.pipe(Effect.timeout("10 seconds"));
        if (closed) return;
        client = link;
        yield* link.subscribe(ThreadChat, { threadId }).pipe(
          Stream.runForEach((item) =>
            Effect.sync(() => {
              if (item.type === "recorded") seconds = 1;
              if (!closed) event(item);
            }),
          ),
        );
      }),
    );
    // Never warm, launch or replace a Daemon to view history.
    const fiber = Effect.runFork(
      Effect.gen(function* () {
        while (true) {
          const result = yield* Effect.result(once);
          if (closed) return;
          client = undefined;
          if (result._tag === "Failure" && isFailed(result.failure)) {
            lost(
              result.failure.error.code === "unknown_query"
                ? "Daemon lacks Chat · Ctrl R retry"
                : "Thread unavailable · Ctrl R retry",
            );
            return;
          }
          lost("Disconnected · reconnecting…");
          yield* Effect.sleep(seconds * 1000);
          seconds = Math.min(30, seconds * 2);
        }
      }),
    );
    return {
      stop: () => {
        closed = true;
        client = undefined;
        Effect.runFork(Fiber.interrupt(fiber));
      },
      receipts: (keys) =>
        client
          ? Effect.runPromise(client.query(ChatReceipts, { threadId, keys }))
          : Promise.reject(new Error("Chat is disconnected.")),
      page: (request) =>
        client
          ? Effect.runPromise(
              client.subscribe(ThreadChat, { threadId, page: request }).pipe(Stream.runCollect),
            )
          : Promise.reject(new Error("Chat is disconnected.")),
    };
  };

export const makeChatSource = (options: Options): ChatSource => {
  const { speaker, current } = options;
  const human = Verbs.isHuman(speaker);
  const verbs = Verbs.make(speaker, () => Effect.sync(current));
  return {
    settings: () => {
      const settings = loadSettings(options.configDir);
      return "problem" in settings ? null : settings.tui;
    },
    save: (key, shown, next) => savePreference(options.configDir, key, shown, next),
    speaker: human ? "human" : speaker.kind === "agent" ? "agent" : "unidentified",
    ...(human && options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    ...(human
      ? {
          read: (messageIds: readonly string[]) =>
            Effect.runPromise(
              current().dispatch(HumanInboxRead, { messageIds }).pipe(Effect.asVoid),
            ),
        }
      : {}),
    follow: followChat(options.connect),
    paths: (threadId, query) =>
      Effect.runPromise(current().query(WorkspacePaths, { threadId, query })),
    skills: (threadId) => Effect.runPromise(current().query(ThreadSkills, { threadId })),
    prepare: (threadId, input, commandId = SecureRandom.uuidV4Unsafe()) => {
      const address = { to: { threadId }, commandId };
      const send = () => {
        switch (input.kind) {
          case "message":
            return verbs
              .command(
                MessageSend,
                { body: input.body, ...(input.mentions ? { mentions: input.mentions } : {}) },
                address,
              )
              .pipe(
                Effect.map(({ result }) => ({ ...ok("Accepted"), messageId: result.messageId })),
              );
          case "question":
            return verbs
              .command(
                QuestionAnswer,
                { questionId: input.questionId, answer: input.answer },
                address,
              )
              .pipe(Effect.as(ok("Question answered")));
          case "approval":
            return verbs
              .command(ApprovalAnswer, { approvalId: input.approvalId, ...input.choice }, address)
              .pipe(
                Effect.as(
                  ok(
                    input.choice.decision === "deny"
                      ? "Denied"
                      : input.choice.scope === "session"
                        ? "Allowed for this session"
                        : "Allowed once",
                  ),
                ),
              );
        }
      };
      return () =>
        Effect.runPromise(
          send().pipe(
            Effect.catch((error) =>
              Effect.succeed<Submitted>(
                error._tag === "ConnectionLost" || error._tag === "UnreadableResult"
                  ? { ...err("Delivery uncertain. Retry unchanged to check."), uncertain: true }
                  : err(error.message),
              ),
            ),
          ),
        );
    },
  };
};
