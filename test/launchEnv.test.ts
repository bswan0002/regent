import { describe, expect, it } from "vite-plus/test";
import { launchEnv, threadEnv } from "../src/headless/launchEnv.ts";

const base = { threadId: "t1", socketPath: "/s.sock", token: "tok" };
/** The daemon's environment: its login shell's PATH, and the pane variables it never passes on. */
const DAEMON = {
  PATH: "/opt/homebrew/bin:/usr/bin:/bin",
  HOME: "/home/u",
  TERM: "xterm-daemon",
  REX_BLOCK: "block:daemon",
  REX_SERVER: "unix:///daemon",
};

describe("threadEnv (#497)", () => {
  it("is the daemon's environment without the starting pane's REX_*", () => {
    const env = threadEnv({}, DAEMON);
    expect(env).toEqual({ PATH: DAEMON.PATH, HOME: "/home/u", TERM: "xterm-daemon" });
  });

  it("puts a role's PATH before the daemon's, never in place of it", () => {
    const env = threadEnv({ PATH: "/x", ROLE_VAR: "yes" }, DAEMON);
    expect(env["PATH"]).toBe("/x:/opt/homebrew/bin:/usr/bin:/bin");
    expect(env["ROLE_VAR"]).toBe("yes");
  });

  it("keeps a role's PATH entry once, where the role puts it, and drops empty entries", () => {
    expect(threadEnv({ PATH: "/usr/bin::/x" }, DAEMON)["PATH"]).toBe(
      "/usr/bin:/x:/opt/homebrew/bin:/bin",
    );
  });

  it("drops an agent's launch variables, which a daemon an agent's shell started holds", () => {
    const env = threadEnv(
      {},
      { ...DAEMON, REGENT_THREAD: "t0", REGENT_TOKEN: "k", REGENT_HEADLESS: "1" },
    );
    expect(env["REGENT_THREAD"]).toBeUndefined();
    expect(env["REGENT_TOKEN"]).toBeUndefined();
    expect(env["REGENT_HEADLESS"]).toBeUndefined();
  });

  it("has no PATH when neither the role nor the daemon has one", () => {
    expect(threadEnv({}, { HOME: "/home/u" })["PATH"]).toBeUndefined();
  });
});

describe("launchEnv", () => {
  const thread = threadEnv({ ROLE_VAR: "yes", REX_SERVER: "unix:///role" }, DAEMON);
  const roleEnv = { ROLE_VAR: "yes", REX_SERVER: "unix:///role" };

  it("gives a headless process the Thread's environment and regent's variables", () => {
    const env = launchEnv({ ...base, headless: true, thread, roleEnv });
    expect(env).toMatchObject({
      PATH: DAEMON.PATH,
      ROLE_VAR: "yes",
      REGENT_THREAD: "t1",
      REGENT_HEADLESS: "1",
      REGENT_SOCKET: "/s.sock",
      REGENT_TOKEN: "tok",
    });
    expect(env["REX_BLOCK"]).toBeUndefined();
  });

  it("gives an attached TUI the pane's terminal and REX_*, which a role's env still overrides", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      thread,
      roleEnv,
      pane: { TERM: "xterm-rex", REX_BLOCK: "block:own", REX_SERVER: "unix:///own" },
    });
    expect(env["TERM"]).toBe("xterm-rex");
    expect(env["REX_BLOCK"]).toBe("block:own");
    expect(env["REX_SERVER"]).toBe("unix:///role");
    expect(env["REGENT_HEADLESS"]).toBeUndefined();
  });

  it("never takes the pane's PATH: a layout's pane has Rex's, with /usr/bin first", () => {
    const env = launchEnv({
      ...base,
      headless: false,
      thread,
      roleEnv,
      pane: { PATH: "/usr/bin:/bin:/opt/homebrew/bin" },
    });
    expect(env["PATH"]).toBe(DAEMON.PATH);
  });

  it("gives the same environment headless and attached, apart from the pane and the mode", () => {
    const headless = launchEnv({ ...base, headless: true, thread, roleEnv });
    const attached = launchEnv({ ...base, headless: false, thread, roleEnv, pane: {} });
    const { REGENT_HEADLESS: _, ...rest } = headless;
    expect(attached).toEqual(rest);
  });
});
