// Throwaway study: can the comparison explain the last message without a terminal?
const section = document.querySelector("#communication");
const proof = section.querySelector("figure");
const captions = {
  before: "Original checkout · square corners",
  after: "Snapshot · rounded corners",
  diff: "Orange shows the pixels removed.",
};

const modes = proof.querySelectorAll("button");
for (const mode of modes) {
  mode.addEventListener("click", () => {
    proof.dataset.view = mode.dataset.mode;
    for (const button of modes) button.setAttribute("aria-pressed", button === mode);
    proof.querySelector("figcaption").textContent = captions[mode.dataset.mode];
  });
}

// Contours behind the field journal. Keep the paths still while the proof changes.
function contours(x, y, phase) {
  return Array.from({ length: 56 }, (_, i) => {
    const r = 5 + i * 5;
    const k = Math.min(1, r / 170);
    const a = k * 55 * Math.sin(phase + i / 18);
    const b = k * 64 * Math.cos(phase + i / 20);
    return (
      '<path d="M' +
      x +
      " " +
      (y - r) +
      "c" +
      [r + a, b, r - a, r * 0.4, r, r].join(" ") +
      "s" +
      [-r * 0.6, r + b, -r, r].join(" ") +
      "s" +
      [-r - a, -r * 0.5, -r, -r].join(" ") +
      "S" +
      [x - r - a, y - r - b, x, y - r].join(" ") +
      'Z"/>'
    );
  }).join("");
}
proof.querySelector(".comm-map").innerHTML = contours(32, 102, 0) + contours(581, 394, 2);

// Three small intaglio marks identify the correspondents.
section.querySelectorAll("li").forEach((line, i) => {
  const points = [];
  for (let n = 0; n <= 480; n++) {
    const a = (n * Math.PI) / 240;
    const r = 13 + 4.5 * Math.cos([12, 6, 8][i] * a);
    points.push((20 + r * Math.cos(a)).toFixed(2) + "," + (20 + r * Math.sin(a)).toFixed(2));
  }
  line.insertAdjacentHTML(
    "afterbegin",
    '<svg aria-hidden="true" viewBox="0 0 40 40">' +
      [0, 1, 2]
        .map(
          (n) =>
            '<polygon transform="rotate(' +
            (n * 90) / [12, 6, 8][i] +
            ' 20 20)" points="' +
            points.join(" ") +
            '"/>',
        )
        .join("") +
      '<circle cx="20" cy="20" r="3" fill="currentColor"/></svg>',
  );
});
