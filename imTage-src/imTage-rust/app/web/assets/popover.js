(() => {
  'use strict';

  const { el, clamp, snap } = window.AlbumUI;
  let active, sequence = 0;
  const departingMenus = new Set();
  const reduce = () => window.albumReducedMotion();
  const stop = event => { event.preventDefault(); event.stopPropagation(); };
  const motionMs = (node, name, fallback) => {
    const value = parseFloat(getComputedStyle(node).getPropertyValue(name));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };

  function focusRow(row) {
    if (!row) return;
    const list = row.parentElement;
    row.focus({preventScroll: true});
    const start = row.offsetTop, end = start + row.offsetHeight;
    if (start < list.scrollTop) list.scrollTop = start;
    else if (end > list.scrollTop + list.clientHeight) list.scrollTop = end - list.clientHeight;
  }

  function dispose(menu) {
    if (!menu) return;
    menu.hoverPillCtrl?.destroy?.();
    menu.morphCtrl?.cancel?.();
    if (menu.orbAnchor && active?.orbAnchor !== menu.orbAnchor) delete menu.orbAnchor.dataset.lgPopOpen;
    menu.layer.remove();
    departingMenus.delete(menu);
  }

  /* Only resolve the left Title Capsule when the anchor actually lives inside .title-block / .ol-title-block.
   * Never cross-couple right-side #more / #ol-more onto the left Title Capsule. */
  function resolveTitlePill(anchor) {
    if (!(anchor instanceof HTMLElement)) return null;
    const localBlock = anchor.closest('#page-head.is-pill > .title-block');
    if (localBlock) return localBlock.querySelector('.gh-title-pill');
    const olBlock = anchor.closest('#ol-head.is-pill > .ol-title-block');
    if (olBlock) return olBlock.querySelector('.ol-title-pill');
    return null;
  }

  function resolveMorphHostRect(anchor, titlePill) {
    if (!(anchor instanceof HTMLElement) || !anchor.isConnected) return null;
    const ar = anchor.getBoundingClientRect();
    if (titlePill?.isConnected) {
      const pr = titlePill.getBoundingClientRect();
      return { left: ar.left, top: pr.top, width: Math.max(ar.width, 44), height: pr.height };
    }
    return ar;
  }

  function close(restoreFocus = true, { immediate = false } = {}) {
    if (!active) return;
    const menu = active;
    active = undefined;
    menu.events.abort();
    menu.anchor.setAttribute('aria-expanded', 'false');
    menu.anchor.removeAttribute('aria-controls');
    if (menu.orbAnchor) delete menu.orbAnchor.dataset.lgPopOpen;
    menu.layer.inert = true;
    menu.layer.style.pointerEvents = 'none';
    if (restoreFocus && window.albumKeyboardModality?.() && menu.anchor.isConnected) menu.anchor.focus({preventScroll: true});
    menu.onClose?.();
    if (immediate || reduce() || !menu.layer.isConnected) { dispose(menu); return; }
    departingMenus.add(menu);
    if (window.Glisse?.liquidShellOut) {
      menu.morphCtrl = window.Glisse.liquidShellOut(menu.panel, menu.list, menu.anchor, {
        point: menu.morphFromAnchor ? null : menu.point,
        hostRect: (menu.morphFromAnchor || !menu.point) ? resolveMorphHostRect(menu.anchor, menu.titlePill) : null,
        align: menu.align,
        alignAbove: Boolean(menu.alignAbove),
        omega: 22.0,
        zeta: 0.91,
        onDone: () => dispose(menu),
      });
      return;
    }
    const cs = getComputedStyle(menu.panel);
    const closeMs = motionMs(menu.panel, '--ap-close-ms', 135);
    const rawAlpha = parseFloat(cs.getPropertyValue('--ap-a'));
    const fromAlpha = Number.isFinite(rawAlpha) ? rawAlpha : 1;
    const fromTransform = cs.transform;
    menu.anim?.cancel();
    const animation = menu.panel.animate([
      {'--ap-a': fromAlpha, transform: fromTransform},
      {'--ap-a': 0, transform: 'translateY(var(--ap-lift)) scale(.94)'}
    ], {duration: closeMs, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards'});
    menu.anim = animation;
    animation.finished.then(() => dispose(menu), () => dispose(menu));
  }

  function handoffClose() {
    if (!active) return null;
    const snapshot = window.Glisse?.captureMorphState?.(active.panel) || null;
    close(false, { immediate: true });
    return snapshot;
  }

  function position(menu) {
    const {anchor, panel, point, dialog, placement} = menu;
    if (!anchor.isConnected || (dialog && !dialog.open)) { close(false); return; }
    const rect = anchor.getBoundingClientRect();
    const hostRect = menu.titlePill?.isConnected ? menu.titlePill.getBoundingClientRect() : null;
    const bounds = dialog?.getBoundingClientRect();
    const left = Math.max(8, (bounds?.left ?? 0) + 8);
    const right = Math.min(innerWidth - 8, (bounds?.right ?? innerWidth) - 8);
    const top = Math.max(8, (bounds?.top ?? 0) + 8);
    const bottom = Math.min(innerHeight - 8, (bounds?.bottom ?? innerHeight) - 8);
    panel.style.maxWidth = Math.max(1, right - left) + 'px';
    panel.style.maxHeight = '';
    const fullHeight = panel.offsetHeight;

    if (placement === 'right' || placement === 'left') {
      const clampedHeight = Math.max(32, Math.min(bottom - top, fullHeight));
      panel.style.maxHeight = clampedHeight + 'px';
      if (menu.list) {
        menu.list.style.overflowY = fullHeight > clampedHeight + 0.5 ? 'auto' : 'hidden';
        menu.list.style.overflowX = 'hidden';
      }
      const pw = panel.offsetWidth, ph = panel.offsetHeight;
      const gap = 10;
      const placeRight = placement === 'right' ? (rect.right + gap + pw <= right) : (rect.left - gap - pw < left);
      menu.align = placeRight ? 'start' : 'end';
      const rawX = placeRight ? rect.right + gap : rect.left - gap - pw;
      const rawY = clamp(rect.top - 4, top, bottom - ph);
      menu.alignAbove = (rawY + ph / 2) < (rect.top + rect.height / 2) - 24;
      const snappedLeft = snap(clamp(rawX, left, right - pw));
      const snappedTop = snap(rawY);
      panel.style.left = snappedLeft + 'px';
      panel.style.top = snappedTop + 'px';
      panel.style.transformOrigin = (placeRight ? '0px ' : pw + 'px ') + clamp(rect.top + rect.height / 2 - snappedTop, 12, ph - 12) + 'px';
      panel.style.setProperty('--ap-lift', '0px');
      window.Glisse?.syncMorphShell?.(panel);
      return;
    }

    const overlap = menu.fullRow ? -5 : (hostRect ? 8 : 8);
    const baseBottom = hostRect ? Math.max(rect.bottom, hostRect.bottom) : rect.bottom;
    const baseTop = hostRect ? Math.min(rect.top, hostRect.top) : rect.top;
    const below = point ? point.y + 2 : baseBottom + overlap;
    const above = point ? point.y - 2 : baseTop - overlap;
    const alignAbove = fullHeight > bottom - below && above - top > bottom - below;
    menu.alignAbove = alignAbove;
    const room = alignAbove ? above - top : bottom - below;
    const clampedHeight = Math.max(32, Math.min(bottom - top, room));
    panel.style.maxHeight = clampedHeight + 'px';
    if (menu.list) {
      menu.list.style.overflowY = fullHeight > clampedHeight + 0.5 ? 'auto' : 'hidden';
      menu.list.style.overflowX = 'hidden';
    }
    const pw = panel.offsetWidth, ph = panel.offsetHeight;
    let x = point ? point.x : (menu.align === 'start' ? rect.left : rect.right - pw);
    if (point && x + pw > right) x = point.x - pw;
    const snappedLeft = snap(clamp(x, left, right - pw));
    panel.style.left = snappedLeft + 'px';
    panel.style.top = snap(clamp(alignAbove ? above - ph : below, top, bottom - ph)) + 'px';
    const origin = point ? point.x : (menu.align === 'start' ? rect.left + Math.min(rect.width / 2, 26) : rect.right - Math.min(rect.width / 2, 26));
    panel.style.transformOrigin = clamp(origin - snappedLeft, 12, pw - 12) + 'px ' + (alignAbove ? 'bottom' : 'top');
    panel.style.setProperty('--ap-lift', alignAbove ? '4px' : '-4px');
    window.Glisse?.syncMorphShell?.(panel);
  }

  function option(item, hasIcons) {
    const row = el('button', 'album-menu-option');
    row.type = 'button';
    row.tabIndex = -1;
    const isMulti = Boolean(item.multi || item.keepOpen);
    row.setAttribute('role', item.checked === undefined ? 'menuitem' : isMulti ? 'menuitemcheckbox' : 'menuitemradio');
    if (item.checked !== undefined) row.setAttribute('aria-checked', String(item.checked));
    if (item.icon) row.append(window.albumIconNode(item.icon, 18));
    else if (hasIcons) {
      const gap = el('span', 'album-menu-icon-gap');
      gap.setAttribute('aria-hidden', 'true');
      row.append(gap);
    }
    row.append(el('span', '', item.label));
    let end = null;
    const hasCheckSlot = isMulti || item.checked !== undefined;
    if (hasCheckSlot || item.key || item.submenu) {
      end = el('span', hasCheckSlot
        ? (item.checked ? 'album-menu-mark is-check-slot is-checked' : 'album-menu-mark is-check-slot')
        : 'album-menu-mark');
      end.setAttribute('aria-hidden', 'true');
      if (hasCheckSlot) end.append(window.albumIconNode('check', 18));
      else if (item.submenu) end.append(window.albumIconNode('right', 16));
      else if (item.key) end.textContent = item.key;
      row.append(end);
    }
    row.addEventListener('click', event => {
      stop(event);
      if (!active || !active.panel.contains(row)) return;
      if (item.handoff || item.submenu) {
        const glassState = handoffClose();
        item.run?.(glassState);
        return;
      }
      if (isMulti) {
        const res = item.run?.();
        if (res === null) return;
        const nextChecked = typeof res === 'boolean' ? res : !item.checked;
        item.checked = nextChecked;
        row.setAttribute('aria-checked', String(nextChecked));
        end?.classList.toggle('is-checked', nextChecked);
        if (active) {
          position(active);
          window.Glisse?.syncMorphShell?.(active.panel);
        }
        return;
      }
      close(event.detail === 0);
      item.run?.();
    });
    return row;
  }

  function open({anchor, items, label, container, point, placement = '', align = 'end', onClose, fromState = null, handoff = false, morphFromAnchor = false}) {
    if (!anchor?.isConnected || !items?.length) return;
    const useAnchorMorph = Boolean(morphFromAnchor || placement || !point);
    const sameTrigger = active?.anchor === anchor && useAnchorMorph && !fromState;
    if (sameTrigger) {
      close(true);
      return;
    }
    if (active) close(false);
    // If a departing menu from the SAME trigger is still condensing, inherit its exact live contour & velocity!
    let inheritedState = fromState;
    let isHandoff = Boolean(handoff || fromState);
    if (!inheritedState && useAnchorMorph) {
      for (const dep of [...departingMenus]) {
        if (dep.anchor === anchor) {
          inheritedState = window.Glisse?.captureMorphState?.(dep.panel) || null;
          isHandoff = false;
          dispose(dep);
          break;
        }
      }
    }
    const dialog = container ?? anchor.closest('dialog[open]');
    const layer = el('div', 'album-menu-layer');
    layer.setAttribute('popover', 'manual');
    const panel = el('div', 'album-menu-list liquid-glass');
    panel.id = 'album-menu-' + ++sequence;
    panel.tabIndex = -1;
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', label);
    const list = el('div', 'album-menu-options');
    list.setAttribute('role', 'presentation');
    const hoverPill = el('div', 'album-menu-hover');
    hoverPill.setAttribute('aria-hidden', 'true');
    list.append(hoverPill);
    const hasIcons = items.some(item => !item.separator && item.icon);
    const rows = [];
    for (const item of items) {
      if (item.separator) {
        const sep = el('div', 'album-menu-sep');
        sep.setAttribute('role', 'separator');
        list.append(sep);
      } else {
        const row = option(item, hasIcons);
        row.style.setProperty('--row-i', String(Math.min(rows.length, 7)));
        rows.push(row);
        list.append(row);
      }
    }
    const hoverPillCtrl = window.Glisse?.attachSpringHoverPill?.(list, hoverPill, '.album-menu-option');
    if (!hoverPillCtrl) {
      const moveHover = row => {
        if (!row) { hoverPill.style.opacity = '0'; return; }
        const top = row.offsetTop, height = row.offsetHeight;
        const reveal = hoverPill.style.opacity !== '1';
        if (reveal) hoverPill.style.transition = 'none';
        hoverPill.style.setProperty('--hover-y', top + 'px');
        hoverPill.style.setProperty('--hover-h', height + 'px');
        if (reveal) { void hoverPill.offsetWidth; hoverPill.style.transition = ''; }
        hoverPill.style.opacity = '1';
      };
      list.addEventListener('pointerover', e => {
        const r = e.target.closest('.album-menu-option');
        if (r) moveHover(r);
      });
      list.addEventListener('focusin', e => {
        const r = e.target.closest('.album-menu-option');
        if (r) moveHover(r);
      });
      list.addEventListener('pointerleave', () => { hoverPill.style.opacity = '0'; });
    }
    panel.append(list);
    layer.append(panel);
    (dialog ?? document.body).append(layer);
    layer.showPopover?.();
    anchor.setAttribute('aria-haspopup', 'menu');
    anchor.setAttribute('aria-controls', panel.id);
    anchor.setAttribute('aria-expanded', 'true');
    const titlePill = resolveTitlePill(anchor);
    const orbAnchor = (useAnchorMorph && !titlePill && (anchor.classList.contains('liquid-glass') || anchor.classList.contains('av-spine-btn'))) ? anchor : null;
    if (orbAnchor) orbAnchor.dataset.lgPopOpen = 'true';
    const events = new AbortController(), signal = events.signal;
    const menu = {anchor, titlePill, orbAnchor, alignAbove: false, hoverPillCtrl, morphCtrl: null, panel, list, rows, point, placement, morphFromAnchor: useAnchorMorph, align: align === 'start' ? 'start' : 'end', dialog, layer, events, onClose, fullRow: anchor.matches('.settings-row')};
    active = menu;
    position(menu);
    if (active !== menu) return;
    if (!reduce()) {
      if (window.Glisse?.liquidShellIn) {
        menu.morphCtrl = window.Glisse.liquidShellIn(panel, list, anchor, {
          point: useAnchorMorph ? null : point,
          hostRect: useAnchorMorph ? resolveMorphHostRect(anchor, titlePill) : null,
          fromState: inheritedState,
          handoff: isHandoff,
          align: menu.align,
          alignAbove: Boolean(menu.alignAbove),
          omega: 18.6,
          zeta: 0.81,
        });
      } else {
        menu.anim = panel.animate([
          {'--ap-a': 0, transform: 'translateY(var(--ap-lift)) scale(.92)'},
          {'--ap-a': 1, transform: 'none'}
        ], {duration: motionMs(panel, '--ap-open-ms', 210), easing: 'cubic-bezier(.2, .92, .24, 1)'});
      }
    } else if (window.Glisse?.ensureMorphShell) {
      const r = panel.getBoundingClientRect();
      const rad = parseFloat(getComputedStyle(panel).borderTopLeftRadius) || 20;
      window.Glisse.ensureMorphShell(panel, r.width, r.height, rad);
    }

    function outside(event) {
      if (panel.contains(event.target)) return;
      stop(event);
      if (['click', 'auxclick', 'contextmenu'].includes(event.type)) close(false);
    }
    for (const type of ['pointerdown', 'pointerup', 'click', 'auxclick', 'contextmenu'])
      layer.addEventListener(type, outside, {signal});
    layer.addEventListener('wheel', event => {
      if (!panel.contains(event.target)) stop(event);
    }, {passive: false, signal});
    layer.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        close(true);
        return;
      }
      const current = rows.indexOf(document.activeElement);
      let next;
      switch (event.key) {
        case 'ArrowDown': next = current < 0 ? 0 : (current + 1) % rows.length; break;
        case 'ArrowUp': next = current < 0 ? rows.length - 1 : (current - 1 + rows.length) % rows.length; break;
        case 'Home': next = 0; break;
        case 'End': next = rows.length - 1; break;
        default: return;
      }
      event.preventDefault();
      focusRow(rows[next]);
    }, {signal});
    window.addEventListener('resize', () => position(menu), {signal});
    document.addEventListener('scroll', event => {
      if (!layer.contains(event.target)) position(menu);
    }, {capture: true, passive: true, signal});
    dialog?.addEventListener('close', () => close(false), {once: true, signal});
    panel.focus({preventScroll: true});
  }

  window.AlbumPopover = {
    open,
    close,
    handoffClose,
    isOpen: container => Boolean(active && (!container || active.dialog === container)),
  };

  document.addEventListener('keydown', event => {
    if (active || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const trigger = event.target.closest?.('button[aria-haspopup="menu"]');
    if (!trigger) return;
    stop(event);
    trigger.click();
    focusRow(event.key === 'ArrowUp' ? active?.rows.at(-1) : active?.rows[0]);
  }, true);
})();
