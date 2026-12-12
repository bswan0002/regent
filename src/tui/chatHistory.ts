/** The subscription lives exactly as long as its Chat. Reads and live frames share a
 * bounded view. A slow page for a previous session never splices into a new one. */
import { useCallback, useEffect, useRef, useState } from "react";
import { emptyConversation, previousPage, receive, toLatest } from "../chat/conversation.ts";
import type { ChatConnection, ChatSource } from "./chatSource.ts";

export const useHistory = (source: ChatSource, threadId: string) => {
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
    const link = source.follow(
      threadId,
      (event) => {
        if (!active) return;
        if (event.type === "recorded") setLost(null);
        setView((current) => receive(current, event, undefined, reading.current));
      },
      (reason) => {
        if (active) setLost(reason);
      },
    );
    connection.current = link;
    return () => {
      active = false;
      connection.current = null;
      fetching.current = false;
      link.stop();
    };
  }, [source, threadId, retry]);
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
      .earlier(earlier)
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
