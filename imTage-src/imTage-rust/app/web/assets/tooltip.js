/* Global dual-theme custom tooltip with structured keyboard shortcut badges. */
(() => {
  'use strict';

  const COLD_DELAY = 380;
  const WARM_DELAY = 70;
  const WARM_WINDOW = 450;
  const GAP = 8;
  const MARGIN = 8;

  let tipEl;
  let currentTarget = null;
  let pendingTarget = null;
  let showTimer = 0;
  let lastClosedAt = 0;
  let isOpen = false;

  function ensureTip() {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'album-tooltip';
      tipEl.setAttribute('role', 'tooltip');
      tipEl.setAttribute('aria-hidden', 'true');
    }
    return tipEl;
  }

  function hostContainerFor(target) {
    return target?.closest?.('dialog[open]') || document.body;
  }

  function isEligible(target) {
    if (!target || !target.isConnected) return false;
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') return false;
    const text = target.dataset.tooltip;
    if (!text) return false;
    if (target.closest('[inert], [aria-hidden="true"]')) return false;
    if (target.dataset.tooltipOverflow === 'true') {
      if (target.scrollWidth <= target.clientWidth + 1) return false;
    }
    return true;
  }

  function renderContent(el, label, shortcut) {
    el.replaceChildren();
    const span = document.createElement('span');
    span.className = 'album-tooltip-label';
    span.textContent = label;
    el.append(span);
    if (shortcut) {
      const keys = document.createElement('span');
      keys.className = 'album-tooltip-keys';
      const parts = String(shortcut).split(/\s+\/\s+/);
      parts.forEach((part, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'album-tooltip-sep';
          sep.textContent = '/';
          keys.append(sep);
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = part;
        keys.append(kbd);
      });
      el.append(keys);
    }
  }

  function positionTip(el, target) {
    const anchor = target.classList.contains('av-edge-zone')
      ? (target.querySelector('.av-edge-chevron') || target)
      : target;
    const rect = anchor.getBoundingClientRect();
    if (!rect.width && !rect.height) return false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tipRect = el.getBoundingClientRect();
    const tw = tipRect.width || 120;
    const th = tipRect.height || 28;

    const forcedPlace = target.dataset.tooltipPlace;
    const preferBottom = forcedPlace === 'bottom'
      || (!forcedPlace && (
        Boolean(target.closest('#win-titlebar, .av-topbar, #page-head, .settings-head, .tag-qf-head'))
        || rect.top < th + GAP + 12
      ));

    let side = preferBottom ? 'bottom' : 'top';
    let y = side === 'top' ? rect.top - th - GAP : rect.bottom + GAP;
    if (side === 'top' && y < MARGIN && rect.bottom + GAP + th <= vh - MARGIN) {
      side = 'bottom';
      y = rect.bottom + GAP;
    } else if (side === 'bottom' && y + th > vh - MARGIN && rect.top - GAP - th >= MARGIN) {
      side = 'top';
      y = rect.top - th - GAP;
    }

    let x = rect.left + rect.width / 2 - tw / 2;
    x = Math.max(MARGIN, Math.min(x, vw - tw - MARGIN));
    y = Math.max(MARGIN, Math.min(y, vh - th - MARGIN));

    el.dataset.side = side;
    el.style.setProperty('--tt-x', Math.round(x) + 'px');
    el.style.setProperty('--tt-y', Math.round(y) + 'px');
    return true;
  }

  function show(target) {
    if (!isEligible(target)) { hide(); return; }
    if (window.AlbumPopover?.isOpen?.() && !target.closest('.album-menu-list')) { hide(); return; }
    const el = ensureTip();
    const container = hostContainerFor(target);
    if (el.parentElement !== container) {
      el.classList.remove('is-open');
      container.append(el);
    }
    const dark = Boolean(target.closest('#viewer, .av-confirm-dialog, .av-panel-confirm'));
    el.classList.toggle('is-dark', dark);
    renderContent(el, target.dataset.tooltip, target.dataset.shortcut || '');
    if (!positionTip(el, target)) { hide(); return; }
    currentTarget = target;
    isOpen = true;
    el.setAttribute('aria-hidden', 'false');
    // Force layout before adding is-open when freshly mounted so transform transition starts from --tt-shift
    void el.offsetWidth;
    el.classList.add('is-open');
  }

  function hide(immediate = false) {
    clearTimeout(showTimer);
    showTimer = 0;
    pendingTarget = null;
    if (!tipEl) {
      currentTarget = null;
      isOpen = false;
      return;
    }
    if (isOpen) lastClosedAt = performance.now();
    currentTarget = null;
    isOpen = false;
    tipEl.classList.remove('is-open');
    tipEl.setAttribute('aria-hidden', 'true');
    if (immediate && tipEl.parentElement) {
      tipEl.style.visibility = 'hidden';
      requestAnimationFrame(() => { if (tipEl) tipEl.style.visibility = ''; });
    }
  }

  function scheduleShow(target) {
    if (!isEligible(target)) { hide(); return; }
    if (currentTarget === target && isOpen) return;
    if (pendingTarget === target) return;
    clearTimeout(showTimer);
    pendingTarget = target;
    const warm = isOpen || (performance.now() - lastClosedAt < WARM_WINDOW);
    const delay = warm ? WARM_DELAY : COLD_DELAY;
    showTimer = setTimeout(() => {
      showTimer = 0;
      const t = pendingTarget;
      pendingTarget = null;
      if (t) show(t);
    }, delay);
  }

  function set(el, label, shortcut = '', opts = null) {
    if (!el) return;
    if (el.hasAttribute('title')) el.removeAttribute('title');
    const text = label == null ? '' : String(label).trim();
    if (!text) {
      delete el.dataset.tooltip;
      delete el.dataset.shortcut;
      delete el.dataset.tooltipOverflow;
      delete el.dataset.tooltipPlace;
      if (currentTarget === el || pendingTarget === el) hide();
      return;
    }
    el.dataset.tooltip = text;
    if (shortcut) el.dataset.shortcut = String(shortcut);
    else delete el.dataset.shortcut;
    if (opts?.overflow) el.dataset.tooltipOverflow = 'true';
    else if (opts && 'overflow' in opts) delete el.dataset.tooltipOverflow;
    if (opts?.place) el.dataset.tooltipPlace = opts.place;
    else if (opts && 'place' in opts) delete el.dataset.tooltipPlace;
    if (currentTarget === el && isOpen) {
      show(el);
    }
  }

  function clear(el) {
    set(el, '');
  }

  function refresh() {
    if (currentTarget && isOpen) {
      if (isEligible(currentTarget)) show(currentTarget);
      else hide();
    }
  }

  document.addEventListener('pointerover', e => {
    if (e.pointerType === 'touch') return;
    const target = e.target?.closest?.('[data-tooltip]');
    if (!target) {
      if (currentTarget || pendingTarget) hide();
      return;
    }
    scheduleShow(target);
  }, true);

  document.addEventListener('pointerout', e => {
    const active = currentTarget || pendingTarget;
    if (!active) return;
    const related = e.relatedTarget;
    if (related && active.contains(related)) return;
    if (!related?.closest?.('[data-tooltip]')) hide();
  }, true);

  document.addEventListener('pointerdown', () => hide(true), true);
  document.addEventListener('keydown', () => hide(true), true);
  document.addEventListener('wheel', () => hide(true), { capture: true, passive: true });
  document.addEventListener('scroll', () => { if (isOpen || pendingTarget) hide(true); }, { capture: true, passive: true });
  window.addEventListener('blur', () => hide(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(true); });

  window.AlbumTooltip = { set, clear, hide, refresh };
})();
