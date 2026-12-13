/** The subscription lives exactly as long as its Chat. Reads and live frames share a
 * bounded view. A slow page for a previous session never splices into a new one. */
import { useCallback, useEffect, useRef, useState } from "react";
import { emptyConversation, previousPage, receive, toLatest } from "../chat/conversation.ts";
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

export const useHistory = (source: ChatSource, thread: FleetThread) => {
  const threadId = thread.id;
  const [view, setView] = useState(emptyConversation);
  const [lost, setLost] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const connection = useRef<ChatConnection | null>(null);
  const fetching = useRef(false);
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
        if (active) paints.offer(event);
      },
      (reason) => {
        paints.cancel();
        if (active) setLost(reason);
      },
    );
    connection.current = link;
    return () => {
      active = false;
      connection.current = null;
      fetching.current = false;
      paints.cancel();
      link.stop();
    };
  }, [source, threadId, retry]);
  // A separate native TUI can save prompts and tools between Daemon events.
  // Only the open visit rereads that tail. Never let a slow read replace a
  // newer snapshot, follow the wrong session or overlap another refresh.
  const tail = view.latest.native;
  const separate = thread.mode === "attached" && view.latest.live?.driven === false;
  const interval = thread.turnState === "working" ? 1200 : 8000;
  useEffect(() => {
    const link = connection.current;
    if (!separate || !tail || !link || lost) return;
    let active = true;
    let pending = false;
    // @effect-diagnostics-next-line globalTimers:off -- Only this React visit follows the separate TUI's file.
    const timer = setInterval(() => {
      if (pending || fetching.current) return;
      pending = true;
      void link
        .page({ session: tail.session })
        .then(
          ([event]) => {
            if (!active || event?.type !== "native") return;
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
          pending = false;
        });
    }, interval);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [separate, tail, lost, interval, retry]);
  // A receipt for an older page may never appear in a fresh tail window.
  const acknowledge = useCallback((ids: readonly string[]) => {
    setView((current) => {
      const recorded = current.recorded;
      if (!recorded) return current;
      const items = recorded.items.map((item) => {
        if (!item.unread || !ids.includes(item.unread)) return item;
        const { unread: _, ...seen } = item;
        return seen;
      });
      return { ...current, recorded: { ...recorded, items } };
    });
  }, []);
  const earlier = previousPage(view);
  const load = () => {
    const link = connection.current;
    if (!link || !earlier || fetching.current || lost) return;
    fetching.current = true;
    setLoading(true);
    setError(null);
    void link
      .page(earlier)
      .then(
        (events) => {
          if (link !== connection.current) return;
          setView((current) =>
            events.reduce((state, event) => receive(state, event, earlier), current),
          );
        },
        () => {
          if (link === connection.current) setError("Earlier history unavailable. PgUp to retry.");
        },
      )
      .finally(() => {
        if (link === connection.current) {
          fetching.current = false;
          setLoading(false);
        }
      });
  };
  return {
    view,
    loading,
    lost,
    error,
    reading,
    acknowledge,
    more: !!earlier,
    load,
    latest: () => setView(toLatest),
    reconnect: () => {
      setLoading(false);
      setError(null);
      setRetry((n) => n + 1);
    },
  };
};

/** Mark only text that stayed on screen for a frame. Rerendering a stream never restarts
 * the wait when the visible ids didn't change. The user's other TUIs get the same receipt. */
export const useReadReceipts = (
  source: ChatSource,
  visible: readonly string[],
  onFailure: (message: string) => void,
  onRead: (ids: readonly string[]) => void,
) => {
  const acknowledged = useRef(new Set<string>());
  const pending = JSON.stringify([
    ...new Set(visible.filter((id) => !acknowledged.current.has(id))),
  ]);
  useEffect(() => {
    const read = source.read;
    if (!read || pending === "[]") return;
    const ids = JSON.parse(pending) as string[];
    // @effect-diagnostics-next-line globalTimers:off -- Debounce terminal paints, cancelled on Escape.
    const timer = setTimeout(() => {
      for (const id of ids) {
        acknowledged.current.add(id);
        if (acknowledged.current.size > 1024)
          acknowledged.current.delete(acknowledged.current.values().next().value!);
      }
      void read(ids).then(
        () => onRead(ids),
        () => {
          for (const id of ids) acknowledged.current.delete(id);
          onFailure("Could not mark the visible Messages read.");
        },
      );
    }, 100);
    return () => clearTimeout(timer);
  }, [source, pending, onFailure, onRead]);
};
