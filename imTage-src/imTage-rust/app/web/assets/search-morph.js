(() => {
  'use strict';
  const { el, clamp, makeVarSetter } = window.AlbumUI;
  const ns = 'http://www.w3.org/2000/svg';
  const instances = new WeakMap();
  let serial = 0;
  const ease = (a, b, t) => { const p = clamp((t - a) / (b - a), 0, 1); return p * p * (3 - 2 * p); };
  const n = value => String(Math.round(value * 1000) / 1000);
  function svg(name, attrs, parent) {
    const element = document.createElementNS(ns, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    parent.append(element);
    return element;
  }
  function pill(left, right, r) {
    return `M${n(left + r)},0H${n(right - r)}a${n(r)},${n(r)} 0 0 1 0,${n(2 * r)}H${n(left + r)}a${n(r)},${n(r)} 0 0 1 0,${n(-2 * r)}Z`;
  }

  // Equal-radius lobes first meet tangentially. The neck trims progressively more
  // of each circular cap. At both trim points the cubic shares the circle tangent.
  function joined(left, right, seams, r, progress) {
    if (progress >= .99999) return pill(left, right, r);
    const angle = Math.PI / 2 * progress;
    const run = r * (1 - Math.cos(angle));
    const y = r * (1 - Math.sin(angle));
    const rise = r * Math.tan(angle / 2) * Math.cos(angle);
    const neckY = y + .64 * rise;
    function trace(end, centres, sign) {
      let d = `a${n(r)},${n(r)} 0 0 1 ${n(sign * r)},${n(-sign * r)}`;
      const py = v => n(sign === 1 ? v : 2 * r - v);
      for (const x of centres) {
        d += `H${n(x - sign * r)}A${n(r)},${n(r)} 0 0 1 ${n(x - sign * run)},${py(y)}`;
        d += `C${n(x - sign * run * .58)},${py(y + .42 * rise)} ${n(x - sign * run * .32)},${py(neckY)} ${n(x)},${py(neckY)}`;
        d += `C${n(x + sign * run * .32)},${py(neckY)} ${n(x + sign * run * .58)},${py(y + .42 * rise)} ${n(x + sign * run)},${py(y)}`;
        d += `A${n(r)},${n(r)} 0 0 1 ${n(x + sign * r)},${py(0)}`;
      }
      return d + `H${n(end - sign * r)}a${n(r)},${n(r)} 0 0 1 ${n(sign * r)},${n(sign * r)}`;
    }
    return `M${n(left)},${n(r)}` + trace(right, seams, 1) + trace(left, [...seams].reverse(), -1) + 'Z';
  }

  function material(commands) {
    const id = 'search-lens-' + ++serial;
    const layer = el('div', 'sm-material');
    layer.setAttribute('aria-hidden', 'true');
    const surface = el('div', 'sm-surface');
    layer.append(surface);
    const ink = svg('svg', {class: 'sm-outline', 'aria-hidden': 'true', focusable: 'false'}, layer);
    const defs = svg('defs', {}, ink);
    const clip = svg('clipPath', {id: id + '-clip', clipPathUnits: 'userSpaceOnUse'}, defs);
    const shape = svg('path', {id: id + '-shape'}, clip);
    const shadow = svg('filter', {id: id + '-shadow', filterUnits: 'userSpaceOnUse', x: -24, y: -24, 'color-interpolation-filters': 'sRGB'}, defs);
    svg('feGaussianBlur', {in: 'SourceAlpha', stdDeviation: 3.4}, shadow);
    svg('feOffset', {dy: 2.2, result: 'fall'}, shadow);
    svg('feComposite', {in: 'fall', in2: 'SourceAlpha', operator: 'out'}, shadow);
    const glint = svg('linearGradient', {id: id + '-light', x1: '0%', y1: '0%', x2: '12%', y2: '100%'}, defs);
    for (const [offset, color, opacity] of [[0, '#fff', .88], [.3, '#eef5ff', .45], [.66, '#cbd5e1', .18], [1, '#475569', .14]])
      svg('stop', {offset, 'stop-color': color, 'stop-opacity': opacity}, glint);
    svg('use', {href: '#' + shape.id, fill: 'black', filter: 'url(#' + shadow.id + ')', opacity: .24}, ink);
    svg('use', {class: 'sm-glint', href: '#' + shape.id, fill: 'none', stroke: 'url(#' + glint.id + ')', 'stroke-width': 1}, ink);
    surface.style.clipPath = 'url(#' + clip.id + ')';
    commands.prepend(layer);
    return {
      shape,
      resize(width, height) {
        layer.style.width = width + 'px';
        ink.setAttribute('width', width);
        ink.setAttribute('height', height);
        ink.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        shadow.setAttribute('width', width + 48);
        shadow.setAttribute('height', height + 48);
      },
    };
  }

  function mount(commands, options = {}) {
    if (instances.has(commands)) return instances.get(commands);
    const field = commands.querySelector('[data-morph-field]'), toggle = field.querySelector('[data-morph-toggle]');
    const close = field.querySelector('[data-morph-close]'), input = field.querySelector('input');
    const play = commands.querySelector('#play-btn'), more = commands.querySelector('#more');
    commands.classList.add('search-morph');
    const glass = material(commands);
    const put = makeVarSetter();
    let geometry, open = false, p = 0, frame = 0, start = null, mergeMs = 380;

    function draw() {
      if (!geometry) return;
      const {diameter, width, full, parts, seams} = geometry, first = full - width, r = diameter / 2;
      const travel = .10 * ease(0, .46, p) + .90 * ease(.36, 1, p);
      const origin = first * (1 - travel);
      const right = first + diameter + (width - diameter) * ease(.19, .67, p);
      let d = '';
      if (p >= .27) {
        d = joined(origin, full, seams, r, ease(.27, .62, p));
      } else {
        const meet = ease(0, .27, p);
        parts.forEach(([a, b], i) => {
          const l = i ? a + (seams[i - 1] - a) * meet : origin;
          const h = i < seams.length ? b + (seams[i] - b) * meet : b;
          d += pill(l, h, r);
        });
      }
      glass.shape.setAttribute('d', d);
      put(field, 'left', n(origin - first) + 'px');
      put(field, 'width', n(right - origin) + 'px');
      put(commands.parentElement, '--sm-title-space', n(full - origin + geometry.trailing + 12) + 'px');
      const ink = String(1 - ease(.22, .60, p));
      put(play, 'opacity', ink);
      put(more, 'opacity', ink);
      const reveal = String(ease(.52, .88, p));
      put(input, 'opacity', reveal);
      put(close, 'opacity', reveal);
    }

    function measure() {
      const diameter = commands.offsetHeight;
      if (!diameter || !commands.offsetWidth) return;
      // Read ALL geometry BEFORE mutating inline width/vars to avoid forced synchronous reflow.
      const style = getComputedStyle(commands);
      const edge = commands.getBoundingClientRect().right;
      const parentRight = commands.parentElement.getBoundingClientRect().right;
      const rawMs = parseFloat(style.getPropertyValue('--sm-merge-ms'));
      mergeMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 380;
      const gap = parseFloat(style.getPropertyValue('--sm-gap')) || 8;
      const playWidth = parseFloat(style.getPropertyValue('--sm-play')) || 80;
      const sizes = [diameter, ...(play.hidden ? [] : [playWidth]), ...(more.hidden ? [] : [diameter])];
      const width = sizes.reduce((a, b) => a + b, 0) + gap * (sizes.length - 1);
      const trailing = parentRight - edge;
      const room = Math.max(width, edge - trailing - Math.min(104, innerWidth * .24) - 12);
      const full = Math.round(Math.min(room, Math.max(width + 40, Math.min(380, Math.max(238, innerWidth * .39)))));
      put(commands, 'width', width + 'px');
      put(commands, '--sm-width', width + 'px');
      put(commands, '--sm-full', full + 'px');
      const parts = [], seams = [];
      let x = full - width;
      for (const size of sizes) {
        parts.push([x, x + size]);
        x += size + gap;
        seams.push(x - gap / 2);
      }
      seams.pop();
      geometry = {diameter, width, full, parts, seams, trailing};
      glass.resize(full, diameter);
      draw();
    }

    function tick(time) {
      frame = 0;
      if (start !== null) p = clamp(p + (time - start) / mergeMs * (open ? 1 : -1), 0, 1);
      start = time;
      draw();
      if (p !== Number(open)) frame = requestAnimationFrame(tick);
      else start = null;
    }

    function setOpen(value, {animate = true} = {}) {
      if (value) measure();
      open = Boolean(value);
      commands.dataset.searchOpen = String(open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '收起搜索' : '搜索当前范围');
      window.AlbumTooltip?.set(toggle, open ? '收起搜索' : '搜索当前范围', open ? 'Esc' : 'Ctrl+F', {place: 'bottom'});
      input.inert = close.inert = !open;
      more.inert = play.inert = open;
      if (!animate || window.albumReducedMotion()) {
        cancelAnimationFrame(frame); frame = 0; start = null; p = Number(open); draw();
      } else if (!frame) frame = requestAnimationFrame(tick);
    }

    toggle.addEventListener('click', e => options.onToggle?.(!open, e.detail === 0));
    close.addEventListener('click', e => options.onToggle?.(false, e.detail === 0));
    for (const node of [play, more]) new MutationObserver(measure).observe(node, {attributes: true, attributeFilter: ['hidden']});
    new ResizeObserver(measure).observe(commands);
    window.addEventListener('resize', measure);
    const controller = {setOpen, isOpen: () => open};
    instances.set(commands, controller);
    measure();
    return controller;
  }

  window.SearchMorph = {mount};
})();
