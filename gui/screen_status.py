"""Read printer status from the official app's Device tab with macOS Vision text recognition.

Fallback status source (and cross-check) when Home Assistant has no live feed. Window coordinates assume
bsapp.FRAME and the Device tab with "Status" selected. Prints JSON with python screen_status.py.
"""
import json
import re
import sys

import Quartz
import Vision
from Foundation import NSData

if __package__:
    from . import bsapp
else:
    import bsapp

# regions in window points (x0, y0, x1, y1)
R_NOZZLE = (880, 140, 995, 172)
R_BED = (880, 195, 995, 227)
R_PROGRESS = (370, 550, 830, 660)
R_SPEED = (860, 375, 925, 400)
R_TABS = (0, 30, 720, 70)


# Vision sometimes returns Cyrillic/Greek look-alikes for short Latin tokens ("A3" -> "АЗ").
_LOOKALIKE = str.maketrans({"А": "A", "В": "B", "Е": "E", "З": "3", "К": "K", "М": "M", "Н": "H",
                            "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "а": "a", "е": "e",
                            "о": "o", "р": "p", "с": "c", "х": "x", "Ο": "O", "Α": "A"})


def ocr(im):
    """Return [(text, (x0, y0, x1, y1) in image px)] for a PIL image."""
    import io
    buf = io.BytesIO()
    big = im.resize((im.width * 2, im.height * 2))
    big.save(buf, format="PNG")
    data = NSData.dataWithBytes_length_(buf.getvalue(), len(buf.getvalue()))
    handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(data, None)
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(False)
    req.setRecognitionLanguages_(["en-US"])      # otherwise "A3" can come back as Cyrillic "АЗ"
    ok, err = handler.performRequests_error_([req], None)
    out = []
    for r in req.results() or []:
        c = r.topCandidates_(1)
        if not c:
            continue
        bb = r.boundingBox()   # normalised, origin bottom-left
        x0 = bb.origin.x * im.width
        y1 = (1 - bb.origin.y) * im.height
        x1 = x0 + bb.size.width * im.width
        y0 = y1 - bb.size.height * im.height
        out.append((c[0].string().translate(_LOOKALIKE), (x0, y0, x1, y1)))
    return out


_CACHE = {}


def text_in(im, box):
    """Text whose centre falls inside box, from one OCR pass over the whole image (cached per image)."""
    key = id(im)
    if key not in _CACHE:
        _CACHE.clear()
        _CACHE[key] = ocr(im)
    x0, y0, x1, y1 = box
    hits = [(b[1], b[0], t) for t, b in _CACHE[key]
            if x0 <= (b[0] + b[2]) / 2 <= x1 and y0 <= (b[1] + b[3]) / 2 <= y1]
    return " ".join(t for _, _, t in sorted(hits))


def _pair(s):
    m = re.search(r"(-?\d+)\s*/\s*(-?\d+|_)", s.replace("—", "-"))
    if not m:
        return None, None
    a = int(m.group(1))
    b = None if m.group(2) == "_" else int(m.group(2))
    return a, b


def read(im=None):
    if im is None:
        pid = bsapp.ensure_running()
        im = bsapp.capture(bsapp.check_frame(pid))
    noz, noz_t = _pair(text_in(im, R_NOZZLE))
    bed, bed_t = _pair(text_in(im, R_BED))
    prog = text_in(im, R_PROGRESS)
    layer = re.search(r"Layer:\s*(\d+|N/A)\s*/\s*(\d+|N/A)", prog)
    pct = re.search(r"(\d+)\s*%", prog)
    remain = re.search(r"-\s*(?:(\d+)h)?\s*(\d+)\s*min", prog)
    job = None
    text_in(im, R_PROGRESS)
    x0, y0, x1, y1 = R_PROGRESS
    for t, b in sorted(_CACHE[id(im)], key=lambda e: (e[1][1], e[1][0])):
        if not (x0 <= (b[0] + b[2]) / 2 <= x1 and y0 <= (b[1] + b[3]) / 2 <= y1):
            continue
        if not re.search(r"Layer|%|min|Estimated|\d+\.\d+g|^\d+$|N/A", t):
            job = t
            break
    speed = re.search(r"(\d+)\s*%", text_in(im, R_SPEED))
    active = layer is not None and layer.group(1) != "N/A"
    return {
        "source": "official-app-screen",
        "job": job if active else "",
        "layer_num": int(layer.group(1)) if active else 0,
        "total_layers": int(layer.group(2)) if active and layer.group(2) != "N/A" else 0,
        "progress": int(pct.group(1)) if pct and active else 0,
        "remaining_min": (int(remain.group(1) or 0) * 60 + int(remain.group(2))) if remain else None,
        "temperatures": {"nozzle": noz, "nozzle_target": noz_t, "bed": bed, "bed_target": bed_t},
        "speed_pct": int(speed.group(1)) if speed else None,
        "printing_panel_active": active,
    }


if __name__ == "__main__":
    print(json.dumps(read()))
