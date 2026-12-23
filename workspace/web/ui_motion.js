// Shared UI motion, accordion, sheet, chevron, and shimmer helpers across BamStudio drawers

export const CHEVRON_SVG = `<svg class="ui-chev-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

export function chevronHtml(open = false, extraClass = '') {
  return `<span class="ui-chev${open ? ' open' : ''}${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true">${CHEVRON_SVG}</span>`;
}

const closeTimers = new WeakMap();
const touchScrollGuarded = new WeakSet();

function hasScrollableAncestor(startEl, boundaryEl) {
  let cur = startEl;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.nodeType === 1) {
      const st = getComputedStyle(cur);
      const oy = st.overflowY;
      const ox = st.overflowX;
      const canScrollY = (oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight + 1;
      const canScrollX = (ox === 'auto' || ox === 'scroll') && cur.scrollWidth > cur.clientWidth + 1;
      if (canScrollY || canScrollX) return true;
    }
    if (cur === boundaryEl) break;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Prevent touch drags inside a HUD drawer/overlay from leaking into the underlying
 * WebGL canvas or rubber-band scrolling the document even when content does not
 * overflow (scrollHeight <= clientHeight), while preserving native scrolling inside
 * overflowing children. Idempotent per element.
 */
export function installTouchScrollGuard(el) {
  if (!el || touchScrollGuarded.has(el)) return;
  touchScrollGuarded.add(el);
  el.addEventListener('touchmove', (e) => {
    const t = e.target;
    const elem = t?.nodeType === 1 ? t : t?.parentElement;
    if (!elem) return;
    if (elem.closest?.('input[type="range"], .pl-grip, canvas, video')) return;
    if (hasScrollableAncestor(elem, el)) {
      if (el !== document) e.stopPropagation();
      return;
    }
    e.preventDefault();
    if (el !== document) e.stopPropagation();
  }, { passive: false });
}

export function cancelPendingClose(el) {
  const prev = closeTimers.get(el);
  if (prev) {
    clearTimeout(prev);
    closeTimers.delete(el);
  }
}

/** Smoothly expand a `.ui-acc` grid-rows accordion from 0fr -> 1fr. */
export function openAccordion(el) {
  if (!el) return;
  cancelPendingClose(el);
  if (el.classList.contains('open')) return;
  void el.offsetHeight;
  el.classList.add('open');
}

/** Smoothly collapse a `.ui-acc` grid-rows accordion from 1fr -> 0fr, then invoke onClosed. */
export function closeAccordion(el, { immediate = false, onClosed = null, fallbackMs = 260 } = {}) {
  if (!el) {
    if (onClosed) onClosed();
    return;
  }
  cancelPendingClose(el);
  if (immediate || !el.classList.contains('open')) {
    el.classList.remove('open');
    if (onClosed) onClosed();
    return;
  }
  el.classList.remove('open');
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    cancelPendingClose(el);
    if (!el.classList.contains('open') && onClosed) onClosed();
  };
  el.addEventListener('transitionend', finish, { once: true });
  closeTimers.set(el, setTimeout(finish, fallbackMs));
}

/** Trigger enter animation on any `.ui-acc[data-acc-enter]` inside container. */
export function animateAccordionsIn(root) {
  if (!root) return;
  const els = root.querySelectorAll('.ui-acc[data-acc-enter]');
  if (!els.length) return;
  els.forEach((el) => el.removeAttribute('data-acc-enter'));
  requestAnimationFrame(() => {
    els.forEach((el) => {
      void el.offsetHeight;
      el.classList.add('open');
    });
  });
}

/** Smoothly open a modal drawer/sheet + optional scrim. */
export function openSheet(sheetEl, scrimEl = null) {
  if (sheetEl) {
    installTouchScrollGuard(sheetEl);
    cancelPendingClose(sheetEl);
    sheetEl.classList.add('ui-sheet');
    sheetEl.classList.remove('hidden');
  }
  if (scrimEl) {
    installTouchScrollGuard(scrimEl);
    cancelPendingClose(scrimEl);
    scrimEl.classList.add('ui-scrim');
    scrimEl.classList.remove('hidden');
  }
  if (sheetEl) void sheetEl.offsetHeight;
  requestAnimationFrame(() => {
    if (sheetEl && !sheetEl.classList.contains('hidden')) sheetEl.classList.add('open');
    if (scrimEl && !scrimEl.classList.contains('hidden')) scrimEl.classList.add('open');
  });
}

/** Smoothly close a modal drawer/sheet + optional scrim, adding .hidden after animation. */
export function closeSheet(sheetEl, scrimEl = null, { immediate = false, fallbackMs = 240 } = {}) {
  const hideOne = (el) => {
    if (!el) return;
    cancelPendingClose(el);
    if (immediate || !el.classList.contains('open')) {
      el.classList.remove('open');
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('open');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancelPendingClose(el);
      if (!el.classList.contains('open')) el.classList.add('hidden');
    };
    el.addEventListener('transitionend', finish, { once: true });
    closeTimers.set(el, setTimeout(finish, fallbackMs));
  };
  hideOne(sheetEl);
  hideOne(scrimEl);
}
