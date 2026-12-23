// Shared UI utilities for bam-studio web modules (zero-build ES module).

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeCssColor(val, fallback = '#888888') {
  const s = String(val ?? '').trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
  if (/^linear-gradient\(135deg,\s*#[0-9a-fA-F]{3,8},\s*#[0-9a-fA-F]{3,8}\)$/.test(s)) return s;
  return fallback;
}

export function safeClassToken(val) {
  return String(val ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function fmtDuration(sec, { empty = null, minMinutes = false } = {}) {
  if (sec == null || Number.isNaN(Number(sec))) {
    return empty !== null ? empty : '0s';
  }
  const num = Number(sec);
  if (empty !== null && num <= 0 && !minMinutes) {
    return empty;
  }
  const s = Math.max(0, Math.round(num));
  if (minMinutes) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
  }
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return r > 0 && m < 10 ? `${m}m ${r}s` : `${m}m`;
}

export function fmtBytes(bytes, { emptyZero = false, decimalKb = false } = {}) {
  const n = Math.max(0, Number(bytes) || 0);
  if (emptyZero && n === 0) return '';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return decimalKb ? `${(n / 1024).toFixed(1)} KB` : `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

export function fmtRelTime(sec, nowMs = Date.now()) {
  if (!sec) return '';
  const diff = Math.max(0, Math.floor(nowMs / 1000) - Number(sec));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  try {
    return new Date(Number(sec) * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch (_) {
    return '';
  }
}

export function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) * 1000);
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function acceptRevision(tracker, nextBootId, nextRev) {
  if (!tracker || typeof nextRev !== 'number' || !Number.isFinite(nextRev)) return true;
  const bootId = nextBootId ? String(nextBootId) : '';
  if (bootId && tracker.retiredBoots?.has(bootId)) {
    return false;
  }
  if (bootId && tracker.bootId && bootId !== tracker.bootId) {
    if (!(tracker.retiredBoots instanceof Set)) {
      Object.defineProperty(tracker, 'retiredBoots', {
        value: new Set(),
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    tracker.retiredBoots.add(tracker.bootId);
    tracker.bootId = bootId;
    tracker.rev = nextRev;
    return true;
  }
  if (typeof tracker.rev === 'number' && Number.isFinite(tracker.rev) && nextRev < tracker.rev) {
    return false;
  }
  if (bootId) tracker.bootId = bootId;
  tracker.rev = nextRev;
  return true;
}

export function expandRigidObjectIds(ids, partsMeta) {
  const input = [];
  const seenInput = new Set();
  if (ids) {
    for (const id of ids) {
      if (id == null || id === '' || seenInput.has(id)) continue;
      seenInput.add(id);
      input.push(id);
    }
  }
  if (!input.length || !partsMeta) return input;

  const entries = [];
  if (partsMeta instanceof Map) {
    for (const [key, val] of partsMeta.entries()) {
      const m = val && typeof val === 'object' && val.meta ? val.meta : val;
      const id = m?.id ?? key;
      if (id != null && id !== '') entries.push([id, m?.object_id]);
    }
  } else if (typeof partsMeta[Symbol.iterator] === 'function') {
    for (const item of partsMeta) {
      if (!item || typeof item !== 'object') continue;
      const m = item.meta || item;
      if (m.id != null && m.id !== '') entries.push([m.id, m.object_id]);
    }
  } else if (typeof partsMeta === 'object') {
    for (const [key, val] of Object.entries(partsMeta)) {
      const m = val && typeof val === 'object' && val.meta ? val.meta : val;
      const id = m?.id ?? key;
      if (id != null && id !== '') entries.push([id, m?.object_id]);
    }
  }
  if (!entries.length) return input;

  const byId = new Map(entries);
  const selectedOids = new Set();
  for (const id of input) {
    const oid = byId.get(id);
    if (oid != null && String(oid) !== '') selectedOids.add(String(oid));
  }
  if (!selectedOids.size) return input;

  const out = [...input];
  const seen = new Set(input);
  for (const [id, oid] of entries) {
    if (oid != null && selectedOids.has(String(oid)) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function translateCameraTargetRigid(camPos, target, nextTarget) {
  const nx = Number(nextTarget.x);
  const ny = Number(nextTarget.y);
  const nz = Number(nextTarget.z);
  const dx = nx - Number(target.x);
  const dy = ny - Number(target.y);
  const dz = nz - Number(target.z);
  return {
    pos: {
      x: Number(camPos.x) + dx,
      y: Number(camPos.y) + dy,
      z: Number(camPos.z) + dz,
    },
    target: {
      x: nx,
      y: ny,
      z: nz,
    },
  };
}

export function showToast(msg, opts = 2400) {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('toast');
  if (!el) return;
  const cfg = typeof opts === 'number' ? { ms: opts } : (opts || {});
  const hasUndo = typeof cfg.onUndo === 'function';
  const ms = cfg.ms ?? (hasUndo ? 5200 : 2400);
  clearTimeout(el._toastTimer);
  el._toastTimer = null;
  if (hasUndo) {
    el.innerHTML = '';
    const sp = document.createElement('span');
    sp.textContent = String(msg ?? '');
    const btn = document.createElement('button');
    btn.className = 'toast-undo-btn';
    btn.textContent = cfg.undoLabel || 'Undo';
    btn.onclick = () => {
      clearTimeout(el._toastTimer);
      el._toastTimer = null;
      el.classList.add('hidden');
      cfg.onUndo();
    };
    el.appendChild(sp);
    el.appendChild(btn);
  } else {
    el.textContent = String(msg ?? '');
  }
  el.classList.remove('hidden');
  el._toastTimer = setTimeout(() => {
    el._toastTimer = null;
    el.classList.add('hidden');
  }, ms);
}
