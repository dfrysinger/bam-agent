"""Bambu-Studio-parity headless PNG renderer + self-contained HTML viewer (Pillow only).

Color modes:
  feature  Bambu Studio line-type colors (Outer wall, Inner wall, Overhang, Bridge, Top/Bottom, Infill, Support)
  speed    mm/s heatmap (blue -> cyan -> green -> yellow -> red)
  flow     volumetric flow mm^3/s heatmap
  filament exact AMS hex colours from 3MF config, with print-order annotations
  support  Layer N bead contact on Layer N-1 (green >=70%, yellow 30..70%, bright red <30% air-print!)
  seam     walls in grey, green dot = loop start, red X = loop end, cyan = scarf Z-ramp, optional blue travels
"""
import json
import math
from PIL import Image, ImageDraw

from gcode_inspect.lint import (
    MASK_PX_PER_MM,
    _extract_wall_chains,
    _layer_mask,
    _seg_support_ratio,
    _support_window_segs,
)
from gcode_inspect.parser import (
    NON_MODEL_FEATURES,
    SEG_DZ,
    SEG_FEAT,
    SEG_FIL,
    SEG_FLOW,
    SEG_OBJ,
    SEG_SPEED,
    SEG_W,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
)

BG = (20, 22, 26)
GHOST = (62, 68, 78)
TEXT_COL = (232, 236, 242)
MUTED = (150, 158, 170)

FEATURE_COLORS = {
    # Harmonized mid-luminance matte-studio palette (Rec.709 L ~ 85..150):
    # preserves crisp inter-bead shading across large flat surfaces and reserves red strictly for errors & seam ends.
    "Outer wall": (222, 132, 42),
    "Inner wall": (184, 150, 48),
    "Overhang wall": (52, 124, 212),
    "Bridge": (44, 152, 186),
    "Top surface": (44, 144, 128),
    "Bottom surface": (106, 102, 186),
    "Floating vertical shell": (118, 138, 162),
    "Internal solid infill": (146, 86, 194),
    "Sparse infill": (114, 70, 152),
    "Gap infill": (138, 144, 158),
    "Ironing": (122, 152, 188),
    "Support": (56, 148, 82),
    "Support interface": (38, 114, 64),
    "Support transition": (74, 134, 94),
    "Brim": (88, 128, 104),
    "Skirt": (92, 98, 108),
    "Prime tower": (132, 120, 172),
    "Wipe tower": (132, 120, 172),
}


def _heat(val, lo, hi):
    t = 0.0 if hi <= lo else max(0.0, min(1.0, (val - lo) / (hi - lo)))
    # Blue -> Cyan -> Green -> Yellow -> Red
    stops = [(40, 95, 245), (30, 215, 235), (65, 220, 95), (245, 215, 45), (245, 55, 45)]
    pos = t * (len(stops) - 1)
    i = min(len(stops) - 2, int(pos))
    f = pos - i
    a, b = stops[i], stops[i + 1]
    return tuple(int(a[k] + (b[k] - a[k]) * f) for k in range(3))


def _hex_to_rgb(h, fallback=(200, 200, 200)):
    h = (h or "").lstrip("#")
    if len(h) >= 6:
        try:
            return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
        except ValueError:
            pass
    return fallback


def _filter_bbox(parsed, layer, obj=None, bbox=None, pad_mm=2.0):
    if bbox is not None:
        return (bbox[0] - pad_mm, bbox[1] - pad_mm, bbox[2] + pad_mm, bbox[3] + pad_mm)
    ld = parsed["layers"].get(layer)
    xs, ys = [], []
    if ld:
        for s in ld["segs"]:
            if s[SEG_FEAT] in NON_MODEL_FEATURES:
                continue
            if obj and s[SEG_OBJ] != obj:
                continue
            xs.extend((s[SEG_X0], s[SEG_X1]))
            ys.extend((s[SEG_Y0], s[SEG_Y1]))
    if not xs:
        x0, y0, x1, y1 = parsed["bbox"]
    else:
        x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    return (x0 - pad_mm, y0 - pad_mm, x1 + pad_mm, y1 + pad_mm)


