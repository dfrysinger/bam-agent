// BamStudio Open Project Modal — Recent, Host Computer (with up to 10 Favorite Folders), & This Device

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtSize(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtRelTime(sec) {
  if (!sec) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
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

function shortenHome(p, home) {
  if (!p) return '';
  if (home && (p === home || p.startsWith(home + '/'))) {
    return '~' + p.slice(home.length);
  }
  return p;
}

const SVG_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const SVG_FILE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
const SVG_STAR_OUTLINE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
const SVG_STAR_FILLED = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

export function createOpenProjectUI(ctx) {
  const { $, toast, onProjectOpened, triggerDeviceFilePicker } = ctx;

  let isOpen = false;
  let activeTab = 'recent'; // 'recent' | 'host' | 'device'
  let recentItems = [];
  let fsData = null;
  let fsFilter = '';
  let fsLoading = false;
  let fsError = '';
  let openingPath = null;

  function modalEl() { return $('open-project-modal'); }
  function scrimEl() { return $('open-project-scrim'); }

  async function apiJson(url, opts = {}) {
    const r = await fetch(url, opts);
    const d = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!r.ok || d.ok === false) throw new Error(d.error || `Request failed (${r.status})`);
    return d;
  }

  async function loadRecent() {
    try {
      const d = await apiJson('/api/projects/recent');
      recentItems = d.recent || [];
    } catch (err) {
      recentItems = [];
      toast(`Could not load recent projects: ${err.message}`, 2400);
    }
    renderBody();
  }

  async function loadHostDir(path = null) {
    fsLoading = true;
    fsError = '';
    renderBody();
    try {
      const q = path ? `?path=${encodeURIComponent(path)}` : '';
      fsData = await apiJson(`/api/fs/list${q}`);
      fsError = fsData.folder_error || '';
      fsFilter = '';
    } catch (err) {
      fsError = err.message || 'Could not read folder';
    } finally {
      fsLoading = false;
    }
    renderBody();
  }

  async function openHostFile(filePath, displayName) {
    if (!filePath || openingPath) return;
    openingPath = filePath;
    renderBody();
    try {
      const d = await apiJson('/api/projects/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, world: 'print', append: true }),
      });
      close();
      if (d.state && onProjectOpened) await onProjectOpened(d.state);
      toast(`Opened ${displayName || filePath.split('/').pop()}`, 1800);
    } catch (err) {
      toast(`Open failed: ${err.message}`, 3000);
    } finally {
      openingPath = null;
      if (isOpen) renderBody();
    }
  }

  async function toggleFavoritePath(targetPath) {
    const p = String(targetPath || fsData?.path || '').trim();
    if (!p) return;
    const normFavs = (fsData?.favorites || []).map((f) => f.path);
    const isFav = Boolean(fsData?.is_favorite && p === fsData?.path) || normFavs.includes(p);
    try {
      if (isFav) {
        await apiJson('/api/fs/favorites', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: p }),
        });
        toast('Removed favorite folder', 1500);
      } else {
        await apiJson('/api/fs/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: p }),
        });
        toast('Saved favorite folder', 1600);
      }
      await loadHostDir(fsData?.path || p);
    } catch (err) {
      toast(err.message, 2600);
    }
  }

  async function removeFavorite(path) {
    try {
      const d = await apiJson('/api/fs/favorites', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (fsData) {
        fsData.favorites = d.favorites || [];
        fsData.is_favorite = fsData.favorites.some((f) => f.path === fsData.path);
      }
      renderBody();
      toast('Removed favorite folder', 1400);
    } catch (err) {
      toast(err.message, 2400);
    }
  }

  function renderTabs() {
    const m = modalEl();
    if (!m) return;
    m.querySelectorAll('.op-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    });
  }

  function renderRecentTab(body) {
    if (!recentItems.length) {
      body.innerHTML = `
        <div class="op-empty">
          <div class="op-empty-ico">📂</div>
          <strong>No recent projects yet</strong>
          <p>Open a <code>.3mf</code> or <code>.stl</code> from your host computer or upload one from this device.</p>
          <div class="op-empty-acts">
            <button class="op-cta" id="op-go-host" type="button">Browse Host Computer</button>
            <button class="op-btn" id="op-go-device" type="button">Choose from Device</button>
          </div>
        </div>
      `;
      body.querySelector('#op-go-host')?.addEventListener('click', () => setTab('host'));
      body.querySelector('#op-go-device')?.addEventListener('click', () => setTab('device'));
      return;
    }
    const home = fsData?.home || '';
    body.innerHTML = `
      <div class="op-list">
        ${recentItems.map((item) => {
          const busy = openingPath === item.path;
          const subDir = shortenHome(item.dir, home);
          const rel = fmtRelTime(item.last_opened);
          const plTxt = item.plate_count ? `${item.plate_count} plate${item.plate_count === 1 ? '' : 's'}` : '';
          const metaParts = [subDir, plTxt, rel].filter(Boolean).join(' · ');
          const badges = [
            item.is_open ? '<span class="op-pill open">Open</span>' : '',
            item.has_working_edits ? '<span class="op-pill edited">Edited</span>' : '',
            !item.exists ? '<span class="op-pill missing">Missing</span>' : '',
          ].join('');
          return `
            <div class="op-row ${!item.exists ? 'disabled' : ''} ${busy ? 'busy' : ''}" data-path="${escapeHtml(item.path)}" data-name="${escapeHtml(item.name)}">
              <span class="op-row-ico">${busy ? '<span class="pd-mini-spin"></span>' : SVG_FILE}</span>
              <div class="op-row-info">
                <div class="op-row-title"><span>${escapeHtml(item.name)}</span>${badges}</div>
                <div class="op-row-sub">${escapeHtml(metaParts)}</div>
              </div>
              <button class="op-row-del" data-del-path="${escapeHtml(item.path)}" title="Remove from Recent" aria-label="Remove from Recent">×</button>
            </div>
          `;
        }).join('')}
      </div>
    `;
    body.querySelectorAll('.op-row').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('.op-row-del')) return;
        if (row.classList.contains('disabled')) return;
        openHostFile(row.dataset.path, row.dataset.name);
      };
    });
    body.querySelectorAll('.op-row-del').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        try {
          const d = await apiJson('/api/projects/recent', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: btn.dataset.delPath }),
          });
          recentItems = d.recent || [];
          renderBody();
        } catch (err) {
          toast(err.message, 2200);
        }
      };
    });
  }

  function renderHostTab(body) {
    const curPath = fsData?.path || '';
    const home = fsData?.home || '';
    const presets = fsData?.presets || [];
    const favs = fsData?.favorites || [];
    const maxFavs = fsData?.max_favorites || 10;
    const isFav = Boolean(fsData?.is_favorite);
    const q = fsFilter.trim().toLowerCase();
    const dirs = (fsData?.dirs || []).filter((d) => !q || d.name.toLowerCase().includes(q));
    const files = (fsData?.files || []).filter((f) => !q || f.name.toLowerCase().includes(q));

    body.innerHTML = `
      <div class="op-host-controls">
        <form class="op-path-bar" id="op-path-form">
          <input id="op-path-input" class="op-path-input" type="text" value="${escapeHtml(shortenHome(curPath, home))}" placeholder="Enter folder path (e.g. ~/Downloads)" spellcheck="false" autocomplete="off" />
          <button class="op-btn" type="submit" title="Navigate to path">Go</button>
          <button class="op-fav-btn ${isFav ? 'on' : ''}" id="op-fav-btn" type="button" title="${isFav ? 'Remove from favorite folders' : `Save as favorite folder (${favs.length}/${maxFavs})`}" aria-label="Favorite folder">
            ${isFav ? SVG_STAR_FILLED : SVG_STAR_OUTLINE}
          </button>
        </form>
        <div class="op-shortcuts" id="op-shortcuts">
          ${presets.map((pr) => `
            <button class="op-chip ${pr.path === curPath ? 'on' : ''}" data-dir="${escapeHtml(pr.path)}" title="${escapeHtml(pr.path)}" type="button">${escapeHtml(pr.label)}</button>
          `).join('')}
          ${favs.map((fv) => `
            <span class="op-chip fav ${fv.path === curPath ? 'on' : ''}" data-dir="${escapeHtml(fv.path)}" title="${escapeHtml(fv.path)}">
              <button class="op-chip-go" data-dir="${escapeHtml(fv.path)}" type="button">★ ${escapeHtml(fv.label)}</button>
              <button class="op-chip-x" data-unfav="${escapeHtml(fv.path)}" title="Remove favorite" aria-label="Remove favorite" type="button">×</button>
            </span>
          `).join('')}
          <span class="op-fav-cap" title="Saved favorite folders">${favs.length}/${maxFavs} ★</span>
        </div>
        <input id="op-filter-input" class="op-filter-input" type="search" value="${escapeHtml(fsFilter)}" placeholder="Filter folders & models in this folder…" autocomplete="off" />
      </div>
      <div class="op-list" id="op-fs-list">
        ${fsLoading ? '<div class="op-loading"><span class="pd-mini-spin"></span><span>Reading folder…</span></div>' : ''}
        ${!fsLoading && fsError ? `<div class="op-error">${escapeHtml(fsError)}</div>` : ''}
        ${!fsLoading && !fsError && fsData?.parent ? `
          <div class="op-row op-dir" data-dir="${escapeHtml(fsData.parent)}">
            <span class="op-row-ico">↰</span>
            <div class="op-row-info"><div class="op-row-title">.. (Parent folder)</div></div>
          </div>
        ` : ''}
        ${!fsLoading && !fsError ? dirs.map((d) => `
          <div class="op-row op-dir" data-dir="${escapeHtml(d.path)}">
            <span class="op-row-ico dir">${SVG_FOLDER}</span>
            <div class="op-row-info"><div class="op-row-title">${escapeHtml(d.name)}</div></div>
            <span class="op-row-chev">›</span>
          </div>
        `).join('') : ''}
        ${!fsLoading && !fsError ? files.map((f) => {
          const busy = openingPath === f.path;
          const extBadge = (f.ext || '').replace(/^\./, '').toUpperCase();
          return `
            <div class="op-row op-file ${busy ? 'busy' : ''}" data-file="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}">
              <span class="op-row-ico file">${busy ? '<span class="pd-mini-spin"></span>' : SVG_FILE}</span>
              <div class="op-row-info">
                <div class="op-row-title">
                  <span>${escapeHtml(f.name)}</span>
                  <span class="op-pill ext">${escapeHtml(extBadge)}</span>
                  ${f.is_open ? '<span class="op-pill open">Open</span>' : ''}
                </div>
                <div class="op-row-sub">${escapeHtml([fmtSize(f.size), fmtRelTime(f.mtime)].filter(Boolean).join(' · '))}</div>
              </div>
            </div>
          `;
        }).join('') : ''}
        ${!fsLoading && !fsError && !dirs.length && !files.length ? `
          <div class="op-empty small">No matching folders or 3D project files (.3mf, .stl, .obj, .glb) here.</div>
        ` : ''}
      </div>
    `;

    const pathForm = body.querySelector('#op-path-form');
    const pathInput = body.querySelector('#op-path-input');
    pathForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = pathInput?.value.trim();
      if (val) loadHostDir(val);
    });
    body.querySelector('#op-fav-btn')?.addEventListener('click', () => {
      const typed = pathInput?.value.trim();
      const target = (typed && typed !== shortenHome(curPath, home)) ? typed : curPath;
      toggleFavoritePath(target);
    });
    body.querySelectorAll('.op-chip[data-dir]:not(.fav)').forEach((btn) => {
      btn.onclick = () => loadHostDir(btn.dataset.dir);
    });
    body.querySelectorAll('.op-chip-go').forEach((btn) => {
      btn.onclick = () => loadHostDir(btn.dataset.dir);
    });
    body.querySelectorAll('.op-chip-x').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        removeFavorite(btn.dataset.unfav);
      };
    });
    const filterInp = body.querySelector('#op-filter-input');
    if (filterInp) {
      filterInp.oninput = (e) => {
        fsFilter = e.target.value;
        // Re-render only list items to keep input focus smooth
        renderHostListOnly(body);
      };
    }
    bindHostListClicks(body);
  }

  function renderHostListOnly(body) {
    const listEl = body.querySelector('#op-fs-list');
    if (!listEl || !fsData) return;
    const q = fsFilter.trim().toLowerCase();
    const dirs = (fsData.dirs || []).filter((d) => !q || d.name.toLowerCase().includes(q));
    const files = (fsData.files || []).filter((f) => !q || f.name.toLowerCase().includes(q));
    listEl.innerHTML = `
      ${fsData.parent ? `
        <div class="op-row op-dir" data-dir="${escapeHtml(fsData.parent)}">
          <span class="op-row-ico">↰</span>
          <div class="op-row-info"><div class="op-row-title">.. (Parent folder)</div></div>
        </div>
      ` : ''}
      ${dirs.map((d) => `
        <div class="op-row op-dir" data-dir="${escapeHtml(d.path)}">
          <span class="op-row-ico dir">${SVG_FOLDER}</span>
          <div class="op-row-info"><div class="op-row-title">${escapeHtml(d.name)}</div></div>
          <span class="op-row-chev">›</span>
        </div>
      `).join('')}
      ${files.map((f) => {
        const busy = openingPath === f.path;
        const extBadge = (f.ext || '').replace(/^\./, '').toUpperCase();
        return `
          <div class="op-row op-file ${busy ? 'busy' : ''}" data-file="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}">
            <span class="op-row-ico file">${busy ? '<span class="pd-mini-spin"></span>' : SVG_FILE}</span>
            <div class="op-row-info">
              <div class="op-row-title">
                <span>${escapeHtml(f.name)}</span>
                <span class="op-pill ext">${escapeHtml(extBadge)}</span>
                ${f.is_open ? '<span class="op-pill open">Open</span>' : ''}
              </div>
              <div class="op-row-sub">${escapeHtml([fmtSize(f.size), fmtRelTime(f.mtime)].filter(Boolean).join(' · '))}</div>
            </div>
          </div>
        `;
      }).join('')}
      ${!dirs.length && !files.length ? '<div class="op-empty small">No matching folders or 3D project files here.</div>' : ''}
    `;
    bindHostListClicks(body);
  }

  function bindHostListClicks(body) {
    body.querySelectorAll('#op-fs-list .op-dir').forEach((row) => {
      row.onclick = () => loadHostDir(row.dataset.dir);
    });
    body.querySelectorAll('#op-fs-list .op-file').forEach((row) => {
      row.onclick = () => openHostFile(row.dataset.file, row.dataset.name);
    });
  }

  function renderDeviceTab(body) {
    body.innerHTML = `
      <div class="op-device-box">
        <div class="op-empty-ico">📱</div>
        <strong>Upload from This Device</strong>
        <p>Pick a <code>.3mf</code>, <code>.stl</code>, <code>.obj</code>, or <code>.glb</code> file from Files, iCloud Drive, or your computer. It will be added to your open projects list.</p>
        <button class="op-cta" id="op-choose-device" type="button">Choose File from Device</button>
      </div>
    `;
    body.querySelector('#op-choose-device')?.addEventListener('click', () => {
      close();
      if (triggerDeviceFilePicker) triggerDeviceFilePicker();
    });
  }

  function renderBody() {
    const body = $('op-modal-body');
    if (!body) return;
    renderTabs();
    if (activeTab === 'recent') renderRecentTab(body);
    else if (activeTab === 'host') renderHostTab(body);
    else renderDeviceTab(body);
  }

  function setTab(tab) {
    activeTab = tab;
    renderTabs();
    if (tab === 'recent') loadRecent();
    else if (tab === 'host') {
      if (!fsData) loadHostDir(null);
      else renderBody();
    } else {
      renderBody();
    }
  }

  async function open({ tab = null } = {}) {
    const m = modalEl();
    const s = scrimEl();
    if (!m || !s) return;
    isOpen = true;
    s.classList.remove('hidden');
    m.classList.remove('hidden');
    if (tab) {
      setTab(tab);
      return;
    }
    // Load recent first; if empty, auto-switch to Host Computer so user immediately sees their files
    activeTab = 'recent';
    renderTabs();
    const body = $('op-modal-body');
    if (body) body.innerHTML = '<div class="op-loading"><span class="pd-mini-spin"></span><span>Loading…</span></div>';
    try {
      const d = await apiJson('/api/projects/recent');
      recentItems = d.recent || [];
    } catch (_) {
      recentItems = [];
    }
    if (!isOpen) return;
    if (recentItems.length === 0) {
      setTab('host');
    } else {
      renderBody();
    }
  }

  function close() {
    isOpen = false;
    modalEl()?.classList.add('hidden');
    scrimEl()?.classList.add('hidden');
  }

  function init() {
    const m = modalEl();
    const s = scrimEl();
    if (!m || !s) return;
    s.addEventListener('click', close);
    $('op-modal-close')?.addEventListener('click', close);
    m.querySelectorAll('.op-tab').forEach((btn) => {
      btn.addEventListener('click', () => setTab(btn.dataset.tab));
    });
  }

  init();

  return {
    open,
    close,
    isOpen: () => isOpen,
  };
}
