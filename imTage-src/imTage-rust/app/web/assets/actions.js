(() => {
  'use strict';

  window.installAlbumActions = function installAlbumActions(api) {
    const $ = id => document.getElementById(id);
    const { state } = api;
    const find = $('find');
    const viewer = $('viewer');
    const sort = $('sort');
    const more = $('more');
    let composing = false;

    api.menuOpen = () => window.AlbumPopover.isOpen();
    api.closeMenu = (restoreFocus = false) => window.AlbumPopover.close(restoreFocus);

    function showMenu(anchor, label, groups, point, align, extra = null) {
      const nonEmpty = groups.filter(group => group.length);
      const items = nonEmpty.flatMap((group, index) => index ? [{separator: true}, ...group] : group);
      window.AlbumPopover.open({anchor, label, items, point, align, ...(extra || {})});
    }

    const isTrash = () => state.page === 'trash';
    const selectedPhotos = () => api.items().filter(photo => state.selected.has(photo.id));
    const focusedPhoto = (items = api.items()) => items.find(photo => photo.id === state.focused);

    function beginPlayback() {
      const items = api.items();
      const photo = focusedPhoto(items) || items[0];
      if (!isTrash() && photo) api.play(photo, true);
    }

    function changeSort(value, reshuffle = false) {
      if (state.sort === value && !reshuffle) return;
      state.sort = value;
      if (value === 'random') api.reshuffle();
      api.requestWallRefresh?.('wave');
      api.render({keepScroll: true});
    }

    api.openSortMenu = (anchor, align = 'start') => {
      const orders = [['latest', '最新导入']];
      if (!isTrash()) orders.push(['random', '随机排序']);
      if (state.include.length) orders.unshift(['fit', '匹配度']);
      showMenu(anchor, '排序', [orders.map(([value, label]) => ({
        label,
        checked: state.sort === value,
        key: anchor === sort && value === 'random' && state.sort === 'random' ? 'Ctrl+R' : '',
        run: () => changeSort(value, value === 'random'),
      }))], undefined, align);
    };

    sort.addEventListener('click', () => api.openSortMenu(sort, 'start'));

    more.addEventListener('click', () => {
      const grid = api.isGrid();
      const browsing = [];
      if (api.selectFilters && (grid || state.page === 'tags')) {
        browsing.push({label: state.folder ? '文件夹 · ' + state.folder : '文件夹范围', icon: 'folder', run: () => api.selectFilters('folder')});
        if (grid) {
          const totalTags = state.include.length + state.exclude.length;
          browsing.push({label: '标签筛选' + (totalTags ? ' · ' + totalTags : ''), icon: 'tags', handoff: true, run: glassState => api.selectFilters('include', more, glassState)});
        }
      }
      const customCols = api.customColumns?.();
      const density = grid ? [['large', '大缩略图'], ['standard', '标准缩略图'], ['small', '小缩略图']]
        .map(([value, label]) => ({label, checked: customCols == null && state.density === value, run: () => api.changeDensity(value)})) : [];
      const management = [];
      if (grid && api.items().length) {
        management.push({label: state.selectMode ? '结束选择' : '选择', icon: 'check', run: () => {
          if (state.selectMode) api.clearSelection();
          else state.selectMode = true;
          api.render();
        }});
        management.push({label: '全选', key: 'Ctrl+A', run: () => api.selectAll()});
      }
      if (density.length) browsing.push({label: customCols != null ? `网格密度 · ${customCols} 列` : '网格密度', icon: 'grid', submenu: true,
        run: glassState => showMenu(more, '网格密度', [density], undefined, 'end', glassState ? {fromState: glassState, handoff: true} : null)});
      const refresh = {label: '刷新', icon: 'refresh', key: 'Ctrl+R', run: () => {
        if (api.isGrid() && state.sort === 'random' && !isTrash()) changeSort('random', true);
        else api.refresh();
      }};
      showMenu(more, '浏览选项', [browsing, management, [refresh]]);
    });

    let findTimer = 0;
    function updateQuery(immediate = false) {
      clearTimeout(findTimer);
      if (!api.searchOpen() || state.query === find.value) return;
      const run = () => {
        if (!api.searchOpen() || state.query === find.value) return;
        state.query = find.value;
        api.clearSelection();
        api.onQueryChanged?.();
      };
      if (immediate || !find.value) run();
      else findTimer = setTimeout(run, 160);
    }

    find.addEventListener('compositionstart', () => { composing = true; });
    find.addEventListener('compositionend', () => { composing = false; updateQuery(true); });
    find.addEventListener('input', event => { if (!composing && !event.isComposing) updateQuery(false); });
    find.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || composing) return;
      event.preventDefault();
      event.stopPropagation();
      api.setSearch(false, true);
    });
    $('play-btn').addEventListener('click', beginPlayback);

    async function confirmMoveToTrash(photos) {
      if (!photos.length || document.querySelector('dialog[open]')) return;
      const ok = await window.AlbumUI.confirmDialog({
        title: '移入回收站？',
        message: photos.length === 1
          ? `确定将「${photos[0].title}」移入应用回收站吗？原图仍保留在硬盘中，可随时恢复。`
          : `确定将选中的 ${photos.length} 张照片移入应用回收站吗？原图仍保留在硬盘中，可随时恢复。`,
        confirmLabel: '移入回收站',
      });
      if (ok) api.recycle(photos);
    }

    function movePhotos(photos) {
      if (!photos.length) return;
      if (isTrash()) api.restore(photos);
      else confirmMoveToTrash(photos);
    }

    function favoritePhotos(photos) {
      if (!photos.length) return;
      if (photos.some(photo => state.selected.has(photo.id))) api.clearSelection();
      api.favorite(photos);
    }
    $('select-range').addEventListener('click', () => api.selectAll(true));
    $('batch-fav').addEventListener('click', () => favoritePhotos(selectedPhotos()));
    $('batch-bin').addEventListener('click', () => movePhotos(selectedPhotos()));
    $('cancel-selection').addEventListener('click', e => api.clearSelection(e.detail === 0));

    api.context = (event, photo) => {
      if (viewer.open || $('settings-modal')?.open) return;
      event.preventDefault();
      const anchor = event.target.closest('.tile') || event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      const point = event.clientX || event.clientY
        ? {x: event.clientX, y: event.clientY}
        : {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
      const photos = state.selected.has(photo.id) ? selectedPhotos() : [photo];
      const rows = [];
      if (photos.length === 1) {
        rows.push({label: '查看原图', icon: 'photo', key: 'Enter', run: () => api.open(photo)});
        if (!isTrash()) rows.push({label: '从这张播放', icon: 'play', key: 'F5', run: () => api.play(photo, true)});
      }
      const suffix = photos.length > 1 ? `（${photos.length} 张）` : '';
      const actions = [];
      if (!isTrash()) {
        const allSaved = photos.every(api.isFavorite);
        actions.push({label: (allSaved ? '取消收藏' : '收藏') + suffix, icon: 'heart', run: () => favoritePhotos(photos)});
      }
      actions.push({label: (isTrash() ? '恢复到原文件夹' : '移入回收站') + suffix,
        icon: isTrash() ? 'back' : 'trash', key: isTrash() ? '' : 'Del', run: () => movePhotos(photos)});
      if (isTrash() && api.systemRecycle && photos.length === 1) {
        actions.push({label: '移至系统回收站…', icon: 'trash', run: async () => {
          const ok = await window.AlbumUI.confirmDialog({
            title: '移至 Windows 回收站？',
            message: `原文件「${photo.title}」将从原文件夹移至系统回收站。`,
            confirmLabel: '移动原文件',
          });
          if (ok) api.systemRecycle(photo);
        }});
      }
      showMenu(anchor, '照片操作', [rows, actions], point);
    };

    document.addEventListener('keydown', event => {
      if (document.body.classList.contains('online-mode')) return;
      if (document.querySelector('dialog[open]') || api.menuOpen() || event.defaultPrevented || event.isComposing || event.altKey) return;
      const key = event.key.toLowerCase();
      const command = event.ctrlKey || event.metaKey;
      if (command && key === 'f' && !event.shiftKey && !state.selectMode) {
        event.preventDefault();
        api.setSearch(true);
        find.select();
        return;
      }
      if (event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return;
      if (command && !event.shiftKey && key === 'z') {
        event.preventDefault();
        if (!event.repeat) { api.closeMenu(true); api.undo(); }
        return;
      }
      if (command && !event.shiftKey && key === 'r') {
        event.preventDefault();
        if (event.repeat) return;
        api.closeMenu(true);
        if (api.isGrid() && state.sort === 'random' && !isTrash()) changeSort('random', true);
        else api.refresh();
        return;
      }
      if (!api.isGrid() || api.menuOpen()) return;
      if (command && !event.shiftKey && key === 'a') {
        event.preventDefault();
        if (!event.repeat) api.selectAll();
        return;
      }
      if (!command && !event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        api.scrollWall?.(event.key === 'ArrowDown' ? 1 : -1, event.repeat);
        return;
      }
      if (command || event.shiftKey || isTrash()) return;
      if (key === 'f5') {
        event.preventDefault();
        if (!event.repeat) beginPlayback();
      } else if (key === 'delete') {
        const photos = selectedPhotos();
        const focused = focusedPhoto();
        if (!photos.length && !state.selectMode && focused) photos.push(focused);
        if (!photos.length) return;
        event.preventDefault();
        if (!event.repeat) movePhotos(photos);
      }
    });
  };
})();
