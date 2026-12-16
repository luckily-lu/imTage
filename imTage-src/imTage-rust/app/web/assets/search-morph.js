/* Zero-Reflow iOS 26 Liquid Glass Search Capsule & Coordinated Neighbor Choreography
 * Dual independent edge springs (leftEdge & rightEdge) on an isolated GPU glass shell + SVG rim,
 * live Snell's-law bezel refraction throughout motion, space-gated input reveal,
 * and spatially synchronized elastic yielding/re-emergence of #play-btn and #more. */
(() => {
  'use strict';
  const { clamp, makeVarSetter } = window.AlbumUI;
  const instances = new WeakMap();
  const smoothstep = t => {
    const c = clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
  };

  function mount(commands, options = {}) {
    if (instances.has(commands)) return instances.get(commands);
    const field = commands.querySelector('[data-morph-field]');
    const toggle = field.querySelector('[data-morph-toggle]');
    const close = field.querySelector('[data-morph-close]');
    const input = field.querySelector('input');
    const play = commands.querySelector('#play-btn');
    const more = commands.querySelector('#more');

    commands.classList.add('search-morph');
    field.classList.add('liquid-glass');
    play?.classList.add('liquid-glass');
    more?.classList.add('liquid-glass');

    const put = makeVarSetter();
    let geometry = null;
    let open = false;
    let morphing = false;

    function syncTitleSpace() {
      if (!geometry || !commands.parentElement) return;
      const space = open ? Math.round(geometry.full + geometry.trailing + 12) + 'px' : '0px';
      put(commands.parentElement, '--sm-title-space', space);
    }

    let lastInputVis = '';
    let lastCloseVis = '';
    function paintCoordinated({ l, r, w, settled }) {
      const g = geometry;
      if (!g) return;
      const collapsedL = Math.max(0, g.full - g.width);
      const collapsedR = collapsedL + g.diameter;

      // Search icon glides cleanly inside the leading circular cap of the glass capsule
      toggle.style.transform = Math.abs(l) > 0.05 ? `translate3d(${l.toFixed(2)}px, 0, 0)` : 'none';

      // Pixel-clearance gated content reveal: moving glass edges NEVER slice opaque placeholder/input text or float × outside!
      const spanRatio = clamp((w - g.diameter) / Math.max(1, g.full - g.diameter), 0, 1);
      const edgeShort = Math.max(Math.max(0, l), Math.max(0, g.full - r));
      const textAlpha = open
        ? smoothstep(1 - edgeShort / 22) * smoothstep((spanRatio - 0.72) / 0.24)
        : smoothstep(1 - edgeShort / 10) * smoothstep((spanRatio - 0.84) / 0.14);
      const closeAlpha = open
        ? smoothstep((spanRatio - 0.72) / 0.24)
        : smoothstep((spanRatio - 0.80) / 0.16);

      if (textAlpha < 0.004) {
        if (lastInputVis !== 'hidden') {
          input.style.visibility = 'hidden';
          input.style.opacity = '0';
          input.style.removeProperty('clip-path');
          lastInputVis = 'hidden';
        }
      } else {
        if (lastInputVis !== 'visible') {
          input.style.visibility = 'visible';
          lastInputVis = 'visible';
        }
        input.style.opacity = textAlpha.toFixed(3);
        input.style.transform = textAlpha < 0.995 ? `translate3d(${(5 * (1 - textAlpha)).toFixed(2)}px, 0, 0)` : 'none';
        if (!settled && edgeShort > 0.5) {
          input.style.clipPath = `inset(0 ${Math.max(0, g.full - r).toFixed(1)}px 0 ${Math.max(0, l).toFixed(1)}px)`;
        } else {
          input.style.removeProperty('clip-path');
        }
      }

      // Close button rides inside the live right circular cap (can NEVER float outside the glass shell!)
      if (closeAlpha < 0.004) {
        if (lastCloseVis !== 'hidden') {
          close.style.visibility = 'hidden';
          close.style.opacity = '0';
          lastCloseVis = 'hidden';
        }
      } else {
        if (lastCloseVis !== 'visible') {
          close.style.visibility = 'visible';
          lastCloseVis = 'visible';
        }
        const closeX = r - g.full;
        const closeScale = 0.84 + 0.16 * closeAlpha;
        close.style.opacity = closeAlpha.toFixed(3);
        close.style.transform = (Math.abs(closeX) > 0.05 || closeAlpha < 0.995)
          ? `translate3d(${closeX.toFixed(2)}px, 0, 0) scale(${closeScale.toFixed(4)})`
          : 'none';
      }

      // Coordinated neighbor wave: #play-btn yields first as rightEdge sweeps rightward,
      // #more yields right behind it; on collapse #more emerges first, then #play-btn!
      if (play && !play.hidden) {
        const playStart = collapsedR + g.gap;
        const cover = smoothstep((r - (playStart - 12)) / Math.max(24, g.playWidth * 0.78));
        if (cover < 0.002 && !open && settled) {
          play.style.removeProperty('opacity');
          play.style.removeProperty('transform');
        } else {
          const op = Math.pow(1 - cover, 1.25);
          const shiftX = 14 * cover;
          const sc = 1 - 0.14 * cover;
          play.style.opacity = op.toFixed(3);
          play.style.transform = `translate3d(${shiftX.toFixed(2)}px, 0, 0) scale(${sc.toFixed(4)})`;
        }
      }
      if (more && !more.hidden) {
        const moreStart = g.full - g.diameter;
        const cover = smoothstep((r - (moreStart - 24)) / Math.max(24, g.diameter * 0.96));
        if (cover < 0.002 && !open && settled) {
          more.style.removeProperty('opacity');
          more.style.removeProperty('transform');
        } else {
          const op = Math.pow(1 - cover, 1.35);
          const shiftX = 10 * cover;
          const sc = 1 - 0.16 * cover;
          more.style.opacity = op.toFixed(3);
          more.style.transform = `translate3d(${shiftX.toFixed(2)}px, 0, 0) scale(${sc.toFixed(4)})`;
        }
      }
    }

    function finishMorph() {
      if (!morphing) return;
      morphing = false;
      window.Glisse?.endMorph?.(field);
    }

    const capsule = window.Glisse?.createLiquidCapsule
      ? window.Glisse.createLiquidCapsule(field, {
          onFrame: paintCoordinated,
          onRest: finishMorph,
        })
      : null;

    // Immediate tactile elastic swell + hover tint on search orb (avoids expensive :has() selector)
    toggle.addEventListener('pointerenter', () => { field.dataset.toggleHover = ''; }, { passive: true });
    toggle.addEventListener('pointerleave', () => { delete field.dataset.toggleHover; }, { passive: true });
    const releasePress = () => capsule?.setPressed(false);
    toggle.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0 || open) return;
      capsule?.setPressed(true);
      window.addEventListener('pointerup', releasePress, { once: true });
      window.addEventListener('pointercancel', releasePress, { once: true });
    });

    function measure(instant = true) {
      const diameter = commands.offsetHeight;
      if (!diameter || !commands.parentElement) return;
      const style = getComputedStyle(commands);
      const gap = parseFloat(style.getPropertyValue('--sm-gap')) || 9;
      const playWidth = parseFloat(style.getPropertyValue('--sm-play')) || 84;
      const sizes = [diameter, ...(play && !play.hidden ? [playWidth] : []), ...(more && !more.hidden ? [diameter] : [])];
      const width = sizes.reduce((a, b) => a + b, 0) + gap * (sizes.length - 1);
      const edge = commands.getBoundingClientRect().right;
      const parentRight = commands.parentElement.getBoundingClientRect().right;
      const fullCluster = diameter * 2 + playWidth + gap * 2;
      const trailing = Math.max(0, parentRight - edge);
      const room = Math.max(width, edge - trailing - Math.min(104, innerWidth * .24) - 12);
      const full = Math.round(Math.min(room, Math.max(fullCluster + 40, Math.min(380, Math.max(238, innerWidth * .39)))));
      const changed = !geometry || geometry.width !== width || geometry.full !== full || geometry.diameter !== diameter || Math.abs(geometry.trailing - trailing) > 0.5;
      geometry = { diameter, width, full, trailing, gap, playWidth };
      if (!changed) return;

      if (instant) commands.classList.add('is-instant');
      put(commands, 'width', width + 'px');
      put(commands, '--sm-width', width + 'px');
      put(commands, '--sm-full', full + 'px');
      syncTitleSpace();

      const collapsedL = Math.max(0, full - width);
      if (capsule) {
        capsule.setHostSize(full, diameter);
        if (open) capsule.jump(0, full);
        else capsule.jump(collapsedL, collapsedL + diameter);
      } else {
        paintCoordinated({ l: open ? 0 : collapsedL, r: open ? full : collapsedL + diameter, w: open ? full : diameter, settled: true });
      }
      if (instant) {
        void commands.offsetWidth;
        commands.classList.remove('is-instant');
      }
      window.Glisse?.prewarmBackdropLens?.(field, full, diameter, diameter / 2);
    }

    function setOpen(value, { animate = true } = {}) {
      const next = Boolean(value);
      const instant = !animate || window.albumReducedMotion();
      if (!geometry) measure(true);
      if (instant) commands.classList.add('is-instant');
      open = next;
      commands.dataset.searchOpen = String(open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '收起搜索' : '搜索当前范围');
      window.AlbumTooltip?.set(toggle, open ? '收起搜索' : '搜索当前范围', open ? 'Esc' : 'Ctrl+F', { place: 'bottom' });
      input.inert = close.inert = !open;
      if (more) more.inert = open;
      if (play) play.inert = open;
      syncTitleSpace();

      const g = geometry;
      if (!g) return;
      const collapsedL = Math.max(0, g.full - g.width);
      const collapsedR = collapsedL + g.diameter;

      if (!instant) {
        morphing = true;
        window.Glisse?.beginMorph?.(field);
      } else {
        morphing = false;
      }

      if (capsule) {
        capsule.setPressed(false);
        if (open) {
          // Right edge surges across Play & More first; left edge blooms smoothly leftward!
          capsule.animateTo(0, g.full, {
            leftOmega: 17.6, leftZeta: 0.80,
            rightOmega: 21.4, rightZeta: 0.80,
            kickL: -180, kickR: 260,
            instant,
          });
        } else {
          // Left edge retracts first; right edge trails with viscous pull, uncovering More then Play!
          capsule.animateTo(collapsedL, collapsedR, {
            leftOmega: 22.4, leftZeta: 0.86,
            rightOmega: 18.8, rightZeta: 0.85,
            kickL: 160, kickR: -140,
            instant,
          });
        }
      } else {
        paintCoordinated({ l: open ? 0 : collapsedL, r: open ? g.full : collapsedR, w: open ? g.full : g.diameter, settled: true });
      }

      if (instant) {
        finishMorph();
        void commands.offsetWidth;
        commands.classList.remove('is-instant');
      }
    }

    toggle.addEventListener('click', e => options.onToggle?.(!open, e.detail === 0));
    close.addEventListener('click', e => options.onToggle?.(false, e.detail === 0));
    for (const node of [play, more].filter(Boolean)) {
      new MutationObserver(() => measure(true)).observe(node, { attributes: true, attributeFilter: ['hidden'] });
    }
    window.addEventListener('resize', () => measure(true));

    commands.dataset.searchOpen = 'false';
    const controller = { setOpen, isOpen: () => open };
    instances.set(commands, controller);
    measure(true);
    return controller;
  }

  window.SearchMorph = { mount };
})();
