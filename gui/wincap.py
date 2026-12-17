"""Capture one window by ID to PNG through CGWindowListCreateImage (works behind other windows).
Usage: wincap.py WINID OUT.png [MAXWIDTH]"""
import sys
import Quartz
from AppKit import NSBitmapImageRep, NSPNGFileType
from PIL import Image

wid, out = int(sys.argv[1]), sys.argv[2]
img = Quartz.CGWindowListCreateImage(Quartz.CGRectNull, Quartz.kCGWindowListOptionIncludingWindow, wid,
                                     Quartz.kCGWindowImageBoundsIgnoreFraming)
if img is None:
    raise SystemExit("no image for window %d" % wid)
rep = NSBitmapImageRep.alloc().initWithCGImage_(img)
rep.representationUsingType_properties_(NSPNGFileType, {}).writeToFile_atomically_(out, True)
if len(sys.argv) > 3:
    im = Image.open(out); w = int(sys.argv[3])
    im.resize((w, im.height * w // im.width)).save(out)
print(out)
