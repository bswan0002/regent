# Regent homepage brief

Ben approved the hero at `0bfc5e18`. Preserve it as the reference. Everything below the hero is obsolete, including the setup section. This is a throwaway prototype. Do not merge or deploy it.

## What the reader should understand

Regent is a programmable communication and orchestration layer for coding agents. Think of what Rex does for terminals. Agents can configure Regent for you. They can combine Roles, Hooks, Layouts, and workspace providers to fit your work. The example shows one arrangement, not a required workflow.

Lead with what distinguishes a durable Thread. It runs headless. You can attach to the same conversation in the agent's native interface, then close the tab and let work continue.

Keep the requirement beside the actions. You need Rex and at least one of Claude Code, Codex, OpenCode, or Pi. Keep that order.

## How the hero makes the case

Name the capability, then show what you can do. The headline names Regent. The definition explains what it is. The next lines invite you to run agents in the background and open any conversation in Rex.

Use serif type throughout the page. Reserve monospace for terminal content. Fine engraved lines frame the workspace without competing with the text. Compare light paper and dark ink with the same dark terminal. Superlogical's Rex and devroot.sh influenced the design. Neither supplied code or assets.

The staged Fleet groups Threads by project and separates the Role and harness columns. Simulated Rex tabs show each agent's native interface. Keep the names and version consistent so readers can follow the handoff:

1. In `storefront`, the Claude Code lead asks `design-system:components` for new checkout buttons.
2. Pi publishes `@shop/ui@2.4.0-dev.38` and sends the version to `storefront:frontend`.
3. Codex installs it and reports that only the button corners changed.

Study durability and cross-project communication next. Show what finishes after you close a tab and how the version reaches another project. Save Roles, workspaces, Hooks, Layouts, and setup for later studies.

## Compare the hero

Run this command from the repository root:

```sh
python3 -m http.server 4186 --bind 127.0.0.1 --directory docs/homepage-prototype
```

Open [paper](http://127.0.0.1:4186/?theme=light) and [ink](http://127.0.0.1:4186/?theme=dark) at the same size. Reload to reset the simulation.

- Check a short laptop at 1280 × 720. At 930 px wide, the workspace stacks below the copy. At 390 and 320 px, open both worker tabs. Check that both close controls fit. Below 330 px of container width, Fleet hides the Role column.
- Hover, tap, or move keyboard focus between the Fleet and Claude Code blocks. The blue border follows focus. Select a worker by click, tap, or Enter. Selecting an attached worker focuses its existing tab.
- Close the active worker with **×** or Tab then Enter. Focus returns to its Fleet row. Touch users always see **×**. Closing an inactive tab keeps the current tab active.
- Tests finish 8 seconds after first attachment. Closing a running tab resets its timer to 1.1 seconds. Reattach to see the result. With reduced motion, pulses and transitions stop. The timers still run.

## Study: Start a review (#859)

Below the hero, one Rex action, **Start Review Thread…**, starts a review two ways. The old below-fold sections are gone; the setup section stays only so the hero's button has a target.

- **From a worker's tab**, the action reads the worker's pull request. A Pi reviewer becomes the worker's child, shares its worktree and opens in a 40% split on the right. The worker tells the lead its PR is open without waiting. The report goes to the human's Inbox.
- **From anywhere else**, a `rex.ui.pick` picker lists workers and open GitHub PRs. A teammate's PR with no worker gets a standalone reviewer in a new tab.

Fleet shows the reviewer's first line, "Here's the background on…", until the summary hook's line replaces it. The detail pane shows the full Request. When a review ends, `follow-parent.sh` closes its pane or tab and the Inbox count rises. Closing `frontend` closes its working reviewer with it; opening `frontend` from Fleet brings both back. A ledger fills in each path's origin, parent, checkout, placement and report. **How it's configured** separates the Rex action, the Regent role, the hooks and layout, and the summary hook.

Select path 1 or 2 above the windows to switch tabs and open the palette. Click a Fleet row to select it, and click again or press Enter to attach. The Rex window, Fleet and Inbox take pointer and keyboard. Every name, PR, command and result is invented. Reload to reset.
