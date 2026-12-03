import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { launchEnv, launchPath } from "../src/headless/launchEnv.ts";

const base = { threadId: "t1", socketPath: "/s.sock", token: "tok" };
const PANE = {
  REX_BLOCK: "block:pane",
  REX_SESSION: "session:pane",
  REX_SERVER: "unix:///pane",
  PATH: "/pane/bin:/usr/bin:/bin:/shared/bin",
};

describe("launchEnv", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const [name, value] of Object.entries(PANE)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("gives a Headless process none of the starting pane's REX_*", () => {
    const env = launchEnv({ ...base, headless: true, roleEnv: {} });
    expect(env["REX_BLOCK"]).toBeUndefined();
    expect(env["REX_SESSION"]).toBeUndefined();
    expect(env["REX_SERVER"]).toBeUndefined();
    expect(env["REGENT_HEADLESS"]).toBe("1");
  });

  it("gives an attached TUI its own block's REX_*, which a Role's env may still override", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      ownPane: { REX_BLOCK: "block:own", REX_SERVER: "unix:///own" },
      roleEnv: { REX_SERVER: "unix:///role" },
    });
    expect(env["REX_BLOCK"]).toBe("block:own");
    expect(env["REX_SESSION"]).toBeUndefined();
    expect(env["REX_SERVER"]).toBe("unix:///role");
  });

  it("gives an attached TUI the pane's PATH, then the Headless PATH's entries the pane lacks", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      roleEnv: {},
      headlessPath: "/daemon/bin:/shared/bin:/usr/bin:/bin",
    });
    // `/shared/bin` keeps the pane's place, after `/bin`, not the Daemon's, before `/usr/bin`.
    expect(env["PATH"]).toBe("/pane/bin:/usr/bin:/bin:/shared/bin:/daemon/bin");
  });

  it("puts a Role's PATH first, then the pane's, then the Headless PATH's entries still missing", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      roleEnv: { PATH: "/role/bin:/bin" },
      headlessPath: "/daemon/bin:/role/bin:/usr/bin",
    });
    expect(env["PATH"]).toBe("/role/bin:/bin:/pane/bin:/usr/bin:/shared/bin:/daemon/bin");
  });

  it("drops an empty PATH entry, which would mean the working directory", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      roleEnv: {},
      headlessPath: "/daemon/bin::/bin:",
    });
    expect(env["PATH"]).toBe("/pane/bin:/usr/bin:/bin:/shared/bin:/daemon/bin");
  });

  it("leaves PATH alone without a Headless PATH, as from an older Daemon", () => {
    expect(launchEnv({ ...base, headless: false, roleEnv: {} })["PATH"]).toBe(PANE.PATH);
    expect(launchEnv({ ...base, headless: false, roleEnv: { PATH: "/role/bin" } })["PATH"]).toBe(
      "/role/bin",
    );
  });

  it("gives a Headless launch the Daemon's PATH, or the Role's own (#220)", () => {
    expect(launchPath({})).toBe(PANE.PATH);
    expect(launchPath({ PATH: "/role/bin:/bin" })).toBe("/role/bin:/bin");
  });
});
