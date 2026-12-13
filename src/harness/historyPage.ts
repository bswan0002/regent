/**
 * As t3code's threadHistoryPaging.ts (73c1866), cap rows and encoded bytes, and page
 * backwards by a stable position. A native record stays whole across pages. Only a
 * single record larger than the page itself loses content, with an explicit warning.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Opaque cursor fingerprints and terminal escape removal.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import type { NativeHistoryItem, NativeHistoryPage } from "./history.ts";

const ITEMS = 64;
const PAGE_BYTES = 192 * 1024;
const TEXT_BYTES = 48 * 1024;
export const SCAN_BYTES = 2 * 1024 * 1024;
export const SCAN_ROWS = 512;

export type Row = Record<string, unknown>;
export const record = (value: unknown): Row | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : undefined;

export const parse = (value: unknown): Row | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    return record(JSON.parse(value));
  } catch {
    return undefined;
  }
};

export const idOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : undefined;

export const compacted = { kind: "notice", text: "Context compacted" } as const;

/** Some providers return composite ids (pi's OpenAI calls use a pipe). Pair
 * them with the Driver without relaxing path validation or retaining arbitrary input. */
export const correlationId = (value: unknown): string | undefined =>
  typeof value === "string" && value ? (idOf(value) ?? "~" + fingerprint(value)) : undefined;

export const tool = (name: unknown, id: unknown) => {
  const toolId = correlationId(id);
  return {
    kind: "tool" as const,
    text: idOf(name) ?? "tool",
    ...(toolId === undefined ? {} : { toolId }),
  };
};

/** Regent projects its own deliveries from Messages, without their model-facing envelopes. */
export const promptText = (input: string): string => {
  let text = input;
  for (const tag of ["regent-role", "regent-context"]) {
    if (!text.startsWith(`<${tag}`)) continue;
    const close = `</${tag}>`;
    const end = text.indexOf(close);
    if (end < 0) return "";
    text = text.slice(end + close.length).trimStart();
  }
  if (text.includes("</regent-")) return "";
  if (
    /^\s*(?:<regent-|<channel\s|\[regent[:\]]|\d+ Messages arrived while you were working\.)/u.test(
      text,
    )
  )
    return "";
  if (text.includes("\n\n[regent: ")) return "";
  return text;
};

export const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) => {
      const block = record(part);
      return (block?.type === "text" || block?.type === "Text") && typeof block.text === "string"
        ? [block.text]
        : [];
    })
    .join("");
};

/** Only assistant text and tool names. Tool arguments, results, thinking and native
 * replay fields stay in the harness, even for a completed call. */
export const assistantItems = (
  base: Pick<NativeHistoryItem, "id" | "at" | "turnId">,
  content: unknown,
  toolType: string,
): ReadonlyArray<NativeHistoryItem> => {
  if (typeof content === "string") return [{ ...base, kind: "assistant", text: content }];
  const rows: Array<NativeHistoryItem> = [];
  if (!Array.isArray(content)) return rows;
  // Keep the newest blocks, including a final after a large group of tools.
  // One extra lets the page budget report that it dropped part of the record.
  for (let index = content.length - 1; index >= 0; index--) {
    const block = record(content[index]);
    if (!block) continue;
    const id = `${base.id}:${index}`;
    if (block.type === "text" && typeof block.text === "string") {
      rows.push({ ...base, id, kind: "assistant", text: block.text });
    } else if (block.type === toolType) {
      rows.push({ ...base, id, ...tool(block.name, block.id) });
    }
    if (rows.length > ITEMS) break;
  }
  return rows.reverse();
};

export const fingerprint = (source: string): string =>
  NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 24);

export const cleanText = (text: string) =>
  !/[^\P{Cc}\n\t]|\p{Bidi_Control}/u.test(text)
    ? text
    : NodeUtil.stripVTControlCharacters(text)
        .replace(/\r\n?/g, "\n")
        .replace(/[\p{Cc}\p{Bidi_Control}]/gu, (value) =>
          value === "\n" || value === "\t" ? value : "",
        );

/** A cursor names neither a file nor a session. The digest binds it to the source
 * chosen by the Daemon. An append leaves both the position and the identity intact. */
export const historyPage = (source: string, before?: string) => {
  const cursor = (position: number, parent = "") => {
    const location = `${position}.${parent}`;
    return `${location}.${fingerprint(`${source}:${location}`)}`;
  };
  if (before !== undefined && before.length > 80) throw new Error("Invalid cursor");
  const [offset, parent] = before?.split(".") ?? [];
  const position = offset === undefined ? undefined : Number(offset);
  if (
    before !== undefined &&
    (position === undefined ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      !/^(?:[0-9a-f]{24})?$/.test(parent ?? "") ||
      cursor(position, parent) !== before)
  )
    throw new Error("Stale native history cursor");

  const items: Array<NativeHistoryItem> = [];
  let bytes = 0;
  let warning: string | undefined;
  const warn = (problem = "Some history entries are unavailable") => {
    warning ??= problem;
  };

  const take = (rows: ReadonlyArray<NativeHistoryItem>): boolean => {
    const count = items.length;
    const size = bytes;
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!;
      if (!Number.isSafeInteger(row.at) || row.at < 0) {
        warn();
        continue;
      }
      let text = cleanText(row.text);
      if (text.trim() === "") continue;
      const clipped = Buffer.byteLength(text) > TEXT_BYTES;
      if (clipped) {
        text = `${Buffer.from(text)
          .subarray(0, TEXT_BYTES)
          .toString()
          .replace(/\uFFFD$/u, "")}…`;
        warn("Long messages shortened");
      }
      const item = { ...row, text, ...(clipped ? { clipped: true } : {}) };
      const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (items.length >= ITEMS || bytes + cost > PAGE_BYTES) {
        if (count === 0) {
          warn();
          break;
        }
        items.length = count;
        bytes = size;
        return false;
      }
      items.push(item);
      bytes += cost;
    }
    return true;
  };

  const done = (next?: number, target?: string): NativeHistoryPage => ({
    items: items.reverse(),
    source: fingerprint(source),
    ...(next === undefined ? {} : { before: cursor(next, target) }),
    ...(warning === undefined ? {} : { warning }),
  });
  return { position, parent, take, warn, done };
};
