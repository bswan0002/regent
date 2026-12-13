import { useApp } from "ink";
import { useEffect, useRef } from "react";
import { useInputState } from "./inputState.ts";

type Decision = "once" | "session" | "deny";

/** Decisions belong to the actual permission request and to one visible
 * confirmation. Cancel, switch or shrink out of view and it must be armed anew.
 * A second key in the same terminal read has not seen the confirmation yet. */
export const useDecision = (approvalId: string | null) => {
  const { waitUntilRenderFlush } = useApp();
  const [shown, set, latest] = useInputState<{ id: string; choice: Decision } | null>(null);
  const armed = useRef<typeof shown>(null);
  const decision = shown?.id === approvalId ? shown.choice : null;
  useEffect(() => {
    if (!shown) return;
    if (!decision) return set(null);
    let cancelled = false;
    void waitUntilRenderFlush().then(
      () => {
        if (!cancelled) armed.current = shown;
      },
      () => {
        if (!cancelled) set(null);
      },
    );
    return () => {
      cancelled = true;
      armed.current = null;
    };
  }, [shown, decision, set, waitUntilRenderFlush]);
  return {
    decision,
    decide: (choice: Decision | null) =>
      set(approvalId && choice ? { id: approvalId, choice } : null),
    current: () => latest.current === shown,
    /** A choice not yet sent, shown or not. */
    chosen: () => latest.current !== null && latest.current.id === approvalId,
    denying: () => latest.current?.choice === "deny",
    confirmed: () => decision && shown === armed.current && shown === latest.current,
  };
};
