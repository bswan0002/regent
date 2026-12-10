import { defineConfig, type MarkdownRenderer } from "vitepress";
import cliCommands from "../reference/cli/sidebar.json" with { type: "json" };

// Code is set in two inks and the seal: plain ink for the text, a faded ink
// for comments and punctuation, and the seal's green for strings.
const ledgerTheme = (name: string, type: "light" | "dark", c: Record<string, string>) => ({
  name,
  type,
  colors: { "editor.foreground": c.ink, "editor.background": c.paper },
  tokenColors: [
    { settings: { foreground: c.ink } },
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: c.faded, fontStyle: "italic" },
    },
    { scope: ["string.quoted"], settings: { foreground: c.seal } },
    {
      scope: ["keyword", "storage", "constant", "variable.parameter", "support.type"],
      settings: { foreground: c.ink2 },
    },
    { scope: ["punctuation", "keyword.operator"], settings: { foreground: c.faded } },
  ],
});

// A step heading such as "## 1. Declare a project" is a numbered order. Wrap
// its number so the theme can hang it in the margin. The heading's text, and
// so its anchor and outline entry, don't change.
function numberedOrders(md: MarkdownRenderer) {
  md.core.ruler.push("regent_numbered_orders", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 1; i++) {
      if (tokens[i].type !== "heading_open" || tokens[i].tag !== "h2") continue;
      const children = tokens[i + 1].children;
      const first = children?.[0];
      const match = first?.type === "text" ? /^(\d+)\.\s+/.exec(first.content) : null;
      if (!children || !first || !match) continue;
      tokens[i].attrJoin("class", "rg-order");
      const open = new state.Token("html_inline", "", 0);
      open.content = '<span class="rg-order-no">';
      const number = new state.Token("text", "", 0);
      number.content = `${match[1]}.`;
      const close = new state.Token("html_inline", "", 0);
      close.content = "</span>";
      const space = new state.Token("text", "", 0);
      space.content = " ";
      first.content = first.content.slice(match[0].length);
      children.unshift(open, number, close, space);
    }
  });
}

export default defineConfig({
  title: "Regent",
  description: "Harness-agnostic orchestrator for coding agents",
  cleanUrls: true,
  srcExclude: ["CONTRIBUTING.md", "examples/**"],
  head: [["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }]],
  markdown: {
    theme: {
      light: ledgerTheme("regent-day", "light", {
        ink: "#1a1e29",
        ink2: "#4b5060",
        faded: "#666a76",
        seal: "#2c5a46",
        paper: "#efefe9",
      }),
      dark: ledgerTheme("regent-night", "dark", {
        ink: "#e7e3d7",
        ink2: "#c2beb2",
        faded: "#9a9a98",
        seal: "#8cc0a5",
        paper: "#1c212c",
      }),
    },
    config: numberedOrders,
  },
  themeConfig: {
    search: { provider: "local" },
    nav: [
      { text: "Get started", link: "/get-started/install" },
      { text: "Concepts", link: "/concepts/threads-and-modes" },
      { text: "Guides", link: "/guides/hand-off-and-walk-away" },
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
          { text: "Threads and modes", link: "/concepts/threads-and-modes" },
          { text: "Messages and Requests", link: "/concepts/messages-and-requests" },
          { text: "Creating Threads", link: "/concepts/creating-threads" },
          { text: "Attention, approvals, and the inbox", link: "/concepts/attention-and-inbox" },
          { text: "Roles", link: "/concepts/roles" },
          { text: "Hooks", link: "/concepts/hooks" },
          { text: "Projects and workspaces", link: "/concepts/projects-and-workspaces" },
          { text: "Harnesses", link: "/concepts/harnesses" },
        ],
      },
      {
        text: "Guides",
        items: [
          { text: "Hand off and walk away", link: "/guides/hand-off-and-walk-away" },
          { text: "Triage after being away", link: "/guides/triage" },
          { text: "Watch the fleet with <code>regent tui</code>", link: "/guides/watch-the-fleet" },
          { text: "Write a role", link: "/guides/write-a-role" },
          { text: "Compose workflows", link: "/guides/compose-workflows" },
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
