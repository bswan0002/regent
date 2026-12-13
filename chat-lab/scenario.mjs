// All renderers get the same bounded viewport, events, wrapping, input and synthetic data.
import width from "string-width";

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const graphemes = (s) => Array.from(segmenter.segment(s), (p) => p.segment);
const wrap = (s, w) => {
  const rows = [""];
  let used = 0;
  for (const ch of graphemes(s)) {
    const size = width(ch);
    if (ch === "\n" || used + size > w) {
      rows.push("");
      used = 0;
      if (ch === "\n") continue;
    }
    rows[rows.length - 1] += ch;
    used += size;
  }
  return rows;
};
const title = ["compiler", "live-preview", "web-search", "parser", "macOS", "tests", "release"];
const names = Array.from({ length: 54 }, (_, i) => title[i % title.length] + "-" + (i + 1));
const stream =
  "The index is ready. **Results** are stable.\n  • 382 paths included\n  • 0 misses\nNext, compare `src/cache.ts` against the baseline. こんにちは! ".split(
    /(?<=\s)/,
  );
const size = Math.min(100000, Math.max(10, Number(process.env.LAB_ROWS) || 10000));

export function scenario(render) {
  const records = Array.from({ length: size }, (_, i) => {
    if (i % 4 === 0) return "You    Check the index after change " + i;
    if (i % 4 === 1) return "  ✓ Read  src/cache.ts  ·  " + i;
    if (i % 4 === 2) return "  ✓ Test  cache lookup  ·  " + i;
    return (
      "Agent  The cache is passing for 東京 and café. Sample #" + i + ".\n  `npm test`  24 passed"
    );
  });
  let page = "fleet",
    from = "fleet",
    at = 0,
    fleet = 0,
    draft = [],
    caret = 0;
  let selected = 0,
    top = 0,
    height = 1,
    back = 0,
    tick = 0,
    timer;
  let viewport = [],
    columnCount = 0,
    bottom = 0;
  function open() {
    from = page;
    page = "chat";
    selected = at;
    back = 0;
    tick = 0;
    timer = setInterval(() => {
      tick++;
      render();
    }, 50);
  }
  function stop() {
    clearInterval(timer);
  }
  function input(key) {
    if (page === "chat") {
      switch (key) {
        case "escape":
          stop();
          page = from;
          break;
        case "pageup":
          back = Math.min(records.length - 1, back + Math.max(1, Math.floor(height / 4)));
          break;
        case "pagedown":
          back = Math.max(0, back - Math.max(1, Math.floor(height / 4)));
          break;
        case "left":
          caret = Math.max(caret - 1, 0);
          break;
        case "right":
          caret = Math.min(caret + 1, draft.length);
          break;
        case "home":
          caret = 0;
          break;
        case "end":
          caret = draft.length;
          break;
        case "backspace":
          if (caret) draft.splice(--caret, 1);
          break;
        case "delete":
          draft.splice(caret, 1);
          break;
        case "enter":
          if (draft.length) records.push("You    " + draft.join(""));
          draft = [];
          caret = back = 0;
          break;
        case "up":
          back = Math.min(records.length - 1, back + 1);
          break;
        case "down":
          back = Math.max(0, back - 1);
          break;
        default: {
          const chars = graphemes(key === "newline" ? "\n" : key.replace(/\r\n?/g, "\n"));
          draft.splice(caret, 0, ...chars);
          caret += chars.length;
        }
      }
    } else if (key === "i" && page === "fleet") {
      fleet = at;
      page = "inbox";
      at = 0;
    } else if (key === "escape" && page === "inbox") {
      page = "fleet";
      at = fleet;
    } else if (key === "up") at = Math.max(0, at - 1);
    else if (key === "down") at = Math.min(names.length - 1, at + 1);
    else if (key === "enter") open();
    render();
  }
  function pointer(x, y) {
    if (page !== "chat" && y > 1 && y - 2 < height && y - 2 + top < names.length) {
      at = y - 2 + top;
      open();
      render();
    }
  }
  function lines(columns, rows) {
    const w = Math.max(2, columns - 1);
    const body = [];
    const fill = (n) => {
      while (body.length < n) body.push("");
    };
    const fit = (line) => (width(line) <= w ? line : wrap(line, w)[0]);
    if (page !== "chat") {
      height = Math.max(1, rows - 3);
      top = Math.max(0, at - height + 1);
      body.push((page === "fleet" ? "Fleet" : "Inbox") + "  ·  orchard  ·  " + columns + "c", "");
      names
        .slice(top, top + height)
        .forEach((name, i) =>
          body.push(
            (i + top === at ? "▌ " : "  ") +
              (page === "fleet"
                ? "● " + name + "   working"
                : "? " + name + "   Publish the index?"),
          ),
        );
      fill(rows - 1);
      body.push("↑↓ move   i Inbox   Enter Chat");
    } else {
      const edit = wrap(
        "› " + draft.slice(0, caret).join("") + "▏" + draft.slice(caret).join(""),
        w,
      ).slice(-4);
      height = Math.max(1, rows - 4 - edit.length);
      body.push("Chat  ·  " + names[selected] + "  ·  " + columns + "c", "");
      const end = records.length - back;
      if (columnCount !== w || bottom !== end || viewport.length < height) {
        viewport = [];
        for (let j = end - 1; j >= 0 && viewport.length < height + 8; j--)
          viewport.unshift(...wrap(records[j], w));
        columnCount = w;
        bottom = end;
      }
      const tail = back
        ? []
        : [
            tick % 40 < 20 ? "  ◐ Test  index lookup" : "  ✓ Test  index lookup  ·  64 ms",
            ...wrap("Agent  " + stream.slice(0, 1 + (tick % stream.length)).join(""), w),
          ];
      body.push(...[...viewport, ...tail].slice(-height));
      fill(height + 2);
      body.push(
        back ? "↑ Reading  " + back + " earlier" : "● Live  ·  " + records.length + " records",
        ...edit,
        "Enter send   PgUp   Esc back",
      );
    }
    return body.slice(0, rows).map(fit);
  }
  return {
    input,
    pointer,
    lines,
    stop,
    get page() {
      return page;
    },
  };
}
