# SDK birth parity on Claude Code 2.1.334: findings

**Verdict: the hidden TUI no longer gives a Claude session anything that works.** On 2.1.334, a session's tools, skills, and MCP servers come from the process that runs each turn, not from the process that created the session. Only the system prompt still comes from the creating process. So:

- **Headless turns with regent's options can't publish an artifact, however the session was born.** The hidden TUI was meant to keep publishing available, but it doesn't. A TUI-born session that resumes Headless loses `claude-artifacts`. On 2.1.333 the built-in `Artifact` tool stayed listed but refused to run ("switched off in this session").
- **An Attached TUI gets everything, however the session was born.** An SDK-born session Attached to the TUI picked up `claude-artifacts`, `claude-in-chrome`, `SendFeedback`, `EndConversation`, and the `ship-local`, `steward`, and `claude-in-chrome` skills. It published an artifact.
- **The only lasting difference is about 4.7k characters of system prompt.** The difference is the identity line, Chrome guidance, the `!` shell tip, an `easel` hint, and the `EndConversation` line. Apart from the identity line, each describes a tool that only an Attached TUI has, and Attaching an SDK-born session adds those tools anyway.

**Recommendation: make `born = "headless"` Claude's default, and retire the hidden TUI.** Separately, consider a ticket for Headless publishing. t3code can publish Headless because it sets `CLAUDE_CODE_ENTRYPOINT=t3-code`, not because of its `tools` or `systemPrompt` options. #207 later found a switch that keeps `sdk-ts`: `CLAUDE_CODE_ARTIFACT=1`.

