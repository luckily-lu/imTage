/* Scheme A 液态玻璃标题胶囊：滚动时撤销全宽模糊幕布，左侧标题与筛选/排序自然凝结进 42px 液态玻璃胶囊。 */
(() => {
  'use strict';

  const { el, clamp, makeVarSetter } = window.AlbumUI;
  const mix = (start, end, progress) => start + (end - start) * progress;
  const smooth = (start, end, value) => {
    const t = clamp((value - start) / (end - start), 0, 1);
    return t * t * (3 - 2 * t);
  };

  let measureCtx = null;
  function measureTextW(text, sizePx, weight, fontFamily) {
    if (!text) return 0;
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    if (!measureCtx) return text.length * sizePx;
    measureCtx.font = `${weight} ${sizePx}px ${fontFamily || 'sans-serif'}`;
    return Math.ceil(measureCtx.measureText(text).width);
  }

  let mounted;
  function mount() {
    if (mounted) return mounted;
    const head = document.getElementById('page-head');
    const scroller = document.getElementById('scroller');
    const title = document.getElementById('heading');
    const pageLabel = document.getElementById('page-label');
    const tagHeading = document.getElementById('tag-heading');
    const navBack = document.getElementById('nav-back');
    const sort = document.getElementById('sort');
    const context = document.getElementById('context');
    const commands = document.getElementById('commands');
    const batch = document.getElementById('batch');
    if (!head || !scroller || !title || !sort || !context || !commands) return null;

    const materials = [
      'gh-material gh-paper',
      'gh-material gh-titlebar-frost',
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
    navBack?.classList.add('liquid-glass');

    const titleBlock = head.querySelector('.title-block');
    const titlePill = el('span', 'gh-title-pill liquid-glass');
    titlePill.setAttribute('aria-hidden', 'true');
    const pillSep = el('span', 'gh-pill-sep');
    pillSep.setAttribute('aria-hidden', 'true');
    titleBlock.prepend(titlePill, pillSep);

    const setVar = makeVarSetter();
    let updateNode = document.getElementById('pending-library-update');
    let frame = 0, dimensions, needsMeasure = true;
    let pixelRatio = 0, resolution;
    let lastKey = '';
    let pillWidthReady = false;
    let targetPillW = 148;
    let pillMorphing = false;
    const pillWidthSpring = window.Glisse?.createSpring
      ? window.Glisse.createSpring(148, 360, 32, (v, _vel, settled) => {
          setVar(head, '--gh-pill-w', v.toFixed(2) + 'px');
          if (pillMorphing && settled) {
            pillMorphing = false;
            setVar(head, '--gh-pill-w', Math.round(targetPillW) + 'px');
            window.Glisse?.endMorph?.(titlePill);
          }
        }, { posEps: 0.2, velEps: 1.5 })
      : { set: v => setVar(head, '--gh-pill-w', Math.round(v) + 'px'), stop() {} };

    function getUpdateNode() {
      if (!updateNode || !updateNode.isConnected) updateNode = document.getElementById('pending-library-update');
      return updateNode;
    }

    let capGeomDirty = true;
    let cachedAuxOffset = 0, cachedAuxWidth = 0, cachedTitleBlockW = 300;
    function computeCapsuleGeometry(d) {
      const app = document.getElementById('app');
      const isSelecting = app?.dataset.selecting === 'true';
      const up = getUpdateNode();
      const sortVisible = !isSelecting && !sort.hidden;
      const upVisible = !isSelecting && Boolean(up && !up.hidden);
      const hasAux = sortVisible || upVisible;
      if (capGeomDirty) {
        cachedAuxOffset = sortVisible ? sort.offsetLeft : (upVisible ? up.offsetLeft : 0);
        if (sortVisible && upVisible) cachedAuxWidth = Math.max(sort.offsetWidth, (up.offsetLeft + up.offsetWidth) - sort.offsetLeft);
        else if (sortVisible) cachedAuxWidth = sort.offsetWidth;
        else if (upVisible) cachedAuxWidth = up.offsetWidth;
        else cachedAuxWidth = 0;
        cachedTitleBlockW = titleBlock.clientWidth || 300;
        capGeomDirty = false;
      }
      const auxOffset = hasAux ? cachedAuxOffset : 0;
      const auxWidth = hasAux ? cachedAuxWidth : 0;

      const isTag = Boolean(tagHeading && !tagHeading.hidden && tagHeading.textContent?.trim());
      const labelText = (isTag ? tagHeading.textContent : pageLabel?.textContent || '').trim();
      const compactSize = d.actionSize >= 40 ? 15.5 : 14;
      const rawTitleW = measureTextW(labelText, compactSize, 700, d.fontFamily) + (isTag ? 38 : 4);

      const textInset = navBack && !navBack.hidden ? d.actionSize + 10 : 0;
      const availW = Math.max(88, cachedTitleBlockW - textInset - 6);
      const padL = isTag ? 7 : 16;
      const padR = hasAux ? 8 : (isTag ? 7 : 16);
      const sepBefore = isTag ? 8 : 9;
      const sepGap = hasAux ? (sepBefore + 1 + 9) : 0;
      const safeAuxW = hasAux ? Math.min(auxWidth, Math.max(48, availW - padL - sepGap - padR - 54)) : 0;
      const maxTitleW = Math.max(54, availW - padL - sepGap - safeAuxW - padR);
      const compactTitleW = Math.min(Math.max(28, rawTitleW), maxTitleW);
      const pillW = Math.min(availW, Math.max(66, Math.round(padL + compactTitleW + sepGap + safeAuxW + padR)));
      const sepX = Math.round(padL + compactTitleW + sepBefore);
      const targetAuxX = Math.round(padL + compactTitleW + sepGap);

      return {
        hasAux,
        auxOffset,
        compactSize,
        compactTitleW,
        availW,
        padL,
        pillW,
        sepX,
        targetAuxX,
        sig: `${labelText}|${isTag}|${hasAux}|${auxOffset}|${auxWidth}|${textInset}|${Math.round(availW)}`,
      };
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
      dimensions = {
        expanded, compact, titlebar, compactContent, actionSize, titleSize, titleY,
        contextHeight: context.offsetHeight || 22,
        commandsWidth: actions.offsetWidth + leading + 12,
        fontFamily: getComputedStyle(title).fontFamily,
      };
      setVar(head, '--gh-command-space', dimensions.commandsWidth + 'px');
      needsMeasure = false;
      capGeomDirty = true;
      lastKey = '';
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
      const cap = computeCapsuleGeometry(d);
      const key = `${rise}|${cap.sig}`;
      if (key === lastKey) return;
      const riseChanged = !lastKey || !lastKey.startsWith(rise + '|');
      lastKey = key;

      const progress = rise / distance;
      const t = smooth(0, 1, progress);
      const snap = value => Math.round(value * dpr) / dpr;

      head.classList.toggle('is-scrolled', rise > 0);
      head.classList.toggle('is-pill', progress > 0.45);

      const cmdStartY = d.titleY + 8;
      const cmdCompactY = d.titlebar + (d.compactContent - d.actionSize) / 2;
      const cmdY = mix(cmdStartY, cmdCompactY, progress);

      const displaySize = mix(d.titleSize, cap.compactSize, t);
      const compactTitleY = cmdCompactY + (d.actionSize - cap.compactSize * 1.25) / 2;
      const titleY = mix(d.titleY, compactTitleY, t);
      const titleX = mix(0, cap.padL, t);
      const titleMax = progress <= 0.01 ? '100%' : Math.ceil(mix(cap.availW, cap.compactTitleW + 2, t)) + 'px';

      const contextStartY = d.titleY + d.titleSize * 1.25 + 7;
      const compactContextY = cmdCompactY + (d.actionSize - d.contextHeight) / 2;
      const contextY = mix(contextStartY, compactContextY, t);
      const sortShift = cap.hasAux ? mix(0, cap.targetAuxX - cap.auxOffset, t) : 0;

      const pillA = smooth(0.22, 0.90, progress);
      const pillS = mix(0.93, 1, smooth(0.18, 0.96, progress));
      const sepA = cap.hasAux ? smooth(0.58, 1, progress) : 0;

      const instantPill = !pillWidthReady || progress <= 0.1 || riseChanged;
      const widthChanged = Math.abs(cap.pillW - targetPillW) > 0.5;
      targetPillW = cap.pillW;
      if (!instantPill && widthChanged) {
        if (!pillMorphing) {
          pillMorphing = true;
          window.Glisse?.beginMorph?.(titlePill);
        }
      } else if (pillMorphing && instantPill) {
        pillMorphing = false;
        window.Glisse?.endMorph?.(titlePill);
      }
      pillWidthSpring.set(cap.pillW, instantPill);
      pillWidthReady = true;

      setVar(head, '--gh-rise', snap(rise) + 'px');
      setVar(document.documentElement, '--gh-progress', String(progress));
      setVar(head, '--gh-title-y', snap(titleY) + 'px');
      setVar(head, '--gh-title-x', snap(titleX) + 'px');
      setVar(head, '--gh-title-size', snap(displaySize) + 'px');
      setVar(head, '--gh-title-max', titleMax);
      setVar(head, '--gh-context-y', snap(contextY) + 'px');
      setVar(head, '--gh-command-y', snap(cmdY) + 'px');
      setVar(head, '--gh-paper', String(1 - smooth(0, 0.85, progress)));
      setVar(head, '--gh-aux', String(1 - smooth(0.02, 0.52, progress)));
      setVar(head, '--gh-aux-shift', snap(-4 * progress) + 'px');
      setVar(head, '--gh-sort-shift', snap(sortShift) + 'px');
      setVar(head, '--gh-blur', (14 * progress) + 'px');
      setVar(head, '--gh-titlebar-tint', String(progress * 0.48));
      setVar(head, '--gh-secondary', String(Math.round(mix(54, 24, progress))));
      setVar(head, '--gh-pill-a', String(pillA));
      setVar(head, '--gh-pill-s', pillS.toFixed(4));
      setVar(head, '--gh-sep-x', snap(cap.sepX) + 'px');
      setVar(head, '--gh-sep-a', String(sepA));
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function update() {
      needsMeasure = true;
      capGeomDirty = true;
      schedule();
    }
    window.addEventListener('resize', update);
    const resize = new ResizeObserver(update);
    resize.observe(head);
    resize.observe(titleBlock);
    resize.observe(scroller);
    if (batch) resize.observe(batch);
    new MutationObserver(update).observe(document.documentElement, { attributes: true, attributeFilter: ['data-fullscreen', 'data-maximized'] });
    new MutationObserver(() => {
      capGeomDirty = true;
      schedule();
    }).observe(titleBlock, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
    // Subtle tactile liquid pulse on title capsule when clicking sort / tag-heading while in pill mode
    for (const btn of [sort, tagHeading].filter(Boolean)) {
      btn.addEventListener('pointerdown', e => {
        if (e.isPrimary && e.button === 0 && head.classList.contains('is-pill')) {
          window.Glisse?.liquidPulse?.(titlePill, 0.024);
        }
      }, { passive: true });
    }
    scroller.addEventListener('scroll', schedule, { passive: true });
    document.fonts?.ready.then(update);
    paint();
    mounted = { update, pill: titlePill };
    return mounted;
  }

  window.GlassHeader = { mount };
})();
