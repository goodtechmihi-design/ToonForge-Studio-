"""Find figures on a plain-background sheet, so crops follow the drawings
instead of equal strips (which pick up slivers of neighbouring figures)."""
from __future__ import annotations

import io

from PIL import Image, ImageChops, ImageFilter


def _background(img: Image.Image) -> tuple[int, int, int]:
    w, h = img.size
    corners = [img.getpixel((x, y)) for x, y in ((2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3))]
    return tuple(sorted(c[i] for c in corners)[1] for i in range(3))  # type: ignore[return-value]


def foreground_mask(img: Image.Image, tolerance: int = 28) -> Image.Image:
    rgb = img.convert("RGB")
    bg = Image.new("RGB", rgb.size, _background(rgb))
    diff = ImageChops.difference(rgb, bg).convert("L")
    mask = diff.point(lambda v: 255 if v > tolerance else 0)
    # Close small gaps in outlines, then drop specks.
    return mask.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))


def column_runs(mask: Image.Image, min_gap: int, min_width: int) -> list[tuple[int, int]]:
    """Horizontal spans [start, end) that contain foreground, split by gaps of at least min_gap empty columns."""
    w, h = mask.size
    px = mask.load()
    filled = [any(px[x, y] for y in range(0, h, 2)) for x in range(w)]
    runs: list[tuple[int, int]] = []
    start = None
    gap = 0
    for x, on in enumerate(filled + [False] * (min_gap + 1)):
        if on:
            if start is None:
                start = x
            gap = 0
        elif start is not None:
            gap += 1
            if gap >= min_gap:
                end = x - gap + 1
                if end - start >= min_width:
                    runs.append((start, end))
                start, gap = None, 0
    return runs


def cut_figures(png: bytes, count: int, pad: int = 12) -> list[bytes] | None:
    """Cuts exactly `count` side-by-side figures out by their bounds, left to right.

    Returns None when the sheet does not split cleanly into `count` figures, so
    the caller can fall back or re-generate.
    """
    img = Image.open(io.BytesIO(png)).convert("RGBA")
    w, h = img.size
    mask = foreground_mask(img)
    runs = column_runs(mask, min_gap=max(4, w // 200), min_width=max(4, w // 40))
    if len(runs) > count:
        # Merge the narrowest gaps until we have `count` runs (a figure split by a thin gap).
        while len(runs) > count:
            gaps = [runs[i + 1][0] - runs[i][1] for i in range(len(runs) - 1)]
            i = gaps.index(min(gaps))
            runs[i : i + 2] = [(runs[i][0], runs[i + 1][1])]
    if len(runs) != count:
        return None
    out = []
    for x0, x1 in runs:
        bbox = mask.crop((x0, 0, x1, h)).getbbox()
        if bbox is None:
            return None
        y0, y1 = bbox[1], bbox[3]
        box = (max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad))
        # Blank out anything in the padded box that belongs to a neighbour.
        crop = img.crop(box)
        keep = Image.new("L", crop.size, 0)
        keep.paste(255, (x0 - box[0], 0, x1 - box[0], crop.size[1]))
        bg = Image.new("RGBA", crop.size, _background(img.convert("RGB")) + (255,))
        crop = Image.composite(crop, bg, keep)
        buf = io.BytesIO()
        crop.save(buf, format="PNG")
        out.append(buf.getvalue())
    return out
