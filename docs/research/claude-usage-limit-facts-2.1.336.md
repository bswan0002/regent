# Claude usage-limit facts on Claude Code 2.1.336

Answers three questions that the usage-limit spec (#418) depends on, for #419. I read the code that ships. No live limit was hit.

| Question                                                                             | Answer                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Unit of `SDKRateLimitInfo.resetsAt`                                               | **Epoch seconds.** The CLI copies the `anthropic-ratelimit-unified-reset` header through as is, and multiplies it by 1000 wherever it compares it to `Date.now()`.                                              |
| 2. Does a Headless (Agent SDK, stream-json) session continue by itself at the reset? | **No.** The CLI's auto-continue is armed only by the TUI's session controller and the TUI's limit dialog. Its timer runs only in a TUI React hook. A stream-json session never arms it.                         |
| 3. Can StopFailure's `error` be `overloaded` or `verification_required`?             | **`verification_required`: yes. `overloaded`: no.** A 403 account hold produces `verification_required`. No code builds an API-error message with `error: "overloaded"`: a 529 ends the turn as `server_error`. |

**Recommendation for #424: regent sends its own Continuation for Claude Headless Threads, and launches nothing differently.** The SDK never continues by itself, so there is nothing to turn off and no reason to skip regent's Continuation. Passing `settings: { autoContinueAtUsageLimit: false }` at launch would change nothing in stream-json mode. Keep `overloaded → transient` in the mapping for other CLI versions: it costs nothing, and a 529 arrives today as `server_error`, which is transient too.

## What I read

- **Claude Code 2.1.336**, the installed `claude` (`~/.local/share/claude/versions/2.1.336`, Mach-O arm64, sha256 `5ff7d132ea6b4c7b…`). regent runs this binary: `ClaudeDriver` passes `findClaude`'s result as `pathToClaudeCodeExecutable` (`src/claude/ClaudeDriver.ts:363`, `:541`).
- **Claude Code 2.1.332**, the version the Agent SDK's `manifest.json` pins, for a cross-check. Each fact below holds there too.
- **Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332** (regent's lockfile): `sdk.d.ts` and `sdk.mjs`.

The CLI is a Bun single-file binary. Its JavaScript is stored as plain text, one module per `// @bun @bytecode` header, so `grep -a -b` finds code at byte offsets. Names are minified. Each offset below is the byte offset in the 2.1.336 binary where the quoted text begins. The excerpts are trimmed with `…`.

## 1. `resetsAt` is epoch seconds

The SDK type gives no unit: `SDKRateLimitInfo.resetsAt?: number` (`sdk.d.ts:6360`). The CLI's code settles it:

- **The value comes from the API header, rounded but not scaled.** On an API error, `Rur` (324115763) and `vdd` (330496900) both read the header the same way: `…_=e.headers?.get?.("anthropic-ratelimit-unified-reset");if(_)g.resetsAt=Math.round(Number(_));…`. The `anthropic-ratelimit-unified-*` reset headers carry Unix seconds.
- **The SDK event passes it through.** `lVr` (336140356) builds `rate_limit_info` with `...e.resetsAt!==void 0&&{resetsAt:e.resetsAt}`. The `rate_limit_event` builder (`qVl`, near 342962082) wraps that.
- **Every comparison with the clock multiplies by 1000.**
  - The auto-continue fire time (340348913): `function Ie(e,t,n){let o=e*1000+Pe();…`
  - The auto-arm horizon check (`lra`, 340349569): `let s=e.resetsAt??0;if(s*1000-t>Voo)return!1;` with `t=Date.now()`.
  - The utilization timer (330496718): `function Nr(e,r){let o=Date.now()/1000,d=e-r,…`
  - The auto-continue state names the field `resetsAtSeconds` and `lastArmedResetsAtSeconds`.

`overageResetsAt` is read the same way (`Math.round(Number(h))` from `anthropic-ratelimit-unified-overage-reset`), so it is also epoch seconds. This agrees with t3code and the statusline docs. regent's failure record stores epoch milliseconds (#418), so the Claude translation multiplies `resetsAt` by 1000.

## 2. A Headless session doesn't continue by itself at the reset

`autoContinueAtUsageLimit` is a user setting (`sdk.d.ts:10281`; schema at 322156245): "When a claude.ai usage limit stops your session, wait for the limit to reset and continue the task automatically. When off, the limit dialog offers the wait as a choice instead." The "limit dialog" is TUI vocabulary, and the code agrees.

The auto-continue logic is one module (340341423 to 340361555). It does nothing until something arms it, and arming and firing each happen only in the TUI:

- **It arms in two places.**
  - `lra` (auto) is called from one place: the TUI's session controller, class `Vde`, at 357663234. The call is `if(je.type==="assistant"&&je.isApiErrorMessage&&je.error==="rate_limit"&&je.quotaLimits)try{lra(je.quotaLimits,Date.now(),_e)…`, and `PKl` at 357682177 is in the same class. `Vde` isn't exported. It is built only inside a React component (`new Vde({engine…` at 358042573, under a memo cache).
  - `ara` (the dialog's "wait and continue" choice) is called from the TUI's rate-limit options menu (384313235): `…l("tengu_rate_limit_options_menu_select_auto_resume",{});…if(ui===null||!ara(ui,Date.now(),"dialog",_e)){…`.
- **It fires only from a React hook.** `dra` advances the timer, and the only call site is the TUI hook that renders the wait (354018771): `if(dra(Date.now(),d)==="fired")W("Usage limit reset · Continuing automatically","notice")…`. The same hook starts the module's settings subscription (`x=()=>{pra(h)}`, 354015786). The other firing path, `aQt`→`Ee`→`Ne` (continue early when usage is back), returns at once unless the state is `armed`.
- **The stream-json path imports none of this.** The module that emits `rate_limit_event` to SDK clients imports only three pure helpers from the auto-continue module (`fra`, `lQt`, `F$r`), never `lra`, `ara`, `dra` or `pra`. The SDK launches the CLI with `["--output-format","stream-json","--verbose","--input-format","stream-json"]` (`sdk.mjs`), which doesn't mount the TUI.
- **The `quota_auto_resume*` names aren't SDK messages.** They are diagnostics and telemetry: `c("quota_auto_resume")` and `l("tengu_quota_auto_resume_armed",…)`. Two are TUI notifications: the notice text above and the `quota_auto_resume_fired` key. `sdk.d.ts` has no message type for them.

When the auto-continue fires, the TUI queues this prompt: "Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete." regent's `usage-limit` Continuation text can say the same.

### What this means for Attached Threads

An Attached TUI does continue by itself, as #418 assumes. The setting defaults to on (`value:i?.autoContinueAtUsageLimit??!0`, near 355681395). The TUI arms only for claude.ai subscribers who aren't usage-billed, for resets within its horizon (`lra`'s guards), and for at most 3 continuations in a row without a human prompt (`se=3`). A Handoff back to Headless cancels an armed wait: the cancel reasons include `background_handoff`, `relaunch` and `process_exit`. After a Handoff, regent's Continuation is the only one.

## 3. StopFailure can carry `verification_required`, but not `overloaded`

The hook input is built in `pzi` (338820371): `…g=e.error??"unknown",h={…hook_event_name:"StopFailure",error:g,error_details:e.errorDetails,last_assistant_message:r};…`. Here `e` is the turn's last API-error assistant message, and its `error` is the same field the SDK reports as `SDKAssistantMessage.error`. The query loop calls it on every turn that ends in an API error, transient or not (343697379): `…if(gCt(Ze??x,A),…)…return{reason:"api_error",errorKind:x.error,…isTransient:SCt(x),…}`.

Every API-error message is built by `Mi` (339231575), which takes `error` as given. Across the binary's `Mi({` calls (the name is also reused by unrelated minified functions, which set no `error`), the `error` literals are:

| `error`                                                                                                        | Calls  |
| -------------------------------------------------------------------------------------------------------------- | ------ |
| `invalid_request`                                                                                              | 46     |
| `authentication_failed`                                                                                        | 15     |
| `rate_limit`                                                                                                   | 11     |
| `unknown`                                                                                                      | 11     |
| `server_error`                                                                                                 | 8      |
| `model_not_found`                                                                                              | 3      |
| `max_output_tokens`                                                                                            | 2      |
| `account_on_hold`, `billing_error`, `cloud_credential_error`, `oauth_org_not_allowed`, `verification_required` | 1 each |

The calls with no literal leave `error` unset, which StopFailure reports as `unknown`. No call computes it.

- **`verification_required` is real.** In `uBs` (336186653), the function that turns a final API failure into a message (336188107): `let g=e instanceof It?W7a(e.status,e.error):void 0;if(g!==void 0)return v4d(g.message),Mi({error:"verification_required",…})`. `W7a` matches a 403 whose error body parses as an account hold with a wording and remediation URL.
- **`overloaded` is never set.** The binary has no `error:"overloaded"`. A 529 ends the turn as `server_error`, in one of two ways:
  - After repeated 529s the retry loop throws "Repeated 529 Overloaded errors" (`qKe`, 336169005), and `uBs` maps it to `server_error`: `if(Kto(e))return Mi({content:…"The API is at capacity …",error:"server_error"})` (336206135).
  - Any other status of 500 or more also becomes `server_error` (336206336).

  `fOn` (336215585) does return `overloaded` for a 529, but only for the SDK's `api_retry` system message (`error:fOn(h.error)`, 343835646), not for the turn's failure.

- **The hook matcher still lists `overloaded`.** StopFailure's matcher metadata (353731515) is `["rate_limit","overloaded","authentication_failed","oauth_org_not_allowed",...mEo()?["account_on_hold"]:[],"verification_required","billing_error","invalid_request","model_not_found","server_error","max_output_tokens","cloud_credential_error","unknown"]`. `SCt` (339227214) treats `overloaded` as transient. Both look like leftovers of an older mapping.

On 2.1.332 the binary also has no `error:"overloaded"` and one `error:"verification_required"`.

## Commands

Read-only. Nothing was written to `~/.claude` or to regent's state.

```sh
B=~/.local/share/claude/versions/2.1.336
LC_ALL=C grep -a -b -o -F 'function Ie(e,t,n){let o=e*1000' "$B"   # byte offset of an excerpt
LC_ALL=C grep -a -o 'Mi({[^;]\{0,600\}' "$B" | LC_ALL=C grep -a -o 'error:"[a-z_]*"' | sort | uniq -c
```
