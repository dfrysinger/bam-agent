// 2D Slice Explorer — interactive pan/zoom/scrub Canvas renderer with Bambu feature parity,
// Layer N-1 ghost underlay, Support Overlap overlay, seam markers, and shared pins.

function heatColor(val, lo, hi) {
  const t = hi <= lo ? 0 : Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
  const stops = [[40, 95, 245], [30, 215, 235], [65, 220, 95], [245, 215, 45], [245, 55, 45]];
  const pos = t * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(pos));
  const f = pos - i;
  const a = stops[i], b = stops[i + 1];
  const r = Math.round(a[0] + (b[0] - a[0]) * f);
  const g = Math.round(a[1] + (b[1] - a[1]) * f);
  const bl = Math.round(a[2] + (b[2] - a[2]) * f);
  return `rgb(${r},${g},${bl})`;
}

export class SliceView {
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks;
    this.meta = null;
    this.layerCache = new Map(); // key `${ln}_${supp}` -> payload
    this.currentLayer = 1;
    this.colorMode = 'feature';
    this.showGhost = true;
    this.showSeams = true;
    this.showTravels = false;
    this.viewBbox = [0, 0, 256, 256];
    this.highlightBbox = null;
    this.pins = [];
    this.previewPin = null;
    this.activePinId = null;
    this.maxSegCount = null; // null = draw full layer; number = progression scrub limit
    this._dragging = false;
    this._dragStart = null;
    this._dragBbox = null;
    this._rightDown = null;
    this._lastTransform = null;
    this._bindEvents();
  }

  _bindEvents() {
    const cv = this.canvas;
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!this._lastTransform) return;
      const rect = cv.getBoundingClientRect();
      const [wx, wy] = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const factor = e.deltaY < 0 ? 0.82 : 1.22;
      const [x0, y0, x1, y1] = this.viewBbox;
      const nw = Math.max(1.5, Math.min(400, (x1 - x0) * factor));
      const nh = Math.max(1.5, Math.min(400, (y1 - y0) * factor));
      const rx = (wx - x0) / Math.max(1e-6, x1 - x0);
      const ry = (wy - y0) / Math.max(1e-6, y1 - y0);
      this.viewBbox = [wx - rx * nw, wy - ry * nh, wx + (1 - rx) * nw, wy + (1 - ry) * nh];
      this.draw();
      this.cb.onViewportChange(this.viewBbox);
    }, { passive: false });

    cv.addEventListener('contextmenu', (e) => e.preventDefault());

    cv.addEventListener('mousedown', (e) => {
      if (e.button === 2) {
        this._rightDown = [e.clientX, e.clientY];
        return;
      }
      if (e.button !== 0) return;
      this._dragging = true;
      this._dragStart = [e.clientX, e.clientY];
      this._dragBbox = [...this.viewBbox];
    });

    cv.addEventListener('mouseup', (e) => {
      if (e.button === 2 && this._rightDown) {
        const dist = Math.hypot(e.clientX - this._rightDown[0], e.clientY - this._rightDown[1]);
        this._rightDown = null;
        if (dist <= 5) {
          const info = this.pickPinAtClient(e.clientX, e.clientY);
          if (info) this.cb.onDropPin(info);
        }
        return;
      }
      if (e.button === 0 && this._dragStart) {
        const dist = Math.hypot(e.clientX - this._dragStart[0], e.clientY - this._dragStart[1]);
        if (dist <= 5) {
          const hit = this._hitPinAtClient(e.clientX, e.clientY);
          if (hit && this.cb.onSelectPin) {
            this.cb.onSelectPin(hit.pin, hit.screenX, hit.screenY);
          } else if (this.cb.onPickSliceMove) {
            const mv = this._pickMoveAtClient(e.clientX, e.clientY);
            if (mv) this.cb.onPickSliceMove(mv);
          }
        }
      }
    });

    cv.addEventListener('dblclick', () => this.resetZoom());

    window.addEventListener('mousemove', (e) => {
      const rect = cv.getBoundingClientRect();
      if (this._lastTransform && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
        const [wx, wy] = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
        this.cb.onHoverCoords(wx, wy);
        if (!this._dragging) {
          cv.style.cursor = this._hitPinAtClient(e.clientX, e.clientY) ? 'pointer' : '';
        }
      }
      if (!this._dragging || !this._lastTransform) return;
      const dxPx = e.clientX - this._dragStart[0];
      const dyPx = e.clientY - this._dragStart[1];
      const sc = this._lastTransform.scale;
      const [x0, y0, x1, y1] = this._dragBbox;
      this.viewBbox = [x0 - dxPx / sc, y0 + dyPx / sc, x1 - dxPx / sc, y1 + dyPx / sc];
      this.draw();
    });

    window.addEventListener('mouseup', () => {
      if (this._dragging) {
        this._dragging = false;
        this.cb.onViewportChange(this.viewBbox);
      }
    });
  }

  setMeta(meta) {
    this.meta = meta;
    this.layerCache.clear();
    this.highlightBbox = null;
    if (meta?.bbox) this.viewBbox = [...meta.bbox];
  }

  resetZoom() {
    if (this.meta?.bbox) {
      this.viewBbox = [...this.meta.bbox];
      this.highlightBbox = null;
      this.draw();
      this.cb.onViewportChange(this.viewBbox);
    }
  }

  zoomToBbox(box, padRatio = 0.6) {
    if (!box || box.length !== 4) return;
    const cx = (box[0] + box[2]) / 2;
    const cy = (box[1] + box[3]) / 2;
    const rad = Math.max(5, (box[2] - box[0]) * (0.5 + padRatio), (box[3] - box[1]) * (0.5 + padRatio));
    this.viewBbox = [cx - rad, cy - rad, cx + rad, cy + rad];
    this.highlightBbox = [...box];
    this.draw();
    this.cb.onViewportChange(this.viewBbox);
  }

  async _fetchLayer(ln, needSupport = false) {
    const key = `${ln}_${needSupport ? 1 : 0}`;
    if (this.layerCache.has(key)) return this.layerCache.get(key);
    const r = await fetch(`/api/slice/layer/${ln}?support=${needSupport ? 1 : 0}`);
    if (!r.ok) return null;
    const data = await r.json();
    this.layerCache.set(key, data);
    return data;
  }

  setLayerProgress(segCount) {
    this.maxSegCount = segCount == null ? null : Math.max(0, segCount);
    this.draw();
  }

  async setLayer(ln, opts = {}) {
    if (!this.meta) return;
    if (ln !== this.currentLayer && opts.keepProgress !== true) this.maxSegCount = null;
    this.currentLayer = ln;
    if (opts.colorMode) this.colorMode = opts.colorMode;
    if (opts.showGhost !== undefined) this.showGhost = opts.showGhost;
    if (opts.showSeams !== undefined) this.showSeams = opts.showSeams;
    if (opts.showTravels !== undefined) this.showTravels = opts.showTravels;
    if (opts.bbox && opts.bbox.length === 4) this.viewBbox = [...opts.bbox];
    await this._fetchLayer(ln, this.colorMode === 'support');
    const idx = this.meta.layers.indexOf(ln);
    if (this.showGhost && idx > 0) {
      await this._fetchLayer(this.meta.layers[idx - 1], false);
    }
    this.draw();
  }

  screenToWorld(sx, sy) {
    const t = this._lastTransform;
    if (!t) return [0, 0];
    return [t.x0 + (sx - t.ox) / t.scale, t.y1 - (sy - t.oy) / t.scale];
  }

  projectPinToClient(pin) {
    const t = this._lastTransform;
    if (!t || !pin || pin.x == null || pin.y == null) return null;
    const rect = this.canvas.getBoundingClientRect();
    return {
      screenX: rect.left + t.ox + (pin.x - t.x0) * t.scale,
      screenY: rect.top + t.oy + (t.y1 - pin.y) * t.scale,
      inView: true,
    };
  }

  _hitPinAtClient(clientX, clientY, maxPx = 14) {
    if (!this._lastTransform) return null;
    let best = null, bestD = maxPx;
    for (const pin of this.pins || []) {
      if (pin.mode !== 'slice' || pin.layer !== this.currentLayer || pin.x == null || pin.y == null) continue;
      const p = this.projectPinToClient(pin);
      if (!p) continue;
      const d = Math.hypot(p.screenX - clientX, p.screenY - clientY);
      if (d <= bestD) { bestD = d; best = { pin, screenX: p.screenX, screenY: p.screenY }; }
    }
    return best;
  }

  _pickMoveAtClient(clientX, clientY) {
    if (!this._lastTransform || !this.meta) return null;
    const ld = this.layerCache.get(`${this.currentLayer}_${this.colorMode === 'support' ? 1 : 0}`)
      || this.layerCache.get(`${this.currentLayer}_0`);
    if (!ld || !ld.segs?.length) return null;
    const rect = this.canvas.getBoundingClientRect();
    const [wx, wy] = this.screenToWorld(clientX - rect.left, clientY - rect.top);
    const tol = Math.max(0.8, 12 / Math.max(1, this._lastTransform.scale));
    let bestD2 = tol * tol;
    let bestIdx = -1;
    for (let i = 0; i < ld.segs.length; i++) {
      const s = ld.segs[i];
      const vx = s[2] - s[0], vy = s[3] - s[1];
      const lenSq = vx * vx + vy * vy;
      const t = lenSq < 1e-8 ? 0 : Math.max(0, Math.min(1, ((wx - s[0]) * vx + (wy - s[1]) * vy) / lenSq));
      const dx = wx - (s[0] + t * vx), dy = wy - (s[1] + t * vy);
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
    }
    if (bestIdx < 0) return null;
    return { layer: this.currentLayer, segInLayer: bestIdx + 1 };
  }

  setActivePin(pinId) {
    this.activePinId = pinId || null;
    this.draw();
  }

  _pinInfoAtClient(clientX, clientY) {
    if (!this._lastTransform || !this.meta) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    const [wx, wy] = this.screenToWorld(clientX - rect.left, clientY - rect.top);
    const z = this.meta?.layer_z?.[String(this.currentLayer)] ?? 0;
    const x = +wx.toFixed(2), y = +wy.toFixed(2);
    return {
      mode: 'slice',
      layer: this.currentLayer,
      x, y, z,
      title: `Layer ${this.currentLayer} (${x}, ${y})`,
      screenX: clientX,
      screenY: clientY,
    };
  }

  previewPinAtClient(clientX, clientY) {
    const info = this._pinInfoAtClient(clientX, clientY);
    this.previewPin = info ? { x: info.x, y: info.y } : null;
    this.draw();
    return info;
  }

  pickPinAtClient(clientX, clientY) {
    const info = this._pinInfoAtClient(clientX, clientY);
    this.previewPin = info ? { x: info.x, y: info.y } : null;
    this.draw();
    return info;
  }

  clearPinPreview() {
    if (this.previewPin) {
      this.previewPin = null;
      this.draw();
    }
  }

  draw() {
    if (!this.meta) return;
    const cv = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = cv.clientWidth || 800;
    const cssH = cv.clientHeight || 600;
    if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
      cv.width = Math.round(cssW * dpr);
      cv.height = Math.round(cssH * dpr);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#14161a';
    ctx.fillRect(0, 0, cssW, cssH);

    const pad = 2.0;
    const [bx0, by0, bx1, by1] = this.viewBbox;
    const x0 = bx0 - pad, y0 = by0 - pad, x1 = bx1 + pad, y1 = by1 + pad;
    const spanX = Math.max(1, x1 - x0), spanY = Math.max(1, y1 - y0);
    const scale = Math.min((cssW - 32) / spanX, (cssH - 52) / spanY);
    const ox = 16 + ((cssW - 32) - spanX * scale) / 2;
    const oy = 14 + ((cssH - 52) - spanY * scale) / 2;
    this._lastTransform = { x0, y0, x1, y1, scale, ox, oy };
    const px = (x) => ox + (x - x0) * scale;
    const py = (y) => oy + (y1 - y) * scale;

    // Layer N-1 ghost underlay
    const idx = this.meta.layers.indexOf(this.currentLayer);
    if (this.showGhost && idx > 0) {
      const prev = this.layerCache.get(`${this.meta.layers[idx - 1]}_0`)
        || this.layerCache.get(`${this.meta.layers[idx - 1]}_1`);
      if (prev) {
        ctx.strokeStyle = '#3b414d';
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(1, 0.4 * scale);
        ctx.beginPath();
        for (const s of prev.segs) {
          ctx.moveTo(px(s[0]), py(s[1]));
          ctx.lineTo(px(s[2]), py(s[3]));
        }
        ctx.stroke();
      }
    }

    const ld = this.layerCache.get(`${this.currentLayer}_${this.colorMode === 'support' ? 1 : 0}`)
      || this.layerCache.get(`${this.currentLayer}_0`);
    if (!ld) return;

    // Travels
    if (this.showTravels && ld.travels) {
      ctx.strokeStyle = 'rgba(75,130,210,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const t of ld.travels) {
        ctx.moveTo(px(t[0]), py(t[1]));
        ctx.lineTo(px(t[2]), py(t[3]));
      }
      ctx.stroke();
    }

    // Heatmap bounds
    let spLo = 1e9, spHi = 0, flLo = 1e9, flHi = 0, tmLo = 1e9, tmHi = 0, wLo = 1e9, wHi = 0;
    if (this.colorMode === 'speed' || this.colorMode === 'flow' || this.colorMode === 'temp' || this.colorMode === 'width') {
      for (const s of ld.segs) {
        if (s[5] < spLo) spLo = s[5];
        if (s[5] > spHi) spHi = s[5];
        if (s[6] > 0 && s[6] < flLo) flLo = s[6];
        if (s[6] > flHi) flHi = s[6];
        if (s[11] > 0 && s[11] < tmLo) tmLo = s[11];
        if (s[11] > tmHi) tmHi = s[11];
        if (s[4] > 0 && s[4] < wLo) wLo = s[4];
        if (s[4] > wHi) wHi = s[4];
      }
      if (spLo > spHi) { spLo = 10; spHi = 200; }
      if (flLo > flHi) { flLo = 1; flHi = 18; }
      if (tmLo > tmHi) { tmLo = 190; tmHi = 230; }
      if (wLo > wHi) { wLo = 0.35; wHi = 0.55; }
    }

    const featCols = this.meta.feat_colors;
    const filCols = this.meta.filament_colours;
    ctx.lineCap = 'round';
    const segLimit = (this.maxSegCount == null || this.maxSegCount >= ld.segs.length)
      ? ld.segs.length : Math.max(0, this.maxSegCount);

    for (let si = 0; si < segLimit; si++) {
      const s = ld.segs[si];
      // [x0, y0, x1, y1, w, speed, flow, feat_i, fil, scarf, supp]
      let col = '#bbbbbb';
      if (this.colorMode === 'feature') {
        col = featCols[s[7]] || '#bbbbbb';
      } else if (this.colorMode === 'speed') {
        col = heatColor(s[5], spLo, spHi);
      } else if (this.colorMode === 'flow') {
        col = heatColor(s[6], flLo, flHi);
      } else if (this.colorMode === 'temp') {
        col = heatColor(s[11] || 220, tmHi > tmLo + 0.5 ? tmLo : tmLo - 20, tmHi > tmLo + 0.5 ? tmHi : tmLo + 20);
      } else if (this.colorMode === 'fan') {
        col = heatColor(s[12] || 0, 0, 100);
      } else if (this.colorMode === 'width') {
        col = heatColor(s[4], wLo, wHi);
      } else if (this.colorMode === 'filament') {
        col = filCols[s[8]] || '#dcdcdc';
        if (col.toLowerCase() === '#000000' || col.toLowerCase() === '#161616') col = '#7a808d';
      } else if (this.colorMode === 'support') {
        col = s[10] === 2 ? '#37dc5f' : (s[10] === 1 ? '#f5c82d' : (s[10] === 0 ? '#ff3232' : '#637369'));
      } else if (this.colorMode === 'seam') {
        col = s[9] ? '#28ebf5' : (s[7] === 0 ? '#f09141' : '#6e737d');
      }
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, s[4] * scale);
      ctx.beginPath();
      ctx.moveTo(px(s[0]), py(s[1]));
      ctx.lineTo(px(s[2]), py(s[3]));
      ctx.stroke();
    }

    // Active nozzle indicator when scrubbing layer progression in 2D
    if (this.maxSegCount != null && this.maxSegCount < ld.segs.length && ld.segs.length > 0) {
      const cur = segLimit > 0 ? ld.segs[segLimit - 1] : ld.segs[0];
      const nx = px(segLimit > 0 ? cur[2] : cur[0]);
      const ny = py(segLimit > 0 ? cur[3] : cur[1]);
      ctx.strokeStyle = '#ffe066';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(nx, ny, 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#f0a830';
      ctx.beginPath();
      ctx.arc(nx, ny, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Seam start/end markers
    if ((this.showSeams || this.colorMode === 'seam') && ld.seams) {
      const r = Math.max(3, Math.min(6, scale * 0.35));
      for (const sm of ld.seams) {
        const sx = px(sm[0]), sy = py(sm[1]);
        ctx.fillStyle = sm[4] ? '#28f5ff' : '#32ff6e';
        ctx.strokeStyle = '#000';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (sm[5]) {
          const ex = px(sm[2]), ey = py(sm[3]);
          ctx.strokeStyle = '#ff4141';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(ex - r, ey - r); ctx.lineTo(ex + r, ey + r);
          ctx.moveTo(ex - r, ey + r); ctx.lineTo(ex + r, ey - r);
          ctx.stroke();
        }
      }
    }

    // Highlight box
    if (this.highlightBbox) {
      const [hx0, hy0, hx1, hy1] = this.highlightBbox;
      ctx.strokeStyle = '#ff3737';
      ctx.lineWidth = 2.5;
      ctx.strokeRect(px(hx0) - 4, py(hy1) - 4, (hx1 - hx0) * scale + 8, (hy1 - hy0) * scale + 8);
    }

    // Shared pins on this layer
    for (const pin of this.pins) {
      if (pin.mode !== 'slice' || pin.layer !== this.currentLayer || pin.x == null || pin.y == null) continue;
      const sx = px(pin.x), sy = py(pin.y);
      ctx.fillStyle = pin.author === 'agent' ? '#38d37b' : '#3da5ff';
      ctx.strokeStyle = pin.id === this.activePinId ? '#ffffff' : '#000';
      ctx.lineWidth = pin.id === this.activePinId ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, pin.id === this.activePinId ? 7.5 : 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#e6ebf2';
      ctx.font = 'bold 11px system-ui, sans-serif';
      const txt = pin.title || pin.note || '';
      ctx.fillText(`${pin.id}${txt ? ': ' + txt : ''}`, sx + 9, sy + 4);
    }

    // Active preview pin while dragging or composing inline note
    if (this.previewPin) {
      const sx = px(this.previewPin.x), sy = py(this.previewPin.y);
      ctx.fillStyle = 'rgba(82, 184, 255, 0.85)';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Scale bar & HUD footer
    const targetMm = (cssW * 0.12) / Math.max(scale, 1e-6);
    const choices = [0.5, 1, 2, 5, 10, 20, 50, 100];
    const mm = choices.reduce((best, c) => (Math.abs(c - targetMm) < Math.abs(best - targetMm) ? c : best), 10);
    const barPx = Math.min(cssW * 0.2, Math.max(28, mm * scale));
    const yBar = cssH - 16;
    ctx.strokeStyle = '#e6ebf2';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(16, yBar); ctx.lineTo(16 + barPx, yBar);
    ctx.moveTo(16, yBar - 4); ctx.lineTo(16, yBar + 4);
    ctx.moveTo(16 + barPx, yBar - 4); ctx.lineTo(16 + barPx, yBar + 4);
    ctx.stroke();
    ctx.fillStyle = '#e6ebf2';
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText(`${mm} mm`, 22 + barPx, yBar + 4);

    let legend = 'Orange=Outer  Yellow=Inner  Blue=Overhang  Cyan=Bridge  Red=Top';
    if (this.colorMode === 'support') legend = 'Green >=70%  Yellow 30-70%  Red <30% (air)  Grey=L(N-1)';
    else if (this.colorMode === 'speed') legend = `Speed: ${spLo.toFixed(0)} (blue) .. ${spHi.toFixed(0)} mm/s (red)`;
    else if (this.colorMode === 'flow') legend = `Flow: ${flLo.toFixed(1)} (blue) .. ${flHi.toFixed(1)} mm3/s (red)`;
    else if (this.colorMode === 'temp') legend = `Temp: ${tmLo.toFixed(0)} .. ${tmHi.toFixed(0)} °C`;
    else if (this.colorMode === 'fan') legend = 'Part Fan: 0% (blue) .. 100% (red)';
    else if (this.colorMode === 'width') legend = `Line Width: ${wLo.toFixed(2)} .. ${wHi.toFixed(2)} mm`;
    else if (this.colorMode === 'seam') legend = 'Green=start  Cyan=scarf ramp  Red X=open';
    else if (this.colorMode === 'filament') legend = `Filament order: [${(ld.filaments || []).join(', ')}]`;
    ctx.fillStyle = '#9aa5b8';
    ctx.fillText(`L${this.currentLayer} (z=${ld.z}mm)  |  ${legend}`, 92 + barPx, yBar + 4);
  }

  capturePngBlob() {
    this.draw();
    return new Promise((resolve) => this.canvas.toBlob((b) => resolve(b), 'image/png'));
  }
}
