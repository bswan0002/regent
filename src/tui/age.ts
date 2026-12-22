/** Like OpenCode's dialog-open timeAgo, the label is the unit of change. Only
 * visible labels subscribe, and Ink can update the text without rebuilding the tree. */
import { createContext, useContext, useSyncExternalStore } from "react";
import { ageOf } from "../fleet/age.ts";
import type { Seg } from "./line.ts";

export const ageClock = (now: () => number, refreshMs: number) => {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let time = now();
  const tick = () => {
    time = now();
    for (const notify of listeners) notify();
  };
  return {
    read: () => (listeners.size === 0 ? now() : time),
    subscribe: (notify: () => void) => {
      if (listeners.size === 0) {
        time = now();
        // @effect-diagnostics-next-line globalTimers:off -- One Ink clock, stopped with the last label.
        if (refreshMs > 0) timer = setInterval(tick, refreshMs);
      }
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) clearInterval(timer);
      };
    },
  };
};

export const AgeContext = createContext<ReturnType<typeof ageClock> | null>(null);

export const ageSegment = (iso: string, now: number, width = 0): Seg => {
  const age = (time: number) => ageOf(iso, time).padStart(width);
  return { role: "muted", text: age(now), age };
};

const inert = () => () => {};
export const Age = ({ age, text }: { age: (at: number) => string; text: string }) => {
  const clock = useContext(AgeContext);
  const snapshot = () => (clock ? age(clock.read()) : text);
  return useSyncExternalStore(clock?.subscribe ?? inert, snapshot, snapshot);
};
