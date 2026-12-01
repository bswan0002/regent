/**
 * The notify port: runs Ben's `notify_command` with each new Attention item as JSON on stdin
 * (#1, story 92), so regent never chooses a notification system. Tests swap in a recorder.
 *
 * t3code has no counterpart (prior-art comment on #1, section 17).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs one short-lived child with stdin input; the Effect platform spawner adds nothing here.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import type { AttentionItemView } from "./attention.ts";

/** @public Part of the `Notifier` port, so fakes can name it. */
export class NotifyFailed extends Schema.TaggedError<NotifyFailed>()("NotifyFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return `The notify command failed: ${this.detail}`;
  }
}

export type Notifier = (item: AttentionItemView) => Effect.Effect<void, NotifyFailed>;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const NOTIFY_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CHARS = 500;

/** Runs `argv` with `input` on stdin and resolves when it exits 0. */
const runCommand = (
  argv: ReadonlyArray<string>,
  input: string,
): Effect.Effect<void, NotifyFailed> =>
  Effect.callback<void, NotifyFailed>((resume) => {
    const [command, ...args] = argv;
    if (command === undefined) {
      resume(Effect.fail(new NotifyFailed({ detail: "the command is empty" })));
      return;
    }
    let stderr = "";
    const child = NodeChildProcess.spawn(command, args, {
      stdio: ["pipe", "ignore", "pipe"],
      timeout: NOTIFY_TIMEOUT_MS,
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS);
    });
    child.stdin.on("error", () => {});
    child.once("error", (error) =>
      resume(Effect.fail(new NotifyFailed({ detail: `${command}: ${error.message}` }))),
    );
    child.once("exit", (code, signal) => {
      if (code === 0) return resume(Effect.void);
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim();
      resume(
        Effect.fail(
          new NotifyFailed({ detail: `${command} ${how}${tail === "" ? "" : `: ${tail}`}` }),
        ),
      );
    });
    child.stdin.end(input);
    return Effect.sync(() => child.kill("SIGKILL"));
  });

/** Runs the configured notify command, read at each item, or does nothing when none is set. */
export const configuredNotifier =
  (configDir: string): Notifier =>
  (item) =>
    Effect.suspend(() => {
      const settings = Config.load(configDir).settings;
      if ("problem" in settings) {
        return Effect.fail(
          new NotifyFailed({ detail: `invalid config. ${Config.formatProblem(settings)}` }),
        );
      }
      if (settings.notifyCommand === undefined) return Effect.void;
      const argv = settings.notifyCommand;
      return encodeJson(item).pipe(
        Effect.orDie,
        Effect.flatMap((json) => runCommand(argv, `${json}\n`)),
      );
    });
