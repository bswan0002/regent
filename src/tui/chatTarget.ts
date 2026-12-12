/** A Question or approval keeps its original id, even if the Inbox changes while typing. */
import { useEffect, useState } from "react";
import type { TuiSettings } from "../config/Config.ts";
import type { FleetThread } from "./fleetModel.ts";
import type { InboxRow } from "./inboxRows.ts";
import type { InboxSource } from "./inboxSource.ts";

export interface Visit {
  readonly thread: FleetThread;
  readonly from: "Fleet" | "Inbox";
  readonly origin: InboxRow | null;
  readonly settings: TuiSettings;
  readonly homeDir?: string;
}

const promptsFor = (items: readonly InboxRow[], id: string) =>
  items.filter(
    (item) => item.threadId === id && (item.what === "question" || item.what === "approval"),
  );

interface Detail {
  readonly key: string;
  readonly body: string;
  readonly ready: boolean;
  readonly tool?: string;
}

const unavailable = "This item is no longer open. Tab to switch.";
const literal = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (ch) =>
    ch === "\n" ? ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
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
      const fields =
        typeof a.input === "object" && a.input !== null && !Array.isArray(a.input)
          ? Object.entries(a.input).map(([name, value]) => {
              const text =
                typeof value === "string" && value !== "" ? value : JSON.stringify(value);
              return (
                name + (text.includes("\n") ? "\n  " + text.replaceAll("\n", "\n  ") : "  " + text)
              );
            })
          : [input];
      const body = [a.title, a.reason, cwd ? "In  " + cwd : null, ...fields]
        .filter(Boolean)
        .join("\n");
      return { key, body: literal(body), tool: literal(a.tool), ready: true };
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
      return { key, body: q.task, ready: true };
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
  const [selected, select] = useState<InboxRow | null>(() =>
    visit.origin
      ? visit.origin.what === "question" || visit.origin.what === "approval"
        ? visit.origin
        : null
      : (pending[0] ?? null),
  );
  const [detail, setDetail] = useState<Detail | null>(null);
  const [attempt, refresh] = useState(0);
  const stale = !!selected && !pending.some((item) => item.key === selected.key);
  useEffect(() => {
    if (!selected || stale || !online) return;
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
  }, [inbox, selected, online, stale, attempt, visit.homeDir]);
  const resolved = detail?.key === selected?.key ? detail : null;
  return {
    selected,
    stale,
    pending,
    tool: resolved?.tool,
    body: !selected ? "" : stale ? unavailable : (resolved?.body ?? "Loading…"),
    ready: !selected || (!stale && resolved?.ready === true),
    message: () => select(null),
    refresh: () => refresh((n) => n + 1),
    cycle: () => {
      const index = selected ? pending.findIndex((row) => row.key === selected.key) : -1;
      select(stale ? null : (pending[index + 1] ?? null));
    },
  };
};
