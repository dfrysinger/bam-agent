"""macOS Vision OCR helpers for reading text from Bambu Studio window captures."""
import io

import Vision
from Foundation import NSData


# Vision sometimes returns Cyrillic/Greek look-alikes for short Latin tokens ("A3" -> "АЗ").
_LOOKALIKE = str.maketrans({"А": "A", "В": "B", "Е": "E", "З": "3", "К": "K", "М": "M", "Н": "H",
                            "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "а": "a", "е": "e",
                            "о": "o", "р": "p", "с": "c", "х": "x", "Ο": "O", "Α": "A"})


def ocr(im):
    """Return [(text, (x0, y0, x1, y1) in image px)] for a PIL image."""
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
