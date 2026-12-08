(() => {
  'use strict';

  let active;
  let departing;
  let sequence = 0;
  const reduce = () => window.albumReducedMotion();
  const stop = event => { event.preventDefault(); event.stopPropagation(); };
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const snap = value => Math.round(value * devicePixelRatio) / devicePixelRatio;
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
    menu.layer.remove();
    if (departing === menu) departing = undefined;
  }

  function close(restoreFocus = true) {
    if (!active) return;
    const menu = active;
    active = undefined;
    menu.events.abort();
    menu.anchor.setAttribute('aria-expanded', 'false');
    menu.anchor.removeAttribute('aria-controls');
    menu.layer.inert = true;
    menu.layer.style.pointerEvents = 'none';
    if (restoreFocus && window.albumKeyboardModality?.() && menu.anchor.isConnected) menu.anchor.focus({preventScroll: true});
    departing = menu;
    menu.onClose?.();
    if (reduce() || !menu.layer.isConnected) { dispose(menu); return; }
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

  function position(menu) {
    const {anchor, panel, point, dialog} = menu;
    if (!anchor.isConnected || (dialog && !dialog.open)) { close(false); return; }
    const rect = anchor.getBoundingClientRect();
    const bounds = dialog?.getBoundingClientRect();
    const left = Math.max(8, (bounds?.left ?? 0) + 8);
    const right = Math.min(innerWidth - 8, (bounds?.right ?? innerWidth) - 8);
    const top = Math.max(8, (bounds?.top ?? 0) + 8);
    const bottom = Math.min(innerHeight - 8, (bounds?.bottom ?? innerHeight) - 8);
    const overlap = menu.fullRow ? -5 : 6;
    const below = point ? point.y + 2 : rect.bottom + overlap;
    const above = point ? point.y - 2 : rect.top - overlap;
    panel.style.maxWidth = Math.max(1, right - left) + 'px';
    panel.style.maxHeight = '';
    const fullHeight = panel.offsetHeight;
    const alignAbove = fullHeight > bottom - below && above - top > bottom - below;
    const room = alignAbove ? above - top : bottom - below;
    const clampedHeight = Math.max(32, Math.min(bottom - top, room));
    panel.style.maxHeight = clampedHeight + 'px';
    if (menu.list) {
      const needsScroll = fullHeight > clampedHeight + 0.5;
      menu.list.style.overflowY = needsScroll ? 'auto' : 'hidden';
      menu.list.style.overflowX = 'hidden';
    }
    let x = point ? point.x : (menu.align === 'start' ? rect.left : rect.right - panel.offsetWidth);
    if (point && x + panel.offsetWidth > right) x = point.x - panel.offsetWidth;
    panel.style.left = snap(clamp(x, left, right - panel.offsetWidth)) + 'px';
    panel.style.top = snap(clamp(alignAbove ? above - panel.offsetHeight : below, top, bottom - panel.offsetHeight)) + 'px';
    const origin = point ? point.x : (menu.align === 'start' ? rect.left + Math.min(rect.width / 2, 26) : rect.right - Math.min(rect.width / 2, 26));
    panel.style.transformOrigin = clamp(origin - parseFloat(panel.style.left), 12, panel.offsetWidth - 12)
      + 'px ' + (alignAbove ? 'bottom' : 'top');
    panel.style.setProperty('--ap-lift', alignAbove ? '4px' : '-4px');
  }

  function option(item, hasIcons) {
    const row = document.createElement('button');
    row.type = 'button';
    row.tabIndex = -1;
    row.className = 'album-menu-option';
    row.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (item.checked !== undefined) row.setAttribute('aria-checked', String(item.checked));
    if (item.icon) row.innerHTML = window.albumIcon(item.icon, 18);
    else if (hasIcons) {
      const gap = document.createElement('span');
      gap.className = 'album-menu-icon-gap';
      gap.setAttribute('aria-hidden', 'true');
      row.append(gap);
    }
    const name = document.createElement('span');
    name.textContent = item.label;
    row.append(name);
    if (item.checked || item.key || item.submenu) {
      const end = document.createElement('span');
      end.className = 'album-menu-mark';
      end.setAttribute('aria-hidden', 'true');
      if (item.checked) end.innerHTML = window.albumIcon('check', 18);
      else if (item.submenu) end.innerHTML = window.albumIcon('right', 16);
      else end.textContent = item.key;
      row.append(end);
    }
    row.addEventListener('click', event => {
      stop(event);
      if (!active || !active.panel.contains(row)) return;
      close(event.detail === 0);
      item.run?.();
    });
    return row;
  }

  function open({anchor, items, label, container, point, align = 'end', onClose}) {
    if (!anchor?.isConnected || !items?.length) return;
    const sameTrigger = active?.anchor === anchor && !point;
    close(sameTrigger);
    if (sameTrigger) return;
    if (departing) dispose(departing);
    const dialog = container ?? anchor.closest('dialog[open]');
    const layer = document.createElement('div');
    layer.className = 'album-menu-layer';
    layer.setAttribute('popover', 'manual');
    const panel = document.createElement('div');
    panel.className = 'album-menu-list liquid-glass';
    panel.id = 'album-menu-' + ++sequence;
    panel.tabIndex = -1;
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', label);
    const list = document.createElement('div');
    list.className = 'album-menu-options';
    list.setAttribute('role', 'presentation');
    const hoverPill = document.createElement('div');
    hoverPill.className = 'album-menu-hover';
    hoverPill.setAttribute('aria-hidden', 'true');
    list.append(hoverPill);
    const hasIcons = items.some(item => !item.separator && item.icon);
    const rows = [];
    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'album-menu-sep';
        sep.setAttribute('role', 'separator');
        list.append(sep);
      } else {
        const row = option(item, hasIcons);
        row.style.setProperty('--row-i', String(Math.min(rows.length, 7)));
        rows.push(row);
        list.append(row);
      }
    }
    const moveHover = row => {
      if (!row) { hoverPill.style.opacity = '0'; return; }
      const reveal = hoverPill.style.opacity !== '1';
      if (reveal) hoverPill.style.transition = 'none';
      hoverPill.style.setProperty('--hover-y', row.offsetTop + 'px');
      hoverPill.style.setProperty('--hover-h', row.offsetHeight + 'px');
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
    panel.append(list);
    layer.append(panel);
    (dialog ?? document.body).append(layer);
    layer.showPopover?.();
    anchor.setAttribute('aria-haspopup', 'menu');
    anchor.setAttribute('aria-controls', panel.id);
    anchor.setAttribute('aria-expanded', 'true');
    const events = new AbortController(), signal = events.signal;
    const menu = {anchor, panel, list, rows, point, align: align === 'start' ? 'start' : 'end', dialog, layer, events, onClose, fullRow: anchor.matches('.settings-row')};
    active = menu;
    position(menu);
    if (active !== menu) return;
    if (!reduce()) menu.anim = panel.animate([
      {'--ap-a': 0, transform: 'translateY(var(--ap-lift)) scale(.92)'},
      {'--ap-a': 1, transform: 'none'}
    ], {duration: motionMs(panel, '--ap-open-ms', 210), easing: 'cubic-bezier(.2, .92, .24, 1)'});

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

  window.AlbumPopover = {open, close, isOpen: container => Boolean(active && (!container || active.dialog === container))};

  document.addEventListener('keydown', event => {
    if (active || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const trigger = event.target.closest?.('button[aria-haspopup="menu"]');
    if (!trigger) return;
    stop(event);
    trigger.click();
    const row = event.key === 'ArrowUp' ? active?.rows.at(-1) : active?.rows[0];
    focusRow(row);
  }, true);
})();
