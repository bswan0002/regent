/**
 * The Daemon's PATH from the login shell (#480), with scripted shells in place of the user's.
 * `cliDaemon.test.ts` covers a real Daemon started from a minimal PATH; `attach.test.ts` and
 * `env.test.ts` that a Headless launch and a Hook copy the Daemon's PATH.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes scripted login shells to a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import {
  extractEnvironmentValues,
  hydratePathFromLoginShell,
  loginShell,
} from "../src/daemon/loginShellPath.ts";
import { tempStateDir } from "./harness.ts";

/** A login shell named `sh` whose profile prints a banner and sets `PATH`, then runs `-ilc`'s command. */
const shellScript = (body: string) => `#!/bin/sh\n${body}\nexec /bin/sh -c "$2"\n`;

const writeShell = (dir: string, body: string) => {
  const shell = NodePath.join(dir, "sh");
  NodeFS.writeFileSync(shell, shellScript(body));
  NodeFS.chmodSync(shell, 0o755);
  return shell;
};

const hydrate = (env: NodeJS.ProcessEnv, timeout = Duration.seconds(5)) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push((message as ReadonlyArray<unknown>).map(String).join(" "));
    });
    yield* hydratePathFromLoginShell(env, { timeout }).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    return lines;
  });

describe("the Daemon's PATH from the login shell", () => {
  it.live("puts the login shell's PATH first, then the Daemon's own entries", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const shell = writeShell(
        dir,
        "echo 'Welcome back'\nPATH=/opt/homebrew/bin:/usr/bin:/bin\nexport PATH\nexport __MISE_DIFF=diff",
      );
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: "/usr/bin:/bin:/daemon/only" };
      const lines = yield* hydrate(env);
      expect(env["PATH"]).toBe("/opt/homebrew/bin:/usr/bin:/bin:/daemon/only");
      expect(env["__MISE_DIFF"]).toBe("diff");
      expect(lines.join("\n")).toContain(`PATH from login shell ${shell}`);
    }),
  );

  it.live("finds printenv on the Daemon's PATH when the profile's PATH lacks it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const shell = writeShell(dir, "PATH=/login/only\nexport PATH");
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: "/usr/bin:/bin" };
      yield* hydrate(env);
      expect(env["PATH"]).toBe("/login/only:/usr/bin:/bin");
    }),
  );

  it.live("keeps the Daemon's PATH when the login shell is too slow, and logs it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const shell = writeShell(dir, "sleep 30");
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: "/usr/bin:/bin" };
      const lines = yield* hydrate(env, Duration.millis(300));
      expect(env["PATH"]).toBe("/usr/bin:/bin");
      expect(lines.join("\n")).toContain(`Login shell ${shell} did not print its PATH within`);
    }),
  );

  it.live("keeps the Daemon's PATH when the login shell fails, and logs it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const shell = writeShell(dir, "echo broken profile >&2\nexit 3");
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: "/usr/bin:/bin" };
      const lines = yield* hydrate(env);
      expect(env["PATH"]).toBe("/usr/bin:/bin");
      expect(lines.join("\n")).toContain(`Login shell ${shell} exited with code 3`);
    }),
  );

  it.live("keeps the Daemon's PATH when the login shell cannot run, and logs it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const shell = NodePath.join(dir, "missing-shell");
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: "/usr/bin:/bin" };
      const lines = yield* hydrate(env);
      expect(env["PATH"]).toBe("/usr/bin:/bin");
      expect(lines.join("\n")).toContain(`Could not run login shell ${shell}`);
    }),
  );

  it.live("keeps the Daemon's PATH when the login shell prints none, and logs it", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/usr/bin/true", PATH: "/usr/bin:/bin" };
      const lines = yield* hydrate(env);
      expect(env["PATH"]).toBe("/usr/bin:/bin");
      expect(lines.join("\n")).toContain("Login shell /usr/bin/true printed no PATH");
    }),
  );
});

describe("loginShell", () => {
  it("prefers $SHELL, then the account's shell, then the platform's default", () => {
    expect(loginShell("darwin", { SHELL: "/bin/fish" }, "/bin/bash")).toBe("/bin/fish");
    expect(loginShell("darwin", { SHELL: " " }, "/bin/bash")).toBe("/bin/bash");
    expect(loginShell("darwin", {}, undefined)).toBe("/bin/zsh");
    expect(loginShell("linux", {}, undefined)).toBe("/bin/bash");
  });
});

describe("the capture command", () => {
  it("reads a value that holds the end marker, and leaves out an unset one", () => {
    const output = [
      "banner",
      "__REGENT_ENV_PATH_START__",
      "/a:__REGENT_ENV_PATH_END__x",
      "__REGENT_ENV_PATH_END__",
      "__REGENT_ENV___MISE_DIFF_START__",
      "__REGENT_ENV___MISE_DIFF_END__",
    ].join("\n");
    expect(extractEnvironmentValues(output, ["PATH", "__MISE_DIFF"])).toEqual({
      PATH: "/a:__REGENT_ENV_PATH_END__x",
    });
  });
});
