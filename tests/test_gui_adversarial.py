"""Adversarial & chaos GUI tests: 20-color filament sweep, multi-AMS/9-slot OCR, popup discovery, modal guards."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
GUI_DIR = os.path.join(HERE, "..", "gui")
if GUI_DIR not in sys.path:
    sys.path.insert(0, GUI_DIR)

from PIL import Image, ImageDraw, ImageFont  # noqa: E402

import bsapp  # noqa: E402
import device  # noqa: E402
import printjob  # noqa: E402
import screen_status  # noqa: E402


def _font(size=18):
    for p in ("/System/Library/Fonts/Helvetica.ttc", "/System/Library/Fonts/SFNS.ttf",
              "/Library/Fonts/Arial.ttf"):
        if os.path.isfile(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                pass
    return ImageFont.load_default()


def test_read_ams_20_color_adversarial_sweep():
    """Repaint slot A1 across 20 worst-case filament colors with OCR text obscured; `exists` must stay True."""
    base_im = Image.open(os.path.join(HERE, "screens", "dark-idle.png")).convert("RGB")
    d0 = device.Device.__new__(device.Device)
    d0.im = base_im
    d0.words = screen_status.ocr(base_im)
    d0.refresh = lambda: None
    base_slots = d0.read_ams()["slots"]
    sx, sy = int(base_slots[0]["xy"][0]), int(base_slots[0]["xy"][1])

    adversarial_colors = [
        (255, 255, 255), (0, 0, 0), (128, 128, 128), (110, 110, 110), (145, 145, 145),
        (255, 255, 0), (0, 255, 255), (255, 0, 255), (0, 199, 190), (255, 59, 48),
        (52, 199, 89), (0, 122, 255), (255, 149, 0), (175, 82, 222), (245, 240, 220),
        (30, 30, 35), (72, 72, 78), (190, 190, 195), (220, 180, 60), (60, 150, 140),
    ]
    for col in adversarial_colors:
        im = base_im.copy()
        draw = ImageDraw.Draw(im)
        # Repaint spool top & label band (obscuring "PLA" text completely) while leaving contrasting pencil icon
        draw.rectangle((sx - 22, sy - 26, sx + 22, sy + 10), fill=col)
        # Draw a contrasting bottom icon strip mimicking Studio's light/dark edit pencil
        lum = 0.299 * col[0] + 0.587 * col[1] + 0.114 * col[2]
        icon_col = (24, 24, 26) if lum > 128 else (238, 238, 242)
        draw.rectangle((sx - 6, sy + 14, sx + 6, sy + 20), fill=icon_col)

        d = device.Device.__new__(device.Device)
        d.im = im
        d.words = [w for w in d0.words if not (sx - 30 <= (w[1][0] + w[1][2]) / 2 <= sx + 30
                                               and sy - 20 <= (w[1][1] + w[1][3]) / 2 <= sy + 20)]
        d.refresh = lambda: None
        got = d.read_ams()["slots"]
        assert got[0]["exists"] is True, f"False-empty on adversarial color {col}: {got[0]}"
        assert got[1]["exists"] is False, f"False-loaded on empty A2 for color {col}: {got[1]}"


def test_read_ams_dynamic_9_slot_h3c_plus_ht():
    """Device.read_ams dynamically discovers 9-slot H3C (A1..A9) + HT1 without hardcoded 4-slot SLOT_DX."""
    im = Image.new("RGB", (1920, 964), (36, 36, 40))
    draw = ImageDraw.Draw(im)
    f = _font(20)
    ar_x, ar_y = 1120, 760
    draw.text((ar_x, ar_y), "Auto-refill", fill=(220, 220, 225), font=f)
    labels = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "HT1"]
    words = [("Auto-refill", (ar_x, ar_y, ar_x + 90, ar_y + 22))]
    for i, lbl in enumerate(labels):
        row, col_i = divmod(i, 5)
        bx = ar_x - 40 + col_i * 105
        by = ar_y - 220 + row * 90
        sx, sy = bx + 15, by + 62
        words.append((lbl, (bx, by, bx + 30, by + 20)))
        if lbl != "A7":
            draw.rectangle((sx - 24, sy - 26, sx + 24, sy + 24), fill=(40, 120, 210))
            draw.rectangle((sx - 6, sy + 14, sx + 6, sy + 20), fill=(240, 240, 245))
            words.append(("PLA", (sx - 18, sy - 10, sx + 18, sy + 8)))
        else:
            draw.rectangle((sx - 24, sy - 26, sx + 24, sy + 24), fill=(48, 48, 52))
            words.append(("Empty", (sx - 22, sy - 10, sx + 22, sy + 8)))

    d = device.Device.__new__(device.Device)
    d.im = im
    d.words = words
    d.refresh = lambda: None
    res = d.read_ams()
    assert [s["slot"] for s in res["slots"]] == labels
    assert [s["exists"] for s in res["slots"]] == [lbl != "A7" for lbl in labels]


def test_printjob_dynamic_popup_and_9_color_strip():
    """printjob discovers multi-AMS / 9-slot popup entries and multi-row filament chips via OCR."""
    # 1. Synthetic filament mapping popup with A1..A9, B1..B4, HT1, Ext
    pop = Image.new("RGB", (460, 260), (42, 42, 46))
    draw = ImageDraw.Draw(pop)
    f = _font(22)
    grid = [
        ("A1", 40, 30), ("A5", 130, 30), ("A9", 220, 30), ("B2", 310, 30),
        ("D4", 40, 110), ("HT1", 130, 110), ("Ext", 240, 110),
    ]
    for lbl, x, y in grid:
        draw.rectangle((x - 10, y - 6, x + 64, y + 32), fill=(62, 62, 68))
        draw.text((x + 6, y + 2), lbl, fill=(242, 242, 246), font=f)

    for lbl, x, y in grid:
        xy = printjob._find_popup_slot_in_image(pop, lbl)
        assert xy is not None, f"Failed to locate slot {lbl} in mapping popup"
        assert abs(xy[0] - (x + 22)) < 40 and abs(xy[1] - (y + 12)) < 30, f"Off-target {lbl}: {xy}"

    # 2. Multi-row 7-color Send print job filament strip (P3C/H3C)
    dlg = Image.new("RGB", (700, 692), (38, 38, 42))
    dd = ImageDraw.Draw(dlg)
    strip_slots = [("A1", 60, 396), ("A3", 160, 396), ("A5", 260, 396), ("A7", 360, 396),
                   ("A9", 60, 444), ("HT1", 160, 444), ("Ext", 260, 444)]
    for lbl, x, y in strip_slots:
        dd.text((x, y), lbl, fill=(240, 240, 244), font=_font(20))
    chips = printjob._read_filament_chips(dlg)
    assert [c[1] for c in chips] == [lbl for lbl, _, _ in strip_slots]

    # 3. Validation accepts generalized slots and rejects bogus ones
    assert printjob.normalize_slot_label("a9") == "A9"
    assert printjob.normalize_slot_label("ht3") == "HT3"
    assert printjob.normalize_slot_label("ext") == "Ext"
    for bad in ("Z1", "A0", "B5", "HT9"):
        try:
            printjob.normalize_slot_label(bad)
            raise AssertionError(f"Expected GuiError for {bad!r}")
        except bsapp.GuiError as e:
            assert e.exit_code == 64


def test_detect_blocking_modal_chaos():
    """Unexpected firmware/HMS/save/login popups are detected fail-closed while expected dialogs are allowed."""
    d = device.Device.__new__(device.Device)
    main_win = {"id": 1, "layer": 0, "name": "Bambu Studio", "x": 0, "y": 30, "w": 1920, "h": 964}

    for surprise in ("Firmware Update Available", "HMS Warning 0300-8008",
                     "Bambu Studio - Save", "Printer Disconnected", "Sign in"):
        d.all_windows = lambda s=surprise: [main_win, {"id": 2, "layer": 8, "name": s, "w": 420, "h": 240}]
        hit = d.detect_blocking_modal()
        assert hit is not None and hit["name"] == surprise

    # Expected dialog is ignored when allowlisted
    d.all_windows = lambda: [main_win, {"id": 3, "layer": 8, "name": "Materials Setting", "w": 437, "h": 484}]
    assert d.detect_blocking_modal(expected_titles=("Materials Setting",)) is None
