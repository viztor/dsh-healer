#!/usr/bin/env python3
"""Generate Heal's feature previews: docs/preview.svg and docs/preview.zh.svg.

The illustration shows the plugin's default flow, which is two requests:

    attempt 1  sent unchanged ──────────────► provider ──► 400 rejected
                                                              │
                                    heal the session's model-visible messages
                                    in memory; the durable log is not rewritten
                                                              │
    attempt 2  retried with the repaired turn ──────────────► 200 OK

The previews are generated, not hand-drawn. Every label is outlined from a real
font into path geometry with fontTools, so the committed files carry no font, no
``<text>`` element, no stylesheet, no file reference and no remote URL. To change
the artwork, change a label or a coordinate here and regenerate.

Usage:
    python3 scripts/build-preview.py                      # write the shipped pair
    python3 scripts/build-preview.py --lang en --out .preview-review/preview-en.svg
    python3 scripts/build-preview.py --font-dir ~/fonts   # fonts from elsewhere

Requirements:
    python3 -m pip install fonttools
    A Latin font (Arial by default) and a Chinese font with a CJK cmap
    (Hiragino Sans GB by default). Both are macOS system fonts.

Review renders are written to the gitignored .preview-review/ directory, at the
canvas size and at the size the plugin page actually shows:

    CHROME=$HOME/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell
    "$CHROME" --headless --no-sandbox --disable-gpu --hide-scrollbars \\
        --force-device-scale-factor=2 --window-size=640,300 \\
        --screenshot=.preview-review/preview.png "file://$PWD/docs/preview.svg"

The output is deterministic: same font, same bytes.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTCollection, TTFont

# --------------------------------------------------------------------------- #
# Canvas and palette
# --------------------------------------------------------------------------- #

CANVAS_W = 640
CANVAS_H = 300

# The canvas, ink and surfaces shared by the built-in previews.
BG = '#F5F6FC'
CARD = '#FFFFFF'
INK = '#1F2A44'
INK_SOFT = '#38425A'
MUTED = '#7A859E'
FAINT = '#A9B2C6'
RULE = '#E3E7F2'
ROW = '#F3F5FD'

# The official DSH plugin palette, used for accents only. The 36×36 icon carries
# the blue half of the family (#7AC2FF → #4561EE) in its gradient.
BLUE = '#658EFF'
MINT = '#41E1AC'
MINT_DEEP = '#45E7A4'
LILAC = '#A797FC'

# Reserved for the rejection state only.
REJECT = '#C4675E'
REJECT_WASH = '#FCF3F1'
REJECT_RULE = '#E5BDB7'
REJECT_INK = '#A9524A'

# Acceptance, and the in-memory repair note that sits between the attempts.
ACCEPT_INK = '#17845F'
ACCEPT_WASH = '#EAFBF4'
ACCEPT_RULE = '#B9EEDC'

REJECT_CHIP = {'ink': REJECT_INK, 'wash': REJECT_WASH, 'edge': REJECT_RULE}
ACCEPT_CHIP = {'ink': ACCEPT_INK, 'wash': ACCEPT_WASH, 'edge': ACCEPT_RULE}

# --------------------------------------------------------------------------- #
# Fonts
# --------------------------------------------------------------------------- #

FONT_DIRS = (
    Path('/System/Library/Fonts/Supplemental'),
    Path('/System/Library/Fonts'),
)

LATIN_FILES = {'regular': 'Arial.ttf', 'bold': 'Arial Bold.ttf'}
CJK_FILES = (
    'Hiragino Sans GB.ttc',
    'PingFang.ttc',
    'Songti.ttc',
)


def num(value: float) -> str:
    """The one number format used for every emitted coordinate."""
    if abs(value) < 0.005:
        return '0'
    return f'{value:.2f}'.rstrip('0').rstrip('.')


def is_cjk(char: str) -> bool:
    """Whether a character belongs to a Chinese run rather than the Latin face."""
    code = ord(char)
    return (
        0x2E80 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0x3000 <= code <= 0x303F
        or 0xFF00 <= code <= 0xFFEF
    )


@dataclass
class Face:
    """One font face, with its metrics and cmap ready for outlining."""

    font: TTFont
    label: str

    def __post_init__(self) -> None:
        self.upem = self.font['head'].unitsPerEm
        self.cmap = self.font.getBestCmap()
        self.glyphs = self.font.getGlyphSet()
        self.metrics = self.font['hmtx']

    def has(self, char: str) -> bool:
        return ord(char) in self.cmap

    def glyph(self, char: str, size: float, x: float, baseline: float) -> tuple[str, float]:
        """Outline one character with its baseline at (x, baseline); returns path data and advance."""
        name = self.cmap.get(ord(char))
        if name is None:
            raise SystemExit(f'{self.label} has no glyph for {char!r} (U+{ord(char):04X})')
        advance = self.metrics[name][0] * size / self.upem
        pen = SVGPathPen(self.glyphs, ntos=num)
        scale = size / self.upem
        # SVG y points down and glyph y points up, so the outline is flipped and placed.
        self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, baseline)))
        return pen.getCommands(), advance


def find_font(names: tuple[str, ...], directories: tuple[Path, ...]) -> Path:
    for directory in directories:
        for name in names:
            candidate = directory / name
            if candidate.exists():
                return candidate
    raise SystemExit(f'no font found; looked for {names} in {directories}')


def _cjk_faces(path: Path) -> tuple[Face, Face]:
    """Pick the regular and bold Chinese faces out of a font file or collection."""
    if path.suffix.lower() in ('.ttc', '.otc'):
        fonts = list(TTCollection(str(path), lazy=True).fonts)
    else:
        fonts = [TTFont(str(path), lazy=True)]
    regular: Face | None = None
    bold: Face | None = None
    for font in fonts:
        family = font['name'].getDebugName(1) or ''
        style = font['name'].getDebugName(2) or ''
        if family.startswith('.'):
            # Hidden interface variants share the outlines but are not the face a UI uses.
            continue
        face = Face(font, f'{family} {style}'.strip())
        if not face.has('修'):
            continue
        heavy = 'Bold' in style or 'W6' in family or 'Semibold' in family
        if heavy and bold is None:
            bold = face
        elif not heavy and regular is None:
            regular = face
    if regular is None:
        raise SystemExit(f'{path} has no usable Chinese face')
    return regular, bold or regular


class Lettering:
    """Outlines strings into path geometry, one face per script."""

    def __init__(self, font_dir: Path | None = None) -> None:
        directories = (font_dir,) if font_dir is not None else FONT_DIRS
        latin_regular = Face(TTFont(str(find_font((LATIN_FILES['regular'],), directories))), 'Arial')
        latin_bold = Face(TTFont(str(find_font((LATIN_FILES['bold'],), directories))), 'Arial Bold')
        cjk_regular, cjk_bold = _cjk_faces(find_font(CJK_FILES, directories))
        self.faces = {
            ('latin', 'regular'): latin_regular,
            ('latin', 'bold'): latin_bold,
            ('cjk', 'regular'): cjk_regular,
            ('cjk', 'bold'): cjk_bold,
        }

    def _runs(self, text: str) -> Iterator[tuple[str, str]]:
        run = ''
        kind = ''
        for char in text:
            char_kind = 'cjk' if is_cjk(char) else 'latin'
            if char_kind != kind:
                if run:
                    yield kind, run
                kind, run = char_kind, char
            else:
                run += char
        if run:
            yield kind, run

    def width(self, text: str, size: float, weight: str = 'regular', tracking: float = 0.0) -> float:
        total = 0.0
        count = 0
        for kind, run in self._runs(text):
            face = self.faces[(kind, weight)]
            for char in run:
                total += self.metrics(face, char, size)
                count += 1
        return total + tracking * max(0, count - 1)

    @staticmethod
    def metrics(face: Face, char: str, size: float) -> float:
        name = face.cmap.get(ord(char))
        if name is None:
            raise SystemExit(f'{face.label} has no glyph for {char!r} (U+{ord(char):04X})')
        return face.metrics[name][0] * size / face.upem

    def path(
        self,
        text: str,
        x: float,
        baseline: float,
        size: float,
        *,
        fill: str,
        weight: str = 'regular',
        anchor: str = 'start',
        tracking: float = 0.0,
    ) -> str:
        if anchor != 'start':
            width = self.width(text, size, weight, tracking)
            x -= width / 2 if anchor == 'middle' else width
        parts: list[str] = []
        cursor = x
        for kind, run in self._runs(text):
            face = self.faces[(kind, weight)]
            for char in run:
                outline, advance = face.glyph(char, size, cursor, baseline)
                if outline:
                    parts.append(outline)
                cursor += advance + tracking
        if not parts:
            return ''
        return f'<path d="{" ".join(parts)}" fill="{fill}"/>'


# --------------------------------------------------------------------------- #
# SVG canvas
# --------------------------------------------------------------------------- #


class Canvas:
    """Accumulates the drawing, then renders one self-contained SVG document."""

    def __init__(self, lettering: Lettering) -> None:
        self.lettering = lettering
        self.body: list[str] = []

    def add(self, markup: str) -> None:
        if markup:
            self.body.append(markup)

    # -- primitives ---------------------------------------------------------- #

    def rect(
        self,
        x: float,
        y: float,
        w: float,
        h: float,
        *,
        fill: str | None = None,
        radius: float | None = None,
        stroke: str | None = None,
        sw: float = 1,
        dash: str | None = None,
    ) -> None:
        attrs = [f'x="{num(x)}"', f'y="{num(y)}"', f'width="{num(w)}"', f'height="{num(h)}"']
        if radius is not None:
            attrs.append(f'rx="{num(radius)}"')
        if fill is not None:
            attrs.append(f'fill="{fill}"')
        if stroke is not None:
            attrs += [f'stroke="{stroke}"', f'stroke-width="{num(sw)}"']
        if dash is not None:
            attrs.append(f'stroke-dasharray="{dash}"')
        self.add(f'<rect {" ".join(attrs)}/>')

    def path(
        self,
        d: str,
        *,
        fill: str = 'none',
        stroke: str | None = None,
        sw: float | None = None,
        cap: str = 'round',
        join: str = 'round',
        dash: str | None = None,
    ) -> None:
        attrs = [f'd="{d}"', f'fill="{fill}"']
        if stroke is not None:
            attrs += [f'stroke="{stroke}"', f'stroke-width="{num(sw if sw is not None else 1)}"']
        if cap:
            attrs.append(f'stroke-linecap="{cap}"')
        if join:
            attrs.append(f'stroke-linejoin="{join}"')
        if dash is not None:
            attrs.append(f'stroke-dasharray="{dash}"')
        self.add(f'<path {" ".join(attrs)}/>')

    def label(self, text: str, x: float, baseline: float, size: float, *, fill: str, weight: str = 'regular', anchor: str = 'start', tracking: float = 0.0) -> None:
        self.add(self.lettering.path(text, x, baseline, size, fill=fill, weight=weight, anchor=anchor, tracking=tracking))

    # -- composite marks ----------------------------------------------------- #

    def chip(self, text: str, *, right: float, top: float, ink: str, wash: str, edge: str, size: float = 11.5, height: float = 22) -> None:
        """A status pill, right-aligned at `right`."""
        width = self.lettering.width(text, size, 'bold') + 24
        self.rect(right - width, top, width, height, fill=wash, radius=height / 2, stroke=edge, sw=1.2)
        self.label(text, right - width / 2, top + height / 2 + size * 0.36, size, fill=ink, weight='bold', anchor='middle')

    def block(
        self,
        x: float,
        y: float,
        w: float,
        h: float,
        *,
        rail: str,
        label: str | None = None,
        label_fill: str = MUTED,
        value: str | None = None,
        value_fill: str = INK,
        fill: str = ROW,
        edge: str = RULE,
        dashed: bool = False,
    ) -> None:
        """One content block of a turn: a rail, a type, and an optional name."""
        self.rect(x, y, w, h, fill=fill, radius=8, stroke=edge, sw=1.2, dash='4 3' if dashed else None)
        self.rect(x + 7, y + 7, 3.2, h - 14, fill=rail, radius=1.6)
        if label is not None:
            self.label(label, x + 18, y + h / 2 + 3.9, 11, fill=label_fill)
        if value is not None:
            self.label(value, x + w - 14, y + h / 2 + 4.6, 13, fill=value_fill, anchor='end')

    def run(self, x: float, y: float, w: float, h: float, names: list[str], label: str) -> None:
        """The repaired shape: the calls fused into one contiguous run, joined by a stitched seam."""
        self.rect(x, y, w, h, fill=ROW, radius=9, stroke=RULE, sw=1.2)
        self.rect(x + 7, y + 7, 3.2, h - 14, fill=BLUE, radius=1.6)
        seam = x + w / 2
        self.path(f'M {num(seam)} {num(y + 8)} V {num(y + h - 8)}', stroke=MINT, sw=1.1, dash='4 6')
        for cy in (y + 12.5, y + h / 2, y + h - 12.5):
            self.path(f'M {num(seam - 2.8)} {num(cy - 2.8)} L {num(seam + 2.8)} {num(cy + 2.8)}', stroke=MINT_DEEP, sw=1.6)
            self.path(f'M {num(seam + 2.8)} {num(cy - 2.8)} L {num(seam - 2.8)} {num(cy + 2.8)}', stroke=MINT_DEEP, sw=1.6)
        halves = ((x + 18, seam - 14), (seam + 14, x + w - 14))
        for (label_x, value_x), name in zip(halves, names):
            self.label(label, label_x, y + h / 2 + 3.9, 11, fill=MUTED)
            self.label(name, value_x, y + h / 2 + 4.6, 13, fill=INK, anchor='end')

    # -- document ------------------------------------------------------------ #

    def render(self) -> str:
        body = '\n'.join(self.body)
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{CANVAS_W}" height="{CANVAS_H}"'
            f' viewBox="0 0 {CANVAS_W} {CANVAS_H}">'
            + f'<rect width="{CANVAS_W}" height="{CANVAS_H}" fill="{BG}"/>'
            + '\n'
            + body
            + '\n</svg>'
        )


# --------------------------------------------------------------------------- #
# Copy
# --------------------------------------------------------------------------- #

STRINGS: dict[str, dict[str, str]] = {
    'en': {
        'attempt1': 'Attempt 1',
        'attempt1_note': '· sent unchanged',
        'attempt2': 'Attempt 2',
        'attempt2_note': '· retried',
        'rejected': '400 rejected',
        'accepted': '200 OK',
        'heal': 'heal in memory',
        'log': 'the durable log is not rewritten',
        'thinking': 'thinking',
        'text': 'text',
        'call': 'tool call',
    },
    'zh': {
        'attempt1': '第 1 次',
        'attempt1_note': '· 原样发出',
        'attempt2': '第 2 次',
        'attempt2_note': '· 重试',
        'rejected': '400 已拒绝',
        'accepted': '200 通过',
        'heal': '内存中修复',
        'log': '磁盘日志不改写',
        'thinking': '思考',
        'text': '文本',
        'call': '工具调用',
    },
}

TOOL_NAMES = ['read', 'grep']

# --------------------------------------------------------------------------- #
# Layout
# --------------------------------------------------------------------------- #

MARGIN = 32
CARD_W = 576
CARD_H = 92
CARD_Y = (32, 176)
INNER = 16
BLOCK_TOP = 42
BLOCK_H = 40
GAP = 10
BLOCK_W = (CARD_W - INNER * 2 - GAP * 3) / 4
RUN_W = CARD_W - INNER * 2 - BLOCK_W * 2 - GAP * 2
LANE_Y = 150


def attempt_card(canvas: Canvas, y: float, *, strong: str, note: str, chip_text: str, chip_style: dict[str, str]) -> None:
    """One request attempt: a header row with its verdict, then the turn it carried."""
    canvas.rect(MARGIN, y, CARD_W, CARD_H, fill=CARD, radius=14, stroke=RULE, sw=1.2)
    baseline = y + 27
    canvas.label(strong, MARGIN + INNER, baseline, 11.5, fill=INK, weight='bold')
    offset = canvas.lettering.width(strong, 11.5, 'bold') + 7
    canvas.label(note, MARGIN + INNER + offset, baseline, 11.5, fill=MUTED)
    canvas.chip(chip_text, right=MARGIN + CARD_W - INNER, top=y + 12, **chip_style)


def attempt_one(canvas: Canvas, text: dict[str, str]) -> None:
    """Thinking, call, text, call — the interleaved shape the provider rejects."""
    y = CARD_Y[0]
    attempt_card(canvas, y, strong=text['attempt1'], note=text['attempt1_note'], chip_text=text['rejected'], chip_style=REJECT_CHIP)
    x = MARGIN + INNER
    top = y + BLOCK_TOP
    canvas.block(x, top, BLOCK_W, BLOCK_H, rail=LILAC, label=text['thinking'], label_fill=MUTED)
    canvas.block(x + BLOCK_W + GAP, top, BLOCK_W, BLOCK_H, rail=BLUE, label=text['call'], value=TOOL_NAMES[0])
    canvas.block(
        x + (BLOCK_W + GAP) * 2,
        top,
        BLOCK_W,
        BLOCK_H,
        rail=REJECT,
        label=text['text'],
        label_fill=REJECT_INK,
        fill=REJECT_WASH,
        edge=REJECT_RULE,
        dashed=True,
    )
    canvas.block(x + (BLOCK_W + GAP) * 3, top, BLOCK_W, BLOCK_H, rail=BLUE, label=text['call'], value=TOOL_NAMES[1])


def attempt_two(canvas: Canvas, text: dict[str, str]) -> None:
    """Thinking, text, then every call in one contiguous run — the retried request."""
    y = CARD_Y[1]
    attempt_card(canvas, y, strong=text['attempt2'], note=text['attempt2_note'], chip_text=text['accepted'], chip_style=ACCEPT_CHIP)
    x = MARGIN + INNER
    top = y + BLOCK_TOP
    canvas.block(x, top, BLOCK_W, BLOCK_H, rail=LILAC, label=text['thinking'], label_fill=MUTED)
    canvas.block(x + BLOCK_W + GAP, top, BLOCK_W, BLOCK_H, rail=FAINT, label=text['text'], label_fill=MUTED)
    canvas.run(x + (BLOCK_W + GAP) * 2, top, RUN_W, BLOCK_H, TOOL_NAMES, text['call'])


def retry_lane(canvas: Canvas) -> None:
    """The return path: the 400 comes back, the turn is healed, a new request goes out."""
    right = MARGIN + CARD_W - 18
    left = MARGIN + 18
    top = CARD_Y[0] + CARD_H
    tip = CARD_Y[1] - 5
    canvas.path(
        f'M {num(right)} {num(top)} V {num(LANE_Y - 12)}'
        f' Q {num(right)} {num(LANE_Y)} {num(right - 12)} {num(LANE_Y)}'
        f' H {num(left + 12)}'
        f' Q {num(left)} {num(LANE_Y)} {num(left)} {num(LANE_Y + 12)}'
        f' V {num(tip - 2)}',
        stroke=BLUE,
        sw=2.4,
    )
    canvas.path(f'M {num(left - 5)} {num(tip - 8)} L {num(left)} {num(tip - 1)} L {num(left + 5)} {num(tip - 8)}', stroke=BLUE, sw=2.4)


def heal_note(canvas: Canvas, text: dict[str, str]) -> None:
    """The step between the attempts, sitting on the return path it labels."""
    center_x = CANVAS_W / 2
    first, second = 12, 11.5
    width = max(
        canvas.lettering.width(text['heal'], first, 'bold'),
        canvas.lettering.width(text['log'], second),
    ) + 30
    height = 40
    canvas.rect(center_x - width / 2, LANE_Y - height / 2, width, height, fill=ACCEPT_WASH, radius=height / 2, stroke=ACCEPT_RULE, sw=1.2)
    canvas.label(text['heal'], center_x, LANE_Y - 4, first, fill=ACCEPT_INK, weight='bold', anchor='middle')
    canvas.label(text['log'], center_x, LANE_Y + 11, second, fill=INK_SOFT, anchor='middle')


def build_preview(lettering: Lettering, lang: str) -> str:
    """The two-attempt retry timeline, in one language."""
    text = STRINGS[lang]
    canvas = Canvas(lettering)
    attempt_one(canvas, text)
    attempt_two(canvas, text)
    retry_lane(canvas)
    heal_note(canvas, text)
    return canvas.render()


OUTPUTS = {'en': 'docs/preview.svg', 'zh': 'docs/preview.zh.svg'}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--lang', choices=['en', 'zh', 'both'], default='both')
    parser.add_argument('--out', type=Path, help='write a single language to this path')
    parser.add_argument('--font-dir', type=Path, help='directory holding Arial and a CJK font')
    args = parser.parse_args()

    if args.out is not None and args.lang == 'both':
        parser.error('--out needs --lang en or --lang zh')

    root = Path(__file__).resolve().parent.parent
    lettering = Lettering(args.font_dir)
    languages = ['en', 'zh'] if args.lang == 'both' else [args.lang]

    for lang in languages:
        svg = build_preview(lettering, lang)
        destination = args.out if args.out is not None else root / OUTPUTS[lang]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(svg + '\n', encoding='utf-8')
        print(f'{destination}  {len(svg.encode("utf-8")):,} bytes ({lang})')


if __name__ == '__main__':
    main()
