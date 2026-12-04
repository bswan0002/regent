---
name: handoff
description: Write a handoff doc for a fresh session or Thread to continue this work. Use when moving work to a new session or person.
argument-hint: "What will the next session be used for?"
---

Write a handoff document so a fresh agent can continue the work. Summarise the current conversation, or the Request's text or the doc you were pointed at when that is the work being handed on. Save to the temporary directory of the user's OS (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows) - not the current workspace.

Include a "suggested skills" section in the document, naming which skills the next agent should call the Skill tool for.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If you were told what the next session is for (as arguments, or in your Request), tailor the doc to it.

Report the file's absolute path. To hand the work to a new Regent Thread, `regent_delegate` it with a task that points at that path.
