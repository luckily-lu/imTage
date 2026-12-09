/* Global dual-theme custom tooltip with structured keyboard shortcut badges. */
(() => {
  'use strict';

  const { el, clamp } = window.AlbumUI;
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
      tipEl = el('div', 'album-tooltip');
      tipEl.setAttribute('role', 'tooltip');
      tipEl.setAttribute('aria-hidden', 'true');
    }
    return tipEl;
  }

  function isEligible(target) {
    if (!target || !target.isConnected) return false;
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') return false;
    if (!target.dataset.tooltip) return false;
    if (target.closest('[inert], [aria-hidden="true"]')) return false;
    if (target.dataset.tooltipOverflow === 'true' && target.scrollWidth <= target.clientWidth + 1) return false;
    return true;
  }

  function renderContent(node, label, shortcut) {
    node.replaceChildren(el('span', 'album-tooltip-label', label));
    if (shortcut) {
      const keys = el('span', 'album-tooltip-keys');
      String(shortcut).split(/\s+\/\s+/).forEach((part, idx) => {
        if (idx > 0) keys.append(el('span', 'album-tooltip-sep', '/'));
        keys.append(el('kbd', '', part));
      });
      node.append(keys);
    }
  }

  function positionTip(node, target) {
    const anchor = target.classList.contains('av-edge-zone')
      ? (target.querySelector('.av-edge-chevron') || target)
      : target;
    const rect = anchor.getBoundingClientRect();
    if (!rect.width && !rect.height) return false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tipRect = node.getBoundingClientRect();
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

    const x = clamp(rect.left + rect.width / 2 - tw / 2, MARGIN, vw - tw - MARGIN);
    y = clamp(y, MARGIN, vh - th - MARGIN);
    node.dataset.side = side;
    node.style.setProperty('--tt-x', Math.round(x) + 'px');
    node.style.setProperty('--tt-y', Math.round(y) + 'px');
    return true;
  }

  function show(target) {
    if (!isEligible(target)) { hide(); return; }
    if (window.AlbumPopover?.isOpen?.() && !target.closest('.album-menu-list')) { hide(); return; }
    const node = ensureTip();
    const container = target.closest?.('dialog[open]') || document.body;
    if (node.parentElement !== container) {
      node.classList.remove('is-open');
      container.append(node);
    }
    node.classList.toggle('is-dark', Boolean(target.closest('#viewer, .av-confirm-dialog, .av-panel-confirm')));
    renderContent(node, target.dataset.tooltip, target.dataset.shortcut || '');
    if (!positionTip(node, target)) { hide(); return; }
    currentTarget = target;
    isOpen = true;
    node.setAttribute('aria-hidden', 'false');
    void node.offsetWidth;
    node.classList.add('is-open');
  }

  function hide(immediate = false) {
    if (!isOpen && !pendingTarget && !showTimer) return;
    if (showTimer) { clearTimeout(showTimer); showTimer = 0; }
    pendingTarget = null;
    if (!isOpen || !tipEl) {
      currentTarget = null;
      isOpen = false;
      return;
    }
    lastClosedAt = performance.now();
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
    if ((currentTarget === target && isOpen) || pendingTarget === target) return;
    clearTimeout(showTimer);
    pendingTarget = target;
    const delay = (isOpen || (performance.now() - lastClosedAt < WARM_WINDOW)) ? WARM_DELAY : COLD_DELAY;
    showTimer = setTimeout(() => {
      showTimer = 0;
      const t = pendingTarget;
      pendingTarget = null;
      if (t) show(t);
    }, delay);
  }

  function set(node, label, shortcut = '', opts = null) {
    if (!node) return;
    if (node.hasAttribute('title')) node.removeAttribute('title');
    const text = label == null ? '' : String(label).trim();
    if (!text) {
      delete node.dataset.tooltip;
      delete node.dataset.shortcut;
      delete node.dataset.tooltipOverflow;
      delete node.dataset.tooltipPlace;
      if (currentTarget === node || pendingTarget === node) hide();
      return;
    }
    node.dataset.tooltip = text;
    if (shortcut) node.dataset.shortcut = String(shortcut);
    else delete node.dataset.shortcut;
    if (opts?.overflow) node.dataset.tooltipOverflow = 'true';
    else if (opts && 'overflow' in opts) delete node.dataset.tooltipOverflow;
    if (opts?.place) node.dataset.tooltipPlace = opts.place;
    else if (opts && 'place' in opts) delete node.dataset.tooltipPlace;
    if (currentTarget === node && isOpen) show(node);
  }

  const clear = node => set(node, '');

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
  document.addEventListener('scroll', () => hide(true), { capture: true, passive: true });
  window.addEventListener('blur', () => hide(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(true); });

  window.AlbumTooltip = { set, clear, hide };
})();
