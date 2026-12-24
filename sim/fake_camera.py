"""Synthetic multi-camera JPEG/MJPEG renderer for sim/virtual_printer.py.

Renders live animated frames for `liveview`, `nozzle`, and `birdseye` camera angles
reflecting the simulated printer's real-time layer progress, active filament color,
temperatures, dual-nozzle/Swaptek toolhead state, bed dimensions, and injected faults.
"""
import io
import math
import time

try:
    from PIL import Image, ImageDraw
except ImportError:
    Image = None
    ImageDraw = None


def _hex_to_rgb(hx, default=(61, 165, 255)):
    s = str(hx or "").strip().lstrip("#")
    if len(s) >= 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except ValueError:
            pass
    return default


def _active_color(st):
    """Pick active spool RGB from live status trays or vt_tray."""
    active_slot = str(st.get("active_slot") or "").upper()
    for u in st.get("ams") or []:
        for tr in u.get("tray") or []:
            if tr.get("tray_color"):
                if not active_slot or str(tr.get("id")) in active_slot:
                    return _hex_to_rgb(tr["tray_color"])
    vt = st.get("vt_tray") or {}
    return _hex_to_rgb(vt.get("tray_color"))


def render_camera_frame(status_dict, cam="liveview", width=640, height=360, tick=None):
    """Render a live JPEG frame for `cam` ('liveview' | 'nozzle' | 'birdseye')."""
    if Image is None:
        # Minimal valid 1x1 JPEG fallback if Pillow is absent
        return (
            b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
            b"\xff\xdb\x00C\x00\x08\x06\x06\x07\x06\x05\x08\x07\x07\x07\t\t\x08\n\x0c"
            b"\x14\r\x0c\x0b\x0b\x0c\x19\x12\x13\x0f\x14\x1d\x1a\x1f\x1e\x1d\x1a\x1c"
            b"\x1c $.' \",#\x1c\x1c(7),01444\x1f'9=82<.342\xff\xc0\x00\x0b\x08\x00\x01"
            b"\x00\x01\x01\x01\x11\x00\xff\xc4\x00\x14\x00\x01\x00\x00\x00\x00\x00\x00"
            b"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x08\xff\xc4\x00\x14\x10\x01\x00\x00"
            b"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xda\x00\x08"
            b"\x01\x01\x00\x00?\x00\x7f\x00\xff\xd9"
        )

    cam = str(cam or "liveview").lower()
    t = time.time() if tick is None else float(tick)
    st = status_dict if isinstance(status_dict, dict) else {}
    temps = st.get("temperatures") or {}
    model = str(st.get("model") or "P1S")
    gstate = str(st.get("state") or "IDLE").upper()
    layer = int(st.get("layer_num") or 0)
    total_layers = max(1, int(st.get("total_layers") or 1))
    progress = max(0.0, min(100.0, float(st.get("progress") or 0.0)))
    bed_mm = st.get("bed_mm") or [256, 256]
    col = _active_color(st)
    light_on = bool(st.get("chamber_light"))
    has_fault = bool(st.get("print_error") or (st.get("hms_errors") or []))
    is_printing = gstate in ("RUNNING", "PREPARE", "PAUSE")

    bg = (34, 38, 46) if light_on else (18, 20, 26)
    im = Image.new("RGB", (width, height), bg)
    draw = ImageDraw.Draw(im)

    if cam == "nozzle":
        # Macro nozzle view: heated bed + growing bead + nozzle cone
        bed_y = int(height * 0.72)
        draw.rectangle((0, bed_y, width, height), fill=(52, 46, 38) if light_on else (34, 30, 26))
        draw.line((0, bed_y, width, bed_y), fill=(165, 130, 62), width=3)
        nx = int(width * 0.5 + (math.sin(t * 2.8) * width * 0.16 if gstate == "RUNNING" else 0))
        ny = bed_y - max(6, int((progress / 100.0) * 58))
        # Printed bead rows
        for r in range(max(1, min(14, int(progress / 7) + 1))):
            ry = bed_y - r * 4
            draw.rectangle((int(width * 0.22), ry - 3, int(width * 0.78), ry), fill=col)
        # Fault visual: tangled spaghetti strands when error injected
        if has_fault:
            for k in range(14):
                x0 = int(width * 0.25 + ((k * 37) % int(width * 0.5)))
                y0 = bed_y - 10 - (k * 9) % 70
                draw.arc((x0 - 30, y0 - 20, x0 + 45, y0 + 25), 0, 270, fill=(255, 92, 74), width=3)
        # Heater block + brass/steel nozzle cone
        draw.rectangle((nx - 26, ny - 64, nx + 26, ny - 24), fill=(90, 96, 108), outline=(150, 158, 172))
        draw.polygon([(nx - 14, ny - 24), (nx + 14, ny - 24), (nx + 4, ny - 2), (nx - 4, ny - 2)],
                     fill=(196, 154, 72))
        if gstate == "RUNNING":
            draw.ellipse((nx - 4, ny - 4, nx + 4, ny + 4), fill=col)

    elif cam == "birdseye":
        # Overhead top-down view proportional to bed_mm
        bw_mm, bd_mm = float(bed_mm[0]), float(bed_mm[1])
        pad = 36
        scale = min((width - pad * 2) / max(1.0, bw_mm), (height - pad * 2 - 28) / max(1.0, bd_mm))
        pw, ph = int(bw_mm * scale), int(bd_mm * scale)
        x0 = (width - pw) // 2
        y0 = (height - ph) // 2 + 10
        draw.rectangle((x0, y0, x0 + pw, y0 + ph), fill=(46, 42, 34), outline=(170, 138, 72), width=2)
        # 50mm grid
        step = max(12, int(50 * scale))
        for gx in range(x0 + step, x0 + pw, step):
            draw.line((gx, y0, gx, y0 + ph), fill=(66, 60, 48), width=1)
        for gy in range(y0 + step, y0 + ph, step):
            draw.line((x0, gy, x0 + pw, gy), fill=(66, 60, 48), width=1)
        # Printed part silhouette
        mx0, my0 = x0 + int(pw * 0.28), y0 + int(ph * 0.28)
        mx1, my1 = x0 + int(pw * 0.72), y0 + int(ph * 0.72)
        if progress > 0 or is_printing:
            draw.rectangle((mx0, my0, mx1, my1), fill=col, outline=(240, 244, 248), width=2)
        # Live toolhead crosshair
        cx = int((mx0 + mx1) / 2 + (math.cos(t * 2.2) * (mx1 - mx0) * 0.42 if gstate == "RUNNING" else 0))
        cy = int((my0 + my1) / 2 + (math.sin(t * 3.1) * (my1 - my0) * 0.42 if gstate == "RUNNING" else 0))
        draw.line((cx - 14, cy, cx + 14, cy), fill=(255, 224, 96), width=2)
        draw.line((cx, cy - 14, cx, cy + 14), fill=(255, 224, 96), width=2)
        draw.ellipse((cx - 5, cy - 5, cx + 5, cy + 5), outline=(255, 224, 96), width=2)

    else:
        # Liveview chamber perspective
        # Back wall & build plate trapezoid
        draw.rectangle((28, 36, width - 28, height - 24), outline=(58, 66, 80), width=2)
        plate = [
            (int(width * 0.16), int(height * 0.84)),
            (int(width * 0.84), int(height * 0.84)),
            (int(width * 0.74), int(height * 0.54)),
            (int(width * 0.26), int(height * 0.54)),
        ]
        draw.polygon(plate, fill=(58, 52, 40) if light_on else (38, 34, 28), outline=(168, 134, 68))
        # Growing 3D print block
        part_h = max(4, int((progress / 100.0) * (height * 0.34))) if (progress > 0 or is_printing) else 0
        px0, px1 = int(width * 0.36), int(width * 0.64)
        base_y = int(height * 0.74)
        if part_h > 0:
            draw.rectangle((px0, base_y - part_h, px1, base_y), fill=col, outline=(230, 236, 245))
        # Moving gantry + toolhead
        gy = max(56, base_y - part_h - 14)
        gx = int(width * 0.5 + (math.sin(t * 2.5) * width * 0.14 if gstate == "RUNNING" else 0))
        draw.line((32, gy - 12, width - 32, gy - 12), fill=(118, 128, 144), width=4)
        draw.rectangle((gx - 22, gy - 26, gx + 22, gy + 4), fill=(72, 82, 98), outline=(180, 192, 210))

    # Top HUD bar
    draw.rectangle((0, 0, width, 28), fill=(12, 15, 22))
    noz = temps.get("nozzle")
    nozt = temps.get("nozzle_target")
    noz2 = temps.get("nozzle_right")
    bed = temps.get("bed")
    chm = temps.get("chamber")
    chmt = temps.get("chamber_target")
    hud_left = f"{model} [{cam.upper()}]  {gstate}  L{layer}/{total_layers} ({progress:.0f}%)"
    if st.get("active_slot"):
        hud_left += f"  {st['active_slot']}"
    hud_right = f"N:{noz if noz is not None else '-'}°/{nozt if nozt is not None else 0}°"
    if noz2 is not None:
        hud_right += f" N2:{noz2}°"
    hud_right += f" B:{bed if bed is not None else '-'}°"
    if chm is not None:
        hud_right += f" C:{chm}°" + (f"/{chmt}°" if chmt else "")
    draw.text((10, 8), hud_left, fill=(235, 240, 248))
    draw.text((max(10, width - len(hud_right) * 6 - 10), 8), hud_right, fill=(148, 210, 255))

    if has_fault:
        draw.rectangle((16, height - 36, width - 16, height - 8), fill=(185, 32, 38))
        err_txt = f"ALERT: print_error={st.get('print_error') or 0} hms={len(st.get('hms_errors') or [])}"
        draw.text((28, height - 28), err_txt, fill=(255, 255, 255))

    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=82)
    return buf.getvalue()
