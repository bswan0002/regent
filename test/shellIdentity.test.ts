import { describe, expect, it } from "vite-plus/test";
import { cliConnectOptions, shellIdentity } from "../src/cli/shellIdentity.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";

/** The credentials an agent's shell sends as, which Verbs builds from its speaker. */
const credentialsOf = (env: Parameters<typeof shellIdentity>[0]) => {
  const identity = shellIdentity(env);
  return identity.kind === "agent" ? identity.speaker.credentials() : identity;
};

describe("the CLI in an agent's shell", () => {
  it("is human only with neither REGENT_THREAD nor REGENT_TOKEN set", () => {
    expect(shellIdentity({ CLAUDE_CODE_SESSION_ID: "s" })).toEqual({ kind: "human" });
  });

  it("sends as the Thread from a Claude shell, with its session", () => {
    expect(
      credentialsOf({ REGENT_THREAD: "t", REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" }),
    ).toEqual({ threadId: "t", token: "k", session: "s" });
  });

  it("sends as the Thread from a pi shell, with its session file (#234)", () => {
    expect(
      credentialsOf({
        REGENT_THREAD: "t",
        REGENT_TOKEN: "k",
        PI_SESSION_FILE: "/s.jsonl",
        PI_SESSION_ID: "p",
      }),
    ).toEqual({ threadId: "t", token: "k", session: "/s.jsonl" });
  });

  it("sends as the Thread from a Codex shell, with its Codex thread (#234)", () => {
    expect(
      credentialsOf({
        REGENT_THREAD: "t",
        REGENT_TOKEN: "k",
        CODEX_THREAD_ID: "c",
        CODEX_SESSION_ID: "c",
      }),
    ).toEqual({ threadId: "t", token: "k", session: "c" });
  });

  it("is an unidentified agent, never human, when it cannot show its Thread (#771)", () => {
    for (const env of [
      { REGENT_THREAD: "t", REGENT_TOKEN: "k" },
      { REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" },
      { REGENT_THREAD: "t" },
      // A Codex shell drops `*TOKEN*` variables unless the thread's config sets them.
      { REGENT_THREAD: "t", CODEX_THREAD_ID: "c" },
      // pi with its session env off, or with no session file.
      { REGENT_THREAD: "t", REGENT_TOKEN: "k", PI_SESSION_ID: "p" },
      // A Codex shell that names only its session, not its thread.
      { REGENT_THREAD: "t", REGENT_TOKEN: "k", CODEX_SESSION_ID: "c" },
    ]) {
      expect(shellIdentity(env)).toEqual({ kind: "unidentified" });
      expect(cliConnectOptions(env)).toEqual({ client: "cli", unidentifiedAgent: true });
    }
  });

  it("is an unidentified agent in a shell of one harness started inside another's (#234)", () => {
    const agent = { REGENT_THREAD: "t", REGENT_TOKEN: "k" };
    for (const env of [
      // pi inside a Claude agent's shell: pi leaves CLAUDE_CODE_SESSION_ID as it found it.
      { ...agent, CLAUDE_CODE_SESSION_ID: "s", PI_SESSION_FILE: "/s.jsonl" },
      // ...even a pi with no session file.
      { ...agent, CLAUDE_CODE_SESSION_ID: "s", PI_SESSION_ID: "p" },
      // Codex inside a pi agent's shell, and Claude inside a Codex agent's.
      { ...agent, PI_SESSION_FILE: "/s.jsonl", CODEX_THREAD_ID: "c" },
      { ...agent, CODEX_THREAD_ID: "c", CLAUDE_CODE_SESSION_ID: "s" },
    ]) {
      expect(shellIdentity(env)).toEqual({ kind: "unidentified" });
    }
  });
});

describe("a hook's shell", () => {
  it("sends the run's credential, and an agent's shell cannot present one", () => {
    const hook = { [HOOK_CREDENTIAL_VARIABLE]: "c" };
    expect(shellIdentity(hook)).toEqual({ kind: "hook", credential: "c" });
    expect(cliConnectOptions(hook)).toEqual({ client: "cli", hook: { credential: "c" } });
    expect(cliConnectOptions({})).toEqual({ client: "cli" });
    for (const agent of [
      { REGENT_THREAD: "t", REGENT_TOKEN: "k", CLAUDE_CODE_SESSION_ID: "s" },
      { REGENT_THREAD: "t" },
      { REGENT_TOKEN: "k" },
    ]) {
      expect(shellIdentity({ ...agent, ...hook }).kind).toBe("refused");
    }
  });
});
