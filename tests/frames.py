"""The frames that tests/shots.py saves, as pictures or against those of another build. For scripts/shots.sh.
    frames.py OUT DIR              a picture of every frame
    frames.py OUT BEFORE AFTER     pictures of only the frames in which a cell differs. A file BEFORE/failed
                                   says that its build did not play all of them
Either way OUT gets a report.txt, and an index.html that holds the pictures too. Exits 1 when the build under
test did not show a scene. That a frame differs is no failure: a person decides whether it should."""
import base64
import html
import json
from pathlib import Path
import sys
from terminal import Style


class Frame:
    """A page as it was: like a Tui, but it only shows. `about` says how to get there."""
    def __init__(self, cells, styles, about):
        self.cells, self.styles, self.about = cells, styles, about
        self.w, self.h = len(cells[0]), len(cells)

    @classmethod
    def load(cls, path):
        saved = json.loads(path.read_text())
        styles = [[Style(*(tuple(v) if isinstance(v, list) else v for v in style)) for style in row] for row in saved["styles"]]
        return cls(saved["cells"], styles, saved["about"])

    def save(self, path):
        path.write_text(json.dumps(dict(about=self.about, cells=self.cells, styles=self.styles)))

    def style(self, x, y):
        return self.styles[y][x]

    @property
    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)

    def __str__(self):
        about = self.about
        keys = "".join(f" {key!r}" for key in about["keys"]) or " none"
        return f"{about['scene']} at {self.w}x{self.h}, `regent {' '.join(['tui', *about['args']])}`, keys{keys}"


def differing(before, after):
    """The cells whose character or style differs, from the top. Both frames have one size."""
    return [(x, y) for y in range(after.h) for x in range(after.w)
            if (before.cells[y][x], before.style(x, y)) != (after.cells[y][x], after.style(x, y))]


def change(before, after):
    """What differs between two frames of one scene, in words. Empty when no cell does."""
    cells = differing(before, after)
    if not cells:
        return ""
    x, y = cells[0]
    parts = [f"{field} {a} -> {b}" for field, a, b in zip(Style._fields, before.style(x, y), after.style(x, y)) if a != b]
    if before.cells[y][x] != after.cells[y][x]:
        parts.insert(0, f"{before.cells[y][x]!r} -> {after.cells[y][x]!r}")
    rows = sorted({y + 1 for _, y in cells})
    where = f"row {rows[0]}" if len(rows) == 1 else f"{len(rows)} rows from {rows[0]} to {rows[-1]}"
    return f"{len(cells)} cells differ in {where}. The first is column {x + 1} of row {y + 1}: {', '.join(parts)}"


def main(out, *folders):
    from picture import draw
    *others, after = [{path.stem: Frame.load(path) for path in sorted(folder.glob("*.json"))} for folder in folders]
    lines, page, failed, differ = [], [], not after, 0

    def show(frame, name, label, only=None):
        picture = out / f"{name}.png"
        draw(frame, picture, only)
        data = base64.b64encode(picture.read_bytes()).decode()
        page.append(f'<p>{label}<br><img alt="{name}" src="data:image/png;base64,{data}"></p>')

    def say(line):
        lines.append(line)
        page.append(f"<p>{html.escape(line)}</p>")

    if others and (folders[0] / "failed").exists():
        say("The other build stopped before the end of the scenes: see the output of the run")
    for name, frame in after.items():
        old = others[0].get(name) if others else None
        what = change(old, frame) if old else "not in the other build" if others else ""
        differ += bool(what)
        if others and not what and not frame.about["missed"] and not (old and old.about["missed"]):
            continue
        page.append(f"<h2>{name}</h2>")
        say(f"{frame}{what and ': '}{what}")
        if frame.about["missed"]:
            failed = True
            say(f"FAILED: {name} never showed /{frame.about['ready']}/")
        if old and old.about["missed"]:
            say(f"The other build never showed /{old.about['ready']}/ in {name}, so its picture may be of another moment.")
        if old and what:
            show(old, f"{name}.before", "before")
            show(frame, f"{name}.after", "after")
            show(frame, f"{name}.changed", "the cells that differ", set(differing(old, frame)))
        else:
            show(frame, name, "")
        (out / f"{name}.txt").write_text(frame.text + "\n")
    for name in sorted(set(others[0]) - set(after)) if others else []:
        failed = True
        say(f"FAILED: only the other build has {name}")
    if others:
        lines.insert(0, f"{differ} of {len(after)} frames differ")
        page.insert(0, f"<h1>{lines[0]}</h1>")
    (out / "report.txt").write_text("\n".join(lines) + "\n")
    (out / "index.html").write_text('<!doctype html><meta charset="utf-8"><title>Frames of Regent</title>'
                                    "<style>body{background:#111;color:#ddd;font:14px sans-serif}img{max-width:100%}</style>\n"
                                    + "\n".join(page) + "\n")
    print("\n".join(lines))
    return int(failed)


if __name__ == "__main__":
    sys.exit(main(*map(Path, sys.argv[1:])))