Run 2026-12-01 on Claude Code **2.1.334** (installed `claude`, used as the TUI and as `pathToClaudeCodeExecutable`), with 2.1.333 from `~/.local/share/claude/versions/` for the version boundary. Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332 (regent's lockfile), Node 24.21. Model `claude-opus-5-5`, Permission mode `auto` unless stated.

## Setup

- **Folder:** `~/Dev/regent-birth-parity-spike`, a scratch folder with only a `CLAUDE.md`. It is not a git repository, so it inherits the trust already given to `~/Dev`. The first attempt ran `git init`, and the hidden TUI then stopped on the trust dialog. Transcripts are in `~/.claude/projects/-Users-benswanson-Dev-regent-birth-parity-spike/<sid>.jsonl`.
- **TUIs** ran in detached scratch Rex sessions (`rex new parity-spike-*`). Each was killed by the session id `rex new --json` returned, or by the label I gave it. Ben's sessions and `~/.local/state/regent` were not touched.
- **Environment:** every launch removed regent's deny-list (`src/env.ts:15-34`), including `CLAUDE_CODE_ENTRYPOINT`. The Agent SDK then sets `CLAUDE_CODE_ENTRYPOINT=sdk-ts` itself. TUI launches ran under `env -u …` with the same list.
- **Regent's Headless options** copy `src/claude/ClaudeDriver.ts:552-585`: `systemPrompt` preset `claude_code`, `settingSources: ["user","project","local"]`, `permissionMode`, `cwd`, `pathToClaudeCodeExecutable` (the installed `claude`), `model`, `env`, the Adapter plugin (`plugins/regent`), `sessionId` or `resume`, `canUseTool` (allow all, logged), `onElicitation` (cancel), and `onUserDialog` (cancel). The Adapter's hooks do nothing without `REGENT_THREAD` (`plugins/regent/hooks/regent-hook.pl:33-34`).
- **Regent's hidden-TUI birth** copies `birthArgv` (`src/claude/launch.ts:37-58`): `claude --session-id U --model M --permission-mode auto --plugin-dir plugins/regent -- "Reply with just 'ok'."`, then `/exit`.
- **Attach** copies `attachArgv` (`src/claude/launch.ts:70-82`): `claude --resume U --model M --permission-mode auto -- "<publish prompt>"`. It leaves out `--channels plugin:regent@regent`, which adds only regent's channel server.
- **t3code's options** come from the latest `main`, `02fe726` (2026-12-01). They are given in [t3code](#t3code) below.
- **The publish prompt** asks for a new private artifact holding a one-line HTML page. If no tool can publish, the agent must reply `NO-ARTIFACT-TOOL`.
- **Reading the transcript:** each `api-request` row carries a `shapeHash`, and an `api-request-shape` row records that shape's `system` blocks and leading `tools`. The rest of the tool list is in `deferred_tools_delta` attachments (`addedNames`, `removedNames`, and `surfacedDefinitions` for a tool sent inline). Skills are in `skill_listing` attachments, and MCP server instructions are in `mcp_instructions_delta`.

## Probes

| ID  | Session                                                         | Turns                                            | Publish result                                                                                                                                                                                  |
| --- | --------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | SDK-born, regent's options (`aaaaaaaa-0001-…`)                  | `ok`, then a Headless publish                    | **No tool** (`NO-ARTIFACT-TOOL`; `ToolSearch("artifact")` found only `DesignSync` and Claude Docs)                                                                                              |
| A′  | A, Attached in the TUI                                          | publish                                          | **Published** with `mcp__claude-artifacts__guide`, then `publish_version`                                                                                                                       |
| B   | TUI-born with regent's `birthArgv` (`bbbbbbbb-0002-…`)          | `ok` in the TUI, then a Headless publish         | **No tool.** The agent said "the `mcp__claude-artifacts__*` tools were removed when that server disconnected"                                                                                   |
| D   | SDK-born, latest t3code options (`dddddddd-0004-…`)             | `ok`, then a Headless publish                    | **Published** with the built-in `Artifact` tool. The result says "Live subscription: none — this is a print (-p) …"                                                                             |
| D′  | D, Attached in the TUI                                          | publish                                          | **Published** with `claude-artifacts`                                                                                                                                                           |
| E   | SDK-born, regent's options + `CLAUDE_CODE_ENTRYPOINT=cli`       | `ok`, then publish                               | **No tool**                                                                                                                                                                                     |
| F   | SDK-born, regent's options + `tools` preset `claude_code`       | `ok`                                             | Same shape as A (`6cc4143c`): no `Artifact`                                                                                                                                                     |
| G   | SDK-born, regent's options + `CLAUDE_CODE_ENTRYPOINT=t3-code`   | `ok`                                             | Same shape as D (`1836eec0`): `Artifact` listed                                                                                                                                                 |
| H   | B, resumed Headless with `CLAUDE_CODE_ENTRYPOINT=t3-code`       | publish                                          | **Published** with the built-in `Artifact`, which arrived as a delta on B's TUI shape                                                                                                           |
| I   | SDK-born, regent's options, **2.1.333**                         | `ok`, then publish                               | **No tool**                                                                                                                                                                                     |
| J   | TUI-born, regent's `birthArgv`, **2.1.333** (`22222222-0010-…`) | `ok` in the TUI, then a Headless 2.1.333 publish | **Refused.** `Artifact` was still listed, but the call failed: "No such tool available: Artifact. Artifact is still listed for this conversation but is switched off in this session right now" |

F and G isolate the switch. Regent's options plus t3code's `tools` preset gave no `Artifact`. Regent's options plus t3code's entrypoint gave the same shape as t3code's full options.

## What differs

Shapes on 2.1.334: A `6cc4143c` (SDK-born), B `ec24df92` (TUI-born), D `1836eec0` (SDK-born with the `t3-code` entrypoint).

| Part of the session                               | SDK-born (A), regent's options                                                                                                                                   | TUI-born (B)                                                                                                                                                                          | A Headless turn of TUI-born B                                                                 | SDK-born A, Attached (A′)                                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| System prompt (fixed when the session is created) | 8,401 chars in 3 blocks (62 + 2,025 + 6,314). "You are a Claude agent, built on Anthropic's Claude Agent SDK."                                                   | 13,107 chars (57 + 6,134 + 6,916). "You are Claude Code, Anthropic's official CLI for Claude." It adds Chrome guidance, the `!` tip, the `easel` hint, and the `EndConversation` line | B's (`ec24df92`)                                                                              | A's (`6cc4143c` family). **This is the only thing birth still decides**                             |
| Leading tools                                     | 14: `Agent, AskUserQuestion, Bash, Edit, ListAgents, Read, ReportFindings, ScheduleWakeup, Skill, ToolSearch, Workflow, DeferredToolPlaceholder, Write, advisor` | 22: A's 14, plus `SendFeedback`, plus 7 `mcp__claude-artifacts__*` (`edit_version, get_artifact, guide, list_artifacts, publish_files, publish_version, read_artifact`)               | B's list is still recorded, but a delta removes what this process lacks                       | A's list, plus deltas                                                                               |
| Deferred tools                                    | 18 built-ins (`CronCreate` … `WebSearch`, `McpTaskCheck`), Claude Docs (8), relay (2), chrome-devtools                                                           | 19 built-ins (+ `EndConversation`), 33 more `claude-artifacts`, 20 `claude-in-chrome`, vercel auth                                                                                    | **Removed:** `EndConversation`, all 33 deferred `claude-artifacts`, all 20 `claude-in-chrome` | **Added:** `EndConversation`, `SendFeedback`, 40 `claude-artifacts`, 20 `claude-in-chrome`, `easel` |
| MCP servers in `init` / instructions              | No `claude-artifacts` or `claude-in-chrome`. Claude Docs and relay instructions                                                                                  | `claude-artifacts` (2,125 chars of instructions), `claude-in-chrome` (1,022)                                                                                                          | Not connected                                                                                 | `claude-artifacts`, `claude-in-chrome`, `easel` instructions arrive                                 |
| Skills                                            | 76                                                                                                                                                               | 77: + `claude-in-chrome`, `ship-local`, `steward` (− two `anthropic-skills:*` that vary from run to run)                                                                              | —                                                                                             | A `skill_listing` delta adds `ship-local`, `steward`, and `claude-in-chrome`                        |
| Can publish an artifact                           | No                                                                                                                                                               | Yes (in the TUI)                                                                                                                                                                      | **No**                                                                                        | **Yes**                                                                                             |

The system-prompt difference between A and B is everything in the diff:

- The identity line.
- "Claude in Chrome browser automation": about 3.5k characters on `mcp__claude-in-chrome__*`.
- The `!` command tip under "Session-specific guidance".
- "If a tool named mcp\_\_easel\_\_chart is available…".
- The `EndConversation` deferred-tool line.

On 2.1.334, artifact guidance is no longer in the system prompt. It comes with the `claude-artifacts` server's instructions and tool descriptions, so it follows the process like the tools do.

### Tools follow the process: what changed since the turn spike

The [turn spike](./turn-spike-findings.md) (row 2, on 2.1.333) and the [handoff spike](./handoff-spike-findings.md) (finding 1, on 2.1.332) found that "System prompt and tool set are fixed by whichever side creates the session." That still holds for the `prompt_snapshot` and the recorded `shapeHash`: every request in B, Headless turns included, carries `ec24df92`. But on 2.1.334, each process sends `deferred_tools_delta` attachments that bring the tool list in line with the tools that process has:

- In B's Headless turn: `removedNames` covers `EndConversation`, the 33 deferred `claude-artifacts`, and the 20 `claude-in-chrome`. The agent reported the artifact tools as "removed when that server disconnected".
- In H (B with the `t3-code` entrypoint): `addedNames: [Artifact, ArtifactComments, ArtifactData]`, with `surfacedNames: [Artifact]` and its definition sent inline. The agent called `Artifact`, which isn't in B's recorded shape, and published.
- In A′ (SDK-born, Attached): the TUI added the whole interactive set and a `skill_listing` delta with three skills.

2.1.333 did not yet do this for the built-in tool. J's Headless turn still listed `Artifact` from the TUI shape, but the process had switched it off. So **the hidden TUI never made `Artifact` work in Headless turns**: the 2.1.332 and 2.1.333 spikes recorded the tool list but never called the tool.

### Version boundary: 2.1.333 and 2.1.334

| Launch                           | 2.1.333                                                                                                                                                                                                                                                                                         | 2.1.334                                                                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TUI                              | Built-in `Artifact` as a leading tool, with `ArtifactComments` and `ArtifactData` deferred. Artifact guidance is in the system prompt (13,781 chars; J's shape `fdfc1689`). Skills include `artifact-capabilities`, `artifact-design`, and `artifact-diagramming`. No `claude-artifacts` server | `claude-artifacts` MCP server (7 leading tools and 33 deferred) and no built-in `Artifact`. Artifact guidance moved into the server's instructions (13,107 chars). No `artifact-*` skills |
| SDK (`sdk-ts`), regent's options | No artifact tool (I; same shape `6cc4143c` as on 2.1.334)                                                                                                                                                                                                                                       | No artifact tool (A)                                                                                                                                                                      |
| SDK, `t3-code` entrypoint        | Not run                                                                                                                                                                                                                                                                                         | Built-in `Artifact` and the `artifact-*` skills; the system prompt gains the "small change to an artifact" paragraph (9,075 chars)                                                        |

So a non-SDK host on 2.1.334 still gets the built-in `Artifact` tool, and the interactive TUI gets the MCP server. The CLI has a guard for an account that is moved to the server: "Nothing was done: this tool is off for the login that this session holds now. Use the claude-artifacts tools if they are listed" (`isBuiltInArtifactCallBarred`, found in the 2.1.334 binary). In D′ the TUI chose `claude-artifacts` over D's built-in `Artifact`.

## t3code

The latest `main` of github.com/pingdotgg/t3code is `02fe7262e0191115d4cc0a9e3597c4a319991660` (2026-12-01), 679 commits after the `.repos/` pin `73c1866`. Its Claude query options are unchanged: `makeClaudeQueryOptions` (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:2610-2827` at HEAD, `:2583-2800` at the pin) and `ClaudeHome.ts` are byte-identical. The diff touches Linux process spawning, MCP OAuth, and model-selection locking. t3code pins Agent SDK 0.3.321.

| Option                       | t3code (pin and HEAD)                                                                                                                                 | regent                                                    | Matters for artifacts?                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| `env.CLAUDE_CODE_ENTRYPOINT` | `"t3-code"` (`ClaudeHome.ts:75-90`)                                                                                                                   | removed (`src/env.ts:10-11,28`), so the SDK sets `sdk-ts` | **Yes, this is the switch** (G, H)                   |
| `tools`                      | preset `claude_code` (`:773-776`, `:2737`)                                                                                                            | omitted                                                   | No (F)                                               |
| `systemPrompt`               | preset `claude_code` + t3's append (`:2782-2800`)                                                                                                     | preset `claude_code` + the Role's append                  | No                                                   |
| `settingSources`             | omitted (the SDK's default is all)                                                                                                                    | `user, project, local` (the same set)                     | No                                                   |
| `mcpServers`                 | its own `t3-code` HTTP server, added after init with `setMcpServers` (`:1781`, `:1951`)                                                               | none                                                      | No. Neither injects `claude-artifacts`               |
| Other                        | `includePartialMessages`, `thinking` summarized, `promptSuggestions`, `title`, `supportedDialogKinds: ["resume_return"]`, `permissionMode: "default"` | none of these                                             | Not tested one at a time; G shows they aren't needed |

The probe ran these options (with no t3 append and no `t3-code` MCP server) through `tools`, `systemPrompt`, `permissionMode: "default"`, `includePartialMessages`, `thinking`, `settings.showThinkingSummaries`, `extraArgs["thinking-display"]`, `supportedDialogKinds`, `additionalDirectories: [cwd]`, and `env` with `CLAUDE_CODE_ENTRYPOINT: "t3-code"`.

## Recommendation

1. **Make `born = "headless"` Claude's default.** On 2.1.334, `tui` gives Headless turns no tool, skill, or server that `headless` lacks. In both cases the Attached TUI gets the full interactive set. The default is set at `src/claude/harness.ts:29`. Its comment ("keeps Claude Code's interactive prompt and tools for life") is now wrong about tools.
2. **Retire the hidden TUI.** Without it, regent saves about 5 s and a Rex session per birth. It also drops the trust-dialog failure (decision 8 of the handoff spike) and the code in `src/birth/` and the `birthCommand` path. Two parts stay:
   - `regent new --attach`, which is born in a visible TUI.
   - The `pre-start` Hook that Attaches, so its first turn runs in a TUI.
     Both are deliberate TUI births, not hidden ones. Keeping `born = "tui"` as an opt-in is cheap if Ben wants the Claude Code identity line. It should not be the default.
3. **Headless publishing is a separate decision.** These probes turned it on only with a non-SDK `CLAUDE_CODE_ENTRYPOINT` (G, H), which regent removes on purpose (`src/env.ts`). No other option they tried did (E, F). Setting `CLAUDE_CODE_ENTRYPOINT=regent` would put the value into the `cc_entrypoint` billing attribution header and give up `sdk-ts`, which drives other behaviour: the 2.1.334 binary appears to give a default 400k auto-compact window only to a fixed list of entrypoints, `cli` and `sdk-*` among them. A Headless publish also has no live subscription under a non-SDK entrypoint. #207 then found the binary's own switch: it turns `Artifact` off for `sdk-*` unless `CLAUDE_CODE_ARTIFACT` is truthy, so `CLAUDE_CODE_ARTIFACT=1` turns publishing on and keeps `sdk-ts`.

### What still differs after the change

An SDK-born session runs on the SDK system prompt for life. Attached, it lacks:

- The "You are Claude Code, Anthropic's official CLI for Claude." identity line.
- The Claude-in-Chrome guidance section. The `claude-in-chrome` tools, their MCP instructions (1,022 chars), and the `claude-in-chrome` skill still arrive when the session Attaches.
- The `!` shell tip, the `easel` hint, and the `EndConversation` line. The tools themselves arrive when the session Attaches.

Nothing in this list stops a feature from working: A′ published from the Attached TUI. The skills that the handoff spike found missing for life (`ship-local`, `steward`, `claude-in-chrome`) now arrive when the session Attaches. The `artifact-*` skills no longer exist in the 2.1.334 TUI.

## Caveats

- One folder, one account, one model. The `anthropic-skills:*` entries change between runs, which looks like an account-side catalog.
- The probes ran with the 2.1.334 CLI from SDK 0.3.332. t3code pins 0.3.321, but both use the installed `claude`.
- The probes published four private artifacts titled "regent parity probe …" (A′, D, D′, H). They are on Ben's account. Delete them when convenient.
- Running the 2.1.333 TUI triggered the auto-updater ("Update installed"). It re-pointed `~/.local/bin/claude` to the same `2.1.334` at 18:55, so nothing changed.

## Reproduce

The two probe scripts are in the [appendix](#appendix-probe-scripts). `sdk.mjs` builds the options above and drives `query()`. `shape.py <sid>` prints `api-request` shape hashes, leading tools, system-block sizes, skills, and the deferred and MCP-instruction deltas.

```sh
D=~/Dev/regent-birth-parity-spike           # CLAUDE.md only, no .git
node sdk.mjs --variant regent --session $A -- "Reply with just 'ok'."            # A
rex new parity-spike-B -c $D -- env -u CLAUDE_CODE_ENTRYPOINT … claude --session-id $B \
  --model claude-opus-5-5 --permission-mode auto --plugin-dir plugins/regent -- "Reply with just 'ok'."   # B, then /exit
node sdk.mjs --variant regent --resume --session $B -- "$PUBLISH"               # B Headless
rex new parity-spike-A -c $D -- env -u … claude --resume $A --model claude-opus-5-5 --permission-mode auto -- "$PUBLISH"  # A′
PROBE_ENTRYPOINT=t3-code node sdk.mjs --variant regent --session $G -- "Reply with just 'ok'."  # G
node sdk.mjs --variant regent --exe ~/.local/share/claude/versions/2.1.333 --session $I -- …    # I
python3 shape.py $SID
```

## Appendix: probe scripts

Run from any folder. `sdk.mjs` imports the SDK from a regent checkout after `pnpm install`; adjust the import path.

<details><summary><code>sdk.mjs</code></summary>

```js
// SDK probe. Usage: node sdk.mjs --variant regent|t3code --session <uuid> [--resume] -- "prompt" ["prompt2" ...]
import { query } from "<regent>/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs";
const argv = process.argv.slice(2);
const get = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const variant = get("--variant") ?? "regent";
const session = get("--session");
const resume = argv.includes("--resume");
const cwd = get("--cwd") ?? `${process.env.HOME}/Dev/regent-birth-parity-spike`;
const model = get("--model") ?? "claude-opus-5-5";
const prompts = argv.slice(argv.indexOf("--") + 1);
// regent's env: src/env.ts deny-list, plus the shell's pane variables.
const DENY = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_TOOL_CALL_ID",
  "REX_BLOCK",
  "REX_SESSION",
  "REX_WINDOW",
];
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !DENY.includes(k))),
  ...(process.env.PROBE_ENTRYPOINT ? { CLAUDE_CODE_ENTRYPOINT: process.env.PROBE_ENTRYPOINT } : {}),
};
const claude = get("--exe") ?? `${process.env.HOME}/.local/bin/claude`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
async function* input() {
  for (const p of prompts) {
    yield {
      type: "user",
      message: { role: "user", content: p },
      parent_tool_use_id: null,
      session_id: session,
    };
    await new Promise((r) => (nextTurn = r));
  }
}
let nextTurn = () => {};
const canUseTool = async (name, inp) => {
  log("canUseTool", name, JSON.stringify(inp).slice(0, 200));
  return { behavior: "allow", updatedInput: inp };
};
let options;
if (variant === "regent") {
  options = {
    systemPrompt: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"],
    permissionMode: get("--perm") ?? "auto",
    cwd,
    pathToClaudeCodeExecutable: claude,
    model,
    env,
    plugins: [{ type: "local", path: "<regent>/plugins/regent" }],
    ...(resume ? { resume: session } : { sessionId: session }),
    canUseTool,
    onElicitation: async () => ({ action: "cancel" }),
    onUserDialog: async () => ({ behavior: "cancelled" }),
  };
} else {
  const t3 = (await import("./t3code-options.mjs")).default;
  options = t3({ cwd, model, session, resume, env, claude, canUseTool });
}
if (process.env.PROBE_EXTRA) Object.assign(options, JSON.parse(process.env.PROBE_EXTRA));
let remaining = prompts.length;
const q = query({ prompt: input(), options });
for await (const m of q) {
  if (m.type === "system" && m.subtype === "init") {
    log(
      "init",
      JSON.stringify({
        session: m.session_id,
        cc: m.claude_code_version,
        tools: m.tools,
        mcp: m.mcp_servers,
        skills: m.skills,
        slash: m.slash_commands?.length,
        plugins: m.plugins?.map((p) => p.name),
        perm: m.permissionMode,
        model: m.model,
      }),
    );
  } else if (m.type === "assistant") {
    for (const c of m.message.content) {
      if (c.type === "text") log("text", c.text.slice(0, 600));
      if (c.type === "tool_use") log("tool_use", c.name, JSON.stringify(c.input).slice(0, 300));
    }
  } else if (m.type === "user" && Array.isArray(m.message?.content)) {
    for (const c of m.message.content)
      if (c.type === "tool_result") log("tool_result", JSON.stringify(c.content).slice(0, 500));
  } else if (m.type === "result") {
    log("result", m.subtype, m.result?.slice?.(0, 300), "cost", m.total_cost_usd);
    nextTurn();
    if (--remaining === 0) break;
  }
}
```

</details>

<details><summary><code>t3code-options.mjs</code></summary>

```js
// t3code 02fe726 makeClaudeQueryOptions (ClaudeAdapterV2.ts:2610-2827), new session, no t3-code MCP server, no append.
export default ({ cwd, model, session, resume, env, claude, canUseTool }) => ({
  model,
  title: "probe",
  tools: { type: "preset", preset: "claude_code" },
  systemPrompt: { type: "preset", preset: "claude_code" },
  permissionMode: "default",
  includePartialMessages: true,
  promptSuggestions: false,
  ...(resume ? { resume: session } : { sessionId: session }),
  thinking: { type: "adaptive", display: "summarized" },
  settings: { showThinkingSummaries: true },
  canUseTool,
  onUserDialog: async (req) =>
    req.dialogKind === "resume_return"
      ? { behavior: "completed", result: "continue" }
      : { behavior: "cancelled" },
  onElicitation: async () => ({ action: "cancel" }),
  supportedDialogKinds: ["resume_return"],
  pathToClaudeCodeExecutable: claude,
  env: { ...env, CLAUDE_CODE_ENTRYPOINT: "t3-code", T3CODE_THREAD_ID: "probe" },
  extraArgs: { "thinking-display": "summarized" },
  additionalDirectories: [cwd],
  cwd,
});
```

</details>

<details><summary><code>shape.py</code></summary>

```python
# Usage: python3 shape.py <session-uuid> [--dump DIR]
import json, sys, os, glob, re
sid = sys.argv[1]
path = glob.glob(os.path.expanduser(f"~/.claude/projects/*/{sid}.jsonl"))[0]
rows = [json.loads(l) for l in open(path) if l.strip()]
shapes = {}
reqs = []
skills = []
deferred = []
mcpinstr = []
for r in rows:
    t = r.get("type")
    if t == "api-request-shape": shapes[r["shapeHash"]] = r
    if t == "api-request": reqs.append((r.get("querySource"), r["shapeHash"][:8], r.get("params", {}).get("model")))
    if t == "attachment":
        a = r.get("attachment", {})
        if a.get("type") == "skill_listing":
            skills.append(sorted(set(re.findall(r"^- (.+?): ", a.get("content", ""), re.M))))
        if a.get("type", "").startswith("deferred_tools"):
            deferred.append(a)
        if a.get("type", "").startswith("mcp_instructions"):
            mcpinstr.append(a)
print("file", path)
print("requests", reqs)
for h, r in shapes.items():
    s = r["shape"]
    print("shape", h[:8], "version", r.get("version"))
    print("  tools", len(s["tools"]), [t["name"] for t in s["tools"]])
    print("  system blocks", [len(b["text"]) for b in s["system"]], "total", sum(len(b["text"]) for b in s["system"]))
    if len(sys.argv) > 3:
        open(os.path.join(sys.argv[3], f"sys-{sid[:8]}-{h[:8]}.txt"), "w").write("\n\n=====BLOCK=====\n\n".join(b["text"] for b in s["system"]))
for i, sk in enumerate(skills): print("skills", i, len(sk), sk)
for a in deferred:
    if a.get("addedNames"): print("deferred+", len(a["addedNames"]), a["addedNames"])
    if a.get("removedNames"): print("deferred-", a["removedNames"])
for a in mcpinstr:
    print("mcp_instructions+", a.get("addedNames"), [len(b) for b in a.get("addedBlocks", [])])
```

</details>
