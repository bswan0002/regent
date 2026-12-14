/**
 * The user's editor, started from the TUI. Follows bitshelf's `src/editor.rs`: the configured
 * argv, else `VISUAL`, else `EDITOR`, split without a shell; and a known GUI editor waits for an
 * edit but not to open a directory. OpenCode's `packages/tui/src/editor.ts` lends the terminal as
 * this does. Deviation from both: a GUI editor needs no terminal, so it runs beside the TUI,
 * which stays usable while the editor waits.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Starts the editor from React, outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { shellWords } from "../config/shellWords.ts";

/** Runs `use` while the terminal is another program's, and takes it back however that ends. */
export type Lend = <A>(use: () => Promise<A>) => Promise<A>;

/** A file to edit, or a directory to open, which nobody finishes editing. */
export type Purpose = "edit" | "open";

/** GUI editors whose command returns at once unless it is told to wait. All take `--wait`. */
const GUI: ReadonlySet<string> = new Set([
  "code",
  "code-insiders",
  "codium",
  "cursor",
  "windsurf",
  "zed",
  "subl",
  "mate",
]);

/** Editors that draw on the terminal they are started in. */
const TERMINAL: ReadonlySet<string> = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "pico",
  "hx",
  "helix",
  "micro",
  "kak",
  "emacs",
]);

const NO_EDITOR = "No editor is set. Set editor under [tui] in config.toml, or VISUAL or EDITOR.";

/** The editor's argv, or why there is none. */
export const editorArgv = (
  configured: ReadonlyArray<string> | undefined,
  env: NodeJS.ProcessEnv,
): { readonly argv: ReadonlyArray<string> } | { readonly problem: string } => {
  if (configured) return { argv: configured };
  const name = (["VISUAL", "EDITOR"] as const).find((each) => env[each]?.trim());
  if (name === undefined) return { problem: NO_EDITOR };
  const argv = shellWords(env[name]!);
  if (argv === null)
    return { problem: `${name} has an unfinished quote or escape: ${env[name]!.trim()}` };
  return argv[0]?.trim() ? { argv } : { problem: `${name} names no program.` };
};

/** How an editor ended, or null when it ended well. */
const endOf = (name: string, code: number | null, signal: string | null) =>
  code === 0 ? null : `${name} exited with ${signal ? `signal ${signal}` : `status ${code}`}.`;

const startProblem = (name: string, error: NodeJS.ErrnoException) =>
  `${name} could not be started: ${
    { ENOENT: "no such program", EACCES: "it is not executable" }[error.code ?? ""] ?? error.message
  }.`;

/**
 * Ctrl+C in the editor's terminal also signals the TUI, which would quit under it. Git ignores the
 * same two signals while an editor runs (`editor.c`).
 */
const ignoringInterrupts = async <A>(use: () => Promise<A>): Promise<A> => {
  const ignore = () => {};
  const held = (["SIGINT", "SIGQUIT"] as const).map((signal) => {
    const listeners = process.rawListeners(signal) as Array<() => void>;
    process.removeAllListeners(signal);
    process.on(signal, ignore);
    return { signal, listeners };
  });
  try {
    return await use();
  } finally {
    for (const { signal, listeners } of held) {
      for (const listener of listeners) process.on(signal, listener);
      process.off(signal, ignore);
    }
  }
};

interface Launch {
  readonly argv: ReadonlyArray<string>;
  readonly path: string;
  readonly purpose: Purpose;
  readonly env: NodeJS.ProcessEnv;
  readonly lend: Lend;
  /** A GUI editor ended, after `launchEditor` returned: why it failed, or null. */
  readonly ended: (problem: string | null) => void;
}

/**
 * Starts the editor on `path`. A GUI editor is `beside` the TUI as soon as it has started, and any
 * other has the terminal until it exits, after which it is not.
 */
export const launchEditor = ({
  argv: [program = "", ...args],
  path,
  purpose,
  env,
  lend,
  ended,
}: Launch): Promise<{ readonly problem: string | null; readonly beside: boolean }> => {
  const name = NodePath.basename(program);
  if (GUI.has(name)) {
    const waits = purpose === "open" || args.includes("--wait") || args.includes("-w");
    return new Promise((resolve) => {
      const child = NodeChildProcess.spawn(
        program,
        // First, as what follows a `--` is a file.
        [...(waits ? [] : ["--wait"]), ...args, path],
        // Its own process group, so that it outlives the TUI and its terminal.
        { env, stdio: "ignore", detached: true },
      );
      child.unref();
      child.once("spawn", () => resolve({ problem: null, beside: true }));
      child.once("error", (error) =>
        resolve({ problem: startProblem(name, error), beside: false }),
      );
      child.once("exit", (code, signal) => ended(endOf(name, code, signal)));
    });
  }
  return lend(() =>
    ignoringInterrupts(
      () =>
        new Promise<string | null>((resolve) => {
          // A wrapper of a GUI editor would otherwise leave a bare screen.
          if (!TERMINAL.has(name)) process.stdout.write(`Regent waits for ${name} to exit.\n`);
          const child = NodeChildProcess.spawn(program, [...args, path], {
            env,
            stdio: "inherit",
          });
          child.once("error", (error) => resolve(startProblem(name, error)));
          child.once("exit", (code, signal) => resolve(endOf(name, code, signal)));
        }),
    ),
  ).then((problem) => ({ problem, beside: false }));
};
