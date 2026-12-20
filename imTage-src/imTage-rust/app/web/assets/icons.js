(() => {
  'use strict';

  const lines = {
    sparkles: '<path d="m10 3 2.4 6.6L19 12l-6.6 2.4L10 21l-2.4-6.6L1 12l6.6-2.4L10 3ZM19 2v5m-2.5-2.5h5M20 17v4m-2-2h4"/>',
    globe:'<circle cx="12" cy="12" r="9"/><path d="M3.4 9h17.2M3.4 15h17.2M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/>',
    download:'<path d="M12 3v12m-4-4 4 4 4-4M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
    compass:'<circle cx="12" cy="12" r="9"/><path d="m16 8-2.5 5.5L8 16l2.5-5.5Z"/>',
    rank:'<path d="M3 20h18M5 17v-6h4v6m1-0V4h4v13m1 0V8h4v9"/>',
    photo: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.5" fill="currentColor" stroke="none"/><path d="m4 16 4.5-4.5L12 15l4-5 4 5"/>',
    tags: '<path d="M3.3 5.5a2.2 2.2 0 0 1 2.2-2.2H12l8.3 8.2a2 2 0 0 1 0 2.8l-6 6a2 2 0 0 1-2.8 0L3.3 12z"/><circle cx="8.2" cy="8.2" r="1.45" fill="currentColor" stroke="none"/>',
    folder: '<path d="M3 7.5V6a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.5Z"/><path d="M3 9.5h18"/>',
    heart: '<path d="M20.1 5.4c-2.4-2-5.7-1.5-8.1 1.5-2.4-3-5.7-3.5-8.1-1.5-2.6 2.2-2.3 5.8.3 8.5l6.6 6.2c.7.7 1.7.7 2.4 0l6.6-6.2c2.6-2.7 2.9-6.3.3-8.5Z"/>',
    trash: '<path d="M4 7h16M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M6 7l.9 12a2 2 0 0 0 2 2h6.2a2 2 0 0 0 2-2L18 7M10 11v6M14 11v6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
    play: '<path d="M7 4.8c0-.7.7-1 1.3-.6l12 7.1c.6.3.6 1.1 0 1.4l-12 7.1c-.6.4-1.3.1-1.3-.6z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M8 5.3v13.4m8-13.4v13.4" stroke-width="3.4"/>',
    replay: '<path d="M4 9a8.4 8.4 0 1 1-.1 5M4 3.8v5.3h5.3"/>',
    screen: '<path d="M8.4 3.8H4v4.4m11.6-4.4H20v4.4M4 15.8v4.4h4.4m7.2 0H20v-4.4"/>',
    shrink: '<path d="M4 8h4V4m8 0v4h4M8 20v-4H4m16 0h-4v4"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
    zoom: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5M8 10.5h5M10.5 8v5"/>',
    more: '<g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="19" cy="12" r="1.75"/></g>',
    right: '<path d="m9 5 7 7-7 7"/>',
    chevron: '<path d="m5.8 9 6.2 6.2L18.2 9"/>',
    back: '<path d="m14.7 5-7 7 7 7"/>',
    return: '<path d="m10.8 4.8-7.2 7.2 7.2 7.2M4.3 12h16.1"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-3-5.5 3 1-6.2L3 9.6l6.2-.9z"/>',
    monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v3m-4 1h8"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
    clock: '<circle cx="12" cy="12" r="8.6"/><path d="M12 6.5V12l3.6 2.3"/>',
    info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11.5v5"/><circle cx="12" cy="7.8" r="1.1" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M20 10a8 8 0 1 0-.3 5m.3-11v6h-6"/>',
    film: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7.5 6v12M16.5 6v12"/>',
    sliders: '<path d="M4 7h8m6 0h2M4 17h2m6 0h8"/><circle cx="15" cy="7" r="2.5"/><circle cx="9" cy="17" r="2.5"/>',
    winMin: '<path d="M5 12h14"/>',
    winMax: '<rect x="5" y="5" width="14" height="14" rx="2.5"/>',
    winRestore: '<rect x="4.5" y="7.5" width="11.5" height="11.5" rx="2"/><path d="M8.5 7.5V6a2 2 0 0 1 2-2H18a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-1.5"/>',
    external: '<path d="M14 4h6v6M10 14 20 4M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/>',
    edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16 7l2.5 2.5M18.5 4.5 21 7"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    shield: '<path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z"/>',
    /* Refined Spatial Liquid Glass Viewer Icon Set (unified 1.7px SF-inspired geometry) */
    vBack: '<path d="M10.5 6.5 5 12l5.5 5.5M5.5 12H19"/>',
    vHeart: '<path d="M12 20.2c-.35 0-.7-.14-.98-.4l-5.9-5.5C2.8 12.1 2.6 8.8 4.6 6.8a4.9 4.9 0 0 1 7.4.65 4.9 4.9 0 0 1 7.4-.65c2 2 1.8 5.3-.52 7.5l-5.9 5.5c-.28.26-.63.4-.98.4Z"/>',
    vTag: '<path d="M4 6.2A2.2 2.2 0 0 1 6.2 4h5.1c.6 0 1.15.24 1.56.65l6.85 6.85a2.2 2.2 0 0 1 0 3.1l-5.1 5.1a2.2 2.2 0 0 1-3.1 0L4.65 12.86A2.2 2.2 0 0 1 4 11.3Z"/><circle cx="8.5" cy="8.5" r="1.25" fill="currentColor" stroke="none"/>',
    vZoom: '<circle cx="10.5" cy="10.5" r="6.25"/><path d="m15.2 15.2 4.3 4.3"/><path d="M10.5 8.1v4.8M8.1 10.5h4.8"/>',
    vPlay: '<path d="M7.5 6.3c0-1.05 1.12-1.7 2.02-1.18l8.85 5.1c.9.52.9 1.84 0 2.36l-8.85 5.1c-.9.52-2.02-.13-2.02-1.18Z"/>',
    vPause: '<rect x="6.5" y="5.5" width="3.5" height="13" rx="1.4"/><rect x="14" y="5.5" width="3.5" height="13" rx="1.4"/>',
    vFilm: '<rect x="6.5" y="4.5" width="11" height="15" rx="2.4"/><path d="M3.2 7.2v9.6M20.8 7.2v9.6"/>',
    vTrash: '<path d="M4.5 7h15M9.5 7V5.4c0-.8.64-1.4 1.4-1.4h2.2c.76 0 1.4.6 1.4 1.4V7M6.5 7l.85 11.2c.1 1.05.98 1.8 2.04 1.8h5.22c1.06 0 1.94-.75 2.04-1.8L17.5 7"/><path d="M10.2 11.2v5.1M13.8 11.2v5.1"/>',
    vReplay: '<path d="M4.5 11.5A7.5 7.5 0 1 1 6.7 17"/><path d="M4.5 6.5v5h5"/>',
    vSave: '<path d="M12 4.5v10.5m0 0-3.8-3.8M12 15l3.8-3.8M5 19.5h14"/>',
    vPages: '<rect x="4" y="7" width="12" height="13" rx="2.2"/><path d="M8 7V5.8A1.8 1.8 0 0 1 9.8 4h8.4A1.8 1.8 0 0 1 20 5.8v9.4a1.8 1.8 0 0 1-1.8 1.8H16"/>',
    vHd: '<rect x="3.5" y="5.5" width="17" height="13" rx="3"/><path d="M7.5 9.2v5.6m0-2.8h3m0-2.8v5.6M13.8 9.2v5.6h1.35a2.4 2.4 0 0 0 0-5.6Z"/>',
    vWork: '<rect x="4.5" y="6.5" width="11.5" height="13" rx="2.2"/><path d="M8.5 6.5V5.2A1.7 1.7 0 0 1 10.2 3.5h7.6a1.7 1.7 0 0 1 1.7 1.7v10.6a1.7 1.7 0 0 1-1.7 1.7H16"/>',
    vClock: '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3.1 1.9"/>',
    vScreen: '<path d="M8.5 4.5h-3a1 1 0 0 0-1 1v3m11-4h3a1 1 0 0 1 1 1v3m0 7v3a1 1 0 0 1-1 1h-3m-7 0h-3a1 1 0 0 1-1-1v-3"/>',
    vShrink: '<path d="M4.5 8.5h3a1 1 0 0 0 1-1v-3m11 4h-3a1 1 0 0 1-1-1v-3m0 15v-3a1 1 0 0 1 1-1h3m-15 0h3a1 1 0 0 1 1 1v3"/>',
    vWinMin: '<path d="M6.5 12h11"/>',
    vWinMax: '<rect x="6" y="6" width="12" height="12" rx="2.4"/>',
    vWinRestore: '<rect x="5.5" y="8" width="10.5" height="10.5" rx="2.2"/><path d="M8.5 8V6.8A1.8 1.8 0 0 1 10.3 5h6.9A1.8 1.8 0 0 1 19 6.8v6.9a1.8 1.8 0 0 1-1.8 1.8H16"/>',
    vWinClose: '<path d="M7 7l10 10M17 7 7 17"/>',
  };

  // Knockouts are subpaths of the silhouette, allowing the current glass surface to show through.
  const solid = {
    photo: 'M5.5 3h13A3.5 3.5 0 0 1 22 6.5v11a3.5 3.5 0 0 1-3.5 3.5h-13A3.5 3.5 0 0 1 2 17.5v-11A3.5 3.5 0 0 1 5.5 3ZM6 5.5c-.8 0-1.5.6-1.5 1.5v8.5l3.3-3.3c.4-.4 1-.4 1.4 0l2 2 3.8-4.3c.4-.5 1.1-.5 1.5 0l3 3.6V7c0-.9-.6-1.5-1.5-1.5Zm.8 3.4a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0Z',
    tags: 'M5.4 2.5h6.4c.7 0 1.3.3 1.8.8l7.7 7.8a2.8 2.8 0 0 1 0 4l-6.2 6.2a2.8 2.8 0 0 1-4 0l-7.8-7.8a2.6 2.6 0 0 1-.8-1.8V5.4a2.9 2.9 0 0 1 2.9-2.9Zm.5 5.5a2.1 2.1 0 1 0 4.2 0 2.1 2.1 0 0 0-4.2 0Zm4.3 7.1 3.2 3.2a1 1 0 0 0 1.4-1.4l-3.2-3.2a1 1 0 0 0-1.4 1.4Z',
    folder: 'M5 3.5h4.5c.6 0 1.2.2 1.7.7l1.5 1.6H19A3 3 0 0 1 22 9v8.5a3.2 3.2 0 0 1-3.2 3.2H5.2A3.2 3.2 0 0 1 2 17.5v-11a3 3 0 0 1 3-3ZM5 10.3v5.9c0 .9.6 1.5 1.5 1.5h11c.9 0 1.5-.6 1.5-1.5v-5.9Z',
    heart: 'M12 21.5c-.5 0-.9-.2-1.3-.6l-6.8-6.4c-2.9-2.9-3.3-7-.5-9.6C6.2 2.5 9.8 3 12 5.5 14.2 3 17.8 2.5 20.6 5c2.8 2.6 2.4 6.6-.5 9.5l-6.8 6.4c-.4.4-.8.6-1.3.6ZM4.4 10c0 .7.5 1.2 1.2 1.2.7 0 1.2-.5 1.2-1.2 0-1.1.7-1.8 1.8-1.9.7 0 1.2-.6 1.2-1.2 0-.7-.6-1.2-1.3-1.2A4.3 4.3 0 0 0 4.4 10Z',
    trash: 'M8 5.2v-.7A2.5 2.5 0 0 1 10.5 2h3A2.5 2.5 0 0 1 16 4.5v.7h3.8a1.2 1.2 0 0 1 0 2.4H4.2a1.2 1.2 0 0 1 0-2.4Zm2 0h4v-.7a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5ZM5 9h14l-.7 10.4a2.9 2.9 0 0 1-2.9 2.6H8.6a2.9 2.9 0 0 1-2.9-2.6Zm3.5 3.3.3 6a1 1 0 0 0 2-.1l-.3-5.9a1 1 0 0 0-2 0Zm5 0-.3 5.9a1 1 0 0 0 2 .1l.3-6a1 1 0 0 0-2 0Z',
    compass: 'M12 2.2a9.8 9.8 0 1 0 0 19.6 9.8 9.8 0 0 0 0-19.6Zm4.2 5.6-2.2 5.2a1 1 0 0 1-.5.5l-5.2 2.2a.4.4 0 0 1-.5-.5l2.2-5.2a1 1 0 0 1 .5-.5l5.2-2.2a.4.4 0 0 1 .5.5ZM11.2 12a.8.8 0 1 0 1.6 0 .8.8 0 0 0-1.6 0Z',
    clock: 'M12 2.4a9.6 9.6 0 1 0 0 19.2 9.6 9.6 0 0 0 0-19.2Zm-.9 4.2a.9.9 0 0 1 1.8 0v4.9l3.2 2a.9.9 0 1 1-.9 1.5l-3.7-2.3a.9.9 0 0 1-.4-.8Z',
    rank: 'M3 19.2a.9.9 0 0 1 .9-.9h16.2a.9.9 0 1 1 0 1.8H3.9a.9.9 0 0 1-.9-.9ZM5 10.5c0-.6.4-1 1-1h2.5c.6 0 1 .4 1 1v6.2H5Zm5-6.3c0-.6.4-1 1-1h2.5c.6 0 1 .4 1 1v12.5H10Zm5 3.8c0-.6.4-1 1-1h2.5c.6 0 1 .4 1 1v8.7H15Z',
    vHeart: 'M12 21c-.5 0-.96-.18-1.35-.54l-6.1-5.68c-2.66-2.5-2.9-6.36-.55-8.72 2.25-2.25 5.8-2.05 8 .48 2.2-2.53 5.75-2.73 8-.48 2.35 2.36 2.11 6.22-.55 8.72l-6.1 5.68c-.39.36-.85.54-1.35.54Z',
    vTag: 'M6.2 3.2h5.1c.8 0 1.56.32 2.12.88l6.86 6.86a3 3 0 0 1 0 4.24l-5.1 5.1a3 3 0 0 1-4.24 0L4.08 13.42A3 3 0 0 1 3.2 11.3V6.2a3 3 0 0 1 3-3Zm2.3 3.7a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2Z',
  };

  const strCache = new Map();
  const tplCache = new Map();
  const parser = document.createElement('template');

  function albumIcon(name, size = 20) {
    if (!Object.hasOwn(lines, name)) name = 'photo';
    const pixels = Number(size) || 20;
    const key = name + ':' + pixels;
    let html = strCache.get(key);
    if (!html) {
      const glyph = lines[name];
      const shapes = solid[name]
        ? '<g class="album-icon-line">' + glyph + '</g><g class="album-icon-solid" display="none" fill="currentColor" stroke="none"><path fill-rule="evenodd" d="' + solid[name] + '"/></g>'
        : glyph;
      const className = pixels <= 16 ? 'album-symbol album-symbol-small' : 'album-symbol';
      html = '<svg class="' + className + '" data-glyph="' + name + '" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="' + pixels
        + '" height="' + pixels + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + shapes + '</svg>';
      strCache.set(key, html);
    }
    return html;
  }

  function albumIconNode(name, size = 20) {
    const pixels = Number(size) || 20;
    const key = name + ':' + pixels;
    let tpl = tplCache.get(key);
    if (!tpl) {
      parser.innerHTML = albumIcon(name, pixels);
      tpl = parser.content.firstChild;
      tplCache.set(key, tpl);
    }
    return tpl.cloneNode(true);
  }

  // Render monochrome artwork at 4x each physical dimension. Only alpha is
  // cached. The SVG still owns currentColor, layout, effects and animation.
  const SSAA = 4;
  const weights = Array.from({ length: SSAA * 2 }, (_, i) => 2 * Math.min(i, 2 * SSAA - 1 - i) + 1);
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  const maskCache = new Map();
  const surface = document.createElement('canvas');
  const ctx = surface.getContext('2d', { willReadFrequently: true });
  const output = document.createElement('canvas');
  const out = output.getContext('2d', { willReadFrequently: true });

  function outline(node) {
    if (node.localName === 'path') return new Path2D(node.getAttribute('d'));
    const path = new Path2D();
    const n = attr => Number(node.getAttribute(attr));
    if (node.localName === 'circle') {
      path.arc(n('cx'), n('cy'), n('r'), 0, Math.PI * 2);
    } else {
      path.roundRect(n('x'), n('y'), n('width'), n('height'), n('rx'));
    }
    return path;
  }

  function maskFor(svg, width, height, dpr) {
    const vb = svg.viewBox.baseVal;
    const scale = Math.min(width / vb.width, height / vb.height);
    const filled = svg.querySelector('.album-icon-solid');
    const active = filled && getComputedStyle(filled).display !== 'none';
    const layer = active ? filled : svg.querySelector('.album-icon-line') || svg;
    const shapes = layer.querySelectorAll('path, circle, rect:not(.album-ink)');
    let key = [svg.dataset.glyph || 'settings-chevron', !!active, width, height].join(':');
    const paints = [];
    for (const shape of shapes) {
      const style = getComputedStyle(shape);
      const fill = style.fill === 'none' ? '' : style.fillRule;
      const line = style.stroke === 'none' ? 0 : parseFloat(style.strokeWidth) *
        (style.vectorEffect === 'non-scaling-stroke' ? dpr / scale : 1);
      key += '|' + fill + ':' + line;
      paints.push({ shape, fill, line });
    }
    if (maskCache.has(key)) return maskCache.get(key);
    // A cache miss needs a synchronous readback and PNG encoding. Keep the
    // native SVG for this first entrance, then upgrade it once motion ends.
    if (svg.closest('#viewer.av-opening')) return undefined;

    surface.width = width * SSAA;
    surface.height = height * SSAA;
    ctx.translate(surface.width / 2, surface.height / 2);
    ctx.scale(scale * SSAA, scale * SSAA);
    ctx.translate(-vb.width / 2, -vb.height / 2);
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const { shape, fill, line } of paints) {
      const path = outline(shape);
      if (fill) ctx.fill(path, fill);
      if (line) {
        ctx.lineWidth = line;
        ctx.stroke(path);
      }
    }

    // A tent filter covers both sides of a diagonal even when it runs right
    // between two physical pixels. Weights are sampled at the 4x texel centres.
    const source = ctx.getImageData(0, 0, surface.width, surface.height).data;
    output.width = width;
    output.height = height;
    const pixels = out.createImageData(width, height);
    const temp = new Float32Array(width * surface.height);
    for (let y = 0; y < surface.height; ++y) {
      for (let x = 0; x < width; ++x) {
        let alpha = 0;
        for (let i = 0; i < weights.length; ++i) {
          const sx = x * SSAA + i - SSAA / 2;
          if (sx >= 0 && sx < surface.width) alpha += source[(y * surface.width + sx) * 4 + 3] * weights[i];
        }
        temp[y * width + x] = alpha / weightSum;
      }
    }
    for (let y = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x) {
        let alpha = 0;
        for (let i = 0; i < weights.length; ++i) {
          const sy = y * SSAA + i - SSAA / 2;
          if (sy >= 0 && sy < surface.height) alpha += temp[sy * width + x] * weights[i];
        }
        pixels.data[(y * width + x) * 4 + 3] = alpha / weightSum;
      }
    }
    out.putImageData(pixels, 0, 0);
    const mask = 'url("' + output.toDataURL() + '")';
    if (maskCache.size >= 256) maskCache.delete(maskCache.keys().next().value);
    maskCache.set(key, mask);
    return mask;
  }

  function trackIcons() {
    if (!ctx || !out || !window.ResizeObserver || !window.Path2D ||
        !ctx.roundRect || !CSS.supports('mask-image', 'url("test.png")')) return;
    const selector = 'svg.album-symbol[data-glyph], .settings-current > svg[viewBox="0 0 16 20"]';
    function pixels(css, dpr, snapped) {
      // The snapped box avoids rescaling 13px into 12px at fractional sizes.
      // Some WebViews report CSS pixels here during display changes.
      const exact = css * dpr;
      return Math.abs(snapped - exact) < 1 ? snapped : Math.round(exact);
    }
    const deferred = new Set();
    const sizes = new ResizeObserver(entries => {
      const dpr = window.devicePixelRatio || 1;
      const updates = [];
      for (const { target: svg, contentRect, devicePixelContentBoxSize } of entries) {
        const box = devicePixelContentBoxSize?.[0];
        const width = pixels(contentRect.width, dpr, box?.inlineSize);
        const height = pixels(contentRect.height, dpr, box?.blockSize);
        if (!svg.isConnected || !width || !height) continue;
        try {
          const mask = width <= 256 && height <= 256 ? maskFor(svg, width, height, dpr) : null;
          if (mask === undefined) { deferred.add(svg); continue; }
          updates.push({ svg, mask });
        } catch {
          updates.push({ svg, mask: null });
        }
      }
      // Finish reading computed styles before touching the DOM.
      for (const { svg, mask } of updates) {
        let ink = svg.querySelector('.album-ink');
        if (!mask) {
          svg.removeAttribute('data-ssaa');
          ink?.remove();
          continue;
        }
        if (!ink) {
          ink = document.createElementNS(svg.namespaceURI, 'rect');
          ink.setAttribute('class', 'album-ink');
          ink.setAttribute('width', '100%');
          ink.setAttribute('height', '100%');
          svg.append(ink);
        }
        ink.style.maskImage = mask;
        svg.dataset.ssaa = String(SSAA);
      }
    });

    function watch(svg) {
      sizes.unobserve(svg);
      if (svg.isConnected) sizes.observe(svg);
    }
    function scan(node) {
      if (node.nodeType !== 1) return;
      if (node.matches(selector)) watch(node);
      else if (node.childElementCount) node.querySelectorAll(selector).forEach(watch);
    }
    // Icons also arrive through HTML strings and recycled gallery tiles.
    const changes = new MutationObserver(records => {
      if (density !== window.devicePixelRatio) trackResolution();
      for (const record of records) {
        if (record.type === 'childList') {
          record.removedNodes.forEach(scan);
          record.addedNodes.forEach(scan);
        } else if (deferred.size && record.target.id === 'viewer' && !record.target.classList.contains('av-opening')) {
          deferred.forEach(watch);
          deferred.clear();
        } else if (record.target.localName === 'button') {
          // Only these buttons can switch between outline and filled paths.
          const svg = record.target.querySelector('svg[data-glyph]');
          if (svg && (solid[svg.dataset.glyph] || svg.dataset.glyph === 'star')) watch(svg);
        }
      }
    });
    changes.observe(document.body, {
      subtree: true, childList: true, attributeFilter: ['class', 'aria-pressed', 'aria-current']
    });
    // A monitor change may leave CSS widths untouched. Rebuild masks in
    // physical pixels even when the WebView skips the media-query event.
    let density, resolution;
    function trackResolution() {
      if (density === window.devicePixelRatio) return;
      density = window.devicePixelRatio;
      document.querySelectorAll(selector).forEach(watch);
      resolution?.removeEventListener('change', trackResolution);
      resolution = matchMedia('(resolution: ' + density + 'dppx)');
      resolution.addEventListener('change', trackResolution);
    }
    window.addEventListener('resize', trackResolution);
    window.addEventListener('focus', trackResolution);
    trackResolution();
  }

  trackIcons();

  window.albumIcon = albumIcon;
  window.albumIconNode = albumIconNode;
})();
