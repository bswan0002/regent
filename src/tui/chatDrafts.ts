/** A draft is local to this TUI, its Thread and its actual addressee (Message or request id).
 * Keep an outstanding write across Escape. Re-opening must never submit it a second time. */
import { useSyncExternalStore } from "react";
import { emptyDraft, type Draft } from "./chatEditor.ts";
import type { ChatSource, Submission } from "./chatSource.ts";
import { busy, err, type Status } from "./statusLine.ts";

interface Field {
  readonly draft: Draft;
  readonly status?: Status;
  readonly retry?: { readonly input: string; readonly run: ReturnType<ChatSource["prepare"]> };
}
const blank: Field = { draft: emptyDraft };

export const makeDrafts = () => {
  const fields = new Map<string, Field>();
  const listeners = new Set<() => void>();
  const get = (key: string) => fields.get(key) ?? blank;
  const set = (key: string, next: Field) => {
    fields.delete(key);
    fields.set(key, next);
    // Don't retain a transcript of submitted drafts or a growing undo stack per visit.
    if (fields.size > 12) {
      for (const [id, field] of fields) {
        if (id === key || field.status?.kind === "busy") continue;
        fields.delete(id);
        break;
      }
    }
    for (const listener of listeners) listener();
  };
  return {
    get,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit: (key: string, change: (draft: Draft) => Draft) => {
      const current = get(key);
      if (current.status?.kind === "busy") return;
      const draft = change(current.draft);
      if (draft !== current.draft)
        set(key, { draft, ...(current.retry ? { retry: current.retry } : {}) });
    },
    submit: async (
      key: string,
      source: Pick<ChatSource, "prepare">,
      threadId: string,
      input: Submission,
    ) => {
      const current = get(key);
      if (current.status?.kind === "busy") return;
      const value = JSON.stringify(input);
      const retry =
        current.retry?.input === value
          ? current.retry
          : { input: value, run: source.prepare(threadId, input) };
      set(key, { draft: current.draft, status: busy("Sending…") });
      const status = await retry.run().catch(() => ({
        ...err("Delivery uncertain. Retry unchanged to check."),
        uncertain: true,
      }));
      set(
        key,
        status.kind === "ok"
          ? { draft: emptyDraft, status }
          : { draft: current.draft, status, ...(status.uncertain ? { retry } : {}) },
      );
      return status;
    },
  };
};
export type Drafts = ReturnType<typeof makeDrafts>;

export const useField = (book: Drafts, key: string) =>
  useSyncExternalStore(book.subscribe, () => book.get(key));
