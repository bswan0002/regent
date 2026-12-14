/** The subscription lives exactly as long as its Chat. Reads and live frames share a
 * bounded view. A slow page for a previous session never splices into a new one. */
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { emptyConversation, previousPage, receive, toLatest } from "../chat/conversation.ts";
import { applyReceipts, promptIds, receiptKeys } from "../chat/receipts.ts";
import type { ChatEvent, LiveEvent } from "../chat/operations.ts";
import type { FleetThread } from "./fleetModel.ts";
import type { ChatConnection, ChatSource } from "./chatSource.ts";

const schedulePaint = (paint: () => void) => {
  // @effect-diagnostics-next-line globalTimers:off -- Local terminal frames, cancelled on leaving Chat.
  const timer = setTimeout(paint, 40);
  return () => clearTimeout(timer);
};

/** As in t3code's ThreadLiveEventCoalescer, an update replaces the whole
 * unfinished message. Show its beginning immediately. While tokens arrive
 * faster than we paint, keep at most one later snapshot. Never hold a
 * withdrawal or the end of the turn behind an earlier draft. */
export const coalesceStreamingText = (
  present: (event: ChatEvent) => void,
  schedule = schedulePaint,
) => {
  let waiting: { session: string; id: string; stop: () => void } | undefined;
  let pending: LiveEvent | undefined;
  const cancel = () => {
    waiting?.stop();
    pending = undefined;
    waiting = undefined;
  };
  const offer = (event: ChatEvent): void => {
    const last = event.type === "live" ? event.items.at(-1) : undefined;
    if (
      event.type === "live" &&
      last?.status === "streaming" &&
      !event.items.some((item) => item.kind === "notice")
    ) {
      if (waiting?.session === event.session && waiting.id === last.id) {
        pending = event;
        return;
      }
      cancel();
      const stop = schedule(() => {
        const next = pending;
        pending = undefined;
        waiting = undefined;
        if (next) offer(next);
      });
      waiting = { session: event.session, id: last.id, stop };
    } else {
      if (pending && event.type !== "live") present(pending);
      cancel();
    }
    present(event);
  };
  return { offer, cancel };
};

// One set of outstanding reads per connection. Drop it on disconnect even
// when the next socket will follow the same session and cursors.
const requests = () => ({
  waitingForTail: true,
  paging: false,
  refreshing: false,
  checking: false,
  again: false,
});

