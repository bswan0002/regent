import { useCallback, useRef, useState } from "react";

/**
 * Ink can deliver several events before React commits a frame. Keep the selection
 * left by the previous event alongside the one the screen is actually showing.
 * Actions that need visible confirmation must check both.
 */
export const useInputState = <T>(initial: T) => {
  const [shown, render] = useState<T>(initial);
  const current = useRef(initial);
  const update = useCallback((value: T) => {
    current.current = value;
    render(value);
  }, []);
  return [shown, update, current] as const;
};
