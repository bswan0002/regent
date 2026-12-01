---
layout: home
hero:
  name: regent
  text: Coding agents that keep working while you're away
  tagline: Each agent is a durable Thread. It runs Headless while you're gone and hands off to its Harness's own TUI when you come back.
  actions:
    - theme: brand
      text: Get started
      link: /get-started/install
    - theme: alt
      text: Concepts
      link: /concepts/threads-and-modes
features:
  - title: Walk away mid-task
    details: Give a Thread a task, close the terminal, and come back to finished work. A Thread needs no open window, and its conversation is never lost.
  - title: Pick it up in the real TUI
    details: Attach opens Claude Code or pi exactly as you know it, with the whole conversation. Close the TUI and the Thread carries on Headless.
  - title: Run a fleet, not a tab per agent
    details: Threads message and wake each other, delegate to Child Threads, and wait for Replies. One Inbox and one Attention list tell you what needs you.
---

<div class="home-body">

## One Thread, two Modes

regent is for developers who run several coding agents at once, with Claude Code, pi, or Codex. You start a Thread with a task. regent keeps it running in the background, Headless. When you want to take over, you Attach: the Harness's TUI opens in a Rex tab with the conversation so far. When you close the TUI, the Thread Detaches and goes back to Headless. Peek shows you what a Thread is doing in either Mode without touching it.

<figure class="mode-diagram">
<svg viewBox="0 0 640 300" role="img" aria-labelledby="mode-diagram-title mode-diagram-desc" xmlns="http://www.w3.org/2000/svg">
  <title id="mode-diagram-title">A Thread moving between Headless and Attached</title>
  <desc id="mode-diagram-desc">regent attach moves a Headless Thread into its TUI in Rex, which makes it Attached. Closing the TUI Detaches it back to Headless. Peek reads the Thread in either Mode.</desc>
  <defs>
    <marker id="mode-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" class="md-arrowhead" />
    </marker>
  </defs>
  <rect x="20" y="70" width="220" height="100" rx="10" class="md-box" />
  <text x="130" y="112" class="md-title">Headless</text>
  <text x="130" y="138" class="md-note">runs in the background</text>
  <rect x="400" y="70" width="220" height="100" rx="10" class="md-box md-box-brand" />
  <text x="510" y="112" class="md-title">Attached</text>
  <text x="510" y="138" class="md-note">its TUI, open in Rex</text>
  <path d="M240,95 C300,60 340,60 400,95" class="md-line" marker-end="url(#mode-arrow)" />
  <text x="320" y="24" class="md-label">Attach</text>
  <text x="320" y="44" class="md-code">regent attach</text>
  <path d="M400,145 C340,180 300,180 240,145" class="md-line" marker-end="url(#mode-arrow)" />
  <text x="320" y="200" class="md-label">Detach</text>
  <text x="320" y="219" class="md-code">close the TUI</text>
  <rect x="245" y="244" width="150" height="44" rx="8" class="md-box md-box-dashed" />
  <text x="320" y="272" class="md-label">Peek <tspan class="md-note">(read-only)</tspan></text>
  <path d="M245,266 L130,266 L130,170" class="md-line md-line-dashed" />
  <path d="M395,266 L510,266 L510,170" class="md-line md-line-dashed" />
</svg>
</figure>

Ready to try it? [Get started](/get-started/install).

</div>

<style>
.home-body {
  max-width: 760px;
  margin: 48px auto 0;
  padding: 0 24px;
}
.mode-diagram {
  margin: 24px 0;
}
.mode-diagram svg {
  width: 100%;
  height: auto;
}
.mode-diagram .md-box {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
  stroke-width: 2;
}
.mode-diagram .md-box-brand {
  stroke: var(--vp-c-brand-1);
}
.mode-diagram .md-box-dashed {
  fill: none;
  stroke-dasharray: 6 4;
}
.mode-diagram .md-line {
  fill: none;
  stroke: var(--vp-c-text-2);
  stroke-width: 2;
}
.mode-diagram .md-line-dashed {
  stroke-dasharray: 6 4;
  stroke-width: 1.5;
}
.mode-diagram .md-arrowhead {
  fill: var(--vp-c-text-2);
}
.mode-diagram text {
  text-anchor: middle;
  fill: var(--vp-c-text-1);
  font-family: var(--vp-font-family-base);
}
.mode-diagram .md-title {
  font-size: 22px;
  font-weight: 600;
}
.mode-diagram .md-label {
  font-size: 16px;
  font-weight: 600;
}
.mode-diagram .md-note {
  font-size: 14px;
  font-weight: 400;
  fill: var(--vp-c-text-2);
}
.mode-diagram .md-code {
  font-size: 14px;
  font-family: var(--vp-font-family-mono);
  fill: var(--vp-c-text-2);
}
</style>
