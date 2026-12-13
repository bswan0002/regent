import {
  decodePrintableKey,
  parseKey,
  ProcessTerminal,
  TuiAltScreen,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { scenario } from "../scenario.mjs";

delete process.env.PI_TUI_WRITE_LOG;
const terminal = new ProcessTerminal();
const ui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
const model = scenario(() => ui.requestRender());
const keys = new Set([
  "up",
  "down",
  "left",
  "right",
  "pageUp",
  "pageDown",
  "home",
  "end",
  "backspace",
  "delete",
  "enter",
  "escape",
]);

function stop() {
  model.stop();
  ui.stop({ preserveScreen: true });
}

function style(text, i, lines) {
  let sgr = "";
  if (i === 0 || text.startsWith("▌")) sgr = "1;96";
  else if (i === lines.length - 1 || text.startsWith("  ✓")) sgr = "90";
  else if (text.startsWith("● Live")) sgr = "92";
  else if (text.startsWith("› ") || text.startsWith("You ")) sgr = "94";
  return sgr ? "\x1b[" + sgr + "m" + text + "\x1b[0m" : text;
}

const viewport = {
  capturesViewportInput: true,
  render(width) {
    return model
      .lines(width, terminal.rows)
      .map(style)
      .map((line) => truncateToWidth(line, width));
  },
  invalidate() {},
  handleInput(data) {
    const key = parseKey(data);
    if (key === "ctrl+c") return stop();
    if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      if (model.page === "chat") model.input(data.slice(6, -6).replace(/[^\P{Cc}\r\n]/gu, ""));
      return;
    }
    if (data === "\n" || ["ctrl+j", "shift+enter", "alt+enter"].includes(key))
      return model.input("newline");
    if (keys.has(key)) {
      if (key === "escape" || key === "enter") ui.resetTextSelection();
      model.input(key.toLowerCase());
      return;
    }
    const text = decodePrintableKey(data) ?? data;
    if (text && !/\p{Cc}/u.test(text)) model.input(text);
  },
  handleMouse(event) {
    if (event.type === "wheel") {
      const direction = event.wheelDelta < 0 ? "up" : "down";
      model.input((model.page === "chat" ? "page" : "") + direction);
      return { handled: true };
    }
    if (event.type === "press" && event.button === "left" && model.page !== "chat") {
      model.pointer(event.x, event.y);
      return { handled: true };
    }
  },
};
ui.addChild(viewport);
ui.setFocus(viewport);
for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.once(signal, stop);
ui.start();
