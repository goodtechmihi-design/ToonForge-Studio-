import io

from PIL import Image, ImageDraw

from toonforge_workers.figures import cut_figures


def sheet(positions, width=800, height=300):
    img = Image.new("RGB", (width, height), (220, 220, 220))
    d = ImageDraw.Draw(img)
    for x0, x1 in positions:
        d.ellipse((x0, 40, x1, 280), fill=(40, 120, 110), outline=(60, 30, 20), width=4)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_cuts_uneven_figures_by_bounds():
    # Uneven spacing: equal strips would slice these figures.
    png = sheet([(20, 120), (230, 330), (360, 520), (650, 760)])
    crops = cut_figures(png, 4)
    assert crops is not None
    widths = [Image.open(io.BytesIO(c)).size[0] for c in crops]
    assert widths == [125, 125, 185, 135]  # each figure + 12 px padding per side


def test_crop_contains_no_neighbour_pixels():
    png = sheet([(20, 180), (190, 350), (400, 560), (600, 760)])
    crops = cut_figures(png, 4)
    first = Image.open(io.BytesIO(crops[0])).convert("RGB")
    # The right padding of figure 1 would overlap figure 2 (gap is 10 px); it must be background.
    assert first.getpixel((first.size[0] - 2, 160)) == (220, 220, 220)


def test_returns_none_when_count_is_wrong():
    assert cut_figures(sheet([(20, 200), (300, 500)]), 4) is None


def test_crop_mouth_from_whole_head_cells():
    import io

    from PIL import Image, ImageDraw

    from toonforge_workers.figures import crop_mouth

    head = Image.new("RGB", (300, 300), (230, 230, 230))
    d = ImageDraw.Draw(head)
    d.ellipse([60, 30, 240, 280], fill=(200, 150, 110))
    d.ellipse([125, 200, 175, 225], fill=(120, 30, 40))  # the mouth
    buf = io.BytesIO()
    head.save(buf, format="PNG")
    out = Image.open(io.BytesIO(crop_mouth(buf.getvalue())))
    assert out.mode == "RGBA" and out.width < 150 and out.height < 100
    assert out.getpixel((0, 0))[3] == 0 and out.getpixel((out.width // 2, out.height // 2))[3] == 255
    # The mouth sits inside the patch.
    assert any(out.getpixel((x, y))[:3] == (120, 30, 40) for x in range(out.width) for y in range(out.height))

    small = Image.new("RGB", (300, 300), (230, 230, 230))
    ImageDraw.Draw(small).ellipse([120, 130, 180, 160], fill=(120, 30, 40))
    buf = io.BytesIO()
    small.save(buf, format="PNG")
    assert crop_mouth(buf.getvalue()) == buf.getvalue()
