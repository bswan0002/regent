# Agent skills

These skills were forked from [mattpocock/skills](https://github.com/mattpocock/skills) at commit adadb05 on 2026-12-04 (MIT; see `THIRD_PARTY_NOTICES.md`). This repo owns them now: edit them here directly. There is no upstream sync and no lock file.

They are tuned to Regent: work runs in Regent Threads, and `code-review` sends its two reviews to pi reviewer Threads. `.claude/skills/` links each skill here for Claude Code.

Every skill is model-invoked except `wait-what` and `teach`, so the lead and any Thread in the fleet can run them, not only Ben at a terminal. A headless Thread reaches the human through `regent_ask` where a skill asks a question, and takes a Request's text or a named doc where a skill reads the current conversation. `implement-spec` delegates its tickets to `worker` Threads, as `code-review` delegates to `reviewer` Threads. `wait-what` and `teach` start only when Ben types them: one reacts to a message that didn't land for Ben, and the other makes a learning workspace of the directory it runs in. A Codex counterpart rides in each skill's `agents/openai.yaml`: `policy.allow_implicit_invocation: false` there matches `disable-model-invocation: true`.

`ask-matt` routes over these skills: when a skill is added, renamed, retired, or changes how it is invoked, update `ask-matt` in the same PR.
