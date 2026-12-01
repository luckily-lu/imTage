(() => {
  'use strict';

  const lines = {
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
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    arrowRight: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-3-5.5 3 1-6.2L3 9.6l6.2-.9z"/>',
    monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v3m-4 1h8"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
    clock: '<circle cx="12" cy="12" r="8.6"/><path d="M12 6.5V12l3.6 2.3"/>',
    info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11.5v5"/><circle cx="12" cy="7.8" r="1.1" fill="currentColor" stroke="none"/>',
    import: '<path d="M12 3v12m-4-4 4 4 4-4M4 15.5V19a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3.5"/>',
    refresh: '<path d="M20 10a8 8 0 1 0-.3 5m.3-11v6h-6"/>',
    shuffle: '<path d="M3 6h2.4c5.7 0 7.1 12 13.1 12h2M17 14.5l3.5 3.5-3.5 3.1M3 18h2.4c2 0 3.7-1.8 5-3.7m3.8-5.5c1.4-1.8 2.7-2.8 4.3-2.8h2M17 2.9 20.5 6 17 9.5"/>',
    sidebar: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9.3 4v16"/>',
    compare: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M12 5v14"/>',
    film: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7.5 6v12M16.5 6v12"/>',
    sliders: '<path d="M4 7h8m6 0h2M4 17h2m6 0h8"/><circle cx="15" cy="7" r="2.5"/><circle cx="9" cy="17" r="2.5"/>',
    winMin: '<path d="M5 12h14"/>',
    winMax: '<rect x="5" y="5" width="14" height="14" rx="2.5"/>',
    winRestore: '<rect x="4.5" y="7.5" width="11.5" height="11.5" rx="2"/><path d="M8.5 7.5V6a2 2 0 0 1 2-2H18a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-1.5"/>',
    external: '<path d="M14 4h6v6M10 14 20 4M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/>',
    edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    brandMark: '<rect x="3" y="4" width="18" height="16" rx="4"/><circle cx="9" cy="9.2" r="1.4" fill="currentColor" stroke="none"/><path d="m4.5 16.5 4.2-4.2L12 15.2l3.8-4.5 3.7 4.6"/>'
  };

  // Knockouts are subpaths of the silhouette, allowing the current glass surface to show through.
  const solid = {
    photo: 'M5.5 3h13A3.5 3.5 0 0 1 22 6.5v11a3.5 3.5 0 0 1-3.5 3.5h-13A3.5 3.5 0 0 1 2 17.5v-11A3.5 3.5 0 0 1 5.5 3ZM6 5.5c-.8 0-1.5.6-1.5 1.5v8.5l3.3-3.3c.4-.4 1-.4 1.4 0l2 2 3.8-4.3c.4-.5 1.1-.5 1.5 0l3 3.6V7c0-.9-.6-1.5-1.5-1.5Zm.8 3.4a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0Z',
    tags: 'M5.4 2.5h6.4c.7 0 1.3.3 1.8.8l7.7 7.8a2.8 2.8 0 0 1 0 4l-6.2 6.2a2.8 2.8 0 0 1-4 0l-7.8-7.8a2.6 2.6 0 0 1-.8-1.8V5.4a2.9 2.9 0 0 1 2.9-2.9Zm.5 5.5a2.1 2.1 0 1 0 4.2 0 2.1 2.1 0 0 0-4.2 0Zm4.3 7.1 3.2 3.2a1 1 0 0 0 1.4-1.4l-3.2-3.2a1 1 0 0 0-1.4 1.4Z',
    folder: 'M5 3.5h4.5c.6 0 1.2.2 1.7.7l1.5 1.6H19A3 3 0 0 1 22 9v8.5a3.2 3.2 0 0 1-3.2 3.2H5.2A3.2 3.2 0 0 1 2 17.5v-11a3 3 0 0 1 3-3ZM5 10.3v5.9c0 .9.6 1.5 1.5 1.5h11c.9 0 1.5-.6 1.5-1.5v-5.9Z',
    heart: 'M12 21.5c-.5 0-.9-.2-1.3-.6l-6.8-6.4c-2.9-2.9-3.3-7-.5-9.6C6.2 2.5 9.8 3 12 5.5 14.2 3 17.8 2.5 20.6 5c2.8 2.6 2.4 6.6-.5 9.5l-6.8 6.4c-.4.4-.8.6-1.3.6ZM4.4 10c0 .7.5 1.2 1.2 1.2.7 0 1.2-.5 1.2-1.2 0-1.1.7-1.8 1.8-1.9.7 0 1.2-.6 1.2-1.2 0-.7-.6-1.2-1.3-1.2A4.3 4.3 0 0 0 4.4 10Z',
    trash: 'M8 5.2v-.7A2.5 2.5 0 0 1 10.5 2h3A2.5 2.5 0 0 1 16 4.5v.7h3.8a1.2 1.2 0 0 1 0 2.4H4.2a1.2 1.2 0 0 1 0-2.4Zm2 0h4v-.7a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5ZM5 9h14l-.7 10.4a2.9 2.9 0 0 1-2.9 2.6H8.6a2.9 2.9 0 0 1-2.9-2.6Zm3.5 3.3.3 6a1 1 0 0 0 2-.1l-.3-5.9a1 1 0 0 0-2 0Zm5 0-.3 5.9a1 1 0 0 0 2 .1l.3-6a1 1 0 0 0-2 0Z'
  };

  window.albumIcon = (name, size = 20) => {
    const pixels = Number(size) || 20;
    const glyph = lines[name] || lines.photo;
    const shapes = solid[name] ? '<g class="album-icon-line">' + glyph + '</g>'
      + '<g class="album-icon-solid" display="none" fill="currentColor" stroke="none"><path fill-rule="evenodd" d="' + solid[name] + '"/></g>' : glyph;
    const className = pixels <= 16 ? 'album-symbol album-symbol-small' : 'album-symbol';
    return '<svg class="' + className + '" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="' + pixels
      + '" height="' + pixels + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + shapes + '</svg>';
  };
})();
