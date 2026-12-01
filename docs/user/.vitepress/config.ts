import { defineConfig } from "vitepress";
import cliCommands from "../reference/cli/sidebar.json" with { type: "json" };

export default defineConfig({
  title: "regent",
  description: "Harness-agnostic orchestrator for coding agents",
  cleanUrls: true,
  srcExclude: ["CONTRIBUTING.md"],
  themeConfig: {
    search: { provider: "local" },
    nav: [
      { text: "Get started", link: "/get-started/install" },
      { text: "Concepts", link: "/concepts/threads-and-modes" },
      { text: "Guides", link: "/guides/delegate-and-walk-away" },
      { text: "Reference", link: "/reference/cli/" },
      { text: "GitHub", link: "https://github.com/bswan0002/regent" },
    ],
    sidebar: [
      {
        text: "Get started",
        items: [
          { text: "Install", link: "/get-started/install" },
          { text: "Check your setup", link: "/get-started/doctor" },
          { text: "Your first Thread", link: "/get-started/first-thread" },
        ],
      },
      {
        text: "Concepts",
        items: [
          { text: "Threads and Modes", link: "/concepts/threads-and-modes" },
          { text: "Messages, Requests, and delegation", link: "/concepts/messages-and-delegation" },
          { text: "Attention, Approvals, and the Inbox", link: "/concepts/attention-and-inbox" },
          { text: "Roles", link: "/concepts/roles" },
          { text: "Projects and Workspaces", link: "/concepts/projects-and-workspaces" },
          { text: "Harnesses", link: "/concepts/harnesses" },
        ],
      },
      {
        text: "Guides",
        items: [
          { text: "Delegate and walk away", link: "/guides/delegate-and-walk-away" },
          { text: "Triage after being away", link: "/guides/triage" },
          { text: "Watch the fleet with <code>regent tui</code>", link: "/guides/watch-the-fleet" },
          { text: "Write a Role", link: "/guides/write-a-role" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "CLI", link: "/reference/cli/", collapsed: true, items: cliCommands },
          { text: "Config files", link: "/reference/config" },
          { text: "Glossary", link: "/reference/glossary" },
        ],
      },
      { text: "Under the hood", link: "/under-the-hood" },
    ],
  },
});
