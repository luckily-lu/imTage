/* 顶栏保持恒定明透的浅色毛玻璃材质，消除滚动中的采样闪烁。 */
(() => {
  'use strict';

  const unit = value => Math.max(0, Math.min(1, value));
  const mix = (start, end, progress) => start + (end - start) * progress;
  const smooth = (start, end, value) => {
    const t = unit((value - start) / (end - start));
    return t * t * (3 - 2 * t);
  };

  let mounted;
  function mount() {
    if (mounted) return mounted;
    const head = document.getElementById('page-head');
    const scroller = document.getElementById('scroller');
    const title = document.getElementById('heading');
    const sort = document.getElementById('sort');
    const context = document.getElementById('context');
    const commands = document.getElementById('commands');
    const batch = document.getElementById('batch');
    const updateBadge = document.getElementById('pending-library-update');
    if (!head || !scroller || !title || !sort || !context || !commands) return null;

    const materials = [
      'gh-material gh-paper',
      'gh-material gh-titlebar-frost',
      'gh-material gh-prog-blur gh-blur-1',
      'gh-material gh-prog-blur gh-blur-2',
      'gh-material gh-prog-blur gh-blur-3',
      'gh-material gh-prog-blur gh-blur-4',
      'gh-material gh-tint'
    ].map(cls => {
      const layer = document.createElement('span');
      layer.className = cls;
      layer.setAttribute('aria-hidden', 'true');
      return layer;
    });
    const dragArea = document.createElement('span');
    dragArea.className = 'gh-drag-area';
    dragArea.setAttribute('aria-hidden', 'true');
    head.prepend(...materials, dragArea);
    window.attachWinDrag?.(dragArea);
    head.classList.add('glass-header');
    for (const button of head.querySelectorAll('#nav-back, #commands:not(:has([data-morph-field])) > button')) {
      button.classList.add('liquid-glass');
    }

    let frame = 0;
    let active = true;
    let dimensions;
    let needsMeasure = true;
    let pixelRatio = 0, resolution;

    function measure() {
      const headerStyle = getComputedStyle(head);
      const expanded = head.offsetHeight;
      const compact = parseFloat(headerStyle.getPropertyValue('--gh-compact')) || 70;
      const actionSize = parseFloat(headerStyle.getPropertyValue('--gh-button-size')) || 44;
      const actions = batch && !batch.hidden ? batch : commands;
      const leading = head.querySelector('.title-block').offsetLeft;
      const frameless = document.documentElement.classList.contains('win-frameless');
      const hasTitlebar = frameless && document.documentElement.dataset.fullscreen !== 'true';
      const titlebar = hasTitlebar ? 36 : 0;
      const compactContent = Math.max(52, compact - titlebar);
      const narrow = window.innerWidth <= 740;
      const titleSize = frameless ? (!narrow ? 44 : 36) : (!narrow ? 46 : 37);
      const titleY = titlebar + (!narrow ? 24 : (frameless ? 16 : 24));
      const updateNode = updateBadge || document.getElementById('pending-library-update');
      dimensions = {
        expanded, compact, titlebar, compactContent, actionSize, titleSize, titleY,
        contextHeight: context.offsetHeight,
        cmdShift: 0,
        sortOffset: !sort.hidden ? sort.offsetLeft : (updateNode && !updateNode.hidden ? updateNode.offsetLeft : 0),
        commandsWidth: actions.offsetWidth + leading + 12
      };
      head.style.setProperty('--gh-command-space', dimensions.commandsWidth + 'px');
      needsMeasure = false;
    }

    function paint() {
      frame = 0;
      if (!active) return;
      const dpr = window.devicePixelRatio || 1;
      if (pixelRatio !== dpr) {
        pixelRatio = dpr;
        document.documentElement.style.setProperty('--ui-pixel', (1 / dpr) + 'px');
        resolution?.removeEventListener('change', update);
        resolution = matchMedia(`(resolution: ${dpr}dppx)`);
        resolution.addEventListener('change', update);
        needsMeasure = true;
      }
      if (needsMeasure) measure();
      const d = dimensions;
      const distance = Math.max(1, d.expanded - d.compact);
      const rise = Math.max(0, Math.min(distance, scroller.scrollTop));
      const progress = rise / distance;
      const compactSize = d.compactContent >= 64 ? 27 : 24;
      const displaySize = mix(d.titleSize, compactSize, progress);
      const updateNode = updateBadge || document.getElementById('pending-library-update');
      const hasAux = !sort.hidden || (updateNode && !updateNode.hidden);
      const compactTitleHeight = compactSize * 1.25;
      const contextGap = 2;
      const auxHeight = hasAux ? d.contextHeight + contextGap : 0;
      const compactY = d.titlebar + (d.compactContent - compactTitleHeight - auxHeight) / 2;
      const titleY = mix(d.titleY, compactY, progress);
      const contextY = mix(d.titleY + d.titleSize * 1.25 + 7, compactY + compactTitleHeight + contextGap, progress);
      const style = head.style;
      const snap = value => Math.round(value * dpr) / dpr;
      const snappedSize = snap(displaySize);
      const cmdStartY = d.titleY + 8;
      const cmdCompactY = d.titlebar + (d.compactContent - d.actionSize) / 2;
      const cmdShiftX = -smooth(0, 1, progress) * d.cmdShift;
      style.setProperty('--gh-rise', snap(rise) + 'px');
      document.documentElement.style.setProperty('--gh-progress', String(progress));
      style.setProperty('--gh-title-y', snap(titleY) + 'px');
      style.setProperty('--gh-title-size', snappedSize + 'px');
      style.setProperty('--gh-context-y', snap(contextY) + 'px');
      style.setProperty('--gh-command-y', snap(mix(cmdStartY, cmdCompactY, progress)) + 'px');
      style.setProperty('--gh-cmd-shift', snap(cmdShiftX) + 'px');
      style.setProperty('--gh-command-space', snap(d.commandsWidth - cmdShiftX) + 'px');
      style.setProperty('--gh-paper', 1 - progress);
      style.setProperty('--gh-aux', 1 - smooth(.04, .88, progress));
      style.setProperty('--gh-aux-shift', snap(-4 * progress) + 'px');
      style.setProperty('--gh-sort-shift', snap(-smooth(.12, 1, progress) * d.sortOffset) + 'px');
      style.setProperty('--gh-blur', (20 * progress) + 'px');
      style.setProperty('--gh-feather', (4 * progress) + 'px');
      style.setProperty('--gh-ink', 19);
      style.setProperty('--gh-secondary', 54);
      style.setProperty('--gh-tint', 255);
      style.setProperty('--gh-tint-opacity', progress * 0.52);
      style.setProperty('--gh-titlebar-tint', progress * 0.60);
      delete head.dataset.dark;
      delete document.documentElement.dataset.headerDark;
    }

    function schedule() {
      if (active && !frame) frame = requestAnimationFrame(paint);
    }
    function update() {
      needsMeasure = true;
      schedule();
    }
    window.addEventListener('resize', update);
    const resize = new ResizeObserver(update);
    resize.observe(head);
    resize.observe(scroller);
    resize.observe(commands);
    if (batch) resize.observe(batch);
    const rootObserver = new MutationObserver(update);
    rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-fullscreen', 'data-maximized'] });
    scroller.addEventListener('scroll', schedule, { passive: true });
    document.fonts?.ready.then(update);
    paint();
    mounted = {
      update,
      destroy() {
        active = false;
        cancelAnimationFrame(frame);
        resize.disconnect();
        resolution?.removeEventListener('change', update);
        window.removeEventListener('resize', update);
        rootObserver.disconnect();
        scroller.removeEventListener('scroll', schedule);
        head.classList.remove('glass-header');
        dragArea.remove();
        materials.forEach(layer => layer.remove());
        mounted = null;
      }
    };
    return mounted;
  }

  window.GlassHeader = { mount };
})();
