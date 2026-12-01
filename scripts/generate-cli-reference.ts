/**
 * Generates the docs site's CLI reference (docs/user/reference/cli/) from the help text the CLI
 * prints: `regent --help`, then every subcommand's `--help`, nested ones included. One page per
 * top-level command, nested subcommands as sections of their parent's page, plus an index.
 *
 *   pnpm docs:cli          rewrite the pages
 *   pnpm docs:cli:check    fail if the committed pages differ from what the CLI prints
 *
 * Prior art: bitshelf's generate-docs.sh, which renders its `usage` spec. regent's CLI is
 * `effect/cli`, which has no spec to export, so this reads the help text instead. t3code's
 * docs/user/cli.md is a hand-written summary table; regent generates its pages so they can't drift.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A repo script run once by pnpm, not part of the CLI; plain Node keeps it short.
// @effect-diagnostics globalConsole:off -- Its only output is one status line for whoever ran it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const OUT_DIR = NodePath.join(REPO, "docs/user/reference/cli");
const REGENERATE = "pnpm docs:cli";

export interface Row {
  readonly name: string;
  /** A value's type or choices as help prints them; empty for a boolean flag. */
  readonly value: string;
  readonly description: string;
}

export interface Help {
  readonly description: string;
  readonly usage: string;
  readonly arguments: ReadonlyArray<Row>;
  readonly flags: ReadonlyArray<Row>;
  readonly globalFlags: ReadonlyArray<Row>;
  readonly subcommands: ReadonlyArray<{ readonly name: string; readonly description: string }>;
}

/** A command and its help, with its nested subcommands in the order help lists them. */
export interface CommandDoc {
  readonly path: ReadonlyArray<string>;
  readonly help: Help;
  readonly children: ReadonlyArray<CommandDoc>;
}

const ANSI = /\u001b\[[0-9;]*m/g;

const sectionsOf = (text: string): Map<string, Array<string>> => {
  const sections = new Map<string, Array<string>>();
  let current: Array<string> | undefined;
  for (const line of text.replace(ANSI, "").split("\n")) {
    if (/^[A-Z][A-Z ]*$/.test(line)) sections.set(line, (current = []));
    else if (line.trim() !== "") current?.push(line.trim());
  }
  return sections;
};

/** Splits a help row at its first run of two or more spaces: the left column, then the text. */
const columns = (line: string): [string, string] => {
  const match = /^(\S.*?)(?: {2,}(.*))?$/.exec(line);
  if (!match) throw new Error(`Unreadable help row: ${line}`);
  return [match[1]!, match[2] ?? ""];
};

const CHOICES = / ?\(choices: ([^)]*)\)/;
const OPTIONAL = / ?\(optional\)$/;

const parseRow = (line: string): Row => {
  const [left, text] = columns(line);
  const tokens = left.split(" ");
  const last = tokens.at(-1)!;
  const hasValue = tokens.length > 1 && !last.startsWith("-");
  const name = hasValue ? tokens.slice(0, -1).join(" ") : left;
  let value = hasValue ? last.replace(/^<|>$/g, "") : "";
  let description = text;
  const choices = CHOICES.exec(description);
  if (choices) {
    value = choices[1]!.split(", ").join(" | ");
    description = description.replace(CHOICES, "");
  }
  if (OPTIONAL.test(description)) {
    value = `${value}, optional`;
    description = description.replace(OPTIONAL, "");
  }
  return { name, value, description };
};

export const parseHelp = (text: string): Help => {
  const sections = sectionsOf(text);
  const get = (name: string) => sections.get(name) ?? [];
  return {
    description: get("DESCRIPTION").join(" "),
    usage: get("USAGE").join(" "),
    arguments: get("ARGUMENTS").map(parseRow),
    flags: get("FLAGS").map(parseRow),
    globalFlags: get("GLOBAL FLAGS").map(parseRow),
    subcommands: get("SUBCOMMANDS").map((line) => {
      const [name, description] = columns(line);
      return { name, description };
    }),
  };
};

/** Escapes text for a Markdown table cell that VitePress compiles as a Vue template. */
const cell = (text: string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part.replaceAll("|", "\\|")
        : part
            .replaceAll("|", "\\|")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll("{{", "&#123;&#123;"),
    )
    .join("");

const code = (text: string) => (text === "" ? "" : `\`${text.replaceAll("|", "\\|")}\``);

const table = (heading: string, rows: ReadonlyArray<Row>): Array<string> =>
  rows.length === 0
    ? []
    : [
        `| ${heading} | Value | Description |`,
        "| --- | --- | --- |",
        ...rows.map(
          (row) => `| ${code(row.name)} | ${code(row.value)} | ${cell(row.description)} |`,
        ),
        "",
      ];

const title = (path: ReadonlyArray<string>) => ["regent", ...path].join(" ");

/** VitePress's heading slug for the headings this script writes: lowercase words and hyphens. */
const anchor = (path: ReadonlyArray<string>) => title(path).replaceAll(" ", "-");

const GENERATED = (source: string) =>
  `<!-- Generated by \`${REGENERATE}\` from \`${source} --help\`. Do not edit; regenerate. -->`;

