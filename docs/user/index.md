---
layout: home
pageClass: rg-home
charter:
  title: Rex is king. Regent rules while you're away.
  lede: Your coding agents live in Rex. When you step away, Regent keeps them working, and when you come back, it hands each one back to you in its own TUI.
  actions:
    - theme: brand
      text: Get started
      link: /get-started/install
    - theme: alt
      text: Concepts
      link: /concepts/threads-and-modes
articles:
  - title: Walk away mid-task
    details: Give a Thread a task, close the terminal, and come back to finished work. A Thread needs no open window, and it keeps its conversation across restarts.
  - title: Run a fleet, not a tab per agent
    details: Threads message and wake each other, delegate to Child Threads, and wait for Replies. Your Inbox and your Attention items tell you what needs you.
  - title: Pick it up in Rex
    details: Attach opens Claude Code, pi, or Codex in a Rex tab, as you already use it, with the whole conversation. Close the TUI and the Thread carries on Headless.
---

<div class="home-body">

## One Thread, two Modes

Regent is for developers who run several coding agents at once, with Claude Code, pi, or Codex, in [Rex](https://superlogical.com/rex), the terminal multiplexer. Rex is where you work. Regent is what works while you don't.

You start a Thread with a task, and Regent runs it Headless, with no TUI. When you want to take over, you Attach, and the Harness's TUI opens in a Rex tab with the conversation so far. When you close the TUI, the Thread Detaches and goes back to Headless. Peek shows you what a Thread is doing without changing it, usually while it runs Headless.

<figure class="mode-diagram">
<svg viewBox="0 0 640 300" role="img" aria-labelledby="mode-diagram-title mode-diagram-desc" xmlns="http://www.w3.org/2000/svg">
  <title id="mode-diagram-title">A Thread moving between Headless and Attached</title>
  <desc id="mode-diagram-desc">The regent attach command moves a Headless Thread into its TUI in Rex, and the Thread is then Attached. Closing the TUI Detaches it back to Headless. Peek is a read-only view of a Thread's live activity, usually a Headless one.</desc>
  <defs>
    <marker id="mode-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M1,1 L9,5 L1,9" class="md-arrowhead" />
    </marker>
  </defs>
  <rect x="20" y="70" width="220" height="100" class="md-box" />
  <text x="130" y="112" class="md-title">Headless</text>
  <text x="130" y="138" class="md-note">no TUI; Regent drives it</text>
  <rect x="400" y="70" width="220" height="100" class="md-box md-box-brand" />
  <text x="510" y="112" class="md-title">Attached</text>
  <text x="510" y="138" class="md-note">its TUI, open in Rex</text>
  <path d="M240,95 C300,60 340,60 400,95" class="md-line" marker-end="url(#mode-arrow)" />
  <text x="320" y="24" class="md-label">Attach</text>
  <text x="320" y="44" class="md-code">regent attach</text>
  <path d="M400,145 C340,180 300,180 240,145" class="md-line" marker-end="url(#mode-arrow)" />
  <text x="320" y="200" class="md-label">Detach</text>
  <text x="320" y="219" class="md-code">close the TUI</text>
  <rect x="245" y="244" width="150" height="44" class="md-box md-box-dashed" />
  <text x="320" y="272" class="md-label">Peek <tspan class="md-note">(read-only)</tspan></text>
  <path d="M245,266 L130,266 L130,170" class="md-line md-line-dashed" />
</svg>
</figure>

Ready to try it? [Get started](/get-started/install).

</div>
