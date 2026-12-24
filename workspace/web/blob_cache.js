// Persistent IndexedDB binary cache with LRU byte-budget eviction (auto-invalidated by content signature!)
// Falls back cleanly to network-only if IndexedDB is unavailable (e.g. strict private mode).

export const CACHE_SCHEMA_VER = 'v14';

export const blobCache = (() => {
  let dbPromise = null;
  const open = () => {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open('bam_workspace_blobs', 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return dbPromise;
  };
  const byteSizeOf = (val) => {
    if (!val) return 0;
    if (typeof val.byteLength === 'number') return val.byteLength;
    try { return JSON.stringify(val).length * 2; } catch (_) { return 4096; }
  };
  const enforceLruBudget = async (db, keepKey) => {
    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    const maxTotalBytes = isMob ? (220 * 1024 * 1024) : (520 * 1024 * 1024);
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(['blobs', 'meta'], 'readwrite');
        const bStore = tx.objectStore('blobs');
        const mStore = tx.objectStore('meta');
        const entries = [];
        const curReq = mStore.openCursor();
        curReq.onsuccess = () => {
          const cur = curReq.result;
          if (cur) {
            const v = cur.value || {};
            entries.push({ key: cur.key, bytes: v.bytes || 0, ts: v.ts || 0 });
            cur.continue();
          } else {
            let total = entries.reduce((acc, e) => acc + e.bytes, 0);
            if (total > maxTotalBytes) {
              entries.sort((a, b) => a.ts - b.ts);
              for (const e of entries) {
                if (total <= maxTotalBytes) break;
                if (e.key === keepKey) continue;
                bStore.delete(e.key);
                mStore.delete(e.key);
                total -= e.bytes;
              }
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  };
  return {
    async get(key) {
      if (!key) return null;
      const db = await open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('blobs', 'readonly');
          const req = tx.objectStore('blobs').get(key);
          req.onsuccess = () => {
            const val = req.result ?? null;
            if (val != null) {
              try {
                const mtx = db.transaction('meta', 'readwrite');
                mtx.objectStore('meta').put({ bytes: byteSizeOf(val), ts: Date.now() }, key);
              } catch (_) {}
            }
            resolve(val);
          };
          req.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      });
    },
    async set(key, val) {
      if (!key || val == null) return;
      const db = await open();
      if (!db) return;
      const bytes = byteSizeOf(val);
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(['blobs', 'meta'], 'readwrite');
          tx.objectStore('blobs').put(val, key);
          tx.objectStore('meta').put({ bytes, ts: Date.now() }, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
      enforceLruBudget(db, key);
    },
    async prune(keepTokens = []) {
      const db = await open();
      if (!db) return;
      const tokens = keepTokens.filter(Boolean);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(['blobs', 'meta'], 'readwrite');
          const store = tx.objectStore('blobs');
          const mStore = tx.objectStore('meta');
          const req = store.getAllKeys();
          req.onsuccess = () => {
            const keys = req.result || [];
            // Purge old schema versions immediately so upgraded caches don't waste phone storage!
            for (const k of keys) {
              const ks = String(k);
              if (!ks.includes(`:${CACHE_SCHEMA_VER}:`)) {
                store.delete(k);
                mStore.delete(k);
              }
            }
            if (keys.length > 220) {
              for (const k of keys) {
                const ks = String(k);
                if (!tokens.some((tok) => ks.includes(tok))) {
                  store.delete(k);
                  mStore.delete(k);
                }
              }
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
    },
  };
})();

export function buildPlateKey(st, forceHasSlice = null) {
  if (!st?.has_print_world) return null;
  const hasSlice = forceHasSlice != null ? (forceHasSlice ? 1 : 0) : (st.has_slice ? 1 : 0);
  return `${st.active_plate_id || ''}|${st.plate || 1}|${st.print_file || ''}|${st.print_sig || ''}|${hasSlice}|${st.slice_cache_key || ''}|${st.slice_version || 0}`;
}

export function withVersionParam(url, ver) {
  if (!ver) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${encodeURIComponent(`${CACHE_SCHEMA_VER}_${ver}`)}`;
}

export async function cachedJson(cacheKey, url, ver = '', signal = null) {
  if (cacheKey) {
    const hit = await blobCache.get(cacheKey);
    if (hit) return hit;
  }
  if (signal?.aborted) return null;
  try {
    const r = await fetch(withVersionParam(url, ver), signal ? { signal } : undefined);
    if (!r.ok) return null;
    const data = await r.json();
    if (cacheKey && !signal?.aborted) blobCache.set(cacheKey, data);
    return data;
  } catch (_) {
    return null;
  }
}

export async function cachedBuffer(cacheKey, url, ver = '', signal = null) {
  if (cacheKey) {
    const hit = await blobCache.get(cacheKey);
    if (hit && hit.byteLength > 0) return hit;
  }
  const fetchUrl = withVersionParam(url, ver);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) return null;
    try {
      const r = await fetch(fetchUrl, signal ? { signal } : undefined);
      if (r.ok) {
        const ab = await r.arrayBuffer();
        const maxCacheBytes = (typeof window !== 'undefined' && window.innerWidth <= 900)
          ? (96 * 1024 * 1024)
          : (192 * 1024 * 1024);
        if (cacheKey && !signal?.aborted && ab.byteLength > 0 && ab.byteLength <= maxCacheBytes) {
          blobCache.set(cacheKey, ab);
        }
        return ab;
      }
    } catch (_) {
      if (signal?.aborted) return null;
    }
    await new Promise((res) => setTimeout(res, 120 * (attempt + 1)));
  }
  return null;
}

export function loadCachedThumb(kind, sig) {
  if (!sig) return null;
  try {
    const raw = localStorage.getItem(`bam_thumb_${kind}`);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && obj.sig === sig && obj.url) ? obj.url : null;
  } catch (_) {
    return null;
  }
}

export function saveCachedThumb(kind, sig, url) {
  if (!sig || !url) return;
  try {
    localStorage.setItem(`bam_thumb_${kind}`, JSON.stringify({ sig, url }));
  } catch (_) {}
}