const commandSection = (doc: CommandDoc, depth: number): Array<string> => {
  const hashes = "#".repeat(depth);
  const sub = "#".repeat(depth + 1);
  const { help } = doc;
  return [
    `${hashes} ${title(doc.path)}`,
    "",
    cell(help.description),
    "",
    "```sh",
    help.usage,
    "```",
    "",
    ...(help.arguments.length > 0
      ? [`${sub} Arguments`, "", ...table("Argument", help.arguments)]
      : []),
    ...(help.flags.length > 0 ? [`${sub} Flags`, "", ...table("Flag", help.flags)] : []),
    ...(help.subcommands.length > 0
      ? [
          `${sub} Subcommands`,
          "",
          ...help.subcommands.map(
            (s) =>
              `- [\`${title([...doc.path, s.name])}\`](#${anchor([...doc.path, s.name])}): ${cell(s.description)}`,
          ),
          "",
        ]
      : []),
    ...doc.children.flatMap((child) => commandSection(child, depth + 1)),
  ];
};

const commandPage = (doc: CommandDoc): string =>
  [
    GENERATED(title(doc.path)),
    "",
    ...commandSection(doc, 1),
    "Every command also takes the [global flags](./#global-flags).",
    "",
  ].join("\n");

const indexLinks = (doc: CommandDoc, page: string, indent: string): Array<string> => [
  `${indent}- [\`${title(doc.path)}\`](./${page}${doc.path.length > 1 ? `#${anchor(doc.path)}` : ""}): ${cell(doc.help.description)}`,
  ...doc.children.flatMap((child) => indexLinks(child, page, `${indent}  `)),
];

const indexPage = (root: Help, commands: ReadonlyArray<CommandDoc>): string =>
  [
    GENERATED("regent"),
    "",
    "# CLI",
    "",
    cell(root.description),
    "",
    "```sh",
    root.usage,
    "```",
    "",
    "Run `regent <command> --help` for the same text in your terminal.",
    "",
    "## Commands",
    "",
    ...commands.flatMap((doc) => indexLinks(doc, doc.path[0]!, "")),
    "",
    "## Global flags",
    "",
    "Every command takes these.",
    "",
    ...table("Flag", root.globalFlags),
  ].join("\n");

/** Renders the reference: file name to content, given the help each command path prints. */
export const renderReference = async (
  helpFor: (path: ReadonlyArray<string>) => Promise<string>,
): Promise<Map<string, string>> => {
  const root = parseHelp(await helpFor([]));
  const sameGlobals = JSON.stringify(root.globalFlags);
  const load = async (path: ReadonlyArray<string>): Promise<CommandDoc> => {
    const help = parseHelp(await helpFor(path));
    if (JSON.stringify(help.globalFlags) !== sameGlobals) {
      throw new Error(
        `\`${title(path)} --help\` lists different global flags from \`regent --help\`.`,
      );
    }
    const children = await Promise.all(help.subcommands.map((s) => load([...path, s.name])));
    return { path, help, children };
  };
  const commands = await Promise.all(root.subcommands.map((s) => load([s.name])));
  const sidebar = commands.map((doc) => ({
    text: doc.path[0],
    link: `/reference/cli/${doc.path[0]}`,
  }));
  return new Map([
    ["index.md", indexPage(root, commands)],
    ...commands.map((doc) => [`${doc.path[0]}.md`, commandPage(doc)] as const),
    // The site's sidebar lists the command pages from this file, in the order help lists them.
    ["sidebar.json", `${JSON.stringify(sidebar, null, 2)}\n`],
  ]);
};

/**
 * Runs the real CLI. A fresh state directory, no color, and no terminal keep the output the same
 * on every machine; `--help` never reaches the Daemon.
 */
const runHelp = (stateDir: string) => async (path: ReadonlyArray<string>) => {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    [NodePath.join(REPO, "bin/regent.ts"), ...path, "--help"],
    {
      cwd: stateDir,
      env: {
        PATH: process.env.PATH,
        HOME: stateDir,
        REGENT_STATE_DIR: stateDir,
        NO_COLOR: "1",
        COLUMNS: "80",
      },
    },
  );
  return stdout;
};

const main = async () => {
  const check = process.argv.includes("--check");
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "regent-cli-reference-"));
  const pages = await renderReference(runHelp(stateDir)).finally(() =>
    NodeFSP.rm(stateDir, { recursive: true, force: true }),
  );
  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  const existing = (await NodeFSP.readdir(OUT_DIR)).filter((file) => /\.(md|json)$/.test(file));
  const stale = existing.filter((file) => !pages.has(file));
  const changed: Array<string> = [...stale];
  for (const [file, content] of pages) {
    const current = existing.includes(file)
      ? await NodeFSP.readFile(NodePath.join(OUT_DIR, file), "utf8")
      : undefined;
    if (current !== content) changed.push(file);
  }
  if (check) {
    if (changed.length === 0) return;
    console.error(
      `The CLI reference in docs/user/reference/cli/ is out of date: ${changed.join(", ")}.\nRun \`${REGENERATE}\` and commit the result.`,
    );
    process.exitCode = 1;
    return;
  }
  await Promise.all(stale.map((file) => NodeFSP.rm(NodePath.join(OUT_DIR, file))));
  await Promise.all(
    changed
      .filter((f) => pages.has(f))
      .map((f) => NodeFSP.writeFile(NodePath.join(OUT_DIR, f), pages.get(f)!)),
  );
  console.log(
    changed.length === 0 ? "CLI reference is up to date." : `Wrote ${changed.join(", ")}.`,
  );
};

if (import.meta.main) await main();
