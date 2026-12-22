/**
 * A process's identity reads the same in any zone and locale (#485): the attach wrapper reads its
 * TUI's start in the user's terminal, and the Daemon, started from another shell, checks it.
 */
import { afterEach, describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Reads a start the way a build before #485 did.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import {
  isSameProcess,
  processStart,
  verifyProcess,
  pidExists,
} from "../src/headless/processIdentity.ts";

const saved = { TZ: process.env["TZ"], LC_ALL: process.env["LC_ALL"] };

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("process identity", () => {
  it.effect("checks a watch against its recorded start even when the pid exists", () =>
    Effect.gen(function* () {
      expect(pidExists(process.pid)).toBe(true);
      expect(yield* verifyProcess(process.pid, processStart(process.pid)!)).toBe(true);
      expect(yield* verifyProcess(process.pid, "different start")).toBe(false);
    }),
  );
  it("is the same process when the reader and the checker are in different zones", () => {
    process.env["TZ"] = "America/Los_Angeles";
    const start = processStart(process.pid)!;
    process.env["TZ"] = "Asia/Tokyo";
    expect(processStart(process.pid)).toBe(start);
    expect(isSameProcess(process.pid, start)).toBe(true);
  });

  it("still knows a process by a start read in the checker's own zone, as before #485", () => {
    process.env["TZ"] = "Asia/Tokyo";
    const legacy = NodeChildProcess.execFileSync(
      "ps",
      ["-o", "lstart=", "-p", String(process.pid)],
      {
        encoding: "utf8",
      },
    ).trim();
    expect(legacy).not.toBe(processStart(process.pid));
    expect(isSameProcess(process.pid, legacy)).toBe(true);
  });

  it("is not the same process for another start", () => {
    expect(isSameProcess(process.pid, "Thu Jan  1 00:00:00 1970")).toBe(false);
  });
});
