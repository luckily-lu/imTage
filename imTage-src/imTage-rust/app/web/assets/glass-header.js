/* 顶栏保持恒定明透的浅色毛玻璃材质，消除滚动中的采样闪烁与静止期多余模糊层开销。 */
(() => {
  'use strict';

  const { el, clamp, makeVarSetter } = window.AlbumUI;
  const mix = (start, end, progress) => start + (end - start) * progress;
  const smooth = (start, end, value) => {
    const t = clamp((value - start) / (end - start), 0, 1);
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
      const layer = el('span', cls);
      layer.setAttribute('aria-hidden', 'true');
      return layer;
    });
    const dragArea = el('span', 'gh-drag-area');
    dragArea.setAttribute('aria-hidden', 'true');
    head.prepend(...materials, dragArea);
    window.attachWinDrag?.(dragArea);
    head.classList.add('glass-header');
    head.querySelector('#nav-back')?.classList.add('liquid-glass');

    const titleBlock = head.querySelector('.title-block');
    const setVar = makeVarSetter();
    let updateNode = document.getElementById('pending-library-update');
    let frame = 0, dimensions, needsMeasure = true;
    let pixelRatio = 0, resolution;
    let lastRise = -1, lastAux = null;

    function getUpdateNode() {
      if (!updateNode || !updateNode.isConnected) updateNode = document.getElementById('pending-library-update');
      return updateNode;
    }

    function measure() {
      const headerStyle = getComputedStyle(head);
      const expanded = head.offsetHeight;
      const compact = parseFloat(headerStyle.getPropertyValue('--gh-compact')) || 70;
      const actionSize = parseFloat(headerStyle.getPropertyValue('--gh-button-size')) || 44;
      const actions = batch && !batch.hidden ? batch : commands;
      const leading = titleBlock.offsetLeft;
      const frameless = document.documentElement.classList.contains('win-frameless');
      const titlebar = frameless && document.documentElement.dataset.fullscreen !== 'true' ? 36 : 0;
      const compactContent = Math.max(52, compact - titlebar);
      const narrow = window.innerWidth <= 740;
      const titleSize = frameless ? (narrow ? 36 : 44) : (narrow ? 37 : 46);
      const titleY = titlebar + (narrow && frameless ? 16 : 24);
      const up = getUpdateNode();
      dimensions = {
        expanded, compact, titlebar, compactContent, actionSize, titleSize, titleY,
        contextHeight: context.offsetHeight,
        sortOffset: !sort.hidden ? sort.offsetLeft : (up && !up.hidden ? up.offsetLeft : 0),
        commandsWidth: actions.offsetWidth + leading + 12,
      };
      setVar(head, '--gh-command-space', dimensions.commandsWidth + 'px');
      needsMeasure = false;
      lastRise = -1;
    }

    function paint() {
      frame = 0;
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
      const rise = clamp(scroller.scrollTop, 0, distance);
      const up = getUpdateNode();
      const hasAux = !sort.hidden || Boolean(up && !up.hidden);
      // Skip all CSS var updates while scrolled deep in the wall where header stays fully collapsed.
      if (rise === lastRise && hasAux === lastAux) return;
      lastRise = rise;
      lastAux = hasAux;

      head.classList.toggle('is-scrolled', rise > 0);
      const progress = rise / distance;
      const compactSize = d.compactContent >= 64 ? 27 : 24;
      const displaySize = mix(d.titleSize, compactSize, progress);
      const compactTitleHeight = compactSize * 1.25;
      const auxHeight = hasAux ? d.contextHeight + 2 : 0;
      const compactY = d.titlebar + (d.compactContent - compactTitleHeight - auxHeight) / 2;
      const titleY = mix(d.titleY, compactY, progress);
      const contextY = mix(d.titleY + d.titleSize * 1.25 + 7, compactY + compactTitleHeight + 2, progress);
      const snap = value => Math.round(value * dpr) / dpr;
      const cmdStartY = d.titleY + 8;
      const cmdCompactY = d.titlebar + (d.compactContent - d.actionSize) / 2;
      setVar(head, '--gh-rise', snap(rise) + 'px');
      setVar(document.documentElement, '--gh-progress', String(progress));
      setVar(head, '--gh-title-y', snap(titleY) + 'px');
      setVar(head, '--gh-title-size', snap(displaySize) + 'px');
      setVar(head, '--gh-context-y', snap(contextY) + 'px');
      setVar(head, '--gh-command-y', snap(mix(cmdStartY, cmdCompactY, progress)) + 'px');
      setVar(head, '--gh-paper', String(1 - progress));
      setVar(head, '--gh-aux', String(1 - smooth(.04, .88, progress)));
      setVar(head, '--gh-aux-shift', snap(-4 * progress) + 'px');
      setVar(head, '--gh-sort-shift', snap(-smooth(.12, 1, progress) * d.sortOffset) + 'px');
      setVar(head, '--gh-blur', (20 * progress) + 'px');
      setVar(head, '--gh-feather', (4 * progress) + 'px');
      setVar(head, '--gh-tint-opacity', String(progress * 0.52));
      setVar(head, '--gh-titlebar-tint', String(progress * 0.60));
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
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
    new MutationObserver(update).observe(document.documentElement, { attributes: true, attributeFilter: ['data-fullscreen', 'data-maximized'] });
    scroller.addEventListener('scroll', schedule, { passive: true });
    document.fonts?.ready.then(update);
    paint();
    mounted = { update };
    return mounted;
  }

  window.GlassHeader = { mount };
})();
