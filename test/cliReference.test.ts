import { describe, expect, it } from "vite-plus/test";
import { renderReference } from "../scripts/generate-cli-reference.ts";

const globals = `GLOBAL FLAGS
  --help, -h                              Show help information
  --log-level <all|none>                  Sets the minimum log level (choices: all, none)
`;

const HELP: Record<string, string> = {
  "": `DESCRIPTION
  Run agents.

USAGE
  regent <subcommand> [flags]

${globals}
SUBCOMMANDS
  create    Create a Thread. \`regent show <id>\` reads it; <b> stays text.
  daemon    Inspect the daemon.
`,
  create: `DESCRIPTION
  Create a Thread. \`regent show <id>\` reads it; <b> stays text.

USAGE
  regent create [flags] [<message>]

ARGUMENTS
  message string    A first Message. (optional)

FLAGS
  --harness choice    Harness. Defaults to claude. (choices: claude, pi, codex)
  --attach            Open its TUI.

${globals}`,
  daemon: `DESCRIPTION
  Inspect the daemon.

USAGE
  regent daemon <subcommand> [flags]

${globals}
SUBCOMMANDS
  status    Show the daemon.
`,
  "daemon status": `DESCRIPTION
  Show the daemon.

USAGE
  regent daemon status [flags]

${globals}`,
};

const render = () => renderReference(async (path) => HELP[path.join(" ")]!);

describe("CLI reference", () => {
  it("writes a page per top-level command, an index, and the sidebar", async () => {
    const pages = await render();
    expect([...pages.keys()]).toEqual(["index.md", "create.md", "daemon.md", "sidebar.json"]);
    expect(JSON.parse(pages.get("sidebar.json")!)).toEqual([
      { text: "create", link: "/reference/cli/create" },
      { text: "daemon", link: "/reference/cli/daemon" },
    ]);
  });

  it("links the index to nested subcommands and documents them on their parent's page", async () => {
    const pages = await render();
    expect(pages.get("index.md")).toContain(
      "  - [`regent daemon status`](./daemon#regent-daemon-status): Show the daemon.",
    );
    expect(pages.get("daemon.md")).toContain("## regent daemon status");
  });

  it("keeps each flag's and argument's choices and optionality", async () => {
    const page = (await render()).get("create.md")!;
    expect(page).toContain(
      "| `--harness` | `claude \\| pi \\| codex` | Harness. Defaults to claude. |",
    );
    expect(page).toContain("| `--attach` |  | Open its TUI. |");
    expect(page).toContain("| `message` | `string, optional` | A first Message. |");
  });

  it("escapes angle brackets outside code so VitePress keeps them as text", async () => {
    const page = (await render()).get("create.md")!;
    expect(page).toContain("`regent show <id>` reads it; &lt;b&gt; stays text.");
  });

  it("refuses a command whose global flags differ from the root's", async () => {
    await expect(
      renderReference(async (path) =>
        path.join(" ") === "create"
          ? HELP.create!.replace("--help, -h", "--help")
          : HELP[path.join(" ")]!,
      ),
    ).rejects.toThrow("`regent create --help` lists different global flags");
  });
});
