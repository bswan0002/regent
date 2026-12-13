import { render, Text, useInput, useWindowSize, usePaste, useStdin } from "ink";
import { createElement as h, useEffect, useState, useReducer } from "react";
import { scenario } from "../scenario.mjs";

function Demo() {
  const { columns, rows } = useWindowSize();
  const { stdin } = useStdin();
  const [, update] = useReducer((n) => n + 1, 0);
  const [app] = useState(() => scenario(update));
  useInput((s, k) => {
    if (k.ctrl && s === "c") return;
    if ((k.ctrl && s === "j") || (k.return && (k.shift || k.meta)) || s === "\n")
      return app.input("newline");
    const key = [
      "upArrow",
      "downArrow",
      "leftArrow",
      "rightArrow",
      "pageUp",
      "pageDown",
      "home",
      "end",
      "backspace",
      "delete",
      "return",
      "escape",
    ].find((key) => k[key]);
    if (key || s)
      app.input(key === "return" ? "enter" : (key?.replace("Arrow", "").toLowerCase() ?? s));
  });
  usePaste((text) => app.input(text));
  useEffect(() => {
    const onData = (data) => {
      for (const [, code, x, y] of String(data).matchAll(/\x1b\[<(\d+);(\d+);(\d+)M/g)) {
        if (code === "0") app.pointer(Number(x) - 1, Number(y) - 1);
        if (code === "64" || code === "65") app.input(code === "64" ? "pageup" : "pagedown");
      }
    };
    process.stdout.write("\x1b[?1000h\x1b[?1006h");
    stdin.on("data", onData);
    return () => {
      app.stop();
      stdin.off("data", onData);
      process.stdout.write("\x1b[?1006l\x1b[?1000l");
    };
  }, [app, stdin]);
  const lines = app.lines(columns, rows);
  return h(
    Text,
    {},
    ...lines.map((s, i) =>
      h(
        Text,
        {
          key: i,
          bold: i === 0 || s.startsWith("▌"),
          color: i === 0 || s.startsWith("▌") ? "cyan" : s.startsWith("  ✓") ? "green" : undefined,
          dimColor: i === rows - 1,
        },
        s + (i === rows - 1 ? "" : "\n"),
      ),
    ),
  );
}

const app = render(h(Demo), {
  alternateScreen: true,
  interactive: true,
  maxFps: 60,
  incrementalRendering: true,
});
await app.waitUntilExit();