def _draw_scale_bar(dr, w, h, px_per_mm):
    # Pick a clean round mm bar length around 10..16% of width so it never crowds the legend
    target_mm = (w * 0.12) / max(px_per_mm, 1e-6)
    choices = [0.5, 1, 2, 5, 10, 20, 50, 100]
    mm = min(choices, key=lambda c: abs(c - target_mm))
    bar_px = min(int(w * 0.18), max(24, int(round(mm * px_per_mm))))
    x0, y0 = 14, h - 18
    dr.line([(x0, y0), (x0 + bar_px, y0)], fill=TEXT_COL, width=3)
    dr.line([(x0, y0 - 4), (x0, y0 + 4)], fill=TEXT_COL, width=2)
    dr.line([(x0 + bar_px, y0 - 4), (x0 + bar_px, y0 + 4)], fill=TEXT_COL, width=2)
    lbl = "%g mm" % mm
    dr.text((x0 + bar_px + 6, y0 - 6), lbl, fill=TEXT_COL)
    return x0 + bar_px + 6 + len(lbl) * 7 + 12


def render_layer(parsed, layer, mode="feature", bbox=None, obj=None, ghost_prev=True,
                 show_seams=True, show_travels=False, size=900, highlight_bbox=None, title=None):
    """Render one layer of a parsed slice to a PIL RGB Image."""
    mode = (mode or "feature").lower()
    ld = parsed["layers"].get(layer)
    if ld is None:
        raise ValueError("layer %s not found (available %s..%s)" % (
            layer, parsed["layer_nums"][0] if parsed["layer_nums"] else None,
            parsed["layer_nums"][-1] if parsed["layer_nums"] else None))

    pad = 2.5 if bbox is None else max(2.0, 0.25 * max(bbox[2] - bbox[0], bbox[3] - bbox[1]))
    x0, y0, x1, y1 = _filter_bbox(parsed, layer, obj=obj, bbox=bbox, pad_mm=pad)
    span_x, span_y = max(1.0, x1 - x0), max(1.0, y1 - y0)
    header_h = 34
    footer_h = 40
    canvas_w = size
    canvas_h = max(320, min(size, int(round((size - 24) * (span_y / span_x))) + header_h + footer_h))
    plot_w = canvas_w - 24
    plot_h = canvas_h - header_h - footer_h
    scale = min(plot_w / span_x, plot_h / span_y)
    ox = 12 + (plot_w - span_x * scale) / 2.0
    oy = header_h + (plot_h - span_y * scale) / 2.0

    def pt(mx, my):
        # Flip Y so +Y is up (matches Bambu Studio bed view)
        return (ox + (mx - x0) * scale, oy + (y1 - my) * scale)

    im = Image.new("RGB", (canvas_w, canvas_h), BG)
    dr = ImageDraw.Draw(im)

    # Underlying layers (handles variable/per-object layer heights & support Z-gap)
    lnums = parsed["layer_nums"]
    idx = lnums.index(layer)
    try:
        z_dist = float(parsed["config"].get("support_top_z_distance") or 0.2)
    except ValueError:
        z_dist = 0.2
    under_segs = _support_window_segs(parsed, idx, z_dist=z_dist) if idx > 0 else []

    prev_px = None
    m_x0 = m_y0 = 0.0
    m_w = m_h = 0
    if under_segs and mode == "support":
        pmask, m_x0, m_y0, _ = _layer_mask(under_segs, (x0, y0, x1, y1), scale=MASK_PX_PER_MM,
                                           pad_mm=2.0, include_support=True)
        m_w, m_h = pmask.size
        prev_px = pmask.load()

    if ghost_prev and under_segs:
        for s in under_segs:
            if s[SEG_FEAT] in NON_MODEL_FEATURES and s[SEG_FEAT] not in ("Support", "Support interface"):
                continue
            if max(s[SEG_X0], s[SEG_X1]) < x0 or min(s[SEG_X0], s[SEG_X1]) > x1:
                continue
            if max(s[SEG_Y0], s[SEG_Y1]) < y0 or min(s[SEG_Y0], s[SEG_Y1]) > y1:
                continue
            pw = max(1, int(round(s[SEG_W] * scale * 0.9)))
            dr.line([pt(s[SEG_X0], s[SEG_Y0]), pt(s[SEG_X1], s[SEG_Y1])], fill=GHOST, width=pw)

    # Speed/flow range on visible segments
    segs = ld["segs"]
    lh = ld["height"]
    vis_segs = [
        s for s in segs
        if not (max(s[SEG_X0], s[SEG_X1]) < x0 or min(s[SEG_X0], s[SEG_X1]) > x1
                or max(s[SEG_Y0], s[SEG_Y1]) < y0 or min(s[SEG_Y0], s[SEG_Y1]) > y1)
        and (not obj or s[SEG_OBJ] == obj or s[SEG_FEAT] in ("Support", "Support interface", "Brim"))
    ]
    speeds = [s[SEG_SPEED] for s in vis_segs if s[SEG_FEAT] not in NON_MODEL_FEATURES] or [10.0, 200.0]
    flows = [s[SEG_FLOW] for s in vis_segs if s[SEG_FEAT] not in NON_MODEL_FEATURES and s[SEG_FLOW] > 0] or [1.0, 18.0]
    sp_lo, sp_hi = min(speeds), max(max(speeds), min(speeds) + 1.0)
    fl_lo, fl_hi = min(flows), max(max(flows), min(flows) + 0.5)
    fil_cols = parsed["config"].get("filament_colour") or []
    default_fil_pal = [(220, 220, 220), (80, 175, 255), (255, 145, 55), (75, 220, 130)]

    # Draw travel moves if requested
    if show_travels:
        for tx0, ty0, tx1, ty1 in ld["travels"]:
            if max(tx0, tx1) < x0 or min(tx0, tx1) > x1 or max(ty0, ty1) < y0 or min(ty0, ty1) > y1:
                continue
            dr.line([pt(tx0, ty0), pt(tx1, ty1)], fill=(65, 110, 175), width=1)

    # Draw extruded beads
    for s in vis_segs:
        ft = s[SEG_FEAT]
        if mode == "feature":
            col = FEATURE_COLORS.get(ft, (180, 180, 180))
        elif mode == "speed":
            col = _heat(s[SEG_SPEED], sp_lo, sp_hi)
        elif mode == "flow":
            col = _heat(s[SEG_FLOW], fl_lo, fl_hi)
        elif mode == "filament":
            fi = s[SEG_FIL]
            col = _hex_to_rgb(fil_cols[fi], default_fil_pal[fi % len(default_fil_pal)]) if fi < len(fil_cols) else default_fil_pal[fi % len(default_fil_pal)]
            if sum(col) < 90:       # keep black filament visible on dark background
                col = (120, 125, 135)
        elif mode == "support":
            if prev_px is None or ft in NON_MODEL_FEATURES:
                col = (95, 115, 105)
            else:
                ratio = _seg_support_ratio(s, prev_px, m_w, m_h, m_x0, m_y0, MASK_PX_PER_MM)
                col = (55, 220, 95) if ratio >= 0.70 else ((245, 200, 45) if ratio >= 0.30 else (255, 50, 50))
        elif mode == "seam":
            col = (240, 145, 65) if ft == "Outer wall" else (110, 115, 125)
            if ft == "Outer wall" and abs(s[SEG_DZ]) > 1e-4:
                col = (40, 235, 245)    # cyan = scarf Z-ramp
        else:
            col = FEATURE_COLORS.get(ft, (180, 180, 180))

        pw = max(1, int(round(s[SEG_W] * scale)))
        p0, p1 = pt(s[SEG_X0], s[SEG_Y0]), pt(s[SEG_X1], s[SEG_Y1])
        dr.line([p0, p1], fill=col, width=pw)

    # Seam start/end markers
    if show_seams or mode == "seam":
        r = max(3, min(7, int(scale * 0.35)))
        for ch in _extract_wall_chains(vis_segs, "Outer wall"):
            sx, sy = pt(ch[0][SEG_X0], ch[0][SEG_Y0])
            ex, ey = pt(ch[-1][SEG_X1], ch[-1][SEG_Y1])
            scarf = any(abs(s[SEG_DZ]) > 1e-4 for s in ch)
            start_col = (40, 245, 255) if scarf else (50, 255, 110)
            dr.ellipse([sx - r, sy - r, sx + r, sy + r], fill=start_col, outline=(0, 0, 0))
            if math.hypot(ch[-1][SEG_X1] - ch[0][SEG_X0], ch[-1][SEG_Y1] - ch[0][SEG_Y0]) > 0.6:
                dr.line([(ex - r, ey - r), (ex + r, ey + r)], fill=(255, 65, 65), width=2)
                dr.line([(ex - r, ey + r), (ex + r, ey - r)], fill=(255, 65, 65), width=2)

    # Highlight bbox (for overview panels pointing at a finding)
    if highlight_bbox is not None:
        hx0, hy0 = pt(highlight_bbox[0], highlight_bbox[3])
        hx1, hy1 = pt(highlight_bbox[2], highlight_bbox[1])
        dr.rectangle([hx0 - 4, hy0 - 4, hx1 + 4, hy1 + 4], outline=(255, 55, 55), width=3)

    # Header & legend
    hdr = title or ("Layer %d  (z=%.2f mm)  mode=%s%s" % (
        layer, ld["z"], mode, ("  order=%s" % [f + 1 for f in ld["filaments"]]) if mode == "filament" else ""))
    dr.text((14, 10), hdr, fill=TEXT_COL)
    bar_end_x = _draw_scale_bar(dr, canvas_w, canvas_h, scale)

    if mode == "speed":
        legend = "Speed: %.0f (blue) .. %.0f mm/s (red)" % (sp_lo, sp_hi)
    elif mode == "flow":
        legend = "Flow: %.1f (blue) .. %.1f mm3/s (red)" % (fl_lo, fl_hi)
    elif mode == "support":
        legend = "Green>=70% Yellow 30-70% Red<30%(air) Grey=L(N-1)"
    elif mode == "seam":
        legend = "Green=start Cyan=scarf Red X=open"
    elif mode == "filament":
        legend = "Filaments order: %s" % [f + 1 for f in ld["filaments"]]
    else:
        legend = "Orange=Outer Yellow=Inner Blue=Overhang Cyan=Bridge Red=Top Grey=L(N-1)"
    dr.text((bar_end_x, canvas_h - 24), legend, fill=MUTED)
    return im


