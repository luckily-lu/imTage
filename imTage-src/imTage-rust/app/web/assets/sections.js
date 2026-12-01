(() => {
  const categories = [
    ['场景环境', [
      ['自然地貌', '海洋/海边/海/ocean/sea/beach 山/山景/山脉/mountain 森林/树林/forest 河流/river 湖泊/lake 原野/草地/grassland 沙漠/desert 风景/风光/landscape 自然/nature'],
      ['城市与室内', '城市/city/cityscape 街道/街景/street 巷弄/alley 建筑/architecture 室内/indoors 窗边/窗户/window'],
      ['天空与天气', '天空/sky 云/云朵/cloud 雨/rain 雪/snow 雾/fog'],
      ['时间与季节', '夜晚/夜景/night 日落/黄昏/sunset/dusk 日出/sunrise 白天/day 春天/spring 夏天/summer 秋天/autumn 冬天/winter'],
    ]],
    ['人物特征', [
      ['人数与主体', '人物/人像/人物肖像/portrait 单人/solo 女孩/1girl 男孩/1boy 人群/crowd'],
      ['发型', '长发/long_hair 短发/short_hair 马尾/ponytail 双马尾/twintails'],
      ['发色', '黑发/black_hair 棕发/brown_hair 金发/blonde_hair 白发/white_hair 银发/silver_hair'],
      ['体貌', '雀斑/freckles 翅膀/wings 动物耳/animal_ears'],
    ]],
    ['服饰配件', [
      ['上装', '衬衫/shirt 夹克/jacket 连帽衫/hoodie'],
      ['连身与套装', '裙装/dress 和服/kimono 校服/school_uniform'],
      ['饰品', '眼镜/glasses 墨镜/sunglasses 耳环/earrings 项链/necklace'],
    ]],
    ['物体', [
      ['动植物', '动物/animal 猫/cat 狗/dog 鸟/bird 树/tree 花/花卉/flower 植物/plant 蝴蝶/butterfly'],
      ['交通工具', '船/boat/ship 汽车/car 自行车/bicycle 火车/train 飞机/airplane'],
      ['日常用品', '书/book 伞/umbrella 桌子/table 杯子/cup 食物/food 静物/still_life'],
    ]],
    ['构图与画面属性', [
      ['视角与景别', '人像/portrait 特写/close-up 全身/full_body 远景/wide_shot'],
      ['色彩与背景', '黑白/monochrome/greyscale 冷色/cool_colors 暖色/warm_colors 极简/minimalism'],
      ['光影', '夜景/night 日落/黄昏/sunset/dusk 日出/sunrise 剪影/silhouette 逆光/backlighting 光影/lighting'],
      ['图像风格', '插画/illustration 摄影/photography 动漫/anime 水彩/watercolor 抽象/abstract'],
    ]],
  ];
  const aliases = new Map();
  const collator = new Intl.Collator('zh-Hans', { numeric: true });
  const counts = new Intl.NumberFormat('zh-Hans');
  const viewStates = new WeakMap();
  const loadedThumbSrcs = new Set();

  function rememberThumbSrc(src) {
    if (!src || loadedThumbSrcs.has(src)) return;
    if (loadedThumbSrcs.size >= 2000) {
      const first = loadedThumbSrcs.values().next().value;
      loadedThumbSrcs.delete(first);
    }
    loadedThumbSrcs.add(src);
  }

  function thumbImage(coverId, thumbVersion) {
    if (!coverId) return null;
    const src = window.HostLibrary?.preview
      ? window.HostLibrary.preview(coverId, thumbVersion)
      : window.HostLibrary?.thumbnail(coverId, thumbVersion);
    if (!src) return null;
    const img = node('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    if (loadedThumbSrcs.has(src)) img.classList.add('is-loaded');
    img.addEventListener('load', () => {
      rememberThumbSrc(src);
      img.classList.add('is-loaded');
    }, { once: true });
    img.addEventListener('error', () => { img.hidden = true; }, { once: true });
    img.src = src;
    if (img.complete && img.naturalWidth > 0) {
      rememberThumbSrc(src);
      img.classList.add('is-loaded');
    }
    return img;
  }

  function enableWheelHorizontal(strip) {
    let remainder = 0;
    strip.addEventListener('wheel', event => {
      const vertical = event.deltaY;
      if (event.ctrlKey || event.metaKey || event.shiftKey || !event.cancelable ||
          !vertical || Math.abs(event.deltaX) >= Math.abs(vertical)) {
        remainder = 0;
        return;
      }
      const left = strip.scrollLeft;
      const end = strip.scrollWidth - strip.clientWidth;
      if (end <= 0 || (vertical > 0 && left >= end - 0.5) || (vertical < 0 && left <= 0.5)) {
        remainder = 0;
        return;
      }
      let delta = vertical;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= parseFloat(getComputedStyle(strip).lineHeight) || 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= strip.clientWidth;
      event.preventDefault();
      const target = Math.max(0, Math.min(end, left + delta + remainder));
      strip.scrollLeft = target;
      remainder = target - strip.scrollLeft;
    }, { passive: false });
  }

  const normalize = (text) => text.normalize('NFKC').toLocaleLowerCase().trim();
  for (const [, groups] of categories) {
    for (const [, terms] of groups) {
      for (const term of terms.split(' ')) {
        const variants = term.split('/').map(normalize);
        for (const variant of variants) {
          aliases.set(variant, new Set([...(aliases.get(variant) || []), ...variants]));
        }
      }
    }
  }

  function node(name, className, text) {
    const result = document.createElement(name);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = text;
    return result;
  }

  function button(text, action, className = 'album-section-link') {
    const result = node('button', className, text);
    result.type = 'button';
    result.addEventListener('click', action);
    return result;
  }

  function icon(name, size) {
    const result = node('span', 'album-section-icon');
    result.setAttribute('aria-hidden', 'true');
    result.innerHTML = window.albumIcon(name, size) || '';
    return result;
  }

  function index(entries, keyFor, labelFor = (key) => key) {
    const result = new Map();
    for (const photo of entries) {
      for (const key of keyFor(photo)) {
        if (!key) continue;
        if (!result.has(key)) result.set(key, { key, name: labelFor(key), photos: new Map() });
        result.get(key).photos.set(photo.id, photo);
      }
    }
    return result;
  }

  function group(name, children) {
    const photos = new Map();
    for (const child of children) {
      for (const photo of child.photos.values()) photos.set(photo.id, photo);
    }
    return { key: name, name, photos, children };
  }

  function byCount(a, b) {
    return b.photos.size - a.photos.size || collator.compare(a.name, b.name);
  }

  function classify(tags) {
    const assigned = new Set();
    const groups = categories.map(([category, entries]) => {
      const children = entries.map(([subcategory, terms]) => {
        const variants = new Set(terms.split(/[ /]/).map(normalize));
        const matches = tags.filter((tag) => variants.has(normalize(tag.key)));
        for (const tag of matches) assigned.add(tag.key);
        return group(subcategory, matches);
      });
      return group(category, children.filter((child) => child.children.length));
    }).filter((item) => item.children.length);

    const others = tags.filter((tag) => !assigned.has(tag.key));
    if (others.length) groups.push(group('其他标签', [group('未分类', others)]));
    return groups;
  }

  function representative(photos, targetRatio) {
    let best = null;
    let bestFit = -1;
    for (const photo of photos.values()) {
      if (!photo.src) continue;
      const ratio = photo.w / photo.h;
      const fit = ratio > 0 ? Math.min(ratio / targetRatio, targetRatio / ratio) : 0;
      if (fit > bestFit) {
        best = photo;
        bestFit = fit;
      }
    }
    return best;
  }

  function card(item, options) {
    const { open, wide = false, coverIcon = 'photo', bookmark } = options;
    const wrapper = node('article', 'album-section-card');
    const openButton = button(undefined, () => open(item.key), 'album-section-card-button');
    const cover = node('span', `album-section-cover${wide ? ' is-wide' : ''}`);
    cover.append(icon(coverIcon, 28));
    const photo = item.cover || (item.photos && representative(item.photos, wide ? 16 / 10 : 4 / 3));
    if (photo) {
      const image = node('img');
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.draggable = false;
      image.addEventListener('error', () => { image.hidden = true; }, { once: true });
      image.src = photo.src;
      cover.append(image);
    }

    const details = node('span', 'album-section-card-details');
    const name = node('span', 'album-section-card-name', item.name);
    name.title = item.name;
    details.append(name, node('span', 'album-section-count', `${counts.format(item.count ?? item.photos.size)} 张`));
    openButton.append(cover, details);
    if (item.path) openButton.append(node('span', 'album-section-path', item.path));
    wrapper.append(openButton);

    if (bookmark) {
      const isSaved = bookmark.values.has(item.key);
      const pin = button(undefined, e => {
        e.stopPropagation();
        if (e.detail > 0) pin.blur();
        bookmark.toggle(item.key, e.detail === 0);
      }, 'album-section-star');
      pin.setAttribute('aria-label', `收藏标签「${item.name}」`);
      pin.setAttribute('aria-pressed', String(isSaved));
      pin.title = isSaved ? '取消收藏' : '收藏标签';
      pin.dataset.sectionBookmark = item.key;
      pin.append(icon('star', 17));
      wrapper.append(pin);
    }
    return wrapper;
  }

  function grid(items, options, display = '') {
    const result = node('div', `album-section-grid ${display}`.trim());
    const appendChunk = (start, count) => {
      const end = Math.min(items.length, start + count);
      for (let index = start; index < end; index++) {
        const el = card(items[index], options);
        el.style.setProperty('--stagger', String(Math.min(index - start, 11)));
        result.append(el);
      }
      return end;
    };
    let rendered = appendChunk(0, 120);
    if (rendered < items.length) {
      const sentinel = node('div', 'album-section-more');
      const moreBtn = button(`加载更多 (${counts.format(items.length - rendered)})`, () => {
        sentinel.remove();
        rendered = appendChunk(rendered, 120);
        if (rendered < items.length) {
          moreBtn.textContent = `加载更多 (${counts.format(items.length - rendered)})`;
          result.append(sentinel);
        } else {
          observer?.disconnect();
        }
      }, 'album-section-link');
      sentinel.append(moreBtn);
      result.append(sentinel);
      let observer = null;
      if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(entries => {
          if (entries.some(e => e.isIntersecting) && sentinel.isConnected) {
            sentinel.remove();
            rendered = appendChunk(rendered, 120);
            if (rendered < items.length) {
              moreBtn.textContent = `加载更多 (${counts.format(items.length - rendered)})`;
              result.append(sentinel);
            } else {
              observer.disconnect();
            }
          }
        }, { rootMargin: '400px 0px' });
        observer.observe(sentinel);
      }
    }
    return result;
  }

  function savedCarousel(items, open) {
    const strip = grid(items, { open, wide: true }, 'album-section-carousel');
    let remainder = 0;
    strip.addEventListener('wheel', event => {
      const mode = event.deltaMode;
      const vertical = event.deltaY;
      if (event.ctrlKey || event.metaKey || event.shiftKey || !event.cancelable ||
          !vertical || Math.abs(event.deltaX) >= Math.abs(vertical)) {
        remainder = 0;
        return;
      }
      const left = strip.scrollLeft;
      const end = strip.scrollWidth - strip.clientWidth;
      if (end <= 0 || (vertical > 0 && left >= end - 0.5) || (vertical < 0 && left <= 0.5)) {
        remainder = 0;
        return;
      }
      let delta = vertical;
      if (mode === WheelEvent.DOM_DELTA_LINE) delta *= parseFloat(getComputedStyle(strip).lineHeight) || 16;
      if (mode === WheelEvent.DOM_DELTA_PAGE) delta *= strip.clientWidth;
      event.preventDefault();
      const target = Math.max(0, Math.min(end, left + delta + remainder));
      strip.scrollLeft = target;
      // Some renderers quantize the offset. Carry small high-resolution wheel steps forward.
      remainder = target - strip.scrollLeft;
    }, { passive: false });
    strip.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const card = event.target.closest('.album-section-card');
      const neighbor = event.key === 'ArrowRight' ? card?.nextElementSibling
        : event.key === 'ArrowLeft' ? card?.previousElementSibling : null;
      if (!neighbor) return;
      event.preventDefault();
      neighbor.querySelector('.album-section-card-button').focus();
    });
    return strip;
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

  function breadcrumb(parts) {
    const result = node('nav', 'album-section-breadcrumb');
    result.setAttribute('aria-label', '标签分组路径');
    for (const [index, [label, action]] of parts.entries()) {
      if (index) result.append(icon('right', 14));
      if (action) result.append(button(label, action));
      else {
        const current = node('span', 'album-section-current', label);
        current.setAttribute('aria-current', 'page');
        result.append(current);
      }
    }
    return result;
  }

  function renderTreeSidebar({ tree = [], totalTags = 0, bookmarkCount = 0, path = [], saved = false, query = '', onSelect }) {
    const aside = node('aside', 'tag-tree-col');
    aside.setAttribute('aria-label', '标签分类');

    const mkBtn = (label, countText, onClick, cls = 'tag-tree-btn') => {
      const btn = node('button', cls);
      btn.type = 'button';
      const nameSpan = node('span', 'tag-tree-name', label);
      nameSpan.title = label;
      const numSpan = node('span', 'tag-tree-num', countText);
      btn.append(nameSpan, numSpan);
      btn.addEventListener('click', () => onClick());
      return { btn, numSpan };
    };

    const allRow = mkBtn('全部标签', totalTags > 0 ? counts.format(totalTags) : '', () => onSelect([], false));
    const savedRow = mkBtn('已收藏', bookmarkCount > 0 ? counts.format(bookmarkCount) : '0', () => onSelect([], true));
    const topGroup = node('div', 'tag-tree-group');
    topGroup.append(allRow.btn, savedRow.btn);
    aside.append(topGroup);

    const sep = node('div', 'tag-tree-sep');
    const catGroup = node('div', 'tag-tree-group');
    aside.append(sep, catGroup);

    let lastTreeKey = '';
    const branches = [];

    function sync(next) {
      const nextTree = next.tree || [];
      const nextTotal = next.totalTags ?? 0;
      const nextBm = next.bookmarkCount ?? 0;
      const nextPath = next.path || [];
      const nextSaved = Boolean(next.saved);
      const nextQuery = next.query || '';
      if (next.onSelect) onSelect = next.onSelect;

      allRow.numSpan.textContent = nextTotal > 0 ? counts.format(nextTotal) : '';
      savedRow.numSpan.textContent = nextBm > 0 ? counts.format(nextBm) : '0';

      const isAll = !nextSaved && !nextPath.length && !nextQuery;
      if (isAll) allRow.btn.setAttribute('aria-current', 'true');
      else allRow.btn.removeAttribute('aria-current');
      if (nextSaved && !nextQuery) savedRow.btn.setAttribute('aria-current', 'true');
      else savedRow.btn.removeAttribute('aria-current');

      const treeKey = JSON.stringify(nextTree.map(c => [c.id, c.tagCount, (c.subcategories || []).map(s => [s.id, s.tagCount])]));
      if (treeKey !== lastTreeKey) {
        lastTreeKey = treeKey;
        branches.length = 0;
        catGroup.replaceChildren();
        sep.hidden = !nextTree.length;
        for (const cat of nextTree) {
          const wrap = node('div', 'tag-tree-branch');
          const catBtn = mkBtn(cat.name, cat.tagCount ? counts.format(cat.tagCount) : '', () => onSelect([cat.id], false));
          wrap.append(catBtn.btn);
          const subButtons = [];
          let subWrap = null;
          if (cat.subcategories?.length) {
            subWrap = node('div', 'tag-sub-wrap');
            const subList = node('div', 'tag-sub-list');
            for (const sub of cat.subcategories) {
              const subBtn = mkBtn(
                sub.name,
                sub.tagCount ? counts.format(sub.tagCount) : '',
                () => onSelect([cat.id, sub.id], false),
                'tag-tree-btn is-sub'
              );
              subButtons.push({ id: sub.id, btn: subBtn.btn });
              subList.append(subBtn.btn);
            }
            subWrap.append(subList);
            wrap.append(subWrap);
          }
          branches.push({ id: cat.id, btn: catBtn.btn, subWrap, subButtons });
          catGroup.append(wrap);
        }
      }

      for (const b of branches) {
        const active = !nextSaved && !nextQuery && nextPath[0] === b.id;
        if (active && !nextPath[1]) b.btn.setAttribute('aria-current', 'true');
        else b.btn.removeAttribute('aria-current');
        if (b.subWrap) {
          b.subWrap.classList.toggle('is-open', active);
          b.subWrap.inert = !active;
          for (const sb of b.subButtons) {
            if (active && nextPath[1] === sb.id) sb.btn.setAttribute('aria-current', 'true');
            else sb.btn.removeAttribute('aria-current');
          }
        }
      }
    }

    aside.addEventListener('keydown', e => {
      if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      const btn = e.target.closest('.tag-tree-btn');
      if (!btn) return;
      const visibleBtns = [...aside.querySelectorAll('.tag-tree-btn')].filter(el => {
        const sw = el.closest('.tag-sub-wrap');
        return !sw || sw.classList.contains('is-open');
      });
      const idx = visibleBtns.indexOf(btn);
      if (idx < 0) return;
      const next = visibleBtns[e.key === 'ArrowDown' ? (idx + 1) % visibleBtns.length : (idx - 1 + visibleBtns.length) % visibleBtns.length];
      e.preventDefault();
      next?.focus({ preventScroll: true });
    });

    sync({ tree, totalTags, bookmarkCount, path, saved, query, onSelect });
    aside._syncTree = sync;
    return aside;
  }

  function renderTagCell(tag, options) {
    const {
      included = false,
      excluded = false,
      showCategory = false,
      visual = false,
      onClick,
      onDoubleClick,
      onOpen,
      onExclude,
      onBookmark,
    } = options;
    const cell = node('div', visual ? 'tag-cell is-visual' : 'tag-cell');
    cell.dataset.tagId = tag.id;
    if (included) cell.classList.add('is-included');
    if (excluded) cell.classList.add('is-excluded');
    if (tag.bookmarked) cell.classList.add('is-bookmarked');

    const main = node('button', 'tag-cell-main');
    main.type = 'button';
    main.title = tag.name + (onOpen ? '（单击加入筛选 · 双击直接查看）' : '');

    if (visual) {
      const thumbBox = node('span', 'tag-cell-thumb');
      thumbBox.append(icon('tags', 15));
      const img = thumbImage(tag.coverId, tag.thumbnailVersion);
      if (img) thumbBox.append(img);
      const badge = node('span', 'tag-cell-badge');
      badge.setAttribute('aria-hidden', 'true');
      thumbBox.append(badge);
      main.append(thumbBox);
    }

    const textWrap = node('span', 'tag-cell-text');
    textWrap.append(node('span', 'tag-cell-name', tag.name));
    if (visual) {
      const metaParts = [`${counts.format(tag.count ?? 0)} 张`];
      if (showCategory && tag.category && tag.category !== '其他') {
        metaParts.push(tag.subcategory && tag.subcategory !== '未分类' ? tag.subcategory : tag.category);
      }
      textWrap.append(node('span', 'tag-cell-cat', metaParts.join(' · ')));
    } else if (showCategory && tag.category) {
      const catLabel = tag.subcategory && tag.subcategory !== '未分类'
        ? `${tag.category} · ${tag.subcategory}`
        : tag.category;
      textWrap.append(node('span', 'tag-cell-cat', catLabel));
    }
    main.append(textWrap);
    if (!visual) {
      main.append(node('span', 'tag-cell-count', counts.format(tag.count ?? 0)));
    }

    main.addEventListener('click', () => onClick?.(tag));
    if (onDoubleClick) {
      main.addEventListener('dblclick', e => {
        e.preventDefault();
        onDoubleClick(tag);
      });
    }
    cell.append(main);

    if (onOpen || onExclude || onBookmark) {
      const acts = node('span', 'tag-cell-acts');
      if (onOpen) {
        const go = node('button', 'tag-cell-act is-open');
        go.type = 'button';
        go.title = `直接查看「${tag.name}」`;
        go.setAttribute('aria-label', go.title);
        go.innerHTML = window.albumIcon('arrowRight', 13) || '→';
        go.addEventListener('click', e => {
          e.stopPropagation();
          onOpen(tag);
        });
        acts.append(go);
      }
      if (onExclude) {
        const ex = node('button', 'tag-cell-act is-exclude');
        ex.type = 'button';
        ex.setAttribute('aria-pressed', String(excluded));
        ex.title = excluded ? '取消排除' : '排除此标签';
        ex.setAttribute('aria-label', excluded ? `取消排除「${tag.name}」` : `排除标签「${tag.name}」`);
        ex.innerHTML = window.albumIcon('minus', 13) || '−';
        ex.addEventListener('click', e => {
          e.stopPropagation();
          onExclude(tag);
        });
        acts.append(ex);
      }
      if (onBookmark) {
        const star = node('button', 'tag-cell-act is-star');
        star.type = 'button';
        star.setAttribute('aria-pressed', String(Boolean(tag.bookmarked)));
        star.title = tag.bookmarked ? '取消收藏标签' : '收藏标签';
        star.setAttribute('aria-label', `${tag.bookmarked ? '取消收藏' : '收藏'}标签「${tag.name}」`);
        star.innerHTML = window.albumIcon('star', 13) || '★';
        star.addEventListener('click', e => {
          e.stopPropagation();
          onBookmark(tag);
        });
        acts.append(star);
      }
      cell.append(acts);
    }
    return cell;
  }

  function renderComposerChips(container, { include, exclude, onFlip, onRemove }) {
    const existing = new Map();
    for (const child of [...container.children]) {
      if (child.dataset.chipKey) existing.set(child.dataset.chipKey, child);
    }
    const wantedKeys = new Set();
    const buildOrReuse = (tag, isExclude) => {
      const chipKey = (isExclude ? 'exc:' : 'inc:') + tag.id;
      wantedKeys.add(chipKey);
      let wrap = existing.get(chipKey);
      if (wrap) return wrap;
      wrap = node('span', 'tag-draft-chip' + (isExclude ? ' is-exclude' : ' is-include'));
      wrap.dataset.chipKey = chipKey;
      const toggle = node('button', 'tag-draft-toggle', (isExclude ? '排除 ' : '') + tag.name);
      toggle.type = 'button';
      toggle.title = isExclude ? '点击切换为包含' : '点击切换为排除';
      toggle.addEventListener('click', () => onFlip(tag, isExclude));
      const rem = node('button', 'tag-draft-remove');
      rem.type = 'button';
      rem.setAttribute('aria-label', `移除「${tag.name}」`);
      rem.innerHTML = window.albumIcon('x', 11) || '×';
      rem.addEventListener('click', () => onRemove(tag, isExclude));
      wrap.append(toggle, rem);
      return wrap;
    };
    const nextNodes = [
      ...include.map(t => buildOrReuse(t, false)),
      ...exclude.map(t => buildOrReuse(t, true)),
    ];
    container.replaceChildren(...nextNodes);
  }

  function formatMatchCount(state) {
    if (!state || state.loading) return '正在统计…';
    if (state.count === null || state.count === undefined) return '';
    const num = counts.format(state.count);
    return state.exact === false ? `匹配 ${num}+ 张照片` : `匹配 ${num} 张照片`;
  }

  function renderTags(target, options, state) {
    const tags = index(options.photos, (photo) => photo.tags);
    const orderedTags = [...tags.values()].sort(byCount);
    const groups = classify(orderedTags);
    const catMap = new Map();
    for (const photo of options.photos) {
      for (const name of photo.tags || []) {
        if (!catMap.has(name)) catMap.set(name, null);
      }
    }
    const tree = groups.map(g => ({
      id: g.key,
      name: g.name,
      count: g.photos.size,
      tagCount: g.children.reduce((n, s) => n + s.children.length, 0),
      subcategories: g.children.map(s => ({ id: s.key, name: s.name, count: s.photos.size, tagCount: s.children.length })),
    }));
    const savedList = [...options.bookmarks]
      .map((tag) => tags.get(tag) || { key: tag, name: tag, photos: new Map() })
      .reverse()
      .map(t => ({ id: t.key, name: t.name, count: t.photos.size, bookmarked: true }));

    const hub = node('div', 'tag-hub');
    const savedOnly = state.path[0] === '已收藏';
    const treePath = savedOnly ? [] : state.path;
    const aside = renderTreeSidebar({
      tree,
      totalTags: orderedTags.length,
      bookmarkCount: savedList.length,
      path: treePath,
      saved: savedOnly,
      query: state.query,
      onSelect(nextPath, isSaved) {
        state.path = isSaved ? ['已收藏'] : nextPath;
        render(options);
      },
    });
    const main = node('div', 'tag-main-col');
    const q = normalize(state.query);
    let source = orderedTags;
    if (savedOnly && !q) {
      source = savedList.map(s => ({ key: s.id, name: s.name, photos: tags.get(s.id)?.photos || new Map() }));
    } else if (!q && state.path[0]) {
      const cg = groups.find(g => g.key === state.path[0]);
      const cs = state.path[1] ? cg?.children.find(c => c.key === state.path[1]) : null;
      if (cs) source = cs.children;
      else if (cg) source = cg.children.flatMap(c => c.children);
    }
    const items = (q
      ? orderedTags.filter(tag => {
          const name = normalize(tag.name);
          const variants = [name, ...(aliases.get(name) || [])];
          return q.split(/\s+/).every(w => variants.some(v => v.includes(w)));
        })
      : source
    ).map(t => ({ id: t.key, name: t.name, count: t.photos.size, bookmarked: options.bookmarks.has(t.key) }));

    const head = node('div', 'tag-ws-head');
    const titleText = q ? '搜索结果' : savedOnly ? '已收藏' : state.path.length ? state.path.join(' · ') : '全部标签';
    const titleWrap = node('div', 'tag-ws-title');
    titleWrap.append(heading(titleText), node('span', 'tag-ws-num', counts.format(items.length)));
    head.append(titleWrap);
    main.append(head);

    if (items.length) {
      const matrix = node('div', 'tag-matrix');
      for (const tag of items.slice(0, 240)) {
        matrix.append(renderTagCell(tag, {
          onClick: t => options.onTag(t.id),
          onBookmark: t => options.onBookmark(t.id),
        }));
      }
      main.append(matrix);
    } else {
      main.append(empty(q ? '没有匹配的标签' : '还没有可浏览的标签', q ? '试试其他关键词。' : '带标签的照片会出现在这里。', 'tags'));
    }
    hub.append(aside, main);
    target.append(hub);
  }

  function renderFolders(target, options) {
    const folders = index(options.photos, (photo) => [photo.folder]);
    for (const [key, item] of folders) {
      const parts = key.split(/[\\/]/).filter(Boolean);
      item.name = parts.at(-1) || key;
      if (parts.length > 1) item.path = parts.slice(0, -1).join(' / ');
    }
    const query = normalize(options.query || '');
    const ordered = [...folders.values()]
      .filter(item => !query || normalize(item.key).includes(query))
      .sort((a, b) => collator.compare(a.key, b.key));
    if (ordered.length) {
      target.append(grid(ordered, {
        open: options.onFolder, wide: true, coverIcon: 'folder',
      }, 'album-section-folders'));
    } else if (query) {
      target.append(empty('没有匹配的文件夹', '试试文件夹名称或路径中的其他文字。', 'folder',
        button('清除搜索', options.onClearSearch)));
    } else {
      target.append(empty('没有可浏览的文件夹', '选取本机图片，在预览中按文件夹浏览。', 'folder',
        button('选取图片', options.onImport, 'album-section-action')));
    }
  }

  function render(options) {
    const { element, page, query } = options;
    let state = viewStates.get(element);
    if (!state || state.page !== page) {
      state = { page, path: [], query: '', externalQuery: undefined };
      viewStates.set(element, state);
    }
    if (query !== state.externalQuery) {
      state.query = query || '';
      state.externalQuery = query;
    }
    const focusId = element.contains(document.activeElement) ? document.activeElement.id : '';
    const content = node('div', 'album-sections');
    element.replaceChildren(content);
    if (page === 'tags') renderTags(content, options, state);
    if (page === 'folders') renderFolders(content, options);
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
  }

  function attachMomentumRail(wrapEl, railEl) {
    const leftBtn = node('button', 'tag-rail-arrow is-left');
    leftBtn.type = 'button';
    leftBtn.setAttribute('aria-label', '向左滚动');
    leftBtn.innerHTML = window.albumIcon('back', 14) || '‹';
    const rightBtn = node('button', 'tag-rail-arrow is-right');
    rightBtn.type = 'button';
    rightBtn.setAttribute('aria-label', '向右滚动');
    rightBtn.innerHTML = window.albumIcon('right', 14) || '›';
    wrapEl.append(leftBtn, rightBtn);

    let target = railEl.scrollLeft;
    let current = railEl.scrollLeft;
    let raf = 0;
    let lastTs = 0;

    function updateEdges() {
      if (!railEl.isConnected) return;
      const maxScroll = Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      const x = railEl.scrollLeft;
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
      if (!railEl.isConnected) { raf = 0; lastTs = 0; return; }
      const dt = lastTs ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
      lastTs = ts;
      const alpha = 1 - Math.exp(-6.8 * dt);
      current += (target - current) * alpha;
      if (Math.abs(target - current) < 0.35) {
        railEl.scrollLeft = target;
        current = target;
        raf = 0;
        lastTs = 0;
        updateEdges();
        return;
      }
      railEl.scrollLeft = current;
      updateEdges();
      raf = requestAnimationFrame(step);
    }

    function animateBy(deltaPx) {
      const maxScroll = Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      if (maxScroll <= 2) return;
      const reduced = document.documentElement.dataset.reduce === 'true'
        || matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!raf) {
        current = railEl.scrollLeft;
        lastTs = 0;
      }
      target = Math.max(0, Math.min(maxScroll, (raf ? target : current) + deltaPx));
      if (reduced) {
        railEl.scrollLeft = target;
        current = target;
        updateEdges();
        return;
      }
      if (!raf) raf = requestAnimationFrame(step);
    }

    railEl.addEventListener('wheel', event => {
      const vertical = event.deltaY;
      if (event.ctrlKey || event.metaKey || event.shiftKey || !event.cancelable ||
          !vertical || Math.abs(event.deltaX) >= Math.abs(vertical)) {
        return;
      }
      const maxScroll = Math.max(0, railEl.scrollWidth - railEl.clientWidth);
      if (maxScroll <= 2) return;
      event.preventDefault();
      event.stopPropagation();
      const base = raf ? target : railEl.scrollLeft;
      if ((vertical > 0 && base >= maxScroll - 0.5) || (vertical < 0 && base <= 0.5)) {
        return;
      }
      let dy = vertical;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= parseFloat(getComputedStyle(railEl).lineHeight) || 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= railEl.clientWidth;
      animateBy(dy * 0.85);
    }, { passive: false });

    railEl.addEventListener('scroll', () => {
      if (!raf) current = railEl.scrollLeft;
      updateEdges();
    }, { passive: true });

    leftBtn.addEventListener('click', () => animateBy(-Math.round(railEl.clientWidth * 0.62)));
    rightBtn.addEventListener('click', () => animateBy(Math.round(railEl.clientWidth * 0.62)));

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateEdges);
      ro.observe(railEl);
    }
    requestAnimationFrame(updateEdges);
    return updateEdges;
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
    const isReduced = () => document.documentElement.dataset.reduce === 'true'
      || matchMedia('(prefers-reduced-motion: reduce)').matches;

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
    clearX.innerHTML = window.albumIcon('x', 12) || '×';
    clearX.hidden = true;
    clearX.addEventListener('click', () => ws.options.onSearchChange?.(''));
    searchLabel.append(icon('search', 14), searchInput, clearX);
    searchInput.addEventListener('input', () => ws.options.onSearchChange?.(searchInput.value));
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        e.stopPropagation();
        ws.options.onSearchChange?.('');
      }
    });

    const sortSeg = node('div', 'tag-sort-seg');
    sortSeg.setAttribute('role', 'group');
    sortSeg.setAttribute('aria-label', '标签排序');
    const sortButtons = {};
    for (const [val, text] of [['count', '按数量'], ['name', '按名称']]) {
      const sb = node('button', 'tag-sort-btn', text);
      sb.type = 'button';
      sb.addEventListener('click', () => {
        if (ws.options.sort !== val) ws.options.onSortChange?.(val);
      });
      sortButtons[val] = sb;
      sortSeg.append(sb);
    }

    wsTools.append(searchLabel, sortSeg);
    wsBar.append(crumbEl, wsTools);

    const paneBody = node('div', 'tag-pane-body');
    const savedSlot = node('section', 'tag-sec tag-slot-saved');
    savedSlot.hidden = true;
    const catSlot = node('section', 'tag-sec tag-slot-cats');
    catSlot.hidden = true;
    const subSlot = node('div', 'tag-sub-bar-wrap');
    subSlot.inert = true;
    const subInner = node('div', 'tag-sub-bar-inner');
    subSlot.append(subInner);
    const gridSlot = node('section', 'tag-sec tag-slot-grid');
    paneBody.append(savedSlot, catSlot, subSlot, gridSlot);

    const multiPill = node('div', 'tag-multi-pill');
    const chipsZone = node('div', 'tag-multi-chips');
    const countLabel = node('span', 'tag-multi-count');
    const browseBtn = node('button', 'tag-multi-go', '浏览照片');
    browseBtn.type = 'button';
    const clearBtn = node('button', 'tag-multi-clear', '取消');
    clearBtn.type = 'button';
    multiPill.append(chipsZone, countLabel, browseBtn, clearBtn);

    wrap.append(wsBar, paneBody, multiPill);
    element.replaceChildren(wrap);

    const session = { abort: null, key: '', result: { count: null, exact: true, loading: false } };
    let lastNavKey = '';
    let lastSavedKey = '';
    let lastTreeKey = '';
    let lastSubKey = '';
    let lastGridKey = '';

    clearBtn.addEventListener('click', () => ws.options.onDraftChange?.({ include: [], exclude: [] }));
    browseBtn.addEventListener('click', () => {
      const curInc = ws.options.draft?.include || [];
      const curExc = ws.options.draft?.exclude || [];
      if (curInc.length || curExc.length) ws.options.onApplyTags?.(curInc, curExc);
    });

    function toggleSelectTag(tag) {
      if (!ws.options.onDraftChange) { ws.options.onTag?.(tag); return; }
      const d = ws.options.draft || { include: [], exclude: [] };
      const curInc = d.include || [];
      const curExc = d.exclude || [];
      const wasInc = curInc.some(t => t.id === tag.id);
      const nextInc = wasInc ? curInc.filter(t => t.id !== tag.id) : [...curInc, tag];
      const nextExc = curExc.filter(t => t.id !== tag.id);
      ws.options.onDraftChange({ include: nextInc, exclude: nextExc });
    }

    function toggleExcludeTag(tag) {
      if (!ws.options.onDraftChange) return;
      const d = ws.options.draft || { include: [], exclude: [] };
      const curInc = d.include || [];
      const curExc = d.exclude || [];
      const wasExc = curExc.some(t => t.id === tag.id);
      const nextExc = wasExc ? curExc.filter(t => t.id !== tag.id) : [...curExc, tag];
      const nextInc = curInc.filter(t => t.id !== tag.id);
      ws.options.onDraftChange({ include: nextInc, exclude: nextExc });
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
        items.push({ separator: true });
        items.push({
          label: tag.bookmarked ? '取消收藏标签' : '收藏标签',
          icon: 'star',
          run: () => ws.options.onBookmark(tag),
        });
      }
      window.AlbumPopover.open({
        anchor: card,
        point: { x: event.clientX, y: event.clientY },
        label: tag.name,
        items,
      });
    }

    function paintCount() {
      const r = session.result;
      countLabel.textContent = r.loading ? '统计中…' : r.count !== null && r.count !== undefined
        ? `${counts.format(r.count)}${r.exact === false ? '+' : ''} 张`
        : '';
      const zero = !r.loading && r.count === 0;
      countLabel.classList.toggle('is-zero', zero);
      browseBtn.disabled = zero;
      browseBtn.textContent = r.count !== null && !r.loading
        ? `浏览 ${counts.format(r.count)}${r.exact === false ? '+' : ''} 张`
        : '浏览照片';
    }

    function syncDraftIndicators() {
      const draft = ws.options.draft || { include: [], exclude: [] };
      const curInc = draft.include || [];
      const curExc = draft.exclude || [];
      const incIds = new Set(curInc.map(t => t.id));
      const excIds = new Set(curExc.map(t => t.id));
      const hasSel = curInc.length > 0 || curExc.length > 0;
      multiPill.classList.toggle('is-on', hasSel);
      wrap.classList.toggle('has-multi-pill', hasSel);

      if (!hasSel) {
        chipsZone.replaceChildren();
        session.abort?.abort();
        session.key = '';
      } else {
        renderComposerChips(chipsZone, {
          include: curInc,
          exclude: curExc,
          onFlip(tag, wasExclude) {
            const nextInc = wasExclude ? [...curInc, tag] : curInc.filter(t => t.id !== tag.id);
            const nextExc = wasExclude ? curExc.filter(t => t.id !== tag.id) : [...curExc, tag];
            ws.options.onDraftChange?.({ include: nextInc, exclude: nextExc });
          },
          onRemove(tag, wasExclude) {
            const nextInc = wasExclude ? curInc : curInc.filter(t => t.id !== tag.id);
            const nextExc = wasExclude ? curExc.filter(t => t.id !== tag.id) : curExc;
            ws.options.onDraftChange?.({ include: nextInc, exclude: nextExc });
          },
        });
        const countKey = JSON.stringify([ws.options.folder || '', curInc.map(t => t.id).sort(), curExc.map(t => t.id).sort()]);
        if (ws.options.countPhotos && session.key !== countKey) {
          session.abort?.abort();
          const ac = new AbortController();
          session.abort = ac;
          session.key = countKey;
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
        const isInc = incIds.has(id);
        const isExc = excIds.has(id);
        card.classList.toggle('is-sel', isInc);
        card.classList.toggle('is-exc', isExc);
        const chk = card.querySelector('.tag-card-check');
        if (chk) {
          chk.setAttribute('aria-pressed', String(isInc));
          chk.title = isInc ? '移出多选' : '加入多标签筛选';
        }
      }
    }

    function createVisualTagCard(row, extraClass = '') {
      const isRail = extraClass.includes('is-rail');
      const card = node('article', extraClass ? `tag-card ${extraClass}` : 'tag-card');
      card.dataset.tagId = row.id;
      card.tabIndex = 0;
      const placeholder = node('span', 'tag-card-ph');
      placeholder.append(icon('tags', 22));
      card.append(placeholder);

      const img = thumbImage(row.coverId, row.thumbnailVersion);
      if (img) {
        img.classList.add('tag-card-img');
        card.append(img);
      }
      card.append(node('div', 'tag-card-glass-blur'), node('div', 'tag-card-glass-tint'));

      if (row.bookmarked) {
        const star = node('span', 'tag-card-star');
        star.setAttribute('aria-hidden', 'true');
        star.append(icon('star', 13));
        card.append(star);
      }

      const chk = node('button', 'tag-card-check');
      chk.type = 'button';
      chk.setAttribute('aria-pressed', 'false');
      chk.title = '加入多标签筛选';
      chk.setAttribute('aria-label', `选择标签「${row.name}」`);
      chk.innerHTML = window.albumIcon('check', 12) || '✓';
      chk.addEventListener('click', e => {
        e.stopPropagation();
        toggleSelectTag(row);
      });
      card.append(chk);

      const foot = node('div', 'tag-card-foot');
      const r1 = node('div', 'tag-card-r1');
      r1.append(
        node('span', 'tag-card-name', row.name),
        node('span', 'tag-card-num', `${counts.format(row.count ?? 0)} 张`)
      );
      foot.append(r1);

      if (!isRail) {
        const subText = row.subcategory && row.subcategory !== '未分类'
          ? row.subcategory
          : (row.category && row.category !== '其他' ? row.category : '');
        const enText = row.id && row.id !== row.name ? row.id : '';
        if (subText || enText) {
          const r2 = node('div', 'tag-card-r2');
          if (subText) r2.append(node('span', 'tag-card-sub', subText));
          if (enText) r2.append(node('span', 'tag-card-en', enText));
          foot.append(r2);
        }
      }
      card.append(foot);

      const activate = event => {
        const d = ws.options.draft || { include: [], exclude: [] };
        const multiActive = (d.include?.length || 0) > 0 || (d.exclude?.length || 0) > 0;
        if (event.ctrlKey || event.metaKey || multiActive) {
          toggleSelectTag(row);
        } else {
          ws.options.onTag?.(row);
        }
      };
      card.addEventListener('click', activate);
      card.addEventListener('keydown', e => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate(e);
        }
      });
      card.addEventListener('contextmenu', e => {
        e.preventDefault();
        openTagContextMenu(card, row, e);
      });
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
        title.append(node('span', 'tag-sec-num', counts.format(savedRows.length)));
        head.append(title);

        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail is-tag-rail');
        for (const [idx, row] of savedRows.entries()) {
          const card = createVisualTagCard(row, 'is-rail');
          if (idx < 14) card.style.setProperty('--stagger', String(idx));
          rail.append(card);
        }
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        savedSlot.replaceChildren(head, railWrap);
      }
      const activeId = inlinePreview && inlinePreview.include?.length === 1 && !(inlinePreview.exclude?.length)
        ? inlinePreview.include[0].id
        : '';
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
        title.append(node('span', 'tag-sec-num', counts.format(tree.length)));
        head.append(title);

        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail');
        for (const [idx, cat] of tree.entries()) {
          const btn = node('button', 'tag-cat-card');
          btn.type = 'button';
          btn.dataset.catId = cat.id;
          if (idx < 14) btn.style.setProperty('--stagger', String(idx));
          const ph = node('span', 'tag-card-ph');
          ph.append(icon('tags', 16));
          btn.append(ph);
          const img = thumbImage(cat.coverId, cat.thumbnailVersion);
          if (img) {
            img.classList.add('tag-card-img');
            btn.append(img);
          }
          btn.append(node('div', 'tag-card-scrim'));
          const cap = node('span', 'tag-card-cap');
          cap.append(
            node('span', 'tag-card-name', cat.name),
            node('span', 'tag-card-num', `${counts.format(cat.count ?? 0)} 张`)
          );
          btn.append(cap);
          btn.addEventListener('click', () => {
            const cur = ws.options;
            if (!cur.saved && cur.path?.[0] === cat.id && !cur.inlinePreview) cur.onPath?.([], false);
            else cur.onPath?.([cat.id], false);
          });
          rail.append(btn);
        }
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        catSlot.replaceChildren(head, railWrap);
      }

      const activeCatId = !saved && path[0] ? path[0] : '';
      const railEl = catSlot.querySelector('.tag-rail');
      if (railEl) railEl.classList.toggle('has-active', Boolean(activeCatId));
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
        title.append(node('span', 'tag-sec-num', counts.format(activeCat.subcategories.length)));
        head.append(title);

        const railWrap = node('div', 'tag-rail-wrap');
        const rail = node('div', 'tag-rail is-sub-rail');
        for (const [idx, sub] of activeCat.subcategories.entries()) {
          const btn = node('button', 'tag-cat-card');
          btn.type = 'button';
          btn.dataset.subId = sub.id;
          if (idx < 14) btn.style.setProperty('--stagger', String(idx));
          const ph = node('span', 'tag-card-ph');
          ph.append(icon('tags', 16));
          btn.append(ph);
          const img = thumbImage(sub.coverId, sub.thumbnailVersion);
          if (img) {
            img.classList.add('tag-card-img');
            btn.append(img);
          }
          btn.append(node('div', 'tag-card-scrim'));
          const cap = node('span', 'tag-card-cap');
          cap.append(
            node('span', 'tag-card-name', sub.name),
            node('span', 'tag-card-num', `${counts.format(sub.count ?? 0)} 张`)
          );
          btn.append(cap);
          btn.addEventListener('click', () => {
            const cur = ws.options;
            const prevSubs = (cur.path || []).slice(1);
            const has = prevSubs.includes(sub.id);
            const nextSubs = (cur.inlinePreview && has)
              ? prevSubs
              : (has ? prevSubs.filter(s => s !== sub.id) : [...prevSubs, sub.id]);
            cur.onPath?.([activeCat.id, ...nextSubs], false);
          });
          rail.append(btn);
        }
        railWrap.append(rail);
        attachMomentumRail(railWrap, rail);
        sec.append(head, railWrap);
        subInner.replaceChildren(sec);
      }

      const activeSubs = new Set(path.slice(1));
      const subRail = subInner.querySelector('.tag-rail.is-sub-rail');
      if (subRail) subRail.classList.toggle('has-active', activeSubs.size > 0);
      for (const btn of subInner.querySelectorAll('.tag-cat-card[data-sub-id]')) {
        const on = activeSubs.has(btn.dataset.subId);
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      }
    }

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
            const savedBtn = node('button', 'tag-ws-crumb-btn', '已收藏');
            savedBtn.type = 'button';
            savedBtn.addEventListener('click', () => {
              if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
              ws.options.onPath([], true);
            });
            items.push(savedBtn);
          } else {
            items.push(node('span', 'tag-ws-crumb-cur', '已收藏'));
          }
        } else if (path.length) {
          const cat = tree.find(c => c.id === path[0]);
          const subIds = path.slice(1);
          const subNames = subIds.map(sid => cat?.subcategories?.find(s => s.id === sid)?.name || sid);
          items.push(node('span', 'tag-ws-crumb-sep', '›'));
          if (subNames.length || query || inlinePreview) {
            const catBtn = node('button', 'tag-ws-crumb-btn', cat?.name || path[0]);
            catBtn.type = 'button';
            catBtn.addEventListener('click', () => {
              if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
              ws.options.onPath([path[0]], false);
            });
            items.push(catBtn);
            if (subNames.length) {
              items.push(node('span', 'tag-ws-crumb-sep', '›'));
              if (query || inlinePreview) {
                const subBtn = node('button', 'tag-ws-crumb-btn', subNames.join('、'));
                subBtn.type = 'button';
                subBtn.addEventListener('click', () => {
                  if (ws.options.query && ws.options.onSearchChange) ws.options.onSearchChange('', true);
                  ws.options.onPath(path, false);
                });
                items.push(subBtn);
              } else {
                items.push(node('span', 'tag-ws-crumb-cur', subNames.join('、')));
              }
            }
          } else {
            items.push(node('span', 'tag-ws-crumb-cur', cat?.name || path[0]));
          }
        }
        if (inlinePreview) {
          const inc = inlinePreview.include || [];
          const exc = inlinePreview.exclude || [];
          const label = tagHeading(inc, exc) || '筛选照片';
          items.push(node('span', 'tag-ws-crumb-sep', '›'));
          items.push(node('span', 'tag-ws-crumb-cur', label));
        } else if (query) {
          items.push(node('span', 'tag-ws-crumb-sep', '›'));
          items.push(node('span', 'tag-ws-crumb-cur', '搜索结果'));
        }
      }

      if (inlinePreview) {
        const badgeText = inlinePreview.loading && !inlinePreview.count
          ? '统计中…'
          : inlinePreview.done
            ? `${counts.format(inlinePreview.count)} 张`
            : `已载入 ${counts.format(inlinePreview.count)} 张`;
        items.push(node('span', 'tag-ws-total', badgeText));
      } else if (!loading) {
        items.push(node('span', 'tag-ws-total', `${counts.format(total)} 个`));
      }
      crumbEl.replaceChildren(...items);
    }

    const inlineFilterTitle = node('button', 'tag-inline-title-filter');
    inlineFilterTitle.type = 'button';
    inlineFilterTitle.setAttribute('aria-haspopup', 'dialog');
    inlineFilterTitle.setAttribute('aria-expanded', 'false');
    inlineFilterTitle.addEventListener('click', () => ws.options.inlinePreview?.onFilterAnchor?.(inlineFilterTitle));

    function renderInlinePreviewHead(inlinePreview) {
      const inc = inlinePreview.include || [];
      const exc = inlinePreview.exclude || [];
      const head = node('div', 'tag-inline-head');
      const left = node('div', 'tag-inline-left');

      const backBtn = node('button', 'tag-inline-back');
      backBtn.type = 'button';
      backBtn.innerHTML = (window.albumIcon('back', 13) || '‹') + '<span>返回标签</span>';
      backBtn.addEventListener('click', () => ws.options.inlinePreview?.onBack?.());
      left.append(backBtn);

      const countText = inlinePreview.loading && !inlinePreview.count
        ? '载入中…'
        : inlinePreview.done
          ? `${counts.format(inlinePreview.count)} 张`
          : `已载入 ${counts.format(inlinePreview.count)} 张`;

      const title = node('h3', 'tag-inline-title');
      inlineFilterTitle.textContent = tagHeading(inc, exc);
      inlineFilterTitle.title = '打开标签浏览 · ' + tagHeading(inc, exc, true);
      title.append(inlineFilterTitle);
      left.append(title, node('span', 'tag-sec-num', countText));

      const tools = node('div', 'tag-inline-tools');
      const sortLabel = { fit: '匹配度', latest: '最新导入', random: '随机排序' }[inlinePreview.sort] || '随机排序';
      const sortBtn = node('button', 'tag-inline-btn');
      sortBtn.type = 'button';
      sortBtn.setAttribute('aria-haspopup', 'menu');
      sortBtn.innerHTML = `<span>${sortLabel}</span>` + (window.albumIcon('chevron', 12) || '▾');
      sortBtn.addEventListener('click', () => ws.options.inlinePreview?.onSortAnchor?.(sortBtn));
      tools.append(sortBtn);

      if (inc.length === 1 && !exc.length && ws.options.onBookmark) {
        const tag = inc[0];
        const starBtn = node('button', 'tag-inline-btn' + (tag.bookmarked ? ' is-starred' : ''));
        starBtn.type = 'button';
        starBtn.setAttribute('aria-pressed', String(Boolean(tag.bookmarked)));
        starBtn.innerHTML = (window.albumIcon('star', 13) || '★') + `<span>${tag.bookmarked ? '已收藏标签' : '收藏标签'}</span>`;
        starBtn.addEventListener('click', () => ws.options.inlinePreview?.onBookmark?.(tag));
        tools.append(starBtn);
      }

      const playBtn = node('button', 'tag-inline-btn is-primary');
      playBtn.type = 'button';
      playBtn.disabled = !inlinePreview.count;
      playBtn.innerHTML = (window.albumIcon('play', 12) || '▶') + '<span>播放</span>';
      playBtn.addEventListener('click', () => ws.options.inlinePreview?.onPlay?.());
      tools.append(playBtn);

      head.append(left, tools);
      return head;
    }

    function pulseGrid() {
      if (isReduced()) return;
      gridSlot.classList.remove('is-switching');
      void gridSlot.offsetWidth;
      gridSlot.classList.add('is-switching');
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
          catalog,
          loading = false,
          path = [],
          query = '',
          saved = false,
          sort = 'count',
          inlinePreview = null,
          onLoadMore,
          onClearSearch,
        } = nextOptions;

        const entries = catalog?.items || [];
        const savedRows = catalog?.bookmarks || [];
        const tree = catalog?.tree || [];
        const total = catalog?.total ?? entries.length;

        syncCrumb(tree, path, saved, query, total, loading, inlinePreview);

        if (document.activeElement !== searchInput && searchInput.value !== query) {
          searchInput.value = query;
        }
        clearX.hidden = !query;
        sortSeg.hidden = Boolean(inlinePreview);
        for (const [val, btn] of Object.entries(sortButtons)) {
          btn.setAttribute('aria-pressed', String(sort === val));
        }

        syncSavedSlot(savedRows, inlinePreview);
        syncCategoryRail(tree, path, saved);
        syncSubBar(tree, path, saved);

        if (inlinePreview) {
          lastGridKey = '';
          gridSlot.classList.remove('is-loading');
          const restoreTitleFocus = document.activeElement === inlineFilterTitle;
          gridSlot.replaceChildren(renderInlinePreviewHead(inlinePreview));
          if (restoreTitleFocus) inlineFilterTitle.focus({ preventScroll: true });
          multiPill.classList.remove('is-on');
          wrap.classList.remove('has-multi-pill');
          return;
        }

        gridSlot.classList.toggle('is-loading', Boolean(loading));
        if (loading && gridSlot.childElementCount > 0) {
          syncDraftIndicators();
          return;
        }

        const navKey = JSON.stringify([path, saved, sort, query]);
        const gridKey = JSON.stringify([
          navKey,
          catalog?.revision,
          entries.length,
          Boolean(catalog?.hasMore),
          entries.slice(0, 24).map(e => `${e.id}:${Boolean(e.bookmarked)}:${e.count}:${e.coverId}`).join(','),
        ]);

        if (gridKey !== lastGridKey) {
          const isSwitch = lastNavKey !== '' && lastNavKey !== navKey;
          lastNavKey = navKey;
          lastGridKey = gridKey;

          const gridNodes = [];
          if (entries.length) {
            const cat = path[0] ? tree.find(c => c.id === path[0]) : null;
            const subNames = path.slice(1).map(sid => cat?.subcategories?.find(s => s.id === sid)?.name || sid);
            const secTitle = query ? '搜索结果' : saved ? '已收藏标签' : subNames.length ? subNames.join(' · ') : cat ? cat.name : '全部标签';
            const gridHead = node('div', 'tag-sec-head');
            const h3 = node('h3', 'tag-sec-title', secTitle);
            h3.append(node('span', 'tag-sec-num', counts.format(total)));
            gridHead.append(h3);
            gridNodes.push(gridHead);

            const gridEl = node('div', 'tag-card-grid');
            for (const [idx, row] of entries.entries()) {
              const card = createVisualTagCard(row);
              if (idx < 20) card.style.setProperty('--stagger', String(idx));
              gridEl.append(card);
            }
            gridNodes.push(gridEl);

            if (catalog?.hasMore && onLoadMore) {
              const moreWrap = node('div', 'album-section-more');
              const rem = Math.max(0, total - entries.length);
              const moreBtn = button(`加载更多标签 (剩余 ${counts.format(rem)})`, () => onLoadMore(), 'album-section-action');
              moreWrap.append(moreBtn);
              gridNodes.push(moreWrap);
              if (typeof IntersectionObserver === 'function') {
                const io = new IntersectionObserver(ents => {
                  if (ents.some(e => e.isIntersecting) && moreWrap.isConnected) {
                    io.disconnect();
                    onLoadMore();
                  }
                }, { rootMargin: '360px 0px' });
                io.observe(moreWrap);
              }
            }
          } else if (query) {
            gridNodes.push(empty('没有匹配的标签', '试试标签名称、英文原名或更短的关键词。', 'search',
              onClearSearch && button('清除搜索', onClearSearch)));
          } else if (saved) {
            gridNodes.push(empty('还没有收藏的标签', '在任意标签卡片右键收藏，或看图时收藏常用标签。', 'star'));
          } else {
            gridNodes.push(empty('这里还没有标签', '导入并完成自动打标后，标签会按分类汇总在此。', 'tags'));
          }

          gridSlot.replaceChildren(...gridNodes);
          if (isSwitch) pulseGrid();
        }

        syncDraftIndicators();
      },
    };
    return ws;
  }

  function renderHost(options) {
    const {element, page, catalog, query} = options;
    if(page==='folders') {
      const wrap = node('div','album-sections');
      const toCard = row => ({
        key:row.id, name:row.name, count:row.count,
        cover:row.coverId ? {src:(HostLibrary.preview||HostLibrary.thumbnail)(row.coverId,row.thumbnailVersion)} : null
      });
      const entries=catalog.items || [];
      const folders=entries.filter(row=>normalize(row.name).includes(normalize(query)));
      const cards=folders.map(row=>{
        const card=toCard(row);card.name=row.label;
        card.path=row.name.includes('/')?row.name.slice(0,row.name.lastIndexOf('/')):'';
        return card;
      });
      if(cards.length)wrap.append(grid(cards,{open:id=>options.onFolder(folders.find(f=>f.id===id)),wide:true,coverIcon:'folder'},'album-section-folders'));
      else wrap.append(query?empty('没有匹配的文件夹','试试文件夹名称或上级路径。','folder',button('清除搜索',options.onClearSearch)):
        empty('还没有导入文件夹','在导入设置中选择存放照片的文件夹。','folder',button('打开导入设置',options.onImport)));
      element.replaceChildren(wrap);
    } else {
      renderHostTags(options);
    }
  }

  function closeDialog(dialog) {
    if (!dialog.open || dialog.classList.contains('dialog-closing')) return;
    dialog.inert = true;
    const reduced = document.documentElement.dataset.reduce === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) { dialog.close(); return; }
    dialog.classList.add('dialog-closing');
    setTimeout(() => { if (dialog.open) dialog.close(); }, 155);
  }

  async function choose({title, load, selected=[], multiple=false, allLabel}) {
    const dialog=node('dialog','album-filter-dialog'), form=node('div','album-filter-panel');
    const head=node('div','album-filter-head'), label=heading(title);
    dialog.setAttribute('aria-label',title);
    head.append(label,button('关闭',()=>closeDialog(dialog),'album-dialog-btn'));
    const input=node('input','album-filter-input');input.type='search';input.placeholder='搜索';input.setAttribute('aria-label',title+'搜索');
    const list=node('div','album-filter-list'), footer=node('div','album-filter-footer');
    const picked=new Map(selected.map(item=>[item.id,item]));
    let value, generation=0;
    function updateButton(btn,id){btn.setAttribute('aria-pressed',String(picked.has(id)));}
    async function search(){
      const token=++generation;
      try{
        const entries=await load(input.value.trim());
        if(token!==generation || !dialog.open)return;
        list.replaceChildren();
        const options=allLabel&&!input.value?[{id:'',name:allLabel},...entries]:entries;
        const draw=(start)=>{
          for(const item of options.slice(start,start+100)){
            const btn=button(item.name,()=>{
              if(multiple){if(picked.has(item.id))picked.delete(item.id);else picked.set(item.id,item);updateButton(btn,item.id);}
              else {value=item;closeDialog(dialog);}
            },'album-filter-option');
            updateButton(btn,item.id);list.append(btn);
          }
          if(start+100<options.length){const more=button('显示更多',()=>{more.remove();draw(start+100);},'album-section-link');list.append(more);}
        };
        draw(0);
        if(!options.length)list.append(node('p','','没有匹配项'));
      }catch(error){if(token===generation)list.replaceChildren(node('p','',error.message));}
    }
    if(multiple)footer.append(button('清除',()=>{picked.clear();for(const b of list.querySelectorAll('[aria-pressed]'))b.setAttribute('aria-pressed','false');},'album-dialog-btn'),
      button('应用',()=>{value=[...picked.values()];closeDialog(dialog);},'album-dialog-btn album-dialog-primary'));
    form.append(head,input,list);if(multiple)form.append(footer);
    dialog.append(form);document.body.append(dialog);
    let backdropDown=false;
    dialog.addEventListener('pointerdown',e=>{backdropDown=e.target===dialog;});
    dialog.addEventListener('click',e=>{if(backdropDown&&e.target===dialog)closeDialog(dialog);backdropDown=false;});
    dialog.addEventListener('cancel',e=>{e.preventDefault();closeDialog(dialog);});
    const closed=new Promise(resolve=>dialog.addEventListener('close',()=>{++generation;dialog.remove();resolve(value);},{once:true}));
    let timer;
    input.oninput=()=>{++generation;clearTimeout(timer);timer=setTimeout(search,130);};
    dialog.showModal();input.focus();search();
    return closed;
  }

  let activeDrawer = null;

  function tagHeading(include, exclude, full = false) {
    const names = [...include.map(t => t.name), ...exclude.map(t => '排除 ' + t.name)];
    return full || names.length <= 3 ? names.join('、') : names.slice(0, 3).join('、') + '...';
  }

  function openQuickFilter({ anchor, align = 'end', include = [], exclude = [], countText = '', loadTags, onChange, onClose }) {
    activeDrawer?.close?.(true);

    const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
    const snap = v => Math.round(v * devicePixelRatio) / devicePixelRatio;
    const isReduced = () => document.documentElement.dataset.reduce === 'true'
      || matchMedia('(prefers-reduced-motion: reduce)').matches;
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
    inputClear.innerHTML = window.albumIcon('x', 11) || '×';
    inputClear.hidden = true;
    inputWrap.append(icon('search', 14), input, inputClear);

    const liveBadge = node('span', 'tag-qf-stat', countText || '');
    liveBadge.hidden = !countText;

    const clearBtn = node('button', 'tag-qf-clear', '清空');
    clearBtn.type = 'button';
    clearBtn.hidden = true;

    const closeBtn = node('button', 'tag-qf-close');
    closeBtn.type = 'button';
    closeBtn.title = '关闭（Esc）';
    closeBtn.setAttribute('aria-label', '关闭标签筛选');
    closeBtn.innerHTML = window.albumIcon('x', 14) || '×';
    head.append(inputWrap, liveBadge, clearBtn, closeBtn);

    const pickedStrip = node('div', 'tag-qf-picked');
    pickedStrip.hidden = true;

    const body = node('div', 'tag-qf-body');
    const catsCol = node('div', 'tag-qf-cats');
    catsCol.setAttribute('role', 'navigation');
    catsCol.setAttribute('aria-label', '标签分类');
    const gridScroll = node('div', 'tag-qf-grid-scroll');
    body.append(catsCol, gridScroll);

    pop.append(head, pickedStrip, body);
    document.body.append(pop);

    let incMap = new Map(include.map(t => [t.id, t]));
    let excMap = new Map(exclude.map(t => [t.id, t]));
    let activePath = [];
    let savedOnly = false;
    let cachedTree = [];
    let cachedTotalTags = 0;
    let cachedBookmarkCount = 0;
    let lastTreeKey = '';
    let loadedItems = [];
    let totalMatched = 0;
    let hasMore = false;
    let loadingMore = false;
    let generation = 0;
    let focusIndex = -1;
    let closed = false;
    let searchTimer = 0;
    let posRaf = 0;
    let openAnim = null;
    let needsSwitchPulse = false;
    const events = new AbortController();

    function positionPopover() {
      if (closed || !pop.isConnected) return;
      const anchorEl = getAnchor();
      const winBarH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--win-bar-h')) || 0;
      const dockEl = document.getElementById('dock');
      const dockTop = dockEl ? dockEl.getBoundingClientRect().top : innerHeight - 96;
      const minTop = winBarH + 8;
      const maxBottom = Math.min(innerHeight - 14, dockTop - 14);
      const popW = Math.min(620, innerWidth - 28);

      let left = innerWidth - popW - 14;
      let top = minTop;
      let originX = popW - 36;
      let popH = Math.min(432, maxBottom - minTop);
      let originY = 'top';
      if (anchorEl) {
        const rect = (anchorEl.hidden && align === 'start' ? document.getElementById('heading') : anchorEl).getBoundingClientRect();
        left = clamp(align === 'start' ? rect.left : rect.right - popW, 14, innerWidth - popW - 14);
        const belowStart = clamp(rect.bottom + 6, minTop, maxBottom);
        const aboveEnd = clamp(rect.top - 6, minTop, maxBottom);
        const below = maxBottom - belowStart;
        const above = aboveEnd - minTop;
        if (below < 260 && above > below) {
          popH = Math.min(popH, above);
          top = aboveEnd - popH;
          originY = 'bottom';
        } else {
          popH = Math.min(popH, below);
          top = belowStart;
        }
        originX = clamp(rect.left + rect.width / 2 - left, 24, popW - 24);
      }
      pop.style.left = snap(left) + 'px';
      pop.style.top = snap(top) + 'px';
      pop.style.width = snap(popW) + 'px';
      pop.style.height = snap(popH) + 'px';
      pop.style.transformOrigin = `${snap(originX)}px ${originY}`;
    }

    function schedulePosition() {
      if (posRaf || closed) return;
      posRaf = requestAnimationFrame(() => {
        posRaf = 0;
        positionPopover();
      });
    }

    function notifyChange() {
      syncChips();
      syncCardsState();
      onChange?.({ include: [...incMap.values()], exclude: [...excMap.values()] });
    }

    function toggleTag(tag) {
      if (incMap.has(tag.id)) {
        incMap.delete(tag.id);
      } else {
        incMap.set(tag.id, tag);
        excMap.delete(tag.id);
      }
      notifyChange();
    }

    function removeChip(tag, isExclude, chipBtn) {
      const apply = () => {
        if (closed) return;
        if (isExclude) excMap.delete(tag.id);
        else incMap.delete(tag.id);
        notifyChange();
      };
      if (isReduced() || !chipBtn?.isConnected) {
        apply();
        return;
      }
      chipBtn.classList.add('is-leaving');
      setTimeout(apply, 110);
    }

    function syncChips() {
      const incArr = [...incMap.values()];
      const excArr = [...excMap.values()];
      const hasAny = incArr.length > 0 || excArr.length > 0;
      clearBtn.hidden = !hasAny;
      pickedStrip.hidden = !hasAny;
      if (!hasAny) {
        pickedStrip.replaceChildren();
        return;
      }
      const existing = new Map();
      for (const el of [...pickedStrip.children]) {
        if (el.dataset.chipKey) existing.set(el.dataset.chipKey, el);
      }
      const nextNodes = [];
      const addChip = (tag, isExclude) => {
        const key = (isExclude ? 'exc:' : 'inc:') + tag.id;
        let btn = existing.get(key);
        if (!btn) {
          btn = node('button', isExclude ? 'tag-qf-chip is-exclude' : 'tag-qf-chip');
          btn.type = 'button';
          btn.dataset.chipKey = key;
          btn.title = isExclude ? `取消排除「${tag.name}」` : `移除标签「${tag.name}」`;
          const text = node('span', '', (isExclude ? '排除 ' : '') + tag.name);
          const xEl = node('span', 'tag-qf-chip-x');
          xEl.innerHTML = window.albumIcon('x', 11) || '×';
          btn.append(text, xEl);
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
        const cat = btn.dataset.cat;
        const sub = btn.dataset.sub || '';
        let on = false;
        if (cat === '__all') on = !savedOnly && !activePath.length && !q;
        else if (cat === '__saved') on = savedOnly && !q;
        else if (sub) on = !savedOnly && !q && activePath[0] === cat && activePath[1] === sub;
        else on = !savedOnly && !q && activePath[0] === cat && !activePath[1];
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      }
      for (const subWrap of catsCol.querySelectorAll('.tag-qf-sub-wrap[data-parent-cat]')) {
        const open = !savedOnly && !q && activePath[0] === subWrap.dataset.parentCat;
        subWrap.classList.toggle('is-open', open);
        subWrap.inert = !open;
      }
    }

    function ensureCatTree() {
      const treeKey = JSON.stringify([
        cachedTotalTags,
        cachedBookmarkCount,
        cachedTree.map(c => [c.id, c.name, c.tagCount ?? c.count ?? 0, c.subcategories?.map(s => [s.id, s.name])]),
      ]);
      if (treeKey === lastTreeKey && catsCol.childElementCount) {
        syncCatTreeState();
        return;
      }
      lastTreeKey = treeKey;

      const mkBtn = (label, countNum, className, attrs, onClick) => {
        const b = node('button', className);
        b.type = 'button';
        for (const [k, v] of Object.entries(attrs)) b.dataset[k] = v;
        b.append(node('span', 'tag-qf-cat-name', label));
        if (countNum !== null && countNum !== undefined) {
          b.append(node('span', 'tag-qf-cat-num', counts.format(countNum)));
        }
        b.addEventListener('click', onClick);
        return b;
      };

      const nodes = [
        mkBtn('全部标签', cachedTotalTags || null, 'tag-qf-cat-btn', { cat: '__all' }, () => {
          if (!savedOnly && !activePath.length && !input.value) return;
          activePath = []; savedOnly = false; needsSwitchPulse = true;
          if (input.value) { input.value = ''; inputClear.hidden = true; }
          gridScroll.scrollTop = 0;
          fetchTags(false);
        }),
        mkBtn('已收藏', cachedBookmarkCount, 'tag-qf-cat-btn', { cat: '__saved' }, () => {
          if (savedOnly && !input.value) return;
          activePath = []; savedOnly = true; needsSwitchPulse = true;
          if (input.value) { input.value = ''; inputClear.hidden = true; }
          gridScroll.scrollTop = 0;
          fetchTags(false);
        }),
      ];

      if (cachedTree.length) nodes.push(node('div', 'tag-qf-cat-sep'));

      for (const cat of cachedTree) {
        const branch = node('div', 'tag-qf-cat-branch');
        branch.append(mkBtn(cat.name, cat.tagCount ?? cat.count ?? 0, 'tag-qf-cat-btn', { cat: cat.id }, () => {
          activePath = [cat.id]; savedOnly = false; needsSwitchPulse = true;
          if (input.value) { input.value = ''; inputClear.hidden = true; }
          gridScroll.scrollTop = 0;
          fetchTags(false);
        }));

        if (cat.subcategories?.length > 1) {
          const subWrap = node('div', 'tag-qf-sub-wrap');
          subWrap.dataset.parentCat = cat.id;
          const subList = node('div', 'tag-qf-sub-list');
          for (const sub of cat.subcategories) {
            subList.append(mkBtn(sub.name, null, 'tag-qf-cat-btn is-sub', { cat: cat.id, sub: sub.id }, () => {
              activePath = activePath[0] === cat.id && activePath[1] === sub.id ? [cat.id] : [cat.id, sub.id];
              savedOnly = false; needsSwitchPulse = true;
              if (input.value) { input.value = ''; inputClear.hidden = true; }
              gridScroll.scrollTop = 0;
              fetchTags(false);
            }));
          }
          subWrap.append(subList);
          branch.append(subWrap);
        }
        nodes.push(branch);
      }

      catsCol.replaceChildren(...nodes);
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
      const grid = gridScroll.querySelector('.tag-qf-grid');
      if (!grid) return 3;
      const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
      return cols || (innerWidth <= 540 ? 2 : 3);
    }

    function renderGrid(pulse = false) {
      focusIndex = -1;
      const q = input.value.trim();
      if (!loadedItems.length) {
        gridScroll.replaceChildren(node('p', 'tag-picker-empty', q ? '没有匹配的标签' : '当前分类暂无标签'));
        return;
      }
      const grid = node('div', pulse && !isReduced() ? 'tag-qf-grid is-switching' : 'tag-qf-grid');
      for (const [idx, item] of loadedItems.entries()) {
        const inc = incMap.has(item.id);
        const card = node('button', inc ? 'tag-qf-card is-sel' : 'tag-qf-card');
        card.type = 'button';
        card.dataset.tagId = item.id;
        card.setAttribute('aria-pressed', String(inc));
        card.title = item.name;
        if (pulse && idx < 15) card.style.setProperty('--stagger', String(idx));

        const ph = node('span', 'tag-qf-ph');
        ph.append(icon('tags', 16));
        card.append(ph);

        const img = thumbImage(item.coverId, item.thumbnailVersion);
        if (img) {
          img.classList.add('tag-qf-img');
          card.append(img);
        }

        card.append(node('div', 'tag-qf-scrim'));

        const dot = node('span', 'tag-qf-dot');
        dot.innerHTML = window.albumIcon('check', 11) || '✓';
        card.append(dot);

        const cap = node('div', 'tag-qf-cap');
        cap.append(
          node('span', 'tag-qf-name', item.name),
          node('span', 'tag-qf-num', counts.format(item.count ?? 0))
        );
        card.append(cap);

        card.addEventListener('click', () => toggleTag(item));
        grid.append(card);
      }

      const children = [grid];
      if (hasMore && !loadingMore) {
        const moreWrap = node('div', 'album-section-more tag-qf-more');
        const rem = Math.max(0, totalMatched - loadedItems.length);
        moreWrap.append(button(`显示更多 (${counts.format(rem)})`, () => fetchTags(true), 'album-section-link'));
        children.push(moreWrap);
        if (typeof IntersectionObserver === 'function') {
          const io = new IntersectionObserver(ents => {
            if (ents.some(e => e.isIntersecting) && moreWrap.isConnected) {
              io.disconnect();
              fetchTags(true);
            }
          }, { root: gridScroll, rootMargin: '180px 0px' });
          io.observe(moreWrap);
        }
      }
      gridScroll.replaceChildren(...children);
    }

    async function fetchTags(append = false) {
      const token = ++generation;
      if (append) loadingMore = true;
      else gridScroll.replaceChildren(node('p', 'tag-picker-empty', '正在读取标签…'));
      const q = input.value.trim();
      syncCatTreeState();
      try {
        const res = await loadTags({
          q,
          category: !q && !savedOnly ? (activePath[0] || '') : '',
          subcategory: !q && !savedOnly ? (activePath[1] || '') : '',
          bookmarked: savedOnly && !q,
          sort: 'count',
          limit: 120,
          offset: append ? loadedItems.length : 0,
        });
        if (token !== generation || closed) return;
        if (res.tree?.length) cachedTree = res.tree;
        if (typeof res.totalTags === 'number') cachedTotalTags = res.totalTags;
        if (Array.isArray(res.bookmarks)) cachedBookmarkCount = res.bookmarks.length;
        if (append) {
          const seen = new Set(loadedItems.map(t => t.id));
          loadedItems.push(...(res.items || []).filter(t => !seen.has(t.id)));
        } else {
          loadedItems = res.items || [];
        }
        totalMatched = res.total ?? loadedItems.length;
        hasMore = Boolean(res.hasMore);
        loadingMore = false;
        ensureCatTree();
        const shouldPulse = !append && (needsSwitchPulse || !loadedItems.length || !lastTreeKey);
        needsSwitchPulse = false;
        renderGrid(shouldPulse);
      } catch (err) {
        loadingMore = false;
        if (token === generation && !closed) {
          gridScroll.replaceChildren(node('p', 'tag-picker-empty', err.message || '加载失败'));
        }
      }
    }

    clearBtn.onclick = () => {
      if (!incMap.size && !excMap.size) return;
      incMap.clear();
      excMap.clear();
      notifyChange();
    };
    closeBtn.onclick = () => close(false, true);
    inputClear.onclick = () => {
      input.value = '';
      inputClear.hidden = true;
      input.focus({ preventScroll: true });
      needsSwitchPulse = true;
      fetchTags(false);
    };
    input.oninput = () => {
      inputClear.hidden = !input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        gridScroll.scrollTop = 0;
        fetchTags(false);
      }, 110);
    };

    pop.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement === input && input.value) {
          input.value = '';
          inputClear.hidden = true;
          needsSwitchPulse = true;
          fetchTags(false);
        } else {
          close(false, true);
        }
        return;
      }
      const cols = gridColumnsCount();
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
      if (step) {
        const cards = [...gridScroll.querySelectorAll('.tag-qf-card')];
        if (!cards.length) return;
        e.preventDefault();
        const startIdx = focusIndex < 0 ? (step > 0 ? 0 : cards.length - 1) : focusIndex + step;
        updateKeyboardHighlight(startIdx);
        return;
      }
      if (e.key === 'Enter' && document.activeElement === input && !e.isComposing) {
        const cards = [...gridScroll.querySelectorAll('.tag-qf-card')];
        const targetIdx = focusIndex >= 0 ? focusIndex : (input.value.trim() && cards.length ? 0 : -1);
        if (targetIdx >= 0 && loadedItems[targetIdx]) {
          e.preventDefault();
          toggleTag(loadedItems[targetIdx]);
        }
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

    function close(immediate = false, restoreFocus = false) {
      if (closed) return;
      closed = true;
      if (activeDrawer === handle) activeDrawer = null;
      ++generation;
      clearTimeout(searchTimer);
      cancelAnimationFrame(posRaf);
      events.abort();
      onClose?.();
      const anchorEl = getAnchor();
      if (restoreFocus) (anchorEl?.offsetWidth ? anchorEl : document.getElementById('more'))?.focus({ preventScroll: true });
      if (immediate || isReduced() || !pop.animate) {
        openAnim?.cancel();
        pop.remove();
        return;
      }
      const cs = getComputedStyle(pop);
      const rawAlpha = parseFloat(cs.getPropertyValue('--ap-a'));
      const fromAlpha = Number.isFinite(rawAlpha) ? rawAlpha : 1;
      const fromTransform = cs.transform === 'none' ? 'none' : cs.transform;
      openAnim?.cancel();
      pop.inert = true;
      pop.style.pointerEvents = 'none';
      pop.animate(
        [
          { '--ap-a': fromAlpha, transform: fromTransform },
          { '--ap-a': 0, transform: 'translateY(-6px) scale(.94)' },
        ],
        { duration: 135, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' }
      ).finished.then(() => pop.remove(), () => pop.remove());
    }

    const handle = {
      sync(next = {}) {
        if (closed) return;
        if (next.include) incMap = new Map(next.include.map(t => [t.id, t]));
        if (next.exclude) excMap = new Map(next.exclude.map(t => [t.id, t]));
        if (next.countText !== undefined) {
          liveBadge.textContent = next.countText;
          liveBadge.hidden = !next.countText;
        }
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
    if (!isReduced() && pop.animate) {
      openAnim = pop.animate(
        [
          { '--ap-a': 0, transform: 'translateY(-7px) scale(.94)' },
          { '--ap-a': 1, transform: 'none' },
        ],
        { duration: 210, easing: 'cubic-bezier(.2, .92, .24, 1)' }
      );
    }
    requestAnimationFrame(() => {
      if (!closed) input.focus({ preventScroll: true });
    });
    fetchTags(false);
    return handle;
  }

  window.AlbumSections = { render, renderHost, updateHostDraft, choose, openQuickFilter, tagHeading };
})();
