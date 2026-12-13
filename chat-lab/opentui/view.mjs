import {
  RGBA,
  StyledText,
  TextRenderable,
  bold,
  decodePasteBytes,
  fg,
  stripAnsiSequences,
} from "@opentui/core";
import { scenario } from "../scenario.mjs";

const accent = fg(RGBA.fromIndex(12));
const question = fg(RGBA.fromIndex(14));
const muted = fg(RGBA.fromIndex(8));
const live = fg(RGBA.fromIndex(10));
const normal = fg(RGBA.defaultForeground());
const commands = new Set([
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
  "escape",
]);

function tone(text, i, rows) {
  const line = text + (i + 1 === rows.length ? "" : "\n");
  if (!i || text.startsWith("▌")) return bold(accent(line));
  if (text.startsWith("● Live")) return live(line);
  if (/^(You |› |↑ Reading|  ◐)/.test(text)) return question(line);
  if (i === rows.length - 1 || text.startsWith("  ✓")) return muted(line);
  return normal(line);
}

export function mount(renderer) {
  const app = scenario(draw);
  const panel = new TextRenderable(renderer, {
    width: "100%",
    height: "100%",
    wrapMode: "none",
    onMouseDown({ x, y, button }) {
      if (button === 0 && app.page !== "chat") app.pointer(x, y);
    },
    onMouseScroll({ scroll }) {
      if (scroll?.direction === "up" || scroll?.direction === "down") {
        app.input((app.page === "chat" ? "page" : "") + scroll.direction);
      }
    },
  });

  function draw() {
    panel.selectable = app.page === "chat";
    panel.content = new StyledText(app.lines(renderer.width, renderer.height).map(tone));
  }

  renderer.root.add(panel);
  renderer.on("resize", draw);
  renderer.on("destroy", app.stop);
  renderer.keyInput.on("paste", ({ bytes }) => {
    if (app.page === "chat") app.input(stripAnsiSequences(decodePasteBytes(bytes)));
  });
  renderer.keyInput.on("keypress", ({ name, sequence, ctrl, shift, meta, super: cmd }) => {
    if (ctrl && name === "c") return renderer.destroy();
    if (name === "linefeed" || (ctrl && name === "j")) return app.input("newline");
    if (name === "return" || name === "kpenter")
      return app.input(shift || meta ? "newline" : "enter");
    if (commands.has(name)) return app.input(name);
    if (!cmd && !ctrl && !meta && sequence && !/\p{Cc}/u.test(sequence)) app.input(sequence);
  });
  draw();
  return app;
}
