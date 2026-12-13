/** A Question or approval keeps its original id, even if the Inbox changes while typing. */
import { useEffect, useState } from "react";
import type { TuiSettings } from "../config/Config.ts";
import type { FleetThread } from "./fleetModel.ts";
import type { InboxRow } from "./inboxRows.ts";
import { useInputState } from "./inputState.ts";
import type { InboxSource } from "./inboxSource.ts";

export interface Visit {
  readonly thread: FleetThread;
  readonly from: "Fleet" | "Inbox";
  readonly origin: InboxRow | null;
  readonly initial: InboxRow | null;
  readonly settings: TuiSettings;
  readonly homeDir?: string;
}

const promptsFor = (items: readonly InboxRow[], id: string) =>
  items.filter(
    (item) => item.threadId === id && (item.what === "question" || item.what === "approval"),
  );

export const firstTarget = (items: readonly InboxRow[], id: string, origin: InboxRow | null) =>
  origin
    ? origin.what === "question" || origin.what === "approval"
      ? origin
      : null
    : (promptsFor(items, id)[0] ?? null);

export const chatField = (id: string, target: InboxRow | null) =>
  JSON.stringify([id, target?.key ?? null]);

// The fallback must never accept a hidden approval.
export const chatFits = (columns: number, rows: number, target: InboxRow | null) =>
  rows >= 7 && columns >= (target?.what === "approval" ? 28 : 16);

interface Detail {
  readonly key: string;
  readonly body: string;
  readonly ready: boolean;
  readonly tool?: string;
}

const unavailable = "Item no longer open.";
const literal = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (ch) =>
    ch === "\n" ? ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
const prompt = (key: string, body: string, tool?: string): Detail => {
  if (body.length > 65_536 || body.split("\n", 2049).length > 2048 || (tool && tool.length > 512))
    return {
      key,
      ready: false,
      body: "Too large to review here. Open the full request in the Inbox.",
    };
  return { key, body, ...(tool ? { tool } : {}), ready: true };
};
const describe = async (inbox: InboxSource, row: InboxRow, homeDir?: string): Promise<Detail> => {
  const { key, threadId, approvalId, questionId } = row;
  if (approvalId !== null) {
    const a = await inbox.approval(approvalId);
    if (a.id === approvalId && a.threadId === threadId && a.status === "pending") {
      // Show the full request for a permission decision. Never substitute a tool summary.
      const input = JSON.stringify(a.input, null, 2);
      if (input.length > 65536)
        return {
          key,
          ready: false,
          body: "Call too large to review here. Open the approval in the Inbox.",
        };
      const path = row.thread?.cwd;
      const cwd =
        path && homeDir && (path === homeDir || path.startsWith(homeDir + "/"))
          ? "~" + path.slice(homeDir.length)
          : path;
      // JSON keeps quoted values, key boundaries and embedded control characters
      // unambiguous, even for an unfamiliar tool with nested arguments.
      const body = [a.title, a.reason, cwd ? "In  " + cwd : null, input].filter(Boolean).join("\n");
      return prompt(key, literal(body), literal(a.tool));
    }
  } else if (questionId !== null) {
    const q = await inbox.question(questionId);
    if (
      q &&
      q.id === questionId &&
      q.kind === "question" &&
      q.requesterId === threadId &&
      q.state === "open"
    ) {
      return prompt(key, q.task.length > 65536 ? q.task : literal(q.task));
    }
  }
  return { key, body: unavailable, ready: false };
};

export const useTarget = (
  visit: Visit,
  items: readonly InboxRow[],
  inbox: InboxSource,
  online: boolean,
) => {
  const pending = promptsFor(items, visit.thread.id);
  const [selected, select, latest] = useInputState(visit.initial);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [attempt, refresh] = useState(0);
  const stale = !!selected && !pending.some((item) => item.key === selected.key);
  // A Question's task is fixed by its id. Switching to a Message and back
  // must not turn a reviewed Question into a loading placeholder while the
  // user is answering. The live Inbox and the answer command check closure.
  const knownQuestion =
    selected?.what === "question" && detail?.key === selected.key && detail.ready;
  useEffect(() => {
    if (!online || stale) return setDetail(null);
    if (!selected || knownQuestion) return;
    let active = true;
    setDetail(null);
    void describe(inbox, selected, visit.homeDir).then(
      (value) => {
        if (active) setDetail(value);
      },
      () => {
        if (active)
          setDetail({
            key: selected.key,
            body: "Details unavailable. Ctrl R to retry.",
            ready: false,
          });
      },
    );
    return () => {
      active = false;
    };
  }, [inbox, selected, online, stale, knownQuestion, attempt, visit.homeDir]);
  const resolved = detail?.key === selected?.key ? detail : null;
  return {
    selected,
    current: () => latest.current,
    stale,
    pending,
    tool: resolved?.tool,
    body: !selected ? "" : stale ? unavailable : (resolved?.body ?? "Loading…"),
    ready: !selected || (!stale && resolved?.ready === true),
    message: () => select(null),
    refresh: () => {
      setDetail(null);
      refresh((n) => n + 1);
    },
    cycle: () => {
      const from = latest.current;
      const index = from ? pending.findIndex((row) => row.key === from.key) : -1;
      select(from && index < 0 ? null : (pending[index + 1] ?? null));
    },
  };
};