export const useHistory = (source: ChatSource, thread: FleetThread) => {
  const threadId = thread.id;
  const [view, setView] = useState(emptyConversation);
  const [lost, setLost] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const connection = useRef<ChatConnection | null>(null);
  const pending = useRef(requests());
  const reading = useRef(false);
  useEffect(() => {
    let active = true;
    const paints = coalesceStreamingText((event) => {
      if (event.type === "recorded") setLost(null);
      setView((current) => receive(current, event, undefined, reading.current));
    });
    const link = source.follow(
      threadId,
      (event) => {
        if (!active) return;
        if (event.type !== "live") pending.current.waitingForTail = event.type === "recorded";
        paints.offer(event);
      },
      (reason) => {
        paints.cancel();
        if (!active) return;
        pending.current = requests();
        setLoading(false);
        setLost(reason);
      },
    );
    connection.current = link;
    return () => {
      active = false;
      connection.current = null;
      pending.current = requests();
      paints.cancel();
      link.stop();
    };
  }, [source, threadId, retry]);
  // Even a shared TUI can change the transcript without a Driver event,
  // such as an OpenCode undo. Only the open visit refreshes that tail.
  const tail = view.latest.native;
  const attached = thread.mode === "attached";
  const interval = thread.turnState === "working" ? 1200 : 8000;
  useEffect(() => {
    const link = connection.current;
    if (!attached || !tail || !link || lost) return;
    let active = true;
    // @effect-diagnostics-next-line globalTimers:off -- Only this React visit follows the attached TUI's file.
    const timer = setInterval(() => {
      const reads = pending.current;
      if (reads.waitingForTail || reads.paging || reads.refreshing) return;
      reads.refreshing = true;
      void link
        .page({ session: tail.session })
        .then(
          ([event]) => {
            if (
              !active ||
              reads !== pending.current ||
              reads.waitingForTail ||
              event?.type !== "native"
            )
              return;
            setView((current) =>
              current.latest.native === tail
                ? receive(current, event, undefined, reading.current)
                : current,
            );
          },
          () => {
            // The main subscription owns reconnection and reports session changes.
          },
        )
        .finally(() => {
          reads.refreshing = false;
        });
    }, interval);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [attached, tail, lost, interval, retry]);
  // A committed snapshot or a page change can invalidate receipts. So can a prompt that comes
  // after its Message's last snapshot.
  // Coalesce a burst into at most one further check on this connection.
  const refreshReceipts = useEffectEvent(() => {
    const reads = pending.current;
    const link = connection.current;
    if (!link || lost) return;
    if (reads.checking) {
      reads.again = true;
      return;
    }
    const recorded = view.latest.recorded;
    const keys = receiptKeys(view);
    if (!keys.length) {
      setStale(false);
      return;
    }
    reads.checking = true;
    void link
      .receipts(keys)
      .then(
        (changes) => {
          if (pending.current !== reads) return;
          setStale(false);
          setView((current) =>
            current.latest.recorded === recorded ? applyReceipts(current, changes) : current,
          );
        },
        () => {
          if (pending.current === reads) setStale(true);
        },
      )
      .finally(() => {
        reads.checking = false;
        if (reads.again && pending.current === reads) {
          reads.again = false;
          refreshReceipts();
        }
      });
  });
  // Compared as one string, so neither a reread of the same prompts nor a receipt asks again.
  const { native } = view;
  const prompts = useMemo(() => promptIds(native).join("\n"), [native]);
  useEffect(() => {
    refreshReceipts();
  }, [view.latest.recorded, view.recorded?.before, view.until, prompts, lost]);
  const acknowledge = useCallback((ids: readonly string[]) => {
    setView((current) => applyReceipts(current, [], ids));
  }, []);
  const earlier = previousPage(view);
  const load = () => {
    const link = connection.current;
    const reads = pending.current;
    if (!link || !earlier || reads.paging || lost) return;
    reads.paging = true;
    setLoading(true);
    setError(null);
    void link
      .page(earlier)
      .then(
        (events) => {
          if (reads !== pending.current) return;
          setView((current) =>
            events.reduce((state, event) => receive(state, event, earlier), current),
          );
        },
        () => {
          if (reads === pending.current) setError("Earlier history unavailable. PgUp to retry.");
        },
      )
      .finally(() => {
        if (reads === pending.current) {
          reads.paging = false;
          setLoading(false);
        }
      });
  };
  return {
    view,
    loading,
    lost,
    error: error ?? (stale ? "Earlier receipts unavailable · Ctrl R retry" : null),
    reading,
    acknowledge,
    more: !!earlier,
    load,
    latest: () => setView(toLatest),
    reconnect: () => {
      pending.current = requests();
      connection.current = null;
      setLoading(false);
      setError(null);
      setRetry((n) => n + 1);
    },
  };
};

/** Report only what stayed on screen for `delayMs`. Rerendering a stream never restarts
 * the wait when the visible ids didn't change. The user's other TUIs get the same receipt.
 * A failed report goes again, ever less often, while its ids stay visible. */
export const useReceipts = (
  report: ((ids: readonly string[]) => Promise<void>) | undefined,
  visible: readonly string[],
  delayMs: number,
  onReported?: (ids: readonly string[]) => void,
  onFailure?: () => void,
) => {
  const acknowledged = useRef(new Set<string>());
  const [failed, setFailed] = useState({ pending: "", times: 0 });
  const pending = JSON.stringify([
    ...new Set(visible.filter((id) => !acknowledged.current.has(id))),
  ]);
  // Only the same ids wait longer: what comes into view next is reported as usual.
  const failures = failed.pending === pending ? failed.times : 0;
  useEffect(() => {
    if (!report || pending === "[]") return;
    const ids = JSON.parse(pending) as string[];
    // @effect-diagnostics-next-line globalTimers:off -- Debounce terminal paints, cancelled on Escape.
    const timer = setTimeout(
      () => {
        for (const id of ids) {
          acknowledged.current.add(id);
          if (acknowledged.current.size > 1024)
            acknowledged.current.delete(acknowledged.current.values().next().value!);
        }
        void report(ids).then(
          () => onReported?.(ids),
          () => {
            for (const id of ids) acknowledged.current.delete(id);
            setFailed((last) => ({
              pending,
              times: last.pending === pending ? last.times + 1 : 1,
            }));
            onFailure?.();
          },
        );
      },
      Math.max(delayMs, failures && Math.min(30_000, 500 * 2 ** failures)),
    );
    return () => clearTimeout(timer);
  }, [report, pending, delayMs, failures, onReported, onFailure]);
};