def render_finding_sheet(parsed, finding, size=1200):
    """2x2 diagnostic contact sheet for a single lint finding."""
    half = size // 2
    ln = finding["layer"]
    fbox = finding["bbox"]
    obj = finding.get("object") or None
    # Ensure at least a 10x10 mm crop around point findings
    cx, cy = (fbox[0] + fbox[2]) / 2.0, (fbox[1] + fbox[3]) / 2.0
    rad = max(5.0, (fbox[2] - fbox[0]) * 0.8, (fbox[3] - fbox[1]) * 0.8)
    zbox = (cx - rad, cy - rad, cx + rad, cy + rad)

    p1 = render_layer(parsed, ln, mode="feature", obj=obj, ghost_prev=True, show_seams=False,
                      size=half, highlight_bbox=fbox, title="%s Overview (L%d z=%.2f)" % (finding["id"], ln, finding["z"]))
    p2 = render_layer(parsed, ln, mode="feature", bbox=zbox, ghost_prev=True, show_seams=True,
                      size=half, title="Zoom: Feature + Layer N-1 ghost + Seams")
    p3 = render_layer(parsed, ln, mode="support", bbox=zbox, ghost_prev=True, show_seams=False,
                      size=half, title="Zoom: Support Overlap (red = over air)")
    p4 = render_layer(parsed, ln, mode="speed", bbox=zbox, ghost_prev=True, show_seams=True,
                      size=half, title="Zoom: Speed Heatmap + Seams")

    h_top = max(p1.height, p2.height)
    h_bot = max(p3.height, p4.height)
    bar_h = 34
    sheet = Image.new("RGB", (half * 2, bar_h + h_top + h_bot), BG)
    dr = ImageDraw.Draw(sheet)
    dr.text((14, 10), "[%s %s] %s" % (finding["id"], finding["severity"].upper(), finding["summary"][:135]),
            fill=(255, 195, 90))
    sheet.paste(p1, (0, bar_h))
    sheet.paste(p2, (half, bar_h))
    sheet.paste(p3, (0, bar_h + h_top))
    sheet.paste(p4, (half, bar_h + h_top))
    return sheet


