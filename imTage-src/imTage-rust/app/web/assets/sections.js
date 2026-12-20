(() => {
  'use strict';

  const { el: node, clamp, snap, fmtNum, isSrcLoaded, rememberSrc, closeDialog } = window.AlbumUI;
  const normalize = text => text.normalize('NFKC').toLocaleLowerCase().trim();

  function markCoverHostReady(img) {
    img.classList.add('is-loaded');
    const host = img.closest('.tag-card, .tag-cat-card, .tag-qf-card, .album-section-cover');
    if (host) host.classList.add('is-art-ready');
  }

  function bindCoverImg(src, extraClass = '') {
    if (!src) return null;
    const img = node('img', extraClass);
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    if (isSrcLoaded(src)) img.classList.add('is-loaded');
    img.addEventListener('load', () => { rememberSrc(src); markCoverHostReady(img); }, { once: true });
    img.addEventListener('error', () => { img.hidden = true; }, { once: true });
    img.src = src;
    if (img.complete && img.naturalWidth > 0) { rememberSrc(src); img.classList.add('is-loaded'); }
    return img;
  }

  function thumbImage(coverId, thumbVersion, extraClass = '') {
    if (!coverId) return null;
    const src = window.HostLibrary?.preview
      ? window.HostLibrary.preview(coverId, thumbVersion)
      : window.HostLibrary?.thumbnail(coverId, thumbVersion);
    return bindCoverImg(src, extraClass);
  }

  function qfThumbImage(coverId, thumbVersion, extraClass = '') {
    if (!coverId) return null;
    const src = window.HostLibrary?.thumbnail
      ? window.HostLibrary.thumbnail(coverId, thumbVersion)
      : window.HostLibrary?.preview?.(coverId, thumbVersion);
    return bindCoverImg(src, extraClass);
  }

  const qfWarmCache = new Map();
  const QF_WARM_CACHE_MAX = 24;
  function setQfWarmCache(key, val) {
    if (qfWarmCache.size >= QF_WARM_CACHE_MAX) qfWarmCache.delete(qfWarmCache.keys().next().value);
    qfWarmCache.set(key, val);
  }
  let departingQfPop = null;

  function button(text, action, className = 'album-section-link') {
    const result = node('button', className, text);
    result.type = 'button';
    result.addEventListener('click', action);
    return result;
  }

  function icon(name, size) {
    const result = node('span', 'album-section-icon');
    result.setAttribute('aria-hidden', 'true');
    result.append(window.albumIconNode(name, size));
    return result;
  }

  function card(item, options) {
    const { open, wide = false, coverIcon = 'photo' } = options;
    const wrapper = node('article', 'album-section-card');
    const openButton = button(undefined, () => open(item.key), 'album-section-card-button');
    const cover = node('span', `album-section-cover${wide ? ' is-wide' : ''}`);
    cover.append(icon(coverIcon, 28));
    if (item.cover?.src) {
      const img = bindCoverImg(item.cover.src);
      if (img) {
        cover.append(img);
        if (img.classList.contains('is-loaded')) cover.classList.add('is-art-ready');
      }
    }
    const details = node('span', 'album-section-card-details');
    const name = node('span', 'album-section-card-name', item.name);
    window.AlbumTooltip?.set(name, item.name, '', { overflow: true });
    details.append(name, node('span', 'album-section-count', `${fmtNum(item.count)} 张`));
    openButton.append(cover, details);
    if (item.path) openButton.append(node('span', 'album-section-path', item.path));
    wrapper.append(openButton);
    return wrapper;
  }

  function grid(items, options, display = '') {
    const result = node('div', `album-section-grid ${display}`.trim());
    const appendChunk = (start, count) => {
      const end = Math.min(items.length, start + count);
      const frag = document.createDocumentFragment();
      for (let index = start; index < end; index++) {
        const el = card(items[index], options);
        el.style.setProperty('--stagger', String(Math.min(index - start, 11)));
        frag.append(el);
      }
      result.append(frag);
      return end;
    };
    let rendered = appendChunk(0, 120);
    if (rendered < items.length) {
      const sentinel = node('div', 'album-section-more');
      let observer = null;
      function loadMore() {
        sentinel.remove();
        rendered = appendChunk(rendered, 120);
        if (rendered < items.length) {
          moreBtn.textContent = `加载更多 (${fmtNum(items.length - rendered)})`;
          result.append(sentinel);
        } else {
          observer?.disconnect();
        }
      }
      const moreBtn = button(`加载更多 (${fmtNum(items.length - rendered)})`, loadMore, 'album-section-link');
      sentinel.append(moreBtn);
      result.append(sentinel);
      observer = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting) && sentinel.isConnected) loadMore();
      }, { rootMargin: '400px 0px' });
      observer.observe(sentinel);
    }
    return result;
  }

  function heading(name) {
    const result = node('h2', 'album-section-heading', name);
    result.tabIndex = -1;
    return result;
  }

  function empty(title, description, graphic = 'photo', action) {
    const result = node('div', 'album-section-empty');
    result.append(
      icon(graphic, 24),
      node('p', 'album-section-empty-title', title),
      node('p', 'album-section-empty-description', description),
    );
    if (action) result.append(action);
    return result;
  }

  function renderComposerChips(container, { include, exclude, onFlip, onRemove }) {
    const existing = new Map();
    for (const child of [...container.children]) {
      if (child.dataset.chipKey) existing.set(child.dataset.chipKey, child);
    }
    const buildOrReuse = (tag, isExclude) => {
      const chipKey = (isExclude ? 'exc:' : 'inc:') + tag.id;
      let wrap = existing.get(chipKey);
      if (wrap) return wrap;
      wrap = node('span', 'tag-draft-chip' + (isExclude ? ' is-exclude' : ' is-include'));
      wrap.dataset.chipKey = chipKey;
      const toggle = node('button', 'tag-draft-toggle', (isExclude ? '排除 ' : '') + tag.name);
      toggle.type = 'button';
      window.AlbumTooltip?.set(toggle, isExclude ? '点击切换为包含' : '点击切换为排除');
      toggle.addEventListener('click', () => onFlip(tag, isExclude));
      const rem = node('button', 'tag-draft-remove');
      rem.type = 'button';
      rem.setAttribute('aria-label', `移除「${tag.name}」`);
      rem.append(window.albumIconNode('x', 11));
      rem.addEventListener('click', () => onRemove(tag, isExclude));
      wrap.append(toggle, rem);
      return wrap;
    };
    container.replaceChildren(
      ...include.map(t => buildOrReuse(t, false)),
      ...exclude.map(t => buildOrReuse(t, true)),
    );
  }

  function attachMomentumRail(wrapEl, railEl) {
    const leftBtn = node('button', 'tag-rail-arrow is-left');
    leftBtn.type = 'button';
    leftBtn.setAttribute('aria-label', '向左滚动');
    leftBtn.append(window.albumIconNode('back', 14));
    const rightBtn = node('button', 'tag-rail-arrow is-right');
    rightBtn.type = 'button';
    rightBtn.setAttribute('aria-label', '向右滚动');
    rightBtn.append(window.albumIconNode('right', 14));
    wrapEl.append(leftBtn, rightBtn);

    let target = railEl.scrollLeft, current = railEl.scrollLeft, currentVel = 0;
    const springTmp = { value: current, velocity: 0 };
    let raf = 0, lastTs = 0, cachedMaxScroll = 0;

    function updateEdges(knownMax) {
      if (!railEl.isConnected) return;
      const maxScroll = knownMax !== undefined ? knownMax : Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      cachedMaxScroll = maxScroll;
      const x = raf ? current : railEl.scrollLeft;
      const isSingle = maxScroll <= 2;
      const hasLeft = !isSingle && x > 4;
      const atEnd = !isSingle && x >= maxScroll - 4;
      railEl.classList.toggle('is-single', isSingle);
      railEl.classList.toggle('has-left-fade', hasLeft);
      railEl.classList.toggle('at-end', atEnd);
      leftBtn.classList.toggle('is-avail', hasLeft);
      rightBtn.classList.toggle('is-avail', !isSingle && !atEnd);
    }

    function step(ts) {
      if (!railEl.isConnected) { raf = 0; lastTs = 0; currentVel = 0; return; }
      const dt = lastTs ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
      lastTs = ts;
      if (window.Glisse?.stepSpring) {
        window.Glisse.stepSpring(current, currentVel, target, 340, 34, dt, springTmp);
        current = springTmp.value;
        currentVel = springTmp.velocity;
        if (Math.abs(target - current) < 0.35 && Math.abs(currentVel) < 4) {
          current = target;
          currentVel = 0;
          raf = 0;
          lastTs = 0;
          railEl.scrollLeft = target;
          updateEdges(cachedMaxScroll);
          return;
        }
      } else {
        current += (target - current) * (1 - Math.exp(-6.8 * dt));
        if (Math.abs(target - current) < 0.35) {
          current = target;
          raf = 0;
          lastTs = 0;
          railEl.scrollLeft = target;
          updateEdges(cachedMaxScroll);
          return;
        }
      }
      railEl.scrollLeft = current;
      updateEdges(cachedMaxScroll);
      raf = requestAnimationFrame(step);
    }

    function animateBy(deltaPx) {
      const maxScroll = Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      cachedMaxScroll = maxScroll;
      if (maxScroll <= 2) return;
      if (!raf) { current = railEl.scrollLeft; currentVel = 0; lastTs = 0; }
      target = clamp((raf ? target : current) + deltaPx, 0, maxScroll);
      if (window.albumReducedMotion()) {
        railEl.scrollLeft = target;
        current = target;
        updateEdges(maxScroll);
        return;
      }
      if (!raf) raf = requestAnimationFrame(step);
    }

    railEl.addEventListener('wheel', event => {
      const vertical = event.deltaY;
      if (event.ctrlKey || event.metaKey || event.shiftKey || !event.cancelable ||
          !vertical || Math.abs(event.deltaX) >= Math.abs(vertical)) return;
      const maxScroll = Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      if (maxScroll <= 2) return;
      event.preventDefault();
      event.stopPropagation();
      const base = raf ? target : railEl.scrollLeft;
      if ((vertical > 0 && base >= maxScroll - 0.5) || (vertical < 0 && base <= 0.5)) return;
      let dy = vertical;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= parseFloat(getComputedStyle(railEl).lineHeight) || 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= railEl.clientWidth;
      animateBy(dy * 0.85);
    }, { passive: false });

    railEl.addEventListener('scroll', () => {
      if (raf) return;
      current = railEl.scrollLeft;
      updateEdges(cachedMaxScroll);
    }, { passive: true });

    leftBtn.addEventListener('click', () => animateBy(-Math.round(railEl.clientWidth * 0.62)));
    rightBtn.addEventListener('click', () => animateBy(Math.round(railEl.clientWidth * 0.62)));
    new ResizeObserver(() => updateEdges()).observe(railEl);
    requestAnimationFrame(() => updateEdges());
    return updateEdges;
  }

  function buildCatCard(item, idx, dataKey, onClick) {
    const btn = node('button', 'tag-cat-card');
    btn.type = 'button';
    btn.dataset[dataKey] = item.id;
    if (idx < 14) btn.style.setProperty('--stagger', String(idx));
    const ph = node('span', 'tag-card-ph');
    ph.append(icon('tags', 16));
    btn.append(ph);
    const img = thumbImage(item.coverId, item.thumbnailVersion, 'tag-card-img');
    if (img) btn.append(img);
    btn.append(node('div', 'tag-card-scrim'));
    const cap = node('span', 'tag-card-cap');
    cap.append(node('span', 'tag-card-name', item.name), node('span', 'tag-card-num', `${fmtNum(item.count ?? 0)} 张`));
    btn.append(cap);
    btn.addEventListener('click', onClick);
    return btn;
  }

  const hostTagSessions = new WeakMap();

  function renderHostTags(options) {
    const { element } = options;
    let ws = hostTagSessions.get(element);
    if (!ws || !ws.root.isConnected) {
      ws = mountHostTagWorkspace(element, options);
      hostTagSessions.set(element, ws);
    }
    ws.sync(options);
  }

  function updateHostDraft(element, nextDraft) {
    const ws = hostTagSessions.get(element);
    if (!ws || !ws.root.isConnected) return false;
    ws.syncDraftOnly(nextDraft);
    return true;
  }

  function mountHostTagWorkspace(element, initialOptions) {
    const wrap = node('div', 'album-sections tag-ws-root');
    const isReduced = () => window.albumReducedMotion();

    const wsBar = node('div', 'tag-ws-bar');
    const crumbEl = node('nav', 'tag-ws-crumb');
    crumbEl.setAttribute('aria-label', '标签路径');

    const wsTools = node('div', 'tag-ws-tools');
    const searchLabel = node('label', 'tag-ws-search');
    const searchInput = node('input');
    searchInput.id = 'tag-ws-search';
    searchInput.type = 'search';
    searchInput.placeholder = '筛选标签（中/英文）';
    searchInput.setAttribute('aria-label', '筛选标签');
    const clearX = node('button', 'tag-ws-search-clear');
    clearX.type = 'button';
    clearX.setAttribute('aria-label', '清除筛选词');
    clearX.append(window.albumIconNode('x', 12));
    clearX.hidden = true;
    let wsSearchTimer = 0, wsComposing = false;
    const emitSearch = (val, immediate = false) => {
      clearTimeout(wsSearchTimer);
      clearX.hidden = !val;
      if (immediate || !val) ws.options.onSearchChange?.(val);
      else wsSearchTimer = setTimeout(() => ws.options.onSearchChange?.(searchInput.value), 120);
    };
    clearX.addEventListener('click', () => { searchInput.value = ''; emitSearch('', true); });
    searchLabel.append(icon('search', 14), searchInput, clearX);
    searchInput.addEventListener('compositionstart', () => { wsComposing = true; });
    searchInput.addEventListener('compositionend', () => { wsComposing = false; emitSearch(searchInput.value, true); });
    searchInput.addEventListener('input', e => { if (!wsComposing && !e.isComposing) emitSearch(searchInput.value, false); });
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape' && searchInput.value && !wsComposing && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        searchInput.value = '';
        emitSearch('', true);
      }
    });

    const sortSeg = node('div', 'tag-sort-seg');
    sortSeg.setAttribute('role', 'group');
    sortSeg.setAttribute('aria-label', '标签排序');
    const sortButtons = {};
    for (const [val, text] of [['count', '按数量'], ['name', '按名称']]) {
      const sb = node('button', 'tag-sort-btn', text);
      sb.type = 'button';
      sb.addEventListener('click', () => { if (ws.options.sort !== val) ws.options.onSortChange?.(val); });
      sortButtons[val] = sb;
      sortSeg.append(sb);
    }
    wsTools.append(searchLabel, sortSeg);
    wsBar.append(crumbEl, wsTools);

    const paneBody = node('div', 'tag-pane-body');
    const savedSlot = node('section', 'tag-sec tag-slot-saved'); savedSlot.hidden = true;
    const catSlot = node('section', 'tag-sec tag-slot-cats'); catSlot.hidden = true;
    const subSlot = node('div', 'tag-sub-bar-wrap'); subSlot.inert = true;
    const subInner = node('div', 'tag-sub-bar-inner');
    subSlot.append(subInner);
    const gridSlot = node('section', 'tag-sec tag-slot-grid');
    const inlineHeadSlot = node('div', 'tag-inline-head-slot'); inlineHeadSlot.hidden = true;
    const tagListSlot = node('div', 'tag-list-slot');
    gridSlot.append(inlineHeadSlot, tagListSlot);
    paneBody.append(savedSlot, catSlot, subSlot, gridSlot);

    const multiPill = node('div', 'tag-multi-pill');
    const chipsZone = node('div', 'tag-multi-chips');
    const countLabel = node('span', 'tag-multi-count');
    const browseBtn = node('button', 'tag-multi-go', '浏览照片'); browseBtn.type = 'button';
    const clearBtn = node('button', 'tag-multi-clear', '取消'); clearBtn.type = 'button';
    multiPill.append(chipsZone, countLabel, browseBtn, clearBtn);

    wrap.append(wsBar, paneBody, multiPill);
    element.replaceChildren(wrap);

    const session = { abort: null, key: '', result: { count: null, exact: true, loading: false } };
    let lastNavKey = '', lastSavedKey = '', lastTreeKey = '', lastSubKey = '', lastGridKey = '';

    clearBtn.addEventListener('click', () => ws.options.onDraftChange?.({ include: [], exclude: [] }));
    browseBtn.addEventListener('click', () => {
      const curInc = ws.options.draft?.include || [], curExc = ws.options.draft?.exclude || [];
      if (curInc.length || curExc.length) ws.options.onApplyTags?.(curInc, curExc);
    });

    function toggleSelectTag(tag) {
      if (!ws.options.onDraftChange) { ws.options.onTag?.(tag); return; }
      const d = ws.options.draft || { include: [], exclude: [] };
      const curInc = d.include || [], curExc = d.exclude || [];
      const wasInc = curInc.some(t => t.id === tag.id);
      ws.options.onDraftChange({
        include: wasInc ? curInc.filter(t => t.id !== tag.id) : [...curInc, tag],
        exclude: curExc.filter(t => t.id !== tag.id),
      });
    }

    function toggleExcludeTag(tag) {
      if (!ws.options.onDraftChange) return;
      const d = ws.options.draft || { include: [], exclude: [] };
      const curInc = d.include || [], curExc = d.exclude || [];
      const wasExc = curExc.some(t => t.id === tag.id);
      ws.options.onDraftChange({
        include: curInc.filter(t => t.id !== tag.id),
        exclude: wasExc ? curExc.filter(t => t.id !== tag.id) : [...curExc, tag],
      });
    }

    function openTagContextMenu(card, tag, event) {
      if (!window.AlbumPopover?.open) return;
      const d = ws.options.draft || { include: [], exclude: [] };
      const isInc = (d.include || []).some(t => t.id === tag.id);
      const isExc = (d.exclude || []).some(t => t.id === tag.id);
      const items = [
        { label: '查看标签照片', icon: 'photo', run: () => ws.options.onTag?.(tag) },
        { separator: true },
        { label: isInc ? '移出多标签筛选' : '加入多标签筛选', icon: isInc ? 'x' : 'plus', run: () => toggleSelectTag(tag) },
        { label: isExc ? '取消排除' : '排除此标签', icon: 'minus', run: () => toggleExcludeTag(tag) },
      ];
      if (ws.options.onBookmark) {
        items.push({ separator: true }, {
          label: tag.bookmarked ? '取消收藏标签' : '收藏标签',
          icon: 'star',
          run: () => ws.options.onBookmark(tag),
        });
      }
      window.AlbumPopover.open({ anchor: card, point: { x: event.clientX, y: event.clientY }, label: tag.name, items });
    }

    // Delegated card interaction for both saved rail and main tag grid (0 listeners per card!).
    const activateCard = (row, event) => {
      const d = ws.options.draft || { include: [], exclude: [] };
      const multiActive = (d.include?.length || 0) > 0 || (d.exclude?.length || 0) > 0;
      if (event.ctrlKey || event.metaKey || multiActive) toggleSelectTag(row);
      else ws.options.onTag?.(row);
    };
    paneBody.addEventListener('click', e => {
      const chk = e.target.closest('.tag-card-check');
      const card = e.target.closest('.tag-card');
      if (!card?._tag) return;
      if (chk) { e.stopPropagation(); toggleSelectTag(card._tag); return; }
      activateCard(card._tag, e);
    });
    paneBody.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target;
      if (!card.classList?.contains('tag-card') || !card._tag) return;
      e.preventDefault();
      activateCard(card._tag, e);
    });
    paneBody.addEventListener('contextmenu', e => {
      const card = e.target.closest('.tag-card');
      if (!card?._tag) return;
      e.preventDefault();
      openTagContextMenu(card, card._tag, e);
    });

    function paintCount() {
      const r = session.result;
      countLabel.textContent = r.loading ? '统计中…' : r.count !== null && r.count !== undefined
        ? `${fmtNum(r.count)}${r.exact === false ? '+' : ''} 张` : '';
      const zero = !r.loading && r.count === 0;
      countLabel.classList.toggle('is-zero', zero);
      browseBtn.disabled = zero;
      browseBtn.textContent = r.count !== null && !r.loading
        ? `浏览 ${fmtNum(r.count)}${r.exact === false ? '+' : ''} 张` : '浏览照片';
    }

    function syncDraftIndicators() {
      const draft = ws.options.draft || { include: [], exclude: [] };
      const curInc = draft.include || [], curExc = draft.exclude || [];
      const incIds = new Set(curInc.map(t => t.id)), excIds = new Set(curExc.map(t => t.id));
      const hasSel = curInc.length > 0 || curExc.length > 0;
      multiPill.classList.toggle('is-on', hasSel);
      wrap.classList.toggle('has-multi-pill', hasSel);

      if (!hasSel) {
        chipsZone.replaceChildren();
        session.abort?.abort();
        session.key = '';
      } else {
        renderComposerChips(chipsZone, {
          include: curInc, exclude: curExc,
          onFlip(tag, wasExclude) {
            ws.options.onDraftChange?.({
              include: wasExclude ? [...curInc, tag] : curInc.filter(t => t.id !== tag.id),
              exclude: wasExclude ? curExc.filter(t => t.id !== tag.id) : [...curExc, tag],
            });
          },
          onRemove(tag, wasExclude) {
            ws.options.onDraftChange?.({
              include: wasExclude ? curInc : curInc.filter(t => t.id !== tag.id),
              exclude: wasExclude ? curExc.filter(t => t.id !== tag.id) : curExc,
            });
          },
        });
        const countKey = JSON.stringify([ws.options.folder || '', curInc.map(t => t.id).sort(), curExc.map(t => t.id).sort()]);
        if (ws.options.countPhotos && session.key !== countKey) {
          session.abort?.abort();
          const ac = new AbortController();
          session.abort = ac; session.key = countKey;
          session.result = { count: null, exact: true, loading: true };
          ws.options.countPhotos(curInc, curExc, ac.signal).then(res => {
            if (session.key !== countKey || ac.signal.aborted) return;
            session.result = { count: res.count, exact: res.exact, loading: false };
            paintCount();
          }).catch(() => {
            if (session.key !== countKey || ac.signal.aborted) return;
            session.result = { count: null, exact: true, loading: false };
            paintCount();
          });
        }
        paintCount();
      }

      for (const box of paneBody.querySelectorAll('.tag-card-grid, .tag-rail.is-tag-rail')) {
        box.classList.toggle('is-multi', hasSel);
      }
      for (const card of paneBody.querySelectorAll('.tag-card[data-tag-id]')) {
        const id = card.dataset.tagId;
        const isInc = incIds.has(id), isExc = excIds.has(id);
        card.classList.toggle('is-sel', isInc);
        card.classList.toggle('is-exc', isExc);
        const chk = card.querySelector('.tag-card-check');
        if (chk) {
          chk.setAttribute('aria-pressed', String(isInc));
          window.AlbumTooltip?.set(chk, isInc ? '移出多选' : '加入多标签筛选');
        }
      }
    }

    function createVisualTagCard(row, extraClass = '') {
      const isRail = extraClass.includes('is-rail');
      const card = node('article', extraClass ? `tag-card ${extraClass}` : 'tag-card');
      card.dataset.tagId = row.id;
      card._tag = row;
      card.tabIndex = 0;
      const media = node('div', 'tag-card-media');
      const placeholder = node('span', 'tag-card-ph');
      placeholder.append(icon('tags', 22));
      media.append(placeholder);
      const img = thumbImage(row.coverId, row.thumbnailVersion, 'tag-card-img');
      if (img) {
        media.append(img);
        if (img.classList.contains('is-loaded')) card.classList.add('is-art-ready');
      }
      card.append(media, node('div', 'tag-card-glass-tint'));

      if (row.bookmarked) {
        const star = node('span', 'tag-card-star');
        star.setAttribute('aria-hidden', 'true');
        star.append(icon('star', 13));
        card.append(star);
      }

      const chk = node('button', 'tag-card-check');
      chk.type = 'button';
      chk.setAttribute('aria-pressed', 'false');
      window.AlbumTooltip?.set(chk, '加入多标签筛选');
      chk.setAttribute('aria-label', `选择标签「${row.name}」`);
      chk.append(window.albumIconNode('check', 12));
      card.append(chk);

      const foot = node('div', 'tag-card-foot');
      const r1 = node('div', 'tag-card-r1');
      r1.append(node('span', 'tag-card-name', row.name), node('span', 'tag-card-num', `${fmtNum(row.count ?? 0)} 张`));
      foot.append(r1);
      if (!isRail) {
        const subText = row.subcategory && row.subcategory !== '未分类'
          ? row.subcategory : (row.category && row.category !== '其他' ? row.category : '');
        const enText = row.id && row.id !== row.name ? row.id : '';
        if (subText || enText) {
          const r2 = node('div', 'tag-card-r2');
          if (subText) r2.append(node('span', 'tag-card-sub', subText));
          if (enText) r2.append(node('span', 'tag-card-en', enText));
          foot.append(r2);
        }
      }
      card.append(foot);
      return card;
    }

    function syncSavedSlot(savedRows, inlinePreview) {
      const show = savedRows.length > 0;
      savedSlot.hidden = !show;
      if (!show) return;
      const savedKey = savedRows.map(b => `${b.id}:${b.count}:${b.coverId}:${b.thumbnailVersion}`).join(',');
      if (savedKey !== lastSavedKey || !savedSlot.childElementCount) {
        lastSavedKey = savedKey;
        const head = node('div', 'tag-sec-head');
        const title = node('h3', 'tag-sec-title', '已收藏');
        title.append(node('span', 'tag-sec-num', fmtNum(savedRows.length)));
        head.append(title);
        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail is-tag-rail');
        const frag = document.createDocumentFragment();
        for (const [idx, row] of savedRows.entries()) {
          const card = createVisualTagCard(row, 'is-rail');
          if (idx < 14) card.style.setProperty('--stagger', String(idx));
          frag.append(card);
        }
        rail.append(frag);
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        savedSlot.replaceChildren(head, railWrap);
      }
      const activeId = inlinePreview && inlinePreview.include?.length === 1 && !(inlinePreview.exclude?.length)
        ? inlinePreview.include[0].id : '';
      for (const card of savedSlot.querySelectorAll('.tag-card[data-tag-id]')) {
        card.classList.toggle('is-active-preview', Boolean(activeId && card.dataset.tagId === activeId));
      }
    }

    function syncCategoryRail(tree, path, saved) {
      const show = tree.length > 0;
      catSlot.hidden = !show;
      if (!show) return;
      const treeKey = tree.map(c => `${c.id}:${c.name}:${c.count}:${c.coverId}:${c.thumbnailVersion}`).join(',');
      if (treeKey !== lastTreeKey || !catSlot.childElementCount) {
        lastTreeKey = treeKey;
        const head = node('div', 'tag-sec-head');
        const title = node('h3', 'tag-sec-title', '分类');
        title.append(node('span', 'tag-sec-num', fmtNum(tree.length)));
        head.append(title);
        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail');
        const frag = document.createDocumentFragment();
        for (const [idx, cat] of tree.entries()) {
          frag.append(buildCatCard(cat, idx, 'catId', () => {
            const cur = ws.options;
            if (!cur.saved && cur.path?.[0] === cat.id && !cur.inlinePreview) cur.onPath?.([], false);
            else cur.onPath?.([cat.id], false);
          }));
        }
        rail.append(frag);
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        catSlot.replaceChildren(head, railWrap);
      }
      const activeCatId = !saved && path[0] ? path[0] : '';
      catSlot.querySelector('.tag-rail')?.classList.toggle('has-active', Boolean(activeCatId));
      for (const btn of catSlot.querySelectorAll('.tag-cat-card[data-cat-id]')) {
        const on = btn.dataset.catId === activeCatId;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      }
    }

    function syncSubBar(tree, path, saved) {
      const activeCat = !saved && path[0] ? tree.find(c => c.id === path[0]) : null;
      const hasSubs = Boolean(activeCat?.subcategories?.length > 1);
      subSlot.classList.toggle('is-open', hasSubs);
      subSlot.inert = !hasSubs;
      if (!hasSubs) return;

      const subKey = activeCat.id + ':' + activeCat.subcategories.map(s => `${s.id}:${s.count}:${s.coverId}:${s.thumbnailVersion}`).join(',');
      if (subKey !== lastSubKey || !subInner.childElementCount) {
        lastSubKey = subKey;
        const sec = node('section', 'tag-sec tag-sub-sec');
        const head = node('div', 'tag-sec-head');
        const title = node('h3', 'tag-sec-title', activeCat.name);
        title.append(node('span', 'tag-sec-num', fmtNum(activeCat.subcategories.length)));
        head.append(title);
        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail is-sub-rail');
        const frag = document.createDocumentFragment();
        for (const [idx, sub] of activeCat.subcategories.entries()) {
          frag.append(buildCatCard(sub, idx, 'subId', () => {
            const cur = ws.options;
            const prevSubs = (cur.path || []).slice(1);
            const has = prevSubs.includes(sub.id);
            const nextSubs = (cur.inlinePreview && has)
              ? prevSubs : (has ? prevSubs.filter(s => s !== sub.id) : [...prevSubs, sub.id]);
            cur.onPath?.([activeCat.id, ...nextSubs], false);
          }));
        }
        rail.append(frag);
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        sec.append(head, railWrap);
        subInner.replaceChildren(sec);
      }

      const activeSubs = new Set(path.slice(1));
      subInner.querySelector('.tag-rail.is-sub-rail')?.classList.toggle('has-active', activeSubs.size > 0);
      for (const btn of subInner.querySelectorAll('.tag-cat-card[data-sub-id]')) {
        const on = activeSubs.has(btn.dataset.subId);
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      }
    }

    const inlineCountText = ip => typeof ip.totalCount === 'number'
      ? `${fmtNum(ip.totalCount)} 张`
      : ip.done ? `${fmtNum(ip.count)} 张`
      : (ip.loading || ip.totalCountLoading) && !ip.count ? '统计中…'
      : `已载入 ${fmtNum(ip.count)} 张`;

    function syncCrumb(tree, path, saved, query, total, loading, inlinePreview) {
      const items = [];
      if (query && !saved && !path.length && !inlinePreview) {
        items.push(node('span', 'tag-ws-crumb-cur', '搜索结果'));
      } else {
        const atRoot = !query && !saved && !path.length && !inlinePreview;
        const rootBtn = node('button', atRoot ? 'tag-ws-crumb-btn is-current' : 'tag-ws-crumb-btn', '全部标签');
        rootBtn.type = 'button';
        if (!atRoot) {
          rootBtn.addEventListener('click', () => {
            if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
            ws.options.onPath([], false);
          });
        }
        items.push(rootBtn);

        if (saved) {
          items.push(node('span', 'tag-ws-crumb-sep', '›'));
          if (inlinePreview || query) {
            items.push(button('已收藏', () => {
              if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
              ws.options.onPath([], true);
            }, 'tag-ws-crumb-btn'));
          } else items.push(node('span', 'tag-ws-crumb-cur', '已收藏'));
        } else if (path.length) {
          const cat = tree.find(c => c.id === path[0]);
          const subNames = path.slice(1).map(sid => cat?.subcategories?.find(s => s.id === sid)?.name || sid);
          items.push(node('span', 'tag-ws-crumb-sep', '›'));
          if (subNames.length || query || inlinePreview) {
            items.push(button(cat?.name || path[0], () => {
              if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
              ws.options.onPath([path[0]], false);
            }, 'tag-ws-crumb-btn'));
            if (subNames.length) {
              items.push(node('span', 'tag-ws-crumb-sep', '›'));
              if (query || inlinePreview) {
                items.push(button(subNames.join('、'), () => {
                  if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
                  ws.options.onPath(path, false);
                }, 'tag-ws-crumb-btn'));
              } else items.push(node('span', 'tag-ws-crumb-cur', subNames.join('、')));
            }
          } else items.push(node('span', 'tag-ws-crumb-cur', cat?.name || path[0]));
        }
        if (inlinePreview) {
          items.push(node('span', 'tag-ws-crumb-sep', '›'),
            node('span', 'tag-ws-crumb-cur', tagHeading(inlinePreview.include || [], inlinePreview.exclude || []) || '筛选照片'));
        } else if (query) {
          items.push(node('span', 'tag-ws-crumb-sep', '›'), node('span', 'tag-ws-crumb-cur', '搜索结果'));
        }
      }
      if (inlinePreview) items.push(node('span', 'tag-ws-total', inlineCountText(inlinePreview)));
      else if (!loading) items.push(node('span', 'tag-ws-total', `${fmtNum(total)} 个`));
      crumbEl.replaceChildren(...items);
    }

    const inlineFilterTitle = node('button', 'tag-inline-title-filter');
    inlineFilterTitle.type = 'button';
    inlineFilterTitle.setAttribute('aria-haspopup', 'dialog');
    inlineFilterTitle.setAttribute('aria-expanded', 'false');
    inlineFilterTitle.addEventListener('click', () => ws.options.inlinePreview?.onFilterAnchor?.(inlineFilterTitle));

    function renderInlinePreviewHead(inlinePreview) {
      const inc = inlinePreview.include || [], exc = inlinePreview.exclude || [];
      const head = node('div', 'tag-inline-head'), left = node('div', 'tag-inline-left');
      const backBtn = node('button', 'tag-inline-back');
      backBtn.type = 'button';
      backBtn.append(window.albumIconNode('back', 13), node('span', '', '返回标签'));
      backBtn.addEventListener('click', () => ws.options.inlinePreview?.onBack?.());
      left.append(backBtn);

      const title = node('h3', 'tag-inline-title');
      inlineFilterTitle.textContent = tagHeading(inc, exc);
      window.AlbumTooltip?.set(inlineFilterTitle, '打开标签浏览 · ' + tagHeading(inc, exc, true));
      title.append(inlineFilterTitle);
      left.append(title, node('span', 'tag-sec-num', inlineCountText(inlinePreview)));

      const tools = node('div', 'tag-inline-tools');
      const sortBtn = node('button', 'tag-inline-btn');
      sortBtn.type = 'button';
      sortBtn.setAttribute('aria-haspopup', 'menu');
      sortBtn.append(node('span', '', { fit: '匹配度', latest: '最新导入', random: '随机排序' }[inlinePreview.sort] || '随机排序'),
        window.albumIconNode('chevron', 12));
      sortBtn.addEventListener('click', () => ws.options.inlinePreview?.onSortAnchor?.(sortBtn));
      tools.append(sortBtn);

      if (inc.length === 1 && !exc.length && ws.options.onBookmark) {
        const tag = inc[0];
        const starBtn = node('button', 'tag-inline-btn' + (tag.bookmarked ? ' is-starred' : ''));
        starBtn.type = 'button';
        starBtn.setAttribute('aria-pressed', String(Boolean(tag.bookmarked)));
        starBtn.append(window.albumIconNode('star', 13), node('span', '', tag.bookmarked ? '已收藏标签' : '收藏标签'));
        starBtn.addEventListener('click', () => ws.options.inlinePreview?.onBookmark?.(tag));
        tools.append(starBtn);
      }

      const playBtn = node('button', 'tag-inline-btn is-primary');
      playBtn.type = 'button';
      playBtn.disabled = !inlinePreview.count;
      playBtn.append(window.albumIconNode('play', 12), node('span', '', '播放'));
      playBtn.addEventListener('click', () => ws.options.inlinePreview?.onPlay?.());
      tools.append(playBtn);
      head.append(left, tools);
      return head;
    }

    let pulseGridTimer = 0, pulseGridHandler = null;
    function pulseGrid() {
      if (isReduced()) return;
      clearTimeout(pulseGridTimer); pulseGridTimer = 0;
      if (pulseGridHandler) { gridSlot.removeEventListener('animationend', pulseGridHandler); pulseGridHandler = null; }
      gridSlot.classList.remove('is-switching');
      void gridSlot.offsetWidth;
      gridSlot.classList.add('is-switching');
      const stopPulse = e => {
        if (e && e.target !== gridSlot) return;
        gridSlot.classList.remove('is-switching');
        if (pulseGridHandler) { gridSlot.removeEventListener('animationend', pulseGridHandler); pulseGridHandler = null; }
        clearTimeout(pulseGridTimer); pulseGridTimer = 0;
      };
      pulseGridHandler = stopPulse;
      gridSlot.addEventListener('animationend', stopPulse);
      pulseGridTimer = setTimeout(stopPulse, 560);
    }

    let lastInlineHeadKey = '', activeTagGridEl = null, activeTagMoreWrap = null, activeTagObserver = null, activeTagList = [];

    function makeTagMoreNode(total, loaded, onLoadMore) {
      const moreWrap = node('div', 'album-section-more');
      const rem = Math.max(0, total - loaded);
      moreWrap.append(button(`加载更多标签 (剩余 ${fmtNum(rem)})`, () => onLoadMore(), 'album-section-action'));
      activeTagObserver?.disconnect();
      const io = new IntersectionObserver(ents => {
        if (ents.some(e => e.isIntersecting) && moreWrap.isConnected) { io.disconnect(); onLoadMore(); }
      }, { rootMargin: '360px 0px' });
      io.observe(moreWrap);
      activeTagObserver = io;
      return moreWrap;
    }

    const ws = {
      root: wrap,
      options: initialOptions,
      syncDraftOnly(nextDraft) {
        ws.options = { ...ws.options, draft: nextDraft };
        syncDraftIndicators();
      },
      sync(nextOptions) {
        ws.options = nextOptions;
        const {
          catalog, loading = false, path = [], query = '', saved = false, sort = 'count',
          inlinePreview = null, forcePulse = false, onLoadMore, onClearSearch,
        } = nextOptions;
        const entries = catalog?.items || [], savedRows = catalog?.bookmarks || [], tree = catalog?.tree || [];
        const total = catalog?.total ?? entries.length;

        syncCrumb(tree, path, saved, query, total, loading, inlinePreview);
        if (document.activeElement !== searchInput && searchInput.value !== query) searchInput.value = query;
        clearX.hidden = !query;
        sortSeg.hidden = Boolean(inlinePreview);
        for (const [val, btn] of Object.entries(sortButtons)) btn.setAttribute('aria-pressed', String(sort === val));

        syncSavedSlot(savedRows, inlinePreview);
        syncCategoryRail(tree, path, saved);
        syncSubBar(tree, path, saved);

        if (inlinePreview) {
          tagListSlot.hidden = true;
          inlineHeadSlot.hidden = false;
          gridSlot.classList.remove('is-loading');
          const inc = inlinePreview.include || [], exc = inlinePreview.exclude || [];
          const inlineKey = JSON.stringify([
            inc.map(t => `${t.id}:${t.name}:${Boolean(t.bookmarked)}`),
            exc.map(t => `${t.id}:${t.name}`),
            inlinePreview.sort, inlinePreview.count, inlinePreview.totalCount,
            Boolean(inlinePreview.done), Boolean(inlinePreview.loading),
          ]);
          if (inlineKey !== lastInlineHeadKey || !inlineHeadSlot.childElementCount) {
            lastInlineHeadKey = inlineKey;
            const restoreTitleFocus = document.activeElement === inlineFilterTitle;
            inlineHeadSlot.replaceChildren(renderInlinePreviewHead(inlinePreview));
            if (restoreTitleFocus) inlineFilterTitle.focus({ preventScroll: true });
          }
          multiPill.classList.remove('is-on');
          wrap.classList.remove('has-multi-pill');
          return;
        }

        const exitedInline = !inlineHeadSlot.hidden;
        inlineHeadSlot.hidden = true;
        tagListSlot.hidden = false;
        gridSlot.classList.toggle('is-loading', Boolean(loading));
        if (loading && tagListSlot.childElementCount > 0) { syncDraftIndicators(); return; }

        const navKey = JSON.stringify([path, saved, sort, query]);
        const sampleHead = entries.slice(0, 32).map(e => `${e.id}:${Boolean(e.bookmarked)}:${e.count}:${e.coverId}:${e.thumbnailVersion}`).join(',');
        const sampleTail = entries.length > 32 ? entries.slice(-8).map(e => `${e.id}:${Boolean(e.bookmarked)}:${e.count}:${e.coverId}:${e.thumbnailVersion}`).join(',') : '';
        const gridKey = JSON.stringify([navKey, total, entries.length, Boolean(catalog?.hasMore), sampleHead, sampleTail]);

        const canAppendMore = lastNavKey === navKey && activeTagGridEl?.isConnected &&
          entries.length > activeTagList.length && activeTagList.length > 0 &&
          activeTagList[0].id === entries[0]?.id &&
          activeTagList[activeTagList.length - 1].id === entries[activeTagList.length - 1]?.id &&
          !forcePulse;

        if (canAppendMore) {
          const frag = document.createDocumentFragment();
          for (let i = activeTagList.length; i < entries.length; i++) {
            const card = createVisualTagCard(entries[i]);
            card.style.setProperty('--stagger', String(Math.min(i - activeTagList.length, 12)));
            frag.append(card);
          }
          activeTagGridEl.append(frag);
          activeTagList = entries.slice();
          lastGridKey = gridKey;
          activeTagMoreWrap?.remove(); activeTagMoreWrap = null;
          activeTagObserver?.disconnect(); activeTagObserver = null;
          if (catalog?.hasMore && onLoadMore) {
            activeTagMoreWrap = makeTagMoreNode(total, entries.length, onLoadMore);
            tagListSlot.append(activeTagMoreWrap);
          }
        } else if (gridKey !== lastGridKey) {
          const isSwitch = lastNavKey !== '' && lastNavKey !== navKey;
          lastNavKey = navKey; lastGridKey = gridKey;
          activeTagGridEl = null; activeTagMoreWrap = null;
          activeTagObserver?.disconnect(); activeTagObserver = null;
          activeTagList = entries.slice();

          const gridNodes = [];
          if (entries.length) {
            const cat = path[0] ? tree.find(c => c.id === path[0]) : null;
            const subNames = path.slice(1).map(sid => cat?.subcategories?.find(s => s.id === sid)?.name || sid);
            const secTitle = query ? '搜索结果' : saved ? '已收藏标签' : subNames.length ? subNames.join(' · ') : cat ? cat.name : '全部标签';
            const gridHead = node('div', 'tag-sec-head');
            const h3 = node('h3', 'tag-sec-title', secTitle);
            h3.append(node('span', 'tag-sec-num', fmtNum(total)));
            gridHead.append(h3);
            gridNodes.push(gridHead);

            const gridEl = node('div', 'tag-card-grid');
            const frag = document.createDocumentFragment();
            for (const [idx, row] of entries.entries()) {
              const card = createVisualTagCard(row);
              if (idx < 20) card.style.setProperty('--stagger', String(idx));
              frag.append(card);
            }
            gridEl.append(frag);
            activeTagGridEl = gridEl;
            gridNodes.push(gridEl);

            if (catalog?.hasMore && onLoadMore) {
              activeTagMoreWrap = makeTagMoreNode(total, entries.length, onLoadMore);
              gridNodes.push(activeTagMoreWrap);
            }
          } else if (query) {
            gridNodes.push(empty('没有匹配的标签', '试试标签名称、英文原名或更短的关键词。', 'search',
              onClearSearch && button('清除搜索', onClearSearch)));
          } else if (saved) {
            gridNodes.push(empty('还没有收藏的标签', '在任意标签卡片右键收藏，或看图时收藏常用标签。', 'star'));
          } else {
            gridNodes.push(empty('这里还没有标签', '导入并完成自动打标后，标签会按分类汇总在此。', 'tags'));
          }
          tagListSlot.replaceChildren(...gridNodes);
          if (isSwitch || forcePulse || exitedInline) pulseGrid();
        } else if (exitedInline || forcePulse) {
          pulseGrid();
        }
        syncDraftIndicators();
      },
    };
    return ws;
  }

  const hostFolderSessions = new WeakMap();

  function renderHost(options) {
    const { element, page, catalog, query = '', forcePulse = false } = options;
    if (page === 'folders') {
      const entries = catalog.items || [];
      const needle = normalize(query);
      const folders = entries.filter(row => normalize(row.name).includes(needle));
      const foldersKey = JSON.stringify([query || '', folders.map(row => `${row.id}:${row.label}:${row.name}:${row.count}:${row.coverId}:${row.thumbnailVersion}`)]);
      const prev = hostFolderSessions.get(element);
      if (prev && prev.wrap.isConnected && prev.key === foldersKey && !forcePulse) return;
      const wrap = node('div', 'album-sections');
      const cards = folders.map(row => ({
        key: row.id, name: row.label, count: row.count,
        path: row.name.includes('/') ? row.name.slice(0, row.name.lastIndexOf('/')) : '',
        cover: row.coverId ? { src: (HostLibrary.preview || HostLibrary.thumbnail)(row.coverId, row.thumbnailVersion) } : null,
      }));
      if (cards.length) wrap.append(grid(cards, { open: id => options.onFolder(folders.find(f => f.id === id)), wide: true, coverIcon: 'folder' }, 'album-section-folders'));
      else wrap.append(query
        ? empty('没有匹配的文件夹', '试试文件夹名称或上级路径。', 'folder', button('清除搜索', options.onClearSearch))
        : empty('还没有导入文件夹', '在导入设置中选择存放照片的文件夹。', 'folder', button('打开导入设置', options.onImport)));
      element.replaceChildren(wrap);
      hostFolderSessions.set(element, { key: foldersKey, wrap });
    } else {
      renderHostTags(options);
    }
  }

  async function choose({ title, load, selected = [], allLabel }) {
    const dialog = node('dialog', 'album-filter-dialog'), form = node('div', 'album-filter-panel');
    const head = node('div', 'album-filter-head');
    dialog.setAttribute('aria-label', title);
    head.append(heading(title), button('关闭', () => closeDialog(dialog), 'album-dialog-btn'));
    const input = node('input', 'album-filter-input');
    input.type = 'search'; input.placeholder = '搜索'; input.setAttribute('aria-label', title + '搜索');
    const list = node('div', 'album-filter-list');
    const picked = new Set(selected.map(item => item.id));
    let value, generation = 0;
    async function search() {
      const token = ++generation;
      try {
        const entries = await load(input.value.trim());
        if (token !== generation || !dialog.open) return;
        list.replaceChildren();
        const options = allLabel && !input.value ? [{ id: '', name: allLabel }, ...entries] : entries;
        const draw = start => {
          const frag = document.createDocumentFragment();
          for (const item of options.slice(start, start + 100)) {
            const btn = button(item.name, () => { value = item; closeDialog(dialog); }, 'album-filter-option');
            btn.setAttribute('aria-pressed', String(picked.has(item.id)));
            frag.append(btn);
          }
          list.append(frag);
          if (start + 100 < options.length) {
            const more = button('显示更多', () => { more.remove(); draw(start + 100); }, 'album-section-link');
            list.append(more);
          }
        };
        draw(0);
        if (!options.length) list.append(node('p', '', '没有匹配项'));
      } catch (error) {
        if (token === generation) list.replaceChildren(node('p', '', error.message));
      }
    }
    form.append(head, input, list);
    dialog.append(form);
    document.body.append(dialog);
    let backdropDown = false;
    dialog.addEventListener('pointerdown', e => { backdropDown = e.target === dialog; });
    dialog.addEventListener('click', e => { if (backdropDown && e.target === dialog) closeDialog(dialog); backdropDown = false; });
    dialog.addEventListener('cancel', e => { e.preventDefault(); closeDialog(dialog); });
    const closed = new Promise(resolve => dialog.addEventListener('close', () => { ++generation; dialog.remove(); resolve(value); }, { once: true }));
    let timer;
    input.oninput = () => { ++generation; clearTimeout(timer); timer = setTimeout(search, 130); };
    dialog.showModal(); input.focus(); search();
    return closed;
  }

  let activeDrawer = null;

  function tagHeading(include, exclude, full = false) {
    const names = [...include.map(t => t.name), ...exclude.map(t => '排除 ' + t.name)];
    return full || names.length <= 3 ? names.join('、') : names.slice(0, 3).join('、') + '...';
  }

  function openQuickFilter({ anchor, align = 'end', fromState = null, scopeKey = '__all', include = [], exclude = [], countText = '', loadTags, onChange, onClose }) {
    activeDrawer?.close?.(true);
    let inheritedState = fromState;
    let isHandoff = Boolean(fromState);
    if (!inheritedState && departingQfPop?.isConnected) {
      inheritedState = window.Glisse?.captureMorphState?.(departingQfPop) || null;
      isHandoff = false;
      departingQfPop.remove();
      departingQfPop = null;
    }

    const isReduced = () => window.albumReducedMotion();
    const getAnchor = () => (anchor?.isConnected ? anchor : document.getElementById('more'));

    const pop = node('aside', 'tag-qf-pop liquid-glass');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '标签筛选');
    pop.tabIndex = -1;

    const head = node('div', 'tag-qf-head');
    const inputWrap = node('label', 'tag-qf-search');
    const input = node('input');
    input.type = 'search';
    input.placeholder = '搜索标签，点击即实时筛选…';
    input.setAttribute('aria-label', '搜索筛选标签');
    const inputClear = node('button', 'tag-ws-search-clear');
    inputClear.type = 'button';
    inputClear.setAttribute('aria-label', '清除关键词');
    inputClear.append(window.albumIconNode('x', 11));
    inputClear.hidden = true;
    inputWrap.append(icon('search', 14), input, inputClear);

    const liveBadge = node('span', 'tag-qf-stat', countText || '');
    liveBadge.hidden = !countText;
    const clearBtn = node('button', 'tag-qf-clear', '清空');
    clearBtn.type = 'button'; clearBtn.hidden = true;
    const closeBtn = node('button', 'tag-qf-close');
    closeBtn.type = 'button';
    window.AlbumTooltip?.set(closeBtn, '关闭', 'Esc', { place: 'bottom' });
    closeBtn.setAttribute('aria-label', '关闭标签筛选');
    closeBtn.append(window.albumIconNode('x', 14));
    head.append(inputWrap, liveBadge, clearBtn, closeBtn);

    const pickedStrip = node('div', 'tag-qf-picked'); pickedStrip.hidden = true;
    const body = node('div', 'tag-qf-body');
    const catsCol = node('div', 'tag-qf-cats');
    catsCol.setAttribute('role', 'navigation');
    catsCol.setAttribute('aria-label', '标签分类');
    const catLens = node('span', 'tag-qf-cat-lens');
    catLens.setAttribute('aria-hidden', 'true');
    const gridScroll = node('div', 'tag-qf-grid-scroll');
    body.append(catsCol, gridScroll);
    const inner = node('div', 'tag-qf-inner');
    inner.append(head, pickedStrip, body);
    pop.append(inner);
    document.body.append(pop);

    let catLensReady = false, catLensY = 0, catLensH = 30, catLensBaseH = 30, catLensPrevY = 0;
    const paintCatLens = () => {
      const dy = Math.abs(catLensY - catLensPrevY);
      catLensPrevY = catLensY;
      const stretch = isReduced() ? 1 : 1 + clamp(dy * 0.01, 0, 0.12);
      const sy = (catLensH / Math.max(1, catLensBaseH)) * stretch;
      catLens.style.transform = `translate3d(0, ${catLensY.toFixed(2)}px, 0) scaleY(${sy.toFixed(4)})`;
    };
    const catLensYSp = window.Glisse?.createSpring ? window.Glisse.createSpring(0, 520, 33, v => { catLensY = v; paintCatLens(); }, { posEps: 0.08, velEps: 0.8 }) : null;
    const catLensHSp = window.Glisse?.createSpring ? window.Glisse.createSpring(30, 520, 33, v => { catLensH = v; paintCatLens(); }, { posEps: 0.08, velEps: 0.8 }) : null;
    function syncCatLens(instant = false) {
      const activeBtn = catsCol.querySelector('.tag-qf-cat-btn.is-on');
      if (!activeBtn || !activeBtn.offsetHeight) { catLens.style.opacity = '0'; return; }
      const top = activeBtn.offsetTop;
      const h = activeBtn.offsetHeight;
      const snapNow = instant || !catLensReady || isReduced();
      if (!catLensReady) {
        catLensBaseH = h;
        catLens.style.height = h + 'px';
        catLens.style.transformOrigin = 'top center';
      }
      catLensReady = true;
      catLensPrevY = snapNow ? top : catLensY;
      if (catLensYSp && catLensHSp) {
        catLensYSp.set(top, snapNow);
        catLensHSp.set(h, snapNow);
      } else {
        catLensY = top; catLensH = h; paintCatLens();
      }
      catLens.style.opacity = '1';
    }

    let incMap = new Map(include.map(t => [t.id, t]));
    let excMap = new Map(exclude.map(t => [t.id, t]));
    let activePath = [], savedOnly = false;
    let cachedTree = [], cachedTotalTags = 0, cachedBookmarkCount = 0, lastTreeKey = '';
    const loadedIds = new Set();
    let loadedItems = [], totalMatched = 0, hasMore = false, loadingMore = false;
    let activeQfGrid = null, activeQfMore = null, activeQfObserver = null;
    let generation = 0, focusIndex = -1, closed = false;
    let searchTimer = 0, posRaf = 0, openAnim = null, needsSwitchPulse = false;
    let chunkRaf = 0, contentGateOpen = isReduced(), pendingHydrate = null;
    const events = new AbortController();

    let popAlignAbove = false;
    function positionPopover() {
      if (closed || !pop.isConnected) return;
      const anchorEl = getAnchor();
      const winBarH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--win-bar-h')) || 0;
      const dockEl = document.getElementById('dock');
      const dockTop = dockEl ? dockEl.getBoundingClientRect().top : innerHeight - 96;
      const minTop = winBarH + 8, maxBottom = Math.min(innerHeight - 14, dockTop - 14);
      const popW = Math.min(620, innerWidth - 28);
      let left = innerWidth - popW - 14, top = minTop, originX = popW - 36, popH = Math.min(432, maxBottom - minTop), originY = 'top';
      if (anchorEl) {
        const rect = (anchorEl.hidden && align === 'start' ? document.getElementById('heading') : anchorEl).getBoundingClientRect();
        const pillEl = anchorEl.closest?.('#page-head.is-pill > .title-block')?.querySelector?.('.gh-title-pill');
        const pillRect = pillEl?.isConnected ? pillEl.getBoundingClientRect() : null;
        const baseLeft = (align === 'start' && pillRect) ? pillRect.left : rect.left;
        const baseBottom = pillRect ? Math.max(rect.bottom, pillRect.bottom) : rect.bottom;
        const baseTop = pillRect ? Math.min(rect.top, pillRect.top) : rect.top;
        left = clamp(align === 'start' ? baseLeft : rect.right - popW, 14, innerWidth - popW - 14);
        const belowStart = clamp(baseBottom + 8, minTop, maxBottom);
        const aboveEnd = clamp(baseTop - 8, minTop, maxBottom);
        const below = maxBottom - belowStart, above = aboveEnd - minTop;
        if (below < 260 && above > below) { popH = Math.min(popH, above); top = aboveEnd - popH; originY = 'bottom'; }
        else { popH = Math.min(popH, below); top = belowStart; }
        originX = clamp(rect.left + rect.width / 2 - left, 24, popW - 24);
      }
      popAlignAbove = originY === 'bottom';
      pop.style.left = snap(left) + 'px';
      pop.style.top = snap(top) + 'px';
      pop.style.width = snap(popW) + 'px';
      pop.style.height = snap(popH) + 'px';
      pop.style.transformOrigin = `${snap(originX)}px ${originY}`;
      window.Glisse?.syncMorphShell?.(pop);
    }

    function schedulePosition() {
      if (posRaf || closed) return;
      posRaf = requestAnimationFrame(() => { posRaf = 0; positionPopover(); });
    }

    function notifyChange() {
      syncChips();
      syncCardsState();
      onChange?.({ include: [...incMap.values()], exclude: [...excMap.values()] });
    }

    function toggleTag(tag) {
      if (incMap.has(tag.id)) incMap.delete(tag.id);
      else { incMap.set(tag.id, tag); excMap.delete(tag.id); }
      notifyChange();
    }

    function removeChip(tag, isExclude, chipBtn) {
      const apply = () => {
        if (closed) return;
        if (isExclude) excMap.delete(tag.id); else incMap.delete(tag.id);
        notifyChange();
      };
      if (isReduced() || !chipBtn?.isConnected) { apply(); return; }
      chipBtn.classList.add('is-leaving');
      setTimeout(apply, 110);
    }

    function syncChips() {
      const incArr = [...incMap.values()], excArr = [...excMap.values()];
      const hasAny = incArr.length > 0 || excArr.length > 0;
      clearBtn.hidden = !hasAny;
      pickedStrip.hidden = !hasAny;
      if (!hasAny) { pickedStrip.replaceChildren(); return; }
      const existing = new Map();
      for (const el of [...pickedStrip.children]) { if (el.dataset.chipKey) existing.set(el.dataset.chipKey, el); }
      const nextNodes = [];
      const addChip = (tag, isExclude) => {
        const key = (isExclude ? 'exc:' : 'inc:') + tag.id;
        let btn = existing.get(key);
        if (!btn) {
          btn = node('button', isExclude ? 'tag-qf-chip is-exclude' : 'tag-qf-chip');
          btn.type = 'button'; btn.dataset.chipKey = key;
          window.AlbumTooltip?.set(btn, isExclude ? `取消排除「${tag.name}」` : `移除标签「${tag.name}」`);
          const xEl = node('span', 'tag-qf-chip-x');
          xEl.append(window.albumIconNode('x', 11));
          btn.append(node('span', '', (isExclude ? '排除 ' : '') + tag.name), xEl);
          btn.addEventListener('click', () => removeChip(tag, isExclude, btn));
        }
        nextNodes.push(btn);
      };
      for (const t of incArr) addChip(t, false);
      for (const t of excArr) addChip(t, true);
      pickedStrip.replaceChildren(...nextNodes);
    }

    function syncCardsState() {
      for (const card of gridScroll.querySelectorAll('.tag-qf-card[data-tag-id]')) {
        const inc = incMap.has(card.dataset.tagId);
        card.classList.toggle('is-sel', inc);
        card.setAttribute('aria-pressed', String(inc));
      }
    }

    function syncCatTreeState() {
      const q = input.value.trim();
      for (const btn of catsCol.querySelectorAll('.tag-qf-cat-btn[data-cat]')) {
        const cat = btn.dataset.cat, sub = btn.dataset.sub || '';
        const on = cat === '__all' ? (!savedOnly && !activePath.length && !q)
          : cat === '__saved' ? (savedOnly && !q)
          : sub ? (!savedOnly && !q && activePath[0] === cat && activePath[1] === sub)
          : (!savedOnly && !q && activePath[0] === cat && !activePath[1]);
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      }
      for (const subWrap of catsCol.querySelectorAll('.tag-qf-sub-wrap[data-parent-cat]')) {
        const open = !savedOnly && !q && activePath[0] === subWrap.dataset.parentCat;
        subWrap.classList.toggle('is-open', open);
        subWrap.inert = !open;
      }
      requestAnimationFrame(() => syncCatLens(false));
    }

    function ensureCatTree() {
      const treeKey = JSON.stringify([cachedTotalTags, cachedBookmarkCount,
        cachedTree.map(c => [c.id, c.name, c.tagCount ?? c.count ?? 0, c.subcategories?.map(s => [s.id, s.name])])]);
      if (treeKey === lastTreeKey && catsCol.childElementCount) { syncCatTreeState(); return; }
      lastTreeKey = treeKey;
      const mkBtn = (label, countNum, className, attrs, onClick) => {
        const b = node('button', className);
        b.type = 'button';
        for (const [k, v] of Object.entries(attrs)) b.dataset[k] = v;
        b.append(node('span', 'tag-qf-cat-name', label));
        if (countNum !== null && countNum !== undefined) b.append(node('span', 'tag-qf-cat-num', fmtNum(countNum)));
        b.addEventListener('click', onClick);
        return b;
      };
      const switchBranch = (path, saved) => {
        activePath = path; savedOnly = saved; needsSwitchPulse = true;
        if (input.value) { input.value = ''; inputClear.hidden = true; }
        gridScroll.scrollTop = 0;
        fetchTags(false);
      };
      const nodes = [
        mkBtn('全部标签', cachedTotalTags || null, 'tag-qf-cat-btn', { cat: '__all' }, () => {
          if (savedOnly || activePath.length || input.value) switchBranch([], false);
        }),
        mkBtn('已收藏', cachedBookmarkCount, 'tag-qf-cat-btn', { cat: '__saved' }, () => {
          if (!savedOnly || input.value) switchBranch([], true);
        }),
      ];
      if (cachedTree.length) nodes.push(node('div', 'tag-qf-cat-sep'));
      for (const cat of cachedTree) {
        const branch = node('div', 'tag-qf-cat-branch');
        branch.append(mkBtn(cat.name, cat.tagCount ?? cat.count ?? 0, 'tag-qf-cat-btn', { cat: cat.id }, () => switchBranch([cat.id], false)));
        if (cat.subcategories?.length > 1) {
          const subWrap = node('div', 'tag-qf-sub-wrap'); subWrap.dataset.parentCat = cat.id;
          const subList = node('div', 'tag-qf-sub-list');
          for (const sub of cat.subcategories) {
            subList.append(mkBtn(sub.name, null, 'tag-qf-cat-btn is-sub', { cat: cat.id, sub: sub.id }, () => {
              switchBranch(activePath[0] === cat.id && activePath[1] === sub.id ? [cat.id] : [cat.id, sub.id], false);
            }));
          }
          subWrap.append(subList);
          branch.append(subWrap);
        }
        nodes.push(branch);
      }
      catsCol.replaceChildren(catLens, ...nodes);
      syncCatTreeState();
    }

    function updateKeyboardHighlight(nextIdx) {
      const cards = [...gridScroll.querySelectorAll('.tag-qf-card')];
      if (!cards.length) { focusIndex = -1; return; }
      focusIndex = clamp(nextIdx, 0, cards.length - 1);
      cards.forEach((c, i) => c.classList.toggle('is-kbd', i === focusIndex));
      cards[focusIndex]?.scrollIntoView({ block: 'nearest' });
    }

    function gridColumnsCount() {
      const g = gridScroll.querySelector('.tag-qf-grid');
      if (!g) return 3;
      return getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length || (innerWidth <= 540 ? 2 : 3);
    }

    function createQfCard(item, staggerIdx) {
      const inc = incMap.has(item.id);
      const card = node('button', inc ? 'tag-qf-card is-sel' : 'tag-qf-card');
      card.type = 'button';
      card.dataset.tagId = item.id;
      card._tag = item;
      card.setAttribute('aria-pressed', String(inc));
      window.AlbumTooltip?.set(card, item.name);
      if (staggerIdx >= 0 && staggerIdx < 12) card.style.setProperty('--stagger', String(staggerIdx));
      const ph = node('span', 'tag-qf-ph');
      ph.append(icon('tags', 16));
      card.append(ph);
      const img = qfThumbImage(item.coverId, item.thumbnailVersion, 'tag-qf-img');
      if (img) {
        card.append(img);
        if (img.classList.contains('is-loaded')) card.classList.add('is-art-ready');
      }
      card.append(node('div', 'tag-qf-scrim'));
      const dot = node('span', 'tag-qf-dot');
      dot.append(window.albumIconNode('check', 11));
      card.append(dot);
      const cap = node('div', 'tag-qf-cap');
      cap.append(node('span', 'tag-qf-name', item.name), node('span', 'tag-qf-num', fmtNum(item.count ?? 0)));
      card.append(cap);
      return card;
    }

    gridScroll.addEventListener('click', e => {
      const card = e.target.closest('.tag-qf-card');
      if (card?._tag) toggleTag(card._tag);
    });

    function syncQfMore() {
      activeQfMore?.remove(); activeQfMore = null;
      activeQfObserver?.disconnect(); activeQfObserver = null;
      if (!hasMore || loadingMore) return;
      const moreWrap = node('div', 'album-section-more tag-qf-more');
      const rem = Math.max(0, totalMatched - loadedItems.length);
      moreWrap.append(button(`显示更多 (${fmtNum(rem)})`, () => fetchTags(true), 'album-section-link'));
      gridScroll.append(moreWrap);
      activeQfMore = moreWrap;
      const io = new IntersectionObserver(ents => {
        if (ents.some(e => e.isIntersecting) && moreWrap.isConnected) { io.disconnect(); fetchTags(true); }
      }, { root: gridScroll, rootMargin: '180px 0px' });
      io.observe(moreWrap);
      activeQfObserver = io;
    }

    function cancelChunkRender() {
      if (chunkRaf) { cancelAnimationFrame(chunkRaf); chunkRaf = 0; }
    }

    function appendCardChunks(gridEl, startIdx, endIdx, pulse, batchSize = 12) {
      cancelChunkRender();
      let cursor = startIdx;
      const runBatch = () => {
        chunkRaf = 0;
        if (closed || !gridEl.isConnected || activeQfGrid !== gridEl) return;
        const limit = Math.min(cursor + batchSize, endIdx, loadedItems.length);
        if (cursor < limit) {
          const frag = document.createDocumentFragment();
          for (let i = cursor; i < limit; i++) {
            frag.append(createQfCard(loadedItems[i], pulse ? i - startIdx : -1));
          }
          gridEl.append(frag);
          cursor = limit;
        }
        if (cursor < Math.min(endIdx, loadedItems.length)) {
          chunkRaf = requestAnimationFrame(runBatch);
        } else {
          syncQfMore();
        }
      };
      runBatch();
    }

    function renderGrid(pulse = false, appendStart = -1) {
      cancelChunkRender();
      if (appendStart >= 0 && activeQfGrid?.isConnected) {
        appendCardChunks(activeQfGrid, appendStart, loadedItems.length, pulse, 6);
        return;
      }
      focusIndex = -1;
      activeQfGrid = null;
      activeQfMore = null;
      activeQfObserver?.disconnect(); activeQfObserver = null;
      const q = input.value.trim();
      if (!loadedItems.length) {
        gridScroll.replaceChildren(node('p', 'tag-picker-empty', q ? '没有匹配的标签' : '当前分类暂无标签'));
        return;
      }
      const g = node('div', pulse && !isReduced() ? 'tag-qf-grid is-switching' : 'tag-qf-grid');
      activeQfGrid = g;
      gridScroll.replaceChildren(g);
      // Hydrate in smooth 6-card rAF batches so even cold first-open frames stay well under 16.7ms
      appendCardChunks(g, 0, loadedItems.length, pulse, 6);
    }

    function commitTagPayload(res, append, isInitialDefault) {
      if (res.tree?.length) cachedTree = res.tree;
      if (typeof res.totalTags === 'number') cachedTotalTags = res.totalTags;
      if (Array.isArray(res.bookmarks)) cachedBookmarkCount = res.bookmarks.length;
      const appendStart = append ? loadedItems.length : -1;
      if (!append) { loadedItems = []; loadedIds.clear(); }
      for (const tag of res.items || []) {
        if (loadedIds.has(tag.id)) continue;
        loadedIds.add(tag.id);
        loadedItems.push(tag);
      }
      totalMatched = res.total ?? loadedItems.length;
      hasMore = Boolean(res.hasMore && loadedItems.length > appendStart);
      loadingMore = false;
      if (isInitialDefault) {
        setQfWarmCache(scopeKey, { res, at: Date.now() });
      }
      const runDomHydrate = () => {
        if (closed) return;
        ensureCatTree();
        const shouldPulse = !append && needsSwitchPulse;
        needsSwitchPulse = false;
        // Split category-tree layout, catLens measurement, and 6-card grid chunks across frames (eliminates double-layout spike)
        if (!append) {
          cancelChunkRender();
          chunkRaf = requestAnimationFrame(() => {
            chunkRaf = requestAnimationFrame(() => {
              chunkRaf = 0;
              if (!closed) renderGrid(shouldPulse, appendStart);
            });
          });
        } else {
          renderGrid(shouldPulse, appendStart);
        }
      };
      // Decouple heavy DOM hydration from the active liquid glass opening morph!
      if (!contentGateOpen && !append) {
        pendingHydrate = runDomHydrate;
      } else {
        pendingHydrate = null;
        runDomHydrate();
      }
    }

    function releaseContentGate() {
      if (contentGateOpen || closed) return;
      contentGateOpen = true;
      if (pendingHydrate) {
        const fn = pendingHydrate;
        pendingHydrate = null;
        requestAnimationFrame(() => { if (!closed) fn(); });
      }
    }

    async function fetchTags(append = false) {
      const token = ++generation;
      const q = input.value.trim();
      const isInitialDefault = !append && !q && !savedOnly && !activePath.length;
      const warm = isInitialDefault ? qfWarmCache.get(scopeKey) : null;
      const warmFresh = warm && (Date.now() - warm.at < 120000);

      if (append) {
        loadingMore = true;
      } else if (warmFresh) {
        commitTagPayload(warm.res, false, false);
      } else {
        activeQfGrid = null;
        if (contentGateOpen) gridScroll.replaceChildren(node('p', 'tag-picker-empty', '正在读取标签…'));
      }
      if (contentGateOpen) syncCatTreeState();

      try {
        const res = await loadTags({
          q,
          category: !q && !savedOnly ? (activePath[0] || '') : '',
          subcategory: !q && !savedOnly ? (activePath[1] || '') : '',
          bookmarked: savedOnly && !q,
          sort: 'count', limit: 48,
          offset: append ? loadedItems.length : 0,
        });
        if (token !== generation || closed) return;
        // Skip redundant full DOM rebuild if warm cache already rendered identical top items
        if (warmFresh && !append && res.total === warm.res.total && res.totalTags === warm.res.totalTags &&
            (res.items?.length || 0) === (warm.res.items?.length || 0) &&
            (res.items || []).every((it, i) => it.id === warm.res.items[i]?.id && it.count === warm.res.items[i]?.count)) {
          setQfWarmCache(scopeKey, { res, at: Date.now() });
          return;
        }
        commitTagPayload(res, append, isInitialDefault);
      } catch (err) {
        if (token === generation && !closed && !warmFresh) {
          loadingMore = false;
          gridScroll.replaceChildren(node('p', 'tag-picker-empty', err.message || '加载失败'));
        }
      }
    }

    clearBtn.onclick = () => {
      if (!incMap.size && !excMap.size) return;
      incMap.clear(); excMap.clear(); notifyChange();
    };
    closeBtn.onclick = e => close(false, e.detail === 0);
    inputClear.onclick = () => {
      input.value = ''; inputClear.hidden = true; input.focus({ preventScroll: true });
      needsSwitchPulse = true; fetchTags(false);
    };
    input.oninput = () => {
      inputClear.hidden = !input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { gridScroll.scrollTop = 0; fetchTags(false); }, 110);
    };

    pop.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (document.activeElement === input && input.value) {
          input.value = ''; inputClear.hidden = true; needsSwitchPulse = true; fetchTags(false);
        } else close(false, true);
        return;
      }
      const cols = gridColumnsCount();
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
      if (step) {
        const cards = [...gridScroll.querySelectorAll('.tag-qf-card')];
        if (!cards.length) return;
        e.preventDefault();
        updateKeyboardHighlight(focusIndex < 0 ? (step > 0 ? 0 : cards.length - 1) : focusIndex + step);
        return;
      }
      if (e.key === 'Enter' && document.activeElement === input && !e.isComposing) {
        const cards = [...gridScroll.querySelectorAll('.tag-qf-card')];
        const targetIdx = focusIndex >= 0 ? focusIndex : (input.value.trim() && cards.length ? 0 : -1);
        if (targetIdx >= 0 && loadedItems[targetIdx]) { e.preventDefault(); toggleTag(loadedItems[targetIdx]); }
      }
    }, { signal: events.signal });

    document.addEventListener('pointerdown', e => {
      if (closed) return;
      const t = e.target;
      if (pop.contains(t) || (align === 'start' && anchor.contains(t)) || t.closest?.('#active-filters, .album-menu-layer, dialog[open]')) return;
      close(false, false);
    }, { capture: true, signal: events.signal });

    window.addEventListener('resize', schedulePosition, { signal: events.signal });
    document.getElementById('scroller')?.addEventListener('scroll', schedulePosition, { passive: true, signal: events.signal });
    catsCol.addEventListener('transitionend', () => syncCatLens(false), { signal: events.signal });

    const resolvePillHost = () => {
      const a = getAnchor();
      const block = a?.closest?.('#page-head.is-pill > .title-block');
      return block ? block.querySelector('.gh-title-pill') : null;
    };
    const resolveQfHostRect = () => {
      const pill = resolvePillHost();
      if (pill?.isConnected) return pill.getBoundingClientRect();
      const a = getAnchor();
      return a?.isConnected ? a.getBoundingClientRect() : null;
    };
    const initialAnchor = getAnchor();
    const orbHost = (!resolvePillHost() && initialAnchor?.classList?.contains('liquid-glass')) ? initialAnchor : null;
    if (orbHost) orbHost.dataset.lgPopOpen = 'true';
    let morphCtrl = null;

    function close(immediate = false, restoreFocus = false) {
      if (closed) return;
      closed = true;
      if (activeDrawer === handle) activeDrawer = null;
      ++generation;
      clearTimeout(searchTimer); cancelAnimationFrame(posRaf); cancelChunkRender();
      pendingHydrate = null;
      activeQfObserver?.disconnect();
      catLensYSp?.stop();
      catLensHSp?.stop();
      events.abort();
      if (orbHost) delete orbHost.dataset.lgPopOpen;
      onClose?.();
      const anchorEl = getAnchor();
      if (restoreFocus && window.albumKeyboardModality?.()) (anchorEl?.offsetWidth ? anchorEl : document.getElementById('more'))?.focus({ preventScroll: true });
      if (immediate || isReduced()) {
        morphCtrl?.cancel?.();
        openAnim?.cancel();
        if (departingQfPop === pop) departingQfPop = null;
        pop.remove();
        return;
      }
      pop.inert = true; pop.style.pointerEvents = 'none';
      if (window.Glisse?.liquidShellOut) {
        departingQfPop = pop;
        morphCtrl = window.Glisse.liquidShellOut(pop, inner, anchorEl, {
          hostRect: resolveQfHostRect(),
          align,
          alignAbove: popAlignAbove,
          omega: 21.5,
          zeta: 0.91,
          onDone: () => {
            if (departingQfPop === pop) departingQfPop = null;
            pop.remove();
          },
        });
        return;
      }
      if (!pop.animate) { pop.remove(); return; }
      const cs = getComputedStyle(pop);
      const rawAlpha = parseFloat(cs.getPropertyValue('--ap-a'));
      const fromAlpha = Number.isFinite(rawAlpha) ? rawAlpha : 1;
      openAnim?.cancel();
      pop.animate(
        [{ '--ap-a': fromAlpha, transform: cs.transform === 'none' ? 'none' : cs.transform },
         { '--ap-a': 0, transform: 'translateY(-6px) scale(.94)' }],
        { duration: 135, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' }
      ).finished.then(() => pop.remove(), () => pop.remove());
    }

    const handle = {
      sync(next = {}) {
        if (closed) return;
        if (next.include) incMap = new Map(next.include.map(t => [t.id, t]));
        if (next.exclude) excMap = new Map(next.exclude.map(t => [t.id, t]));
        if (next.loading !== undefined) liveBadge.classList.toggle('is-loading', Boolean(next.loading));
        if (next.countText !== undefined) { liveBadge.textContent = next.countText; liveBadge.hidden = !next.countText; }
        syncChips();
        syncCardsState();
        schedulePosition();
      },
      close,
      isOpen: () => !closed && pop.isConnected,
    };

    activeDrawer = handle;
    positionPopover();
    syncChips();
    const onMorphSettled = () => {
      releaseContentGate();
      if (!closed && !pop.contains(document.activeElement)) {
        input.focus({ preventScroll: true });
      }
    };
    if (!isReduced()) {
      if (window.Glisse?.liquidShellIn) {
        morphCtrl = window.Glisse.liquidShellIn(pop, inner, getAnchor(), {
          hostRect: resolveQfHostRect(),
          fromState: inheritedState,
          handoff: isHandoff,
          align,
          alignAbove: popAlignAbove,
          omega: isHandoff ? 17.6 : 18.2,
          zeta: isHandoff ? 0.83 : 0.81,
          onContentReady: releaseContentGate,
          onDone: onMorphSettled,
        });
      } else if (pop.animate) {
        contentGateOpen = true;
        openAnim = pop.animate(
          [{ '--ap-a': 0, transform: 'translateY(-7px) scale(.94)' }, { '--ap-a': 1, transform: 'none' }],
          { duration: 210, easing: 'cubic-bezier(.2, .92, .24, 1)' }
        );
        requestAnimationFrame(() => { if (!closed) input.focus({ preventScroll: true }); });
      } else {
        contentGateOpen = true;
        requestAnimationFrame(() => { if (!closed) input.focus({ preventScroll: true }); });
      }
    } else if (window.Glisse?.ensureMorphShell) {
      contentGateOpen = true;
      const r = pop.getBoundingClientRect();
      window.Glisse.ensureMorphShell(pop, r.width, r.height, 22);
      requestAnimationFrame(() => { if (!closed) input.focus({ preventScroll: true }); });
    }
    fetchTags(false);
    return handle;
  }

  window.AlbumSections = { renderHost, updateHostDraft, choose, openQuickFilter, tagHeading };
})();
