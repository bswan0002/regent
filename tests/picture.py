"""Draws the page of a Tui, or a Frame of one, as a PNG. Needs Pillow, which scripts/shots.sh installs."""
import functools
import os
import pwd
from PIL import Image, ImageDraw, ImageFont

# A dark theme. The client leaves the first 16 colors to the terminal, so these are one choice of many.
PAGE, TEXT = (0x1e, 0x22, 0x29), (0xd7, 0xda, 0xe0)
ANSI = [tuple(bytes.fromhex(c)) for c in (
    "3f4451 e05561 8cc265 d18f52 4aa5f0 c162de 42b3c2 d7dae0 "
    "6b7384 ff616e a5e075 f0a45d 4dc4ff de73ff 4cd1e0 ffffff").split()]
# Regular, bold, italic and both, with the box drawing of the page: macOS, then Linux.
FONTS = [[("Menlo.ttc", face) for face in range(4)],
         [(f"DejaVuSansMono{face}.ttf", 0) for face in ("", "-Bold", "-Oblique", "-BoldOblique")]]
# For the symbols that those lack, as many as there are. Only a Nerd Font has the mark of a pull request.
SYMBOLS = ["Apple Symbols.ttf", "STIXTwoMath.otf", "DejaVuSans.ttf", "SymbolsNerdFontMono-Regular.ttf",
           "JetBrainsMonoNLNerdFontMono-Regular.ttf"]
SIZE = 15


def rgb(color, default):
    if color is None or isinstance(color, tuple):
        return color or default
    if color < 16:
        return ANSI[color]
    if color > 231:
        return (8 + 10 * (color - 232),) * 3
    return tuple(v and 55 + 40 * v for v in ((color - 16) // 36, (color - 16) // 6 % 6, (color - 16) % 6))


def font(name, face=0):
    # Pillow looks under HOME, which is a scratch directory in a test. The user's fonts are not there.
    for place in ["", *(f"{pwd.getpwuid(os.getuid()).pw_dir}/{fonts}/" for fonts in ("Library/Fonts", ".local/share/fonts"))]:
        try:
            return ImageFont.truetype(place + name, SIZE, index=face)
        except OSError:
            continue
    return None


def has(face, text):
    return bytes(face.getmask(text)) != bytes(face.getmask("\uffff"))


faces = next((found for found in ([font(*face) for face in faces] for faces in FONTS) if found[0]), None)
if not faces:
    raise SystemExit("no font to draw with: install DejaVu Sans Mono (fonts-dejavu)")
regular = faces[0]
symbols = [face for face in map(font, SYMBOLS) if face]
WIDTH, HEIGHT = round(regular.getlength("M")), sum(regular.getmetrics())


@functools.cache
def face_for(text, bold, italic):
    first = faces[bold + 2 * italic] or faces[bold] or regular
    return next((face for face in [first, *symbols] if has(face, text)), first)


def draw(tui, path, only=None):
    """With `only`, a set of cells, those have a line around them and the others are faint."""
    image = Image.new("RGB", (tui.w * WIDTH, tui.h * HEIGHT), PAGE)
    pen = ImageDraw.Draw(image)
    cells = [(x, y, tui.cells[y][x], tui.style(x, y)) for y in range(tui.h) for x in range(tui.w)]
    # Every background first, as a glyph can reach into the next cell.
    for x, y, _, style in cells:
        back = rgb(style.fg, TEXT) if style.reverse else rgb(style.bg, PAGE)
        pen.rectangle([x * WIDTH, y * HEIGHT, (x + 1) * WIDTH - 1, (y + 1) * HEIGHT - 1], fill=back)
    for x, y, text, style in cells:
        ink, back = rgb(style.fg, TEXT), rgb(style.bg, PAGE)
        if style.reverse:
            ink, back = back, ink
        if style.dim:
            ink = tuple((a + b) // 2 for a, b in zip(ink, back))
        if text != " ":
            pen.text((x * WIDTH, y * HEIGHT + regular.getmetrics()[0]), text, anchor="ls", fill=ink,
                     font=face_for(text, style.bold, style.italic))
        if style.underline:
            pen.line([x * WIDTH, (y + 1) * HEIGHT - 2, (x + 1) * WIDTH - 1, (y + 1) * HEIGHT - 2], fill=ink)
    if only is not None:
        plain, image = image, Image.blend(image, Image.new("RGB", image.size, PAGE), .7)
        pen = ImageDraw.Draw(image)
        for x, y in only:
            left, top, right, bottom = x * WIDTH, y * HEIGHT, (x + 1) * WIDTH - 1, (y + 1) * HEIGHT - 1
            image.paste(plain.crop((left, top, right + 1, bottom + 1)), (left, top))
            for beside, side in (((x - 1, y), (left, top, left, bottom)), ((x + 1, y), (right, top, right, bottom)),
                                 ((x, y - 1), (left, top, right, top)), ((x, y + 1), (left, bottom, right, bottom))):
                if beside not in only:
                    pen.line(side, fill=ANSI[9])
    image.save(path)
