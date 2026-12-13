import { type AppOptions, type Key, text } from "tui";
import { scenario } from "../scenario.mjs";

export function renderer(model: ReturnType<typeof scenario>): AppOptions {
  return {
    mouse: { motion: false },
    view(frame) {
      const { columns, rows } = frame.rect;
      const lines = model.lines(columns, rows);
      for (let row = 0; row < lines.length; row++) {
        const line = lines[row];
        if (!line) continue;
        const first = line.trimStart();
        const style =
          row === 0
            ? frame.theme.heading
            : row === rows - 1
              ? frame.theme.muted
              : first.startsWith("▌") || first.startsWith("You    ")
                ? frame.theme.primary
                : first.startsWith("✓ ") || first.startsWith("● Live")
                  ? frame.theme.muted
                  : first.startsWith("◐ ") || first.startsWith("↑ Reading")
                    ? frame.theme.warning
                    : 0;
        text(frame, 0, row, line, style);
      }
    },
    keys(key: Key) {
      if (key.mouse) {
        const { action, x, y, button } = key.mouse;
        if (action === "press" && button === "left") model.pointer(x, y);
        else if (action === "scroll-up" || action === "scroll-down") {
          const direction = action === "scroll-up" ? "up" : "down";
          model.input(model.page === "chat" ? "page" + direction : direction);
        } else return false;
      } else if (key.name === "paste") {
        if (model.page === "chat") model.input(key.text);
      } else if (key.name === "char") {
        if (key.ctrl && key.text === "j") model.input("newline");
        else if (key.ctrl || key.alt) return false;
        else model.input(key.text);
      } else if (key.name === "enter" && (key.shift || key.alt)) {
        model.input("newline");
      } else if (
        [
          "up",
          "down",
          "left",
          "right",
          "pageup",
          "pagedown",
          "home",
          "end",
          "backspace",
          "delete",
          "enter",
          "newline",
          "escape",
        ].includes(key.name)
      ) {
        model.input(key.name);
      } else return false;
      return true;
    },
  };
}