def render_diff(old_parsed, new_parsed, layer, bbox=None, size=1200):
    """Side-by-side Layer K visual comparison (Before | After)."""
    half = size // 2
    b_old = _filter_bbox(old_parsed, layer, bbox=bbox, pad_mm=2.0)
    b_new = _filter_bbox(new_parsed, layer, bbox=bbox, pad_mm=2.0)
    shared = (min(b_old[0], b_new[0]), min(b_old[1], b_new[1]),
              max(b_old[2], b_new[2]), max(b_old[3], b_new[3]))
    p1 = render_layer(old_parsed, layer, mode="feature", bbox=shared, size=half, title="BEFORE  L%d" % layer)
    p2 = render_layer(new_parsed, layer, mode="feature", bbox=shared, size=half, title="AFTER   L%d" % layer)
    out = Image.new("RGB", (half * 2, max(p1.height, p2.height)), BG)
    out.paste(p1, (0, 0))
    out.paste(p2, (half, 0))
    return out


def export_html(parsed, lint_report, out_html, max_layers=80):
    """Write a lightweight self-contained HTML Canvas viewer with layer slider and clickable finding pins."""
    lnums = parsed["layer_nums"]
    if len(lnums) > max_layers:
        # Always include finding layers + evenly spaced layers
        flayers = {f["layer"] for f in lint_report.get("findings") or []}
        step = max(1, len(lnums) // max_layers)
        keep = sorted(set(lnums[::step]) | flayers | {lnums[0], lnums[-1]})
    else:
        keep = lnums

    feat_ids = list(FEATURE_COLORS.keys())
    feat_map = {k: i for i, k in enumerate(feat_ids)}
    layer_payload = {}
    for ln in keep:
        ld = parsed["layers"][ln]
        # Compact array: [x0, y0, x1, y1, feat_id, speed_int, fil_idx]
        segs_out = []
        for s in ld["segs"]:
            if s[SEG_FEAT] in ("Custom",):
                continue
            segs_out.append([round(s[SEG_X0], 2), round(s[SEG_Y0], 2),
                             round(s[SEG_X1], 2), round(s[SEG_Y1], 2),
                             feat_map.get(s[SEG_FEAT], -1), int(round(s[SEG_SPEED])), s[SEG_FIL]])
        layer_payload[str(ln)] = {"z": ld["z"], "segs": segs_out}

    data = {
        "file": parsed["file"],
        "bbox": [round(v, 2) for v in parsed["bbox"]],
        "layers": keep,
        "layer_data": layer_payload,
        "feat_colors": ["#%02X%02X%02X" % FEATURE_COLORS[k] for k in feat_ids],
        "fil_colors": parsed["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
        "findings": lint_report.get("findings") or [],
    }
    html = """<!doctype html><html><head><meta charset="utf-8"><title>gcode-view</title>
<style>body{margin:0;background:#14161a;color:#e8ecf2;font:13px system-ui,sans-serif;display:flex;height:100vh}
#side{width:340px;overflow:auto;padding:12px;border-right:1px solid #2b303a}
#main{flex:1;display:flex;flex-direction:column}#bar{padding:8px 12px;border-bottom:1px solid #2b303a;display:flex;gap:10px;align-items:center}
canvas{flex:1;width:100%;height:100%}.f{padding:6px 8px;margin:4px 0;background:#1e222a;border-radius:4px;cursor:pointer;border-left:3px solid #f5c82d}
.f.error{border-left-color:#ff4545}.f:hover{background:#282e39}button{background:#282e39;color:#e8ecf2;border:1px solid #3c4454;padding:4px 8px;border-radius:4px;cursor:pointer}
</style></head><body><div id="side"><h3 style="margin:0 0 8px">Findings</h3><div id="flist"></div></div>
<div id="main"><div id="bar"><label>Layer <input id="sl" type="range" min="0" value="0"></label><span id="lbl"></span>
<select id="mode"><option value="feature">Feature</option><option value="speed">Speed</option><option value="filament">Filament</option></select>
<button id="reset">Reset Zoom</button></div><canvas id="c"></canvas></div>
<script>const D=__DATA__;const cv=document.getElementById('c'),ctx=cv.getContext('2d'),sl=document.getElementById('sl'),
lbl=document.getElementById('lbl'),md=document.getElementById('mode'),fl=document.getElementById('flist');
sl.max=Math.max(0,D.layers.length-1);let view=[...D.bbox],hi=null;
function draw(){cv.width=cv.clientWidth;cv.height=cv.clientHeight;const ln=D.layers[+sl.value],ld=D.layer_data[String(ln)];
lbl.textContent='L'+ln+' (z='+ld.z+' mm)';ctx.fillStyle='#14161a';ctx.fillRect(0,0,cv.width,cv.height);
const pad=2,x0=view[0]-pad,y0=view[1]-pad,x1=view[2]+pad,y1=view[3]+pad,sc=Math.min((cv.width-20)/(x1-x0),(cv.height-20)/(y1-y0));
const ox=10+((cv.width-20)-(x1-x0)*sc)/2,oy=10+((cv.height-20)-(y1-y0)*sc)/2;
const px=x=>ox+(x-x0)*sc,py=y=>oy+(y1-y)*sc;
const pi=+sl.value-1;if(pi>=0){const pld=D.layer_data[String(D.layers[pi])];ctx.strokeStyle='#3e444e';ctx.lineWidth=Math.max(1,0.4*sc);
ctx.beginPath();for(const s of pld.segs){ctx.moveTo(px(s[0]),py(s[1]));ctx.lineTo(px(s[2]),py(s[3]));}ctx.stroke();}
ctx.lineWidth=Math.max(1,0.42*sc);const m=md.value;
for(const s of ld.segs){if(m==='feature')ctx.strokeStyle=D.feat_colors[s[4]]||'#bbb';
else if(m==='filament')ctx.strokeStyle=D.fil_colors[s[6]]||'#ddd';
else{const t=Math.min(1,Math.max(0,(s[5]-15)/200));ctx.strokeStyle='hsl('+(220-220*t)+',90%,55%)';}
ctx.beginPath();ctx.moveTo(px(s[0]),py(s[1]));ctx.lineTo(px(s[2]),py(s[3]));ctx.stroke();}
if(hi){ctx.strokeStyle='#ff3737';ctx.lineWidth=2;ctx.strokeRect(px(hi[0]),py(hi[3]),(hi[2]-hi[0])*sc,(hi[3]-hi[1])*sc);}}
D.findings.forEach(f=>{const d=document.createElement('div');d.className='f '+f.severity;
d.textContent=f.id+' ['+f.category+'] '+f.summary;d.onclick=()=>{const i=D.layers.indexOf(f.layer);if(i>=0)sl.value=i;
const b=f.bbox,cx=(b[0]+b[2])/2,cy=(b[1]+b[3])/2,r=Math.max(6,(b[2]-b[0])*1.2,(b[3]-b[1])*1.2);view=[cx-r,cy-r,cx+r,cy+r];hi=b;draw();};fl.appendChild(d);});
sl.oninput=md.onchange=draw;document.getElementById('reset').onclick=()=>{view=[...D.bbox];hi=null;draw();};window.onresize=draw;draw();
</script></body></html>"""
    with open(out_html, "w") as f:
        f.write(html.replace("__DATA__", json.dumps(data, separators=(",", ":"))))
    return out_html
