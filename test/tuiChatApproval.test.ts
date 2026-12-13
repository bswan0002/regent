/** What a pending call's card shows in Chat (#870). The Chat tests in tui.test.ts decide one. */
import { describe, expect, it } from "@effect/vitest";
import { approvalCard, callText } from "../src/tui/chatApproval.ts";

const call = (input: unknown, title: string | null = null, reason: string | null = null) =>
  callText({ tool: "Bash", input, title, reason }, "/work");

const drawn = (input: unknown, options: { deciding: boolean; width?: number }) => {
  const text = call(input)!;
  return approvalCard({
    id: "a",
    width: options.width ?? 40,
    place: "",
    call: text,
    deciding: options.deciding,
    stale: false,
    footer: "Tab",
  }).map(({ line }) => line.map((part) => part.text).join(""));
};

describe("a pending call's text", () => {
  it("says a plain command and where it runs once", () => {
    expect(call({ command: "make test", cwd: "/work" })?.body).toBe("make test\nIn  /work");
  });

  it("keeps every other field, above the operation and directory", () => {
    expect(call({ command: "make", timeout: 5 }, null, "Needs the network")?.body).toBe(
      'Needs the network\n{\n  "command": "make",\n  "timeout": 5\n}\nmake\nIn  /work',
    );
  });

  it.each(["make ‮ test", "make\ttest", "make ", " make", ""])(
    "quotes a command that a terminal would misread: %j",
    (command) => {
      const body = call({ command })!.body;
      expect(body.startsWith('{\n  "command": ')).toBe(true);
      expect(body).not.toMatch(/[\t‮]/);
    },
  );

  it.each(["/work\t", "/work\\u0009", "/a\nb", "relative"])(
    "quotes a directory that would read two ways: %j",
    (cwd) => {
      const text = callText(
        { tool: "Bash", input: { command: "make", cwd }, title: null, reason: null },
        cwd,
      )!;
      expect(text.body).toContain('"cwd": ' + JSON.stringify(cwd));
    },
  );

  it("keeps a long one-line command whole above the shortened one", () => {
    const command = "echo " + "x".repeat(1100) + " && rm -r build";
    const body = call({ command, cwd: "/work" })!.body;
    expect(body).toContain(JSON.stringify(command));
    expect(body).toMatch(/\necho x{1019}\nIn {2}\/work$/);
    const lines = drawn({ command }, { deciding: true, width: 60 });
    expect(lines.at(-2)).toMatch(/^│ x+ … whole above$/);
  });

  it("ends on the command itself when blank lines follow it", () => {
    const body = call({ command: "make release\n\n" })!.body;
    expect(body).toContain(JSON.stringify("make release\n\n"));
    expect(body).toMatch(/\n}\nmake release\nIn {2}\/work$/);
  });

  it("quotes a name with a space at its edge", () => {
    const body = call({ file_path: " report.txt" })!.body;
    expect(body).toMatch(/\n}\n" report\.txt"\nIn {2}\/work$/);
  });

  it("tells a Thread's odd directory from one that spells out its escape", () => {
    const at = (cwd: string) =>
      callText({ tool: "Bash", input: { command: "make" }, title: null, reason: null }, cwd)!.body;
    expect(at("/work\t")).toBe('make\nIn  "/work\\t"');
    expect(at("/work\\u0009")).toBe('make\nIn  "/work\\\\u0009"');
  });

  it("marks a long command shortened beside the choices and keeps it whole above", () => {
    const command = Array.from({ length: 30 }, (_, i) => "step " + (i + 1)).join("\n");
    const body = call({ command })!.body;
    expect(body).toContain(JSON.stringify(command));
    expect(body).toMatch(/\nstep 8\nIn {2}\/work$/);
    expect(drawn({ command }, { deciding: true, width: 60 }).slice(-2)).toEqual([
      "│ step 8 … whole above",
      "│ In  /work",
    ]);
  });

  it("shows an unfamiliar request itself, not a stand-in", () => {
    expect(call({ amount: 2 })?.body).toBe('{\n  "amount": 2\n}\nIn  /work');
    expect(call({ amount: 2 }, "Pay the invoice")?.body).toBe(
      '{\n  "amount": 2\n}\nPay the invoice\nIn  /work',
    );
  });

  it("refuses a request too large to review", () => {
    expect(call({ command: "x".repeat(66_000) })).toBeNull();
    expect(call(Array.from({ length: 3000 }, () => 1))).toBeNull();
  });
});

describe("a pending call's card", () => {
  it("stays short beside another draft and marks what it leaves out", () => {
    const command = "one\ntwo\nthree\nfour";
    expect(drawn({ command }, { deciding: false, width: 20 })).toEqual([
      "",
      "┌ Approval · Bash ──",
      "│ one",
      "│ two",
      "│ three …",
      "│ In  /work",
      "└ Tab",
    ]);
  });

  it("shows everything while it is being decided", () => {
    const lines = drawn({ command: "make", timeout: 5 }, { deciding: true });
    expect(lines).toContain('│   "timeout": 5');
    expect(lines.slice(-2)).toEqual(["│ make", "│ In  /work"]);
  });
});
