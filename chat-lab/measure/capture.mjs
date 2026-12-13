// Render observed xterm cells, including SGR attributes. This is not a GUI screenshot.
import { Resvg } from "@resvg/resvg-js";
import * as NodeFS from "node:fs";
import { term, feed } from "./replay.mjs";

const fg = "#D6DDE7",
  bg = "#101419";
const palette = [
  "#17191d",
  "#df7678",
  "#90b276",
  "#dbc184",
  "#7e9aee",
  "#c68dcf",
  "#7dc4ca",
  "#c5cdd8",
  "#8d99aa",
  "#ff9597",
  "#98cf94",
  "#fbd38d",
  "#8fb4ff",
  "#dea8ef",
  "#8bd7df",
  "#f0f2fa",
];
function color(cell, kind, fallback) {
  const v = cell["get" + kind + "Color"]();
  if (cell["is" + kind + "RGB"]()) return "#" + v.toString(16).padStart(6, "0");
  if (!cell["is" + kind + "Palette"]()) return fallback;
  if (v < 16) return palette[v];
  const cube = (n) => (n === 0 ? 0 : 55 + 40 * n);
  if (v < 232)
    return (
      "rgb(" +
      [Math.floor((v - 16) / 36), Math.floor((v - 16) / 6) % 6, (v - 16) % 6].map(cube).join(",") +
      ")"
    );
  return "rgb(" + [1, 1, 1].map(() => 8 + 10 * (v - 232)).join(",") + ")";
}
const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function capture(t, file) {
  const cw = 10,
    ch = 21,
    pad = 14;
  const w = t.cols * cw + pad * 2,
    h = t.rows * ch + pad * 2;
  const shapes = ['<rect width="100%" height="100%" fill="' + bg + '"/>'];
  for (let y = 0; y < t.rows; y++) {
    const row = t.buffer.active.getLine(y);
    for (let x = 0; x < t.cols; x++) {
      const c = row?.getCell(x);
      if (!c || c.getWidth() === 0) continue;
      let fill = color(c, "Fg", fg),
        background = color(c, "Bg", bg);
      if (c.isInverse()) [fill, background] = [background, fill];
      const xx = pad + x * cw,
        yy = pad + y * ch;
      if (background !== bg)
        shapes.push(
          '<rect x="' +
            xx +
            '" y="' +
            yy +
            '" width="' +
            cw * c.getWidth() +
            '" height="' +
            ch +
            '" fill="' +
            background +
            '"/>',
        );
      if (c.isUnderline())
        shapes.push(
          '<path d="M' + xx + " " + (yy + ch - 2) + "h" + cw + '" stroke="' + fill + '"/>',
        );
      const chars = c.getChars();
      if (!chars.trim() || c.isInvisible()) continue;
      shapes.push(
        '<text x="' +
          xx +
          '" y="' +
          (yy + 16) +
          '" fill="' +
          fill +
          '" font-weight="' +
          (c.isBold() ? "bold" : "normal") +
          '" font-style="' +
          (c.isItalic() ? "italic" : "normal") +
          '" opacity="' +
          (c.isDim() ? 0.7 : 1) +
          '">' +
          escape(chars) +
          "</text>",
      );
    }
  }
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    w +
    '" height="' +
    h +
    '" font-family="Menlo, monospace" font-size="16">' +
    shapes.join("") +
    "</svg>";
  NodeFS.writeFileSync(
    file,
    new Resvg(svg, { fitTo: { mode: "zoom", value: 1.5 } }).render().asPng(),
  );
}
if (process.argv[1]?.endsWith("/capture.mjs")) {
  const [src, name, when, dest] = process.argv.slice(2);
  const { events } = NodeFS.readFileSync(src, "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s))
    .find((r) => r.name === name);
  const t = term(48, 22);
  let event = "";
  for (const msg of events) {
    if (msg.event && event === when) {
      capture(t, dest);
      break;
    }
    if (msg.event) event = msg.event;
    feed(t, msg);
  }
  t.dispose();
}
