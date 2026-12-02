/**
 * The TUI's Rex Program Status (OSC 7501, spec #156): `blocked` while Attention items are open in
 * its scope, so Rex's tab, Activity sidebar, and notifications say a Headless Thread needs Ben.
 * Attached Harness TUIs report their own status, so this is the only report regent writes.
 */
import { useStdout } from "ink";
import { useEffect, useRef } from "react";

const report = (pairs: string) => `\u001B]7501;${pairs}\u001B\\`;

/** Removes the root record, the only one the TUI reports. */
const PROGRAM_STATUS_CLEAR = report("state=clear");

/** The report while `open` items need Ben. Each report replaces the record, so it repeats `app`. */
const programStatusBlocked = (open: number) => {
  const msg = Buffer.from(`${open} need${open === 1 ? "s" : ""} you`, "utf8").toString("base64");
  return report(`state=blocked:kind=question:app=regent:msg=${msg}`);
};

/**
 * Reports `blocked` while `open` is above zero, and clears it when `open` falls to zero and on
 * unmount, which Ink does on every exit: `exit()`, a signal, or the process exiting. While `open`
 * is undefined, as when the fleet reloads, the last report stands.
 *
 * Writes straight to stdout, beside Ink's frames: the escape takes no cells, and Ink's own `write`
 * is a no-op once unmounting has begun.
 */
export const useProgramStatus = (open: number | undefined) => {
  const { stdout } = useStdout();
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (open === undefined) return;
    const next = open > 0 ? programStatusBlocked(open) : null;
    if (next === reported.current) return;
    stdout.write(next ?? PROGRAM_STATUS_CLEAR);
    reported.current = next;
  }, [stdout, open]);
  useEffect(
    () => () => {
      if (reported.current === null) return;
      reported.current = null;
      // The stream may already be closed when the process is exiting.
      try {
        stdout.write(PROGRAM_STATUS_CLEAR);
      } catch {}
    },
    [stdout],
  );
};
