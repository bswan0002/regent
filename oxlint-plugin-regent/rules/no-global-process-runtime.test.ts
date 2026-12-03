import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-global-process-runtime.ts";

const PLATFORM = /^Use HostProcess\.Platform instead of process\.platform;/;
const ARCHITECTURE = /^Use HostProcess\.Architecture instead of process\.arch;/;

ruleTester.run("no-global-process-runtime", rule, {
  valid: [
    {
      name: "allows injected host process references",
      code: `
      import * as HostProcess from "@t3tools/shared/HostProcess";
      import * as Effect from "effect/Effect";

      export const isWindows = Effect.map(HostProcess.Platform, (platform) => platform === "win32");
    `,
    },
    {
      name: "allows unrelated process members",
      code: `
      process.exitCode = 1;
      const nodeEnv = process.env.NODE_ENV;
    `,
    },
    {
      name: "allows unrelated node os imports",
      code: `
      import { tmpdir } from "node:os";

      export const tempDirectory = tmpdir();
    `,
    },
  ],
  invalid: [
    {
      name: "reports direct platform reads",
      code: `
      export const isWindows = process.platform === "win32";
    `,
      errors: [{ message: PLATFORM }],
    },
    {
      name: "reports direct architecture reads",
      code: `
      export const isArm = process.arch === "arm64";
    `,
      errors: [{ message: ARCHITECTURE }],
    },
    {
      name: "reports globalThis process platform reads",
      code: `
      export const terminalName = globalThis.process.platform === "win32" ? "xterm-color" : "xterm-256color";
    `,
      errors: [{ message: PLATFORM }],
    },
    {
      name: "reports node os namespace platform reads",
      code: `
      import * as NodeOS from "node:os";

      export const isWindows = NodeOS.platform() === "win32";
    `,
      errors: [{ message: PLATFORM }],
    },
    {
      name: "reports renamed node os architecture imports",
      code: `
      import { arch as hostArch } from "node:os";

      export const isArm = hostArch() === "arm64";
    `,
      errors: [{ message: ARCHITECTURE }],
    },
    {
      name: "reports default node os platform reads",
      code: `
      import os from "node:os";

      export const isWindows = os.platform() === "win32";
    `,
      errors: [{ message: PLATFORM }],
    },
  ],
});
