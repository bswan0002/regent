/**
 * The lint rule `regent/sender-through-verbs` (#641) runs without types, so it knows the operations
 * that carry the sender by the names they are exported under. This holds its list to the
 * catalogue: every exported operation whose payload or input has `from` for an agent's
 * credentials, in any module that declares operations.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the source tree to find every module that declares operations.
import { describe, expect, it } from "@effect/vitest";
import type * as SchemaAST from "effect/SchemaAST";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  CREDENTIAL_KEYS,
  SENDER_OPERATIONS,
} from "../oxlint-plugin-regent/rules/sender-through-verbs.ts";
import { AgentCredentials } from "../src/adapters/agentIdentity.ts";

const SRC = NodePath.join(import.meta.dirname, "../src");
const DECLARES = /\b(?:command|query|stream)Operation\(/u;
const modules = NodeFS.globSync("**/*.ts", { cwd: SRC })
  .map((file) => NodePath.join(SRC, file))
  .filter((path) => DECLARES.test(NodeFS.readFileSync(path, "utf8")));

const keysOf = (ast: SchemaAST.AST) =>
  ast._tag === "Objects"
    ? ast.propertySignatures
        .map((property) => String(property.name))
        .sort()
        .join()
    : undefined;

const CREDENTIALS = keysOf(AgentCredentials.ast);

/** Whether a payload or input has `from` shaped as an agent's credentials, in any member. */
const carriesSender = (ast: SchemaAST.AST): boolean => {
  if (ast._tag === "Union") return ast.types.some(carriesSender);
  if (ast._tag !== "Objects") return false;
  const from = ast.propertySignatures.find((property) => property.name === "from");
  return from !== undefined && keysOf(from.type) === CREDENTIALS;
};

interface AnyOperation {
  readonly kind: "command" | "query" | "stream";
  readonly name: string;
  readonly payload?: { readonly ast: SchemaAST.AST };
  readonly input?: { readonly ast: SchemaAST.AST };
}

const isOperation = (value: unknown): value is AnyOperation =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  (value.kind === "command" || value.kind === "query" || value.kind === "stream") &&
  "name" in value &&
  typeof value.name === "string";

describe("the lint rule's operations that carry the sender", () => {
  it("know an agent's credentials by the schema's keys", () => {
    expect([...CREDENTIAL_KEYS].sort().join()).toBe(CREDENTIALS);
  });

  it("are every exported operation with an agent's credentials as `from`, and no other", async () => {
    const found = new Set<string>();
    for (const path of modules) {
      const exports: Record<string, unknown> = await import(/* @vite-ignore */ path);
      for (const [name, value] of Object.entries(exports)) {
        if (!isOperation(value)) continue;
        const schema = value.kind === "command" ? value.payload : value.input;
        if (schema !== undefined && carriesSender(schema.ast)) found.add(name);
      }
    }
    expect(modules.length).toBeGreaterThan(5);
    expect(found).toContain("MessageSend");
    expect([...SENDER_OPERATIONS].sort()).toEqual([...found].sort());
  });
});
