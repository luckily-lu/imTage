(() => {
  "use strict";
  const { el, clamp, fmtNum, isSrcLoaded, rememberSrc } = window.AlbumUI;
  const $ = id => document.getElementById(id);
  const app = $("app"), wall = $("wall"), scroller = $("scroller");
  const reduce = () => window.albumReducedMotion();
  document.querySelectorAll("[data-icon]").forEach(n => n.replaceChildren(albumIconNode(n.dataset.icon)));

  const pages = {photos:"照片",tags:"标签",folders:"文件夹",favorites:"已收藏",trash:"回收站"};
  const pageOrder = {photos:0,tags:1,folders:2,favorites:3,trash:4};
  const navIcons = {photos:"photo",tags:"tags",folders:"folder",favorites:"heart",trash:"trash"};
  const navEl = $("navigation");
  const dockLens = el("span", "dock-hover-lens"); dockLens.setAttribute("aria-hidden", "true");
  const dockDrop = el("span", "dock-travel-drop"); dockDrop.setAttribute("aria-hidden", "true");
  navEl.append(dockLens, dockDrop);
  for (const [key, symbol] of Object.entries(navIcons)) {
    const btn = el("button"); btn.dataset.page = key;
    btn.append(albumIconNode(symbol), el("span", "dock-label", pages[key]));
    navEl.append(btn);
  }

  // Kick off the initial library request IMMEDIATELY so host I/O overlaps header/search mounting.
  const settings = {seconds:5,density:"standard",reduceMotion:reduce(),...window.DesktopSettings?.preferences()};
  const state = {
    page:"photos",folder:"",tag:"",query:"",sort:"latest",
    density:["large","standard","small"].includes(settings.density)?settings.density:"standard",
    focused:"",selectMode:false,selected:new Set(),
    scopeFolder:"",include:[],exclude:[],categoryPath:[],savedTags:false,tagSort:"count",
    tagDraft:{include:[],exclude:[]},randomSeed:HostLibrary.key(),
  };
  document.documentElement.dataset.reduce = String(settings.reduceMotion);

  const live = HostLibrary.create(() => render(), visibleWallRows, () => updateCountReadout());
  live.ensure(state, true);

  // Strict input modality tracking: only active keyboard navigation shows focus rings.
  let lastInputKeyboard = false, kbdMoveOrigin = null;
  const setFocusModality = isKbd => {
    lastInputKeyboard = Boolean(isKbd);
    document.documentElement.dataset.focusModality = lastInputKeyboard ? "keyboard" : "pointer";
    if (!lastInputKeyboard) kbdMoveOrigin = null;
  };
  setFocusModality(false);
  document.addEventListener("pointerdown", () => setFocusModality(false), true);
  document.addEventListener("mousedown", () => setFocusModality(false), true);
  document.addEventListener("touchstart", () => setFocusModality(false), {capture:true,passive:true});
  document.addEventListener("pointermove", e => {
    if (!lastInputKeyboard || e.pointerType !== "mouse") return;
    if (!kbdMoveOrigin) { kbdMoveOrigin = {x:e.clientX,y:e.clientY}; return; }
    if (Math.hypot(e.clientX - kbdMoveOrigin.x, e.clientY - kbdMoveOrigin.y) > 6) setFocusModality(false);
  }, {capture:true,passive:true});
  document.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Tab") { setFocusModality(true); return; }
    if (!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"].includes(e.key)) return;
    if (e.target?.closest?.("input, textarea, select, [contenteditable]")) return;
    if ($("viewer")?.open && !e.target?.closest?.(".album-menu-list, .av-confirm-dialog, .av-panel-confirm")) return;
    setFocusModality(true);
  }, true);
  window.albumKeyboardModality = () => lastInputKeyboard;

  // Frameless window caption, edge resize & drag integration
  const winPost = msg => window.ipc?.postMessage(msg);
  const nonDragSelector = "button,input,a,summary,label,[role='button'],.av-heading,.av-top-right,.av-bottom,.av-panel,.av-dock";
  window.attachWinDrag = target => {
    if (!target) return;
    target.addEventListener("pointerdown", e => {
      if (e.button !== 0 || e.target.closest(nonDragSelector)) return;
      e.preventDefault();
      const sx = e.clientX, sy = e.clientY, ac = new AbortController();
      window.addEventListener("pointermove", mv => {
        if ((mv.buttons & 1) === 0) { ac.abort(); return; }
        if (Math.hypot(mv.clientX - sx, mv.clientY - sy) >= 2) { ac.abort(); winPost("win:drag"); }
      }, {signal:ac.signal,passive:true});
      window.addEventListener("pointerup", () => ac.abort(), {once:true,signal:ac.signal});
      window.addEventListener("pointercancel", () => ac.abort(), {once:true,signal:ac.signal});
    });
    target.addEventListener("dblclick", e => { if (!e.target.closest(nonDragSelector)) winPost("win:toggle-max"); });
    target.addEventListener("contextmenu", e => {
      if (e.target.closest(nonDragSelector)) return;
      e.preventDefault(); winPost("win:sysmenu");
    });
  };
  for (const [id, cmd] of [["win-resize-nw","win:resize-nw"],["win-resize-n","win:resize-n"],["win-resize-ne","win:resize-ne"]]) {
    $(id)?.addEventListener("pointerdown", e => { if (e.button === 0) winPost(cmd); });
  }
  window.attachWinDrag($("win-titlebar"));
  for (const [id, cmd] of [["win-min","win:minimize"],["win-max","win:toggle-max"],["win-close","win:close"]]) {
    $(id)?.addEventListener("click", e => { if (e.detail > 0) e.currentTarget.blur(); winPost(cmd); });
  }
  function syncWinMax() {
    const max = document.documentElement.dataset.maximized === "true";
    for (const btn of document.querySelectorAll("#win-max, #viewer .av-win-max")) {
      const label = max ? "还原" : "最大化";
      window.AlbumTooltip?.set(btn, label, "", {place:"bottom"});
      btn.setAttribute("aria-label", label);
      btn.replaceChildren(albumIconNode(max ? "winRestore" : "winMax"));
    }
  }
  new MutationObserver(syncWinMax).observe(document.documentElement, {attributes:true,attributeFilter:["data-maximized"]});
  syncWinMax();

  // Floating overlay scrollbar for main scroller (synced inside scroll rAF, never sync-layout per raw scroll event).
  const sbEl = $("wall-scrollbar"), sbThumb = sbEl?.querySelector(".wall-sb-thumb");
  let syncWallScrollbar = () => {}, pingSbActive = () => {};
  if (sbEl && sbThumb) {
    let sbIdle = 0, sbDrag = null;
    const metrics = () => {
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const trackH = sbEl.clientHeight;
      if (maxScroll <= 6 || trackH <= 0) return null;
      const thumbH = Math.max(36, Math.min(trackH, Math.round(trackH * (scroller.clientHeight / scroller.scrollHeight))));
      const travel = Math.max(0, trackH - thumbH);
      const thumbY = travel ? Math.round((scroller.scrollTop / maxScroll) * travel) : 0;
      return {maxScroll, trackH, thumbH, travel, thumbY};
    };
    syncWallScrollbar = () => {
      const m = metrics();
      if (!m) { sbEl.classList.remove("is-scrollable", "is-active"); return; }
      sbEl.classList.add("is-scrollable");
      sbThumb.style.height = m.thumbH + "px";
      sbThumb.style.transform = `translateY(${m.thumbY}px)`;
    };
    pingSbActive = () => {
      if (!sbEl.classList.contains("is-scrollable")) return;
      sbEl.classList.add("is-active");
      clearTimeout(sbIdle);
      sbIdle = setTimeout(() => sbEl.classList.remove("is-active"), 1400);
    };
    sbEl.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      stopWallScroll();
      const m = metrics(); if (!m) return;
      e.preventDefault();
      const rect = sbEl.getBoundingClientRect();
      let startScroll = scroller.scrollTop;
      if (e.target !== sbThumb && !sbThumb.contains(e.target) && m.travel > 0) {
        scroller.scrollTop = clamp((e.clientY - rect.top - m.thumbH / 2) / m.travel, 0, 1) * m.maxScroll;
        startScroll = scroller.scrollTop;
      }
      sbDrag = {id:e.pointerId, startY:e.clientY, startScroll};
      sbEl.classList.add("is-dragging", "is-active");
      clearTimeout(sbIdle);
      sbEl.setPointerCapture(e.pointerId);
    });
    sbEl.addEventListener("pointermove", e => {
      if (!sbDrag || e.pointerId !== sbDrag.id) return;
      const m = metrics(); if (!m || m.travel <= 0) return;
      scroller.scrollTop = clamp(sbDrag.startScroll + ((e.clientY - sbDrag.startY) / m.travel) * m.maxScroll, 0, m.maxScroll);
    });
    const endSbDrag = e => {
      if (!sbDrag || (e && e.pointerId !== sbDrag.id)) return;
      sbDrag = null; sbEl.classList.remove("is-dragging"); pingSbActive();
    };
    sbEl.addEventListener("pointerup", endSbDrag);
    sbEl.addEventListener("pointercancel", endSbDrag);
    sbEl.addEventListener("wheel", e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      let dy = e.deltaY;
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 32;
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= scroller.clientHeight * 0.85;
      if (!dy) return;
      e.preventDefault(); scroller.scrollTop += dy;
    }, {passive:false});
    window.addEventListener("resize", syncWallScrollbar);
    const sbObs = new ResizeObserver(syncWallScrollbar);
    sbObs.observe(scroller); sbObs.observe(wall);
    const sec = $("section-body"); if (sec) sbObs.observe(sec);
  }

  const path = [], tabStates = new Map(), tiles = new Map(), tilePool = [];
  let selectingFrom = "";
  const undoStack = [], purgedIds = new Set();
  let deferredRefresh = false, pendingLibraryRefresh = false;
  let layoutKey = "", layoutBoxes = [], layoutById = new Map(), layoutHeights = [], layoutWallHeight = 0, layoutCount = 0;
  let tallestTile = 0, cachedWallInset = 14;
  let scrollSyncRaf = 0, sessionColumns = null, quickFilter = null;
  let lastTagsCatalog = null, tagsCatalogFetchKey = "", tagsCatalogRequest;
  let renderedWallScopeId = "", pendingWallAnim = "", pendingWallWave = false, pendingSectionAnim = "";
  let wallLoadingTimer = 0, emptyDelayTimer = 0, emptyDelayToken = 0;
  let wallTransGen = 0, wallTransActive = false, wallTransStartedAt = 0, wallProgressTimer = 0, filterDebounceTimer = 0, pendingFilterCommit = null;
  let filterReturnScroll = null, pendingScrollPlan = null;
  let tagGridReturnScroll = 0, pendingInlineAlign = false;
  let wallScrollTarget = 0, wallScrollRaf = 0, wallScrollLastTs = 0;
  const wallProgressBar = el("div");
  wallProgressBar.id = "wall-progress-bar";
  wallProgressBar.setAttribute("aria-hidden", "true");
  app.append(wallProgressBar);

  function refreshWallInset() {
    const v = parseFloat(getComputedStyle(app).getPropertyValue("--wall-inset"));
    cachedWallInset = Number.isFinite(v) ? v : 14;
  }
  refreshWallInset();

  function showWallProgressDelayed() {
    if (wallProgressTimer || wallProgressBar.classList.contains("is-active")) return;
    wallProgressTimer = setTimeout(() => {
      wallProgressTimer = 0;
      if (wallTransActive || wall.classList.contains("is-updating")) wallProgressBar.classList.add("is-active");
    }, 120);
  }
  function hideWallProgress() {
    clearTimeout(wallProgressTimer); wallProgressTimer = 0;
    wallProgressBar.classList.remove("is-active");
  }
  function enterWallTransition() {
    wallTransGen++;
    if (!wallTransActive) { wallTransActive = true; wallTransStartedAt = performance.now(); }
    if (isGrid() && !wall.hidden && tiles.size > 0) wall.classList.add("is-transitioning");
    showWallProgressDelayed();
  }
  function cancelWallTransition() {
    wallTransGen++;
    clearTimeout(filterDebounceTimer); filterDebounceTimer = 0; pendingFilterCommit = null;
    wallTransActive = false; hideWallProgress(); wall.classList.remove("is-transitioning");
  }
  function flushPendingFilter() {
    if (!pendingFilterCommit) return;
    const run = pendingFilterCommit;
    clearTimeout(filterDebounceTimer); filterDebounceTimer = 0; pendingFilterCommit = null;
    run();
  }
  function waitForViewportDecode(capMs = 160) {
    if (reduce() || wall.hidden || !tiles.size) return Promise.resolve();
    const wallTop = wall.offsetTop, viewTop = Math.max(0, scroller.scrollTop - wallTop), viewBot = viewTop + scroller.clientHeight;
    const waiters = [];
    for (const [id, b] of tiles) {
      const box = layoutById.get(id);
      if (!box || box.y + box.h < viewTop - 40 || box.y > viewBot + 40) continue;
      const im = b.firstElementChild;
      if (!im || im.tagName !== "IMG") continue;
      if (im.complete && im.naturalWidth > 0) {
        if (typeof im.decode === "function") waiters.push(im.decode().catch(() => {}));
      } else {
        waiters.push(new Promise(resolve => {
          const done = () => (im.naturalWidth > 0 && typeof im.decode === "function") ? im.decode().then(resolve, resolve) : resolve();
          im.addEventListener("load", done, {once:true});
          im.addEventListener("error", resolve, {once:true});
        }));
      }
    }
    if (!waiters.length) return Promise.resolve();
    return Promise.race([Promise.all(waiters), new Promise(r => setTimeout(r, capMs))]);
  }
  function scheduleWallReveal({dirAnim = "", wantsWave = false} = {}) {
    const gen = ++wallTransGen, wasTransitioning = wallTransActive;
    const runReveal = () => {
      if (gen !== wallTransGen) return;
      wallTransActive = false; hideWallProgress(); wall.classList.remove("is-transitioning");
      if (dirAnim && dirAnim !== "view-fade-in" && dirAnim !== "wave") pulseView(wall, dirAnim);
      if (wantsWave || dirAnim) triggerWallWave();
      if (quickFilter?.isOpen() && isGrid()) {
        quickFilter.sync({include:state.include,exclude:state.exclude,loading:false,countText:quickFilterCountText()});
      }
    };
    if (reduce() || (!wasTransitioning && !wantsWave && !dirAnim)) { runReveal(); return; }
    const remainingBeat = wasTransitioning ? Math.max(0, 140 - (performance.now() - wallTransStartedAt)) : 0;
    Promise.all([
      wasTransitioning ? waitForViewportDecode(160) : Promise.resolve(),
      remainingBeat > 8 ? new Promise(r => setTimeout(r, remainingBeat)) : Promise.resolve(),
    ]).then(runReveal);
  }

  let header, searchMorph, searchReturnScroll = 0, writing = false;
  const isFavorite = p => p.favorite;
  const isInlineTagPhotos = () => Boolean(state.page === "tags" && (state.include.length > 0 || state.exclude.length > 0 || !!state.tag));

  function stopWallScroll() {
    if (wallScrollRaf) { cancelAnimationFrame(wallScrollRaf); wallScrollRaf = 0; }
    wallScrollLastTs = 0;
  }
  function scrollWall(dir, isRepeat = false) {
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (maxScroll <= 0) return;
    const base = Math.round(clamp(scroller.clientHeight * 0.50, 260, 540));
    const step = dir * (isRepeat ? Math.round(base * 0.52) : base);
    wallScrollTarget = clamp((wallScrollRaf ? wallScrollTarget : scroller.scrollTop) + step, 0, maxScroll);
    if (reduce()) { stopWallScroll(); scroller.scrollTop = wallScrollTarget; return; }
    if (wallScrollRaf) return;
    const tick = ts => {
      const dt = wallScrollLastTs ? clamp((ts - wallScrollLastTs) / 1000, 0.001, 0.05) : 0.016;
      wallScrollLastTs = ts;
      const cur = scroller.scrollTop, diff = wallScrollTarget - cur;
      if (Math.abs(diff) < 0.8) { scroller.scrollTop = wallScrollTarget; wallScrollRaf = 0; wallScrollLastTs = 0; return; }
      scroller.scrollTop = cur + diff * (1 - Math.exp(-13 * dt));
      wallScrollRaf = requestAnimationFrame(tick);
    };
    wallScrollRaf = requestAnimationFrame(tick);
  }
  scroller.addEventListener("wheel", () => stopWallScroll(), {passive:true});

  function ensureTagsCatalog(force = false) {
    const params = {sort:state.tagSort === "name" ? "name" : "count", limit:"240", offset:"0"};
    if (state.scopeFolder) params.folder = state.scopeFolder;
    if (state.savedTags) params.bookmarked = "true";
    if (!state.savedTags && state.categoryPath[0]) params.category = state.categoryPath[0];
    if (!state.savedTags && state.categoryPath.length > 1) params.subcategory = state.categoryPath.slice(1).join(",");
    const key = JSON.stringify(params);
    if (!force && tagsCatalogFetchKey === key && (lastTagsCatalog || tagsCatalogRequest)) return;
    tagsCatalogRequest?.abort();
    const request = new AbortController();
    tagsCatalogFetchKey = key; tagsCatalogRequest = request;
    HostLibrary.json(HostLibrary.endpoint("/v1/tags", params), {signal:request.signal}).then(res => {
      if (tagsCatalogRequest !== request || tagsCatalogFetchKey !== key) return;
      lastTagsCatalog = res;
      if (isInlineTagPhotos()) render();
    }).catch(() => {}).finally(() => { if (tagsCatalogRequest === request) tagsCatalogRequest = undefined; });
  }
  function refreshLibrary(change, {animate = false} = {}) {
    tagsCatalogFetchKey = "";
    if (!isInlineTagPhotos()) lastTagsCatalog = null; else ensureTagsCatalog(true);
    if (animate) {
      if (isGrid() && !wall.hidden && tiles.size > 0) enterWallTransition();
      pendingWallWave = true;
      pendingSectionAnim = "view-cards-in";
    }
    return live.refreshAfter(change);
  }
  async function refreshOnly() {
    try { await refreshLibrary(undefined, {animate:true}); notice("已刷新当前页"); }
    catch (err) { notice(err?.message || "已刷新当前页"); }
  }
  function countTagFilter(inc, exc, signal) {
    return live.countPhotos({
      q:state.query.trim(), folder:state.scopeFolder || "",
      include:inc.map(t => t.id).join(","), exclude:exc.map(t => t.id).join(","),
      favorites:state.page === "favorites" ? "true" : "", trash:state.page === "trash" ? "true" : "",
    }, signal);
  }
  const hasMainWallFilter = () => !isInlineTagPhotos() && (state.include.length > 0 || state.exclude.length > 0 || Boolean(state.scopeFolder && state.page !== "folders"));

  function captureViewportAnchors() {
    if (!isGrid() || wall.hidden || !tiles.size) return [];
    const headerEdge = $("page-head").getBoundingClientRect().bottom;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const list = [];
    for (const [id, b] of tiles) {
      const r = b.getBoundingClientRect();
      if (r.bottom <= headerEdge + 4 || r.top >= app.clientHeight - 4) continue;
      list.push({id, top:r.top - scrollerTop});
    }
    list.sort((a, b) => a.top - b.top);
    return list.slice(0, 12);
  }
  function prepareMainFilterScroll(hadFilter, hasFilterAfter) {
    if (!hadFilter && hasFilterAfter && filterReturnScroll === null) filterReturnScroll = scroller.scrollTop;
    if (hadFilter && !hasFilterAfter) {
      const top = filterReturnScroll ?? 0; filterReturnScroll = null;
      pendingScrollPlan = {type:"restore", top};
      return;
    }
    if (hasFilterAfter) {
      pendingScrollPlan = state.sort !== "random" ? {type:"anchor-or-top", anchors:captureViewportAnchors()} : {type:"top"};
    }
  }
  function applyPendingScrollPlan(scope) {
    const plan = pendingScrollPlan;
    if (!plan) return false;
    if (plan.type === "restore") {
      const neededTop = Math.max(0, plan.top), maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (neededTop > maxScroll + 8 && scope && !scope.done && !scope.error && scope.rows.length < 1200) {
        live.next(scope); return false;
      }
      pendingScrollPlan = null;
      scroller.scrollTop = Math.min(neededTop, maxScroll);
      return true;
    }
    pendingScrollPlan = null;
    if (plan.type === "anchor-or-top" && plan.anchors?.length) {
      for (const anchor of plan.anchors) {
        const box = layoutById.get(anchor.id);
        if (box) { scroller.scrollTop = Math.max(0, wall.offsetTop + box.y - anchor.top); return true; }
      }
    }
    if (scroller.scrollTop > 0) {
      if (!reduce() && scroller.scrollTop <= scroller.clientHeight * 1.25) scroller.scrollTo({top:0, behavior:"smooth"});
      else scroller.scrollTop = 0;
      return true;
    }
    return false;
  }
  function syncTagHeading() {
    state.tag = AlbumSections.tagHeading(state.include, state.exclude, true);
    if (state.sort === "fit" && !state.include.length) state.sort = "latest";
  }
  function applyTagFilter(inc, exc, inline = false, {debounceMs = 0} = {}) {
    if (inline && !inc.length && !exc.length) {
      cancelWallTransition(); exitInlineTagPhotos(true); return;
    }
    const hadFilter = !inline && hasMainWallFilter();
    state.include = [...inc]; state.exclude = [...exc];
    syncTagHeading(); clearSelection();
    if (!inline) prepareMainFilterScroll(hadFilter, hasMainWallFilter());
    enterWallTransition();
    const commit = () => {
      if (inline) pendingInlineAlign = true;
      pendingWallWave = true;
      render({keepScroll:true});
    };
    if (debounceMs > 0) {
      if (!inline) renderActiveFilters(true);
      clearTimeout(filterDebounceTimer);
      pendingFilterCommit = commit;
      if (quickFilter?.isOpen()) quickFilter.sync({include:state.include,exclude:state.exclude,loading:true,countText:"筛选中…"});
      filterDebounceTimer = setTimeout(flushPendingFilter, live.hasCached(state, true) ? 45 : debounceMs);
    } else {
      clearTimeout(filterDebounceTimer); filterDebounceTimer = 0; pendingFilterCommit = null;
      commit();
    }
  }
  function openInlineTagFilter(inc, exc) {
    cancelPendingPreview(); closeQuickFilter(); api.closeMenu?.();
    const wasInline = isInlineTagPhotos();
    if (!wasInline) tagGridReturnScroll = scroller.scrollTop;
    state.include = [...inc]; state.exclude = [...exc];
    state.tagDraft = {include:[], exclude:[]};
    syncTagHeading(); clearSelection();
    if (wasInline) enterWallTransition();
    pendingInlineAlign = true; pendingWallWave = true;
    render({keepScroll:true});
  }
  function alignInlineResults(smooth = true) {
    requestAnimationFrame(() => {
      const headEl = $("section-body")?.querySelector(".tag-inline-head");
      if (!headEl || !isInlineTagPhotos()) return;
      const compactH = parseFloat(getComputedStyle($("page-head")).getPropertyValue("--gh-compact")) || 102;
      const rect = headEl.getBoundingClientRect(), desiredTop = compactH + 12;
      if (Math.abs(rect.top - desiredTop) < 18) return;
      scroller.scrollTo({top:Math.max(0, scroller.scrollTop + rect.top - desiredTop), behavior:(smooth && !reduce()) ? "smooth" : "auto"});
    });
  }
  function exitInlineTagPhotos(keepScroll = true) {
    if (!isInlineTagPhotos()) return;
    cancelPendingPreview(); pendingInlineAlign = false; wall.style.minHeight = "";
    state.include = []; state.exclude = []; state.tag = "";
    if (state.sort === "fit") state.sort = "latest";
    clearSelection();
    pendingSectionAnim = "view-fade-in";
    render({keepScroll:true});
    if (keepScroll) { scroller.scrollTop = tagGridReturnScroll; syncWallScrollbar(); }
  }
  function quickFilterCountText() {
    if (!isGrid()) return "";
    if (pendingFilterCommit || wallTransActive) return "筛选中…";
    const scope = live.current(), visible = items();
    if (typeof scope?.totalCount === "number") return fmtNum(scope.totalCount) + " 张";
    if (scope?.done) return fmtNum(visible.length) + " 张";
    if (scope?.totalCountLoading || (scope?.loading && !visible.length)) return "统计中…";
    return visible.length ? fmtNum(visible.length) + "+ 张" : "0 张";
  }
  function closeQuickFilter() { quickFilter?.close?.(); quickFilter = null; }

  async function chooseFilter(kind, anchor = $("more")) {
    if (kind === "folder") {
      closeQuickFilter();
      let cachedFolders = null;
      const value = await AlbumSections.choose({
        title:"文件夹范围", allLabel:"全部文件夹", selected:[{id:state.scopeFolder,name:state.folder}],
        async load(q) {
          if (!cachedFolders) cachedFolders = (await HostLibrary.json("/v1/folders")).items || [];
          const needle = q.toLocaleLowerCase();
          return needle ? cachedFolders.filter(f => f.name.toLocaleLowerCase().includes(needle)) : cachedFolders;
        }
      });
      if (value === undefined) return;
      const hadFilter = hasMainWallFilter();
      state.scopeFolder = value.id; state.folder = value.id ? value.name : "";
      lastTagsCatalog = null; tagsCatalogFetchKey = "";
      clearSelection();
      if (isGrid() && !isInlineTagPhotos()) {
        prepareMainFilterScroll(hadFilter, hasMainWallFilter());
        enterWallTransition(); pendingWallWave = true;
      } else pendingSectionAnim = "view-cards-in";
      render({keepScroll:true});
      return;
    }
    if (quickFilter?.isOpen()) { closeQuickFilter(); return; }
    const fromTitle = anchor !== $("more"), inline = isInlineTagPhotos();
    quickFilter = AlbumSections.openQuickFilter({
      anchor, align:fromTitle ? "start" : "end",
      include:state.include, exclude:state.exclude, countText:quickFilterCountText(),
      loadTags: params => HostLibrary.json(HostLibrary.endpoint("/v1/tags", {...params, folder:state.scopeFolder || ""})),
      onChange(next) {
        applyTagFilter(next.include, next.exclude, inline, {debounceMs:160});
        if (inline && !isInlineTagPhotos()) $("more").focus({preventScroll:true});
      },
      onClose() {
        if (fromTitle) anchor.setAttribute("aria-expanded", "false");
        quickFilter = null; flushPendingFilter();
      }
    });
    if (fromTitle) anchor.setAttribute("aria-expanded", "true");
  }

  async function hostChange(action, rows, options, label, inverse, inverseOptions = {}, meta = {}) {
    if (writing || !rows.length) return false;
    writing = true;
    try {
      const change = await live.apply(action, rows, options);
      const {succeeded, failed} = change;
      const byId = new Map(succeeded.map(row => [row.id, row.version]));
      for (const row of rows) {
        if (!byId.has(row.id)) continue;
        row.version = byId.get(row.id);
        if (action === "favorite") row.favorite = options.value;
        if (action === "bookmark") row.bookmarked = options.value;
        if (action === "trash" || action === "restore") row.trashed = action === "trash";
        if (action === "system_recycle") purgedIds.add(row.id);
      }
      if (action === "bookmark" && succeeded.length) {
        for (const arr of [state.include, state.exclude, state.tagDraft.include, state.tagDraft.exclude]) {
          const hit = arr.find(t => t.id === options.tag);
          if (hit) hit.bookmarked = options.value;
        }
      }
      if (["favorite","trash","restore","system_recycle"].includes(action)) clearSelection();
      if (["tag_add","tag_clear","tag_block"].includes(action)) {
        void refreshLibrary(change).catch(err => notice(err.message));
      } else await live.refreshAfter(change);
      if (action === "bookmark" && isInlineTagPhotos()) ensureTagsCatalog(true);
      const error = failed[0] === "VERSION_CONFLICT" ? "照片已变更，请重新选择" : failed[0];
      if (!succeeded.length) { notice(error || "操作未完成"); return false; }
      if (inverse && !meta.isUndo) {
        undoStack.push({kind:action, rows:succeeded.map(r => ({...r})), inverse, inverseOptions});
        if (undoStack.length > 50) undoStack.shift();
      }
      notice(label + (action === "bookmark" ? "" : " · " + succeeded.length + " 张") + (failed.length ? "，" + failed.length + " 项未完成（" + error + "）" : ""),
        inverse && !meta.isUndo ? () => undo() : undefined);
      return !failed.length;
    } finally { writing = false; }
  }

  const doubleClickWindow = 220;
  let previewTimer = 0;
  function cancelPendingPreview() { clearTimeout(previewTimer); previewTimer = 0; }
  const isGrid = () => ["photos","favorites","trash"].includes(state.page) || !!state.tag || state.include.length > 0 || state.exclude.length > 0 || (!!state.folder && state.page === "folders");
  function reshuffle() { state.randomSeed = HostLibrary.key(); }
  const items = () => live.ensure(state, isGrid()).rows;
  const filters = () => { const {scopeFolder,include,exclude,categoryPath,savedTags,tagSort,tagDraft,randomSeed} = state; return {scopeFolder,include,exclude,categoryPath,savedTags,tagSort,tagDraft,randomSeed}; };
  const navSnapshot = () => ({...filters(), page:state.page, folder:state.folder, tag:state.tag, query:state.query, sort:state.sort, focused:state.focused, loaded:live.current()?.rows.length || 0, scroll:scroller.scrollTop, search:searchMorph.isOpen(), searchReturnScroll, filterReturnScroll, tagGridReturnScroll});

  async function restore(s) {
    Object.assign(state, {scopeFolder:s.scopeFolder,include:s.include,exclude:s.exclude,categoryPath:s.categoryPath,savedTags:s.savedTags,tagSort:s.tagSort||"count",tagDraft:s.tagDraft||{include:[],exclude:[]},randomSeed:s.randomSeed,page:s.page,folder:s.folder,tag:s.tag,query:s.query,sort:s.sort,focused:s.focused});
    $("find").value = s.query; searchReturnScroll = s.searchReturnScroll;
    filterReturnScroll = s.filterReturnScroll ?? null;
    tagGridReturnScroll = s.tagGridReturnScroll || 0;
    pendingScrollPlan = isGrid() ? {type:"restore", top:s.scroll} : null;
    pendingInlineAlign = false; wall.style.minHeight = "";
    state.selected.clear(); state.selectMode = false;
    render({keepScroll:true});
    searchMorph.setOpen(s.search, {animate:false});
    const scope = live.current();
    if (scope) {
      while (scope === live.current() && !scope.done && !scope.error && scope.rows.length < Math.max(1, s.loaded)) await live.next(scope);
      if (scope !== live.current()) return false;
    }
    pendingScrollPlan = null;
    if (Math.abs(scroller.scrollTop - s.scroll) > 1) {
      scroller.scrollTop = s.scroll;
      if (isGrid()) syncVisibleTiles();
    }
    syncWallScrollbar();
    return true;
  }

  function newScreen() {
    cancelPendingPreview(); cancelWallTransition(); closeQuickFilter(); api.closeMenu?.();
    state.focused = ""; state.selected.clear(); state.selectMode = false; selectingFrom = "";
    state.query = ""; $("find").value = ""; searchReturnScroll = 0; filterReturnScroll = null;
    pendingScrollPlan = null; pendingInlineAlign = false; wall.style.minHeight = "";
    searchMorph.setOpen(false, {animate:false});
  }

  let dockDropAnim = null;
  const viewPulseTimers = new WeakMap(), viewPulseHandlers = new WeakMap();
  const VIEW_PULSE_CLASSES = ["view-fade-in","view-slide-left","view-slide-right","view-drill-in","view-drill-out","view-cards-in"];
  function clearViewPulse(target) {
    if (!target) return;
    const oldTimer = viewPulseTimers.get(target); if (oldTimer) { clearTimeout(oldTimer); viewPulseTimers.delete(target); }
    const oldHandler = viewPulseHandlers.get(target); if (oldHandler) { target.removeEventListener("animationend", oldHandler); viewPulseHandlers.delete(target); }
    target.classList.remove(...VIEW_PULSE_CLASSES);
  }
  function pulseView(target, kind = "view-drill-in") {
    if (!target || reduce()) return;
    clearViewPulse(target);
    void target.offsetWidth;
    if (target.id === "section-body") target.classList.add("view-cards-in");
    if (kind) target.classList.add(kind);
    const onEnd = e => { if (e.target === target) clearViewPulse(target); };
    viewPulseHandlers.set(target, onEnd);
    target.addEventListener("animationend", onEnd);
    viewPulseTimers.set(target, setTimeout(() => clearViewPulse(target), 950));
  }
  function triggerWallWave() {
    if (reduce() || wall.hidden || !tiles.size) return;
    const wallTop = wall.offsetTop, viewTop = Math.max(0, scroller.scrollTop - wallTop), viewBot = viewTop + scroller.clientHeight;
    const visibleTiles = [];
    for (const [id, b] of tiles) {
      const box = layoutById.get(id);
      if (box && box.y + box.h >= viewTop - 120 && box.y <= viewBot + 180) visibleTiles.push({b, box});
    }
    if (!visibleTiles.length) return;
    const viewH = Math.max(320, scroller.clientHeight), viewW = Math.max(320, scroller.clientWidth);
    for (const {b, box} of visibleTiles) {
      if (b._waveTimer) { clearTimeout(b._waveTimer); b._waveTimer = 0; }
      b.classList.remove("tile-wave-in");
      const delay = Math.min(200, Math.round(Math.max(0, (box.y - viewTop) / viewH) * 155 + clamp(box.x / viewW, 0, 1) * 45));
      b.style.setProperty("--wave-delay", delay + "ms");
    }
    void wall.offsetWidth;
    for (const {b} of visibleTiles) {
      b.classList.add("tile-wave-in");
      const cleanup = e => {
        if (e && e.target !== b) return;
        b.classList.remove("tile-wave-in");
        b.removeEventListener("animationend", cleanup);
        if (b._waveTimer) { clearTimeout(b._waveTimer); b._waveTimer = 0; }
      };
      b.addEventListener("animationend", cleanup);
      b._waveTimer = setTimeout(cleanup, 760);
    }
  }
  function travelDockDrop(fromBtn, toBtn) {
    if (!fromBtn || !toBtn || fromBtn === toBtn || reduce()) return;
    dockDropAnim?.cancel();
    const x1 = fromBtn.offsetLeft, x2 = toBtn.offsetLeft, w = toBtn.offsetWidth;
    const stretch = Math.min(1.24, 1 + Math.abs(x2 - x1) / 280);
    dockDrop.style.width = w + "px";
    dockDropAnim = dockDrop.animate([
      {opacity:.78, transform:`translateX(${x1}px) scaleX(1)`},
      {opacity:.92, transform:`translateX(${(x1 + x2) / 2}px) scaleX(${stretch})`, offset:.45},
      {opacity:0, transform:`translateX(${x2}px) scaleX(1)`}
    ], {duration:310, easing:"cubic-bezier(.22, 1, .36, 1)", fill:"forwards"});
    dockDropAnim.finished.catch(() => {}).then(() => { dockDrop.style.opacity = "0"; });
  }
  function root(page) {
    const prevPage = state.page;
    const bareRoot = prevPage === page && !path.length && !state.folder && !state.tag && !state.scopeFolder && !state.include.length && !state.exclude.length && !state.categoryPath.length && !state.savedTags && !state.query;
    if (bareRoot) {
      if (scroller.scrollTop > 0) scroller.scrollTo({top:0, behavior:reduce() ? "auto" : "smooth"});
      return;
    }
    const fromBtn = navEl.querySelector('[data-page="' + prevPage + '"]');
    tabStates.set(state.page, {snap:navSnapshot(), path:[...path]});
    newScreen(); path.length = 0;
    const saved = tabStates.get(page);
    const kind = (pageOrder[page] ?? 0) > (pageOrder[prevPage] ?? 0) ? "view-slide-left" : "view-slide-right";
    if (saved && page !== state.page) {
      path.push(...saved.path);
      pendingWallAnim = kind; pendingWallWave = true; pendingSectionAnim = kind;
      restore(saved.snap);
    } else {
      const animKind = prevPage === page ? "view-drill-out" : kind;
      lastTagsCatalog = null; tagsCatalogFetchKey = "";
      Object.assign(state, {page,folder:"",tag:"",scopeFolder:"",include:[],exclude:[],categoryPath:[],savedTags:false,tagSort:"count",tagDraft:{include:[],exclude:[]},randomSeed:"",sort:"latest"});
      pendingWallAnim = animKind; pendingWallWave = true; pendingSectionAnim = animKind;
      render({keepScroll:false});
    }
    travelDockDrop(fromBtn, navEl.querySelector('[data-page="' + state.page + '"]'));
  }
  function enter(key, value) {
    path.push({snap:navSnapshot()});
    const folder = state.folder; newScreen();
    if (key === "folder") state.scopeFolder = value.id;
    state.folder = key === "folder" ? value.name : folder;
    state.tag = key === "tag" ? value.name : "";
    Object.assign(state, {include:key === "tag" ? [value] : [], exclude:[]});
    if (state.sort === "fit" && !state.include.length) state.sort = "latest";
    if (state.sort === "random") reshuffle();
    pendingWallAnim = "view-drill-in"; pendingWallWave = true; pendingSectionAnim = "view-drill-in";
    render({keepScroll:false});
  }
  async function back() {
    if (!path.length) { if (isInlineTagPhotos()) exitInlineTagPhotos(true); return; }
    const previous = path.pop(); if (!previous) return;
    pendingWallAnim = "view-drill-out"; pendingWallWave = true; pendingSectionAnim = "view-drill-out";
    newScreen();
    await restore(previous.snap);
  }

  const toastTimers = new WeakMap();
  function showToast(box, delay, dy = 6, dur = 160) {
    box.getAnimations?.().forEach(a => a.cancel());
    box.hidden = false;
    clearTimeout(toastTimers.get(box));
    toastTimers.set(box, setTimeout(() => {
      if (reduce() || !box.animate) { box.hidden = true; return; }
      box.animate(
        [{opacity:1, transform:"translate(-50%,0) scale(1)"}, {opacity:0, transform:`translate(-50%,${dy}px) scale(.96)`}],
        {duration:dur, easing:"ease-in"}
      ).finished.then(() => { box.hidden = true; }, () => { box.hidden = true; });
    }, delay));
  }
  function notice(text, undoFn) {
    const box = $("flash"); box.firstElementChild.textContent = text;
    $("undo").hidden = !undoFn;
    showToast(box, undoFn ? 7200 : 2900, 6, 160);
  }
  const densityHud = el("div");
  densityHud.id = "density-hud"; densityHud.setAttribute("aria-hidden", "true"); densityHud.hidden = true;
  densityHud.append(albumIconNode("grid", 14), el("span"));
  app.append(densityHud);
  function showDensityHud(cols) {
    densityHud.lastElementChild.textContent = cols + " 列";
    showToast(densityHud, 950, 4, 150);
  }

  function stepGridColumns(deltaCols, anchorId = "") {
    const [min, max] = columnBounds(), current = columns(), next = clamp(current + deltaCols, min, max);
    if (next === current) { showDensityHud(current); return; }
    sessionColumns = next;
    arrange(true, anchorId || state.focused);
    showDensityHud(next);
  }
  let densityWheelAcc = 0, densityWheelReset = 0;
  scroller.addEventListener("wheel", e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (!isGrid() || wall.hidden || document.querySelector("dialog[open]") || AlbumPopover.isOpen() || e.target.closest?.(".tag-qf-pop")) return;
    e.preventDefault(); e.stopPropagation();
    let dy = e.deltaY;
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 20;
    else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= scroller.clientHeight * .4;
    if (!dy) return;
    if ((densityWheelAcc > 0 && dy < 0) || (densityWheelAcc < 0 && dy > 0)) densityWheelAcc = 0;
    densityWheelAcc += dy;
    clearTimeout(densityWheelReset);
    densityWheelReset = setTimeout(() => { densityWheelAcc = 0; }, 220);
    if (Math.abs(densityWheelAcc) < 48) return;
    const stepDir = densityWheelAcc > 0 ? 1 : -1; densityWheelAcc = 0;
    const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest(".tile")?.dataset.id || state.focused;
    stepGridColumns(stepDir, hit);
  }, {passive:false});

  async function undo() {
    if (writing) return;
    const inTrash = state.page === "trash";
    let entry = null, targetRows = [];
    for (let i = undoStack.length - 1; i >= 0; i--) {
      const cand = undoStack[i];
      if (inTrash && cand.kind !== "trash" && cand.kind !== "restore") continue;
      const alive = cand.rows.filter(r => !purgedIds.has(r.id));
      if (!alive.length) { undoStack.splice(i, 1); continue; }
      undoStack.splice(i, 1); entry = cand; targetRows = alive; break;
    }
    if (!entry) { if (inTrash) notice("当前会话没有可撤回的回收站操作"); return; }
    const fresh = [];
    for (const r of targetRows) {
      try {
        const info = await HostLibrary.json("/v1/photos/" + encodeURIComponent(r.id));
        if (info && typeof info.version === "number") {
          if ((entry.inverse === "restore" && !info.trashed) || (entry.inverse === "trash" && info.trashed)) continue;
          fresh.push({...r, version:info.version});
        }
      } catch (err) { if (err?.status === 404) purgedIds.add(r.id); }
    }
    if (!fresh.length) { if (inTrash) notice("对应图片已不在可撤回状态"); return; }
    const undoLabel = entry.inverse === "restore" ? "已撤回并恢复到原文件夹" : entry.inverse === "trash" ? "已撤回并移回回收站" : "已撤销";
    await hostChange(entry.inverse, fresh, entry.inverseOptions, undoLabel, undefined, {}, {isUndo:true});
  }

  function clearSelection(restoreFocus = false) {
    const returnFocus = restoreFocus && document.activeElement?.closest("#batch,#selection-actions");
    state.selected.clear(); state.selectMode = false; selectingFrom = ""; selectionUI();
    if (returnFocus) (tiles.get(state.focused) || wall.firstElementChild || $("more")).focus({preventScroll:true});
  }
  const recycle = (rows, remove = true) => hostChange(remove ? "trash" : "restore", rows, {}, remove ? "已移入回收站" : "已恢复", remove ? "restore" : "trash");
  function favorite(rows) {
    if (!rows.length) return;
    const value = !rows.every(p => p.favorite);
    return hostChange("favorite", rows.filter(p => p.favorite !== value), {value}, value ? "已收藏" : "已取消收藏", "favorite", {value:!value});
  }
  function selectionUI() {
    const mode = state.selectMode, trash = state.page === "trash";
    app.dataset.selecting = String(mode);
    dockLens.style.opacity = "0";
    for (const button of tiles.values()) syncTileSelection(button, button.photo);
    $("batch").hidden = $("selection-actions").hidden = $("selection-hint").hidden = !mode;
    $("commands").hidden = $("navigation").hidden = mode;
    const tagHeading = $("tag-heading"), pageLabel = $("page-label");
    const showTags = Boolean(state.tag && !isInlineTagPhotos() && !mode);
    tagHeading.hidden = !showTags;
    pageLabel.hidden = showTags;
    if (showTags) {
      tagHeading.textContent = AlbumSections.tagHeading(state.include, state.exclude);
      window.AlbumTooltip?.set(tagHeading, "打开标签浏览 · " + state.tag, "", {place:"bottom"});
    } else {
      pageLabel.textContent = mode ? "已选 " + state.selected.size + " 张" : (isInlineTagPhotos() ? pages[state.page] : (state.tag || state.folder || pages[state.page]));
    }
    if (mode) {
      const total = items().length, count = state.selected.size;
      $("select-range").textContent = count && count === total ? "取消全选" : "全选";
      $("select-range").disabled = !total;
      $("batch-fav").hidden = trash;
      $("batch-fav").lastElementChild.textContent = count && items().filter(p => state.selected.has(p.id)).every(isFavorite) ? "取消收藏" : "收藏";
      $("batch-bin").lastElementChild.textContent = trash ? "恢复照片" : "移入回收站";
      const binIcon = trash ? "back" : "trash";
      if ($("batch-bin").firstElementChild.dataset.icon !== binIcon) {
        $("batch-bin").firstElementChild.dataset.icon = binIcon;
        $("batch-bin").firstElementChild.replaceChildren(albumIconNode(binIcon));
      }
      $("batch-bin").disabled = $("batch-fav").disabled = !count;
    }
    header?.update();
    syncWallScrollbar();
  }
  async function selectAll(toggle = false) {
    cancelPendingPreview();
    const all = items(); if (!all.length) return;
    const clear = toggle && all.every(p => state.selected.has(p.id));
    state.selected.clear();
    if (!clear) all.forEach(p => state.selected.add(p.id));
    selectingFrom = clear ? "" : all[0].id;
    state.selectMode = true; selectionUI();
    if (!clear && !live.current()?.done) notice("已选中当前已加载的 " + all.length + " 张照片");
  }

  function openViewer(photo, play = false) {
    cancelPendingPreview(); closeQuickFilter();
    const list = items();
    const idx = photo ? list.findIndex(p => p.id === photo.id) : list.findIndex(p => p.id === state.focused);
    const entry = list[Math.max(0, idx)]; if (!entry) return;
    const anchorId = entry.id;
    state.focused = anchorId; const before = scroller.scrollTop;
    api.closeMenu?.();
    const scope = live.current(), origin = navSnapshot();
    let viewerFilterChanged = false;
    AlbumViewer.open({
      items:list, index:Math.max(0, idx), play, sourceElement:tiles.get(anchorId), seconds:settings.seconds,
      totalCount:typeof scope?.totalCount === "number" ? scope.totalCount : (scope?.done ? list.length : null),
      onSeconds:value => { settings.seconds = value; window.DesktopSettings?.savePreference("seconds", value); },
      loadDetails:(p, force) => live.detail(p, force),
      loadMore:live.readerPages(scope),
      reloadSequence:(current, signal) => live.readerSequence(state, current, signal),
      hasSearchQuery:Boolean(state.query.trim()),
      onTagBookmark:async (p, record) => {
        if (!record?.id) return false;
        return hostChange("bookmark", [record], {tag:record.id, value:!record.bookmarked}, record.bookmarked ? "已取消收藏标签" : "已收藏标签");
      },
      onTagEdit:async (p, input, action = "tag_add") => {
        const tag = p.tagRecords?.find(t => t.name === input || t.id === input)?.id || input.trim();
        if (!tag) return false;
        return hostChange(action, [p], {tag}, "已更新标签");
      },
      activeFilter:{include:state.include, exclude:state.exclude},
      countFilter:(inc, exc, signal) => countTagFilter(inc, exc, signal),
      onApplyFilter:(inc, exc) => { viewerFilterChanged = true; applyTagFilter(inc, exc); },
      isFavorite, onFavorite:p => favorite([p]),
      onRecycle:p => recycle([p], state.page !== "trash"),
      recycleLabel:state.page === "trash" ? "恢复" : "回收",
      onSystemRecycle:state.page === "trash" ? p => hostChange("system_recycle", [p], {confirmed:true}, "已移至系统回收站") : undefined,
      onClose:async () => {
        if (viewerFilterChanged) {
          const sameTags = (a, b) => a.length === b.length && a.every((t, i) => t.id === b[i].id);
          if (!sameTags(state.include, origin.include) || !sameTags(state.exclude, origin.exclude)) {
            path.push({snap:origin});
            render();
            if (isInlineTagPhotos()) alignInlineResults(true);
            if (lastInputKeyboard) {
              const inlineBack = $("section-body").querySelector(".tag-inline-back");
              (inlineBack || ($("tag-heading").hidden ? $("more") : $("tag-heading"))).focus({preventScroll:true});
            }
            return;
          }
          if (!(await restore(origin))) return;
        } else render();
        scroller.scrollTop = before;
        const target = tiles.get(anchorId) || wall.children[Math.min(Math.max(idx, 0), wall.children.length - 1)];
        if (target) { state.focused = target.dataset.id; if (lastInputKeyboard) target.focus({preventScroll:true}); }
      }
    });
  }

  function select(photo, event) {
    state.focused = photo.id;
    if (event.shiftKey && selectingFrom) {
      const result = items(), a = result.findIndex(p => p.id === selectingFrom), b = result.indexOf(photo);
      if (!event.ctrlKey && !event.metaKey) state.selected.clear();
      if (a >= 0) result.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(p => state.selected.add(p.id));
    } else {
      if (!event.ctrlKey && !event.metaKey && !state.selectMode) state.selected.clear();
      if (state.selected.has(photo.id)) state.selected.delete(photo.id); else state.selected.add(photo.id);
      selectingFrom = photo.id;
    }
    state.selectMode = true; selectionUI();
  }

  // Delegated wall interaction: 0 event listeners allocated per tile!
  wall.addEventListener("click", e => {
    const b = e.target.closest(".tile");
    if (!b?.photo) return;
    const photo = b.photo;
    cancelPendingPreview();
    if (e.detail > 1) { if (e.detail === 2 && !state.selectMode) select(photo, e); return; }
    if (state.selectMode || e.ctrlKey || e.metaKey || e.shiftKey) { select(photo, e); return; }
    if (e.detail === 0) { openViewer(photo); return; }
    previewTimer = setTimeout(() => {
      previewTimer = 0;
      if (b.isConnected && !state.selectMode && !$("viewer").open && !AlbumSettings.isOpen() && !AlbumPopover.isOpen()) openViewer(photo);
    }, doubleClickWindow);
  });
  wall.addEventListener("contextmenu", e => {
    const b = e.target.closest(".tile");
    if (!b?.photo) return;
    state.focused = b.photo.id;
    api.context?.(e, b.photo);
  });
  wall.addEventListener("keydown", e => {
    const b = e.target.closest(".tile");
    if (!b?.photo) return;
    const photo = b.photo;
    if (e.key === "Enter") { e.preventDefault(); openViewer(photo); return; }
    if (e.key === " ") { e.preventDefault(); if (!e.repeat) select(photo, e); return; }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault(); scrollWall(e.key === "ArrowDown" ? 1 : -1, e.repeat); return;
    }
    const step = {ArrowRight:1, ArrowLeft:-1}[e.key]; if (!step) return;
    e.preventDefault();
    const list = items(), next = list[clamp(list.indexOf(photo) + step, 0, list.length - 1)];
    if (!next) return;
    state.focused = next.id;
    let target = tiles.get(next.id);
    if (!target) {
      const box = layoutById.get(next.id);
      if (box) {
        const top = wall.offsetTop + box.y;
        if (top < scroller.scrollTop || top + box.h > scroller.scrollTop + scroller.clientHeight) {
          scroller.scrollTop = Math.max(0, top - scroller.clientHeight * 0.35);
        }
        syncVisibleTiles();
        target = tiles.get(next.id);
      }
    }
    target?.focus();
  });

  function buildTileShell() {
    const b = el("button", "tile");
    const img = new Image();
    img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.draggable = false;
    img.addEventListener("error", () => {
      img.hidden = true; img.classList.remove("is-loaded");
      if (!b._broken) {
        const broken = el("span", "tile-broken");
        broken.setAttribute("aria-hidden", "true");
        broken.append(albumIconNode("photo", 26));
        b.insertBefore(broken, b.lastElementChild);
        b._broken = broken;
      }
      b._broken.hidden = false;
    });
    img.addEventListener("load", () => {
      img.hidden = false; img.classList.add("is-loaded");
      rememberSrc(img.getAttribute("src"));
      if (b._broken) b._broken.hidden = true;
    });
    const mark = el("span", "tile-mark");
    mark.setAttribute("aria-hidden", "true");
    mark.append(albumIconNode("check", 14));
    b.append(img, mark);
    return b;
  }

  function acquireTile(photo, priority) {
    const b = tilePool.pop() || buildTileShell();
    b.photo = photo;
    b.dataset.id = photo.id;
    b.dataset.title = photo.title;
    const img = b.firstElementChild;
    img.fetchPriority = priority;
    img.hidden = false;
    if (b._broken) b._broken.hidden = true;
    const known = isSrcLoaded(photo.src);
    if (img.getAttribute("src") !== photo.src) {
      img.classList.toggle("is-loaded", known);
      img.src = photo.src;
    }
    const readyNow = (img.complete && img.naturalWidth > 0) || known;
    img.classList.toggle("is-loaded", readyNow);
    b.classList.toggle("tile-known", readyNow);
    if (img.complete && img.naturalWidth > 0) rememberSrc(photo.src);
    return b;
  }

  function releaseTile(b) {
    b.remove();
    if (tilePool.length >= 120) return;
    if (b._waveTimer) { clearTimeout(b._waveTimer); b._waveTimer = 0; }
    b._swapToken = null; b._swapSrc = null; b._layoutBox = null;
    b._selectMode = undefined; b._selected = undefined; b.photo = null;
    b.className = "tile"; b.removeAttribute("aria-pressed"); b.style.cssText = "";
    for (const s of b.querySelectorAll(".tile-img-swap")) s.remove();
    if (b._broken) b._broken.hidden = true;
    b.firstElementChild.hidden = false;
    tilePool.push(b);
  }

  function columnBounds() {
    const min = scroller.clientWidth >= 330 ? 2 : 1;
    const max = Math.max(min + 2, Math.min(12, Math.floor((scroller.clientWidth - 2 * cachedWallInset + 6) / 96)));
    return [min, max];
  }
  function columns() {
    const [min, max] = columnBounds();
    if (sessionColumns !== null) return clamp(sessionColumns, min, max);
    const target = {standard:265, small:175, large:355}[state.density] || 265;
    return clamp(Math.floor((scroller.clientWidth - 2 * cachedWallInset + 6) / target), min, Math.min(7, max));
  }

  function resetVirtualWall() {
    for (const b of tiles.values()) releaseTile(b);
    tiles.clear();
    wall.replaceChildren();
    layoutKey = ""; layoutBoxes = []; layoutById.clear(); layoutHeights = [];
    layoutWallHeight = 0; tallestTile = 0; layoutCount = 0;
    wall.style.height = "";
  }

  function firstTileAt(y) {
    let low = 0, high = layoutBoxes.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (layoutBoxes[mid].y < y) low = mid + 1; else high = mid;
    }
    return low;
  }

  function visibleWallRows() {
    return firstTileAt(scroller.scrollTop + scroller.clientHeight - wall.offsetTop + 500);
  }

  function computeLayout(visible, forceFull = false) {
    const inset = cachedWallInset, count = columns(), gap = scroller.clientWidth > 750 ? 6 : 4;
    const width = Math.max(20, (scroller.clientWidth - 2 * inset - (count - 1) * gap) / count);
    const scopeId = live.current()?.id || "";
    const nextKey = [scopeId, count, Math.round(width * 10), gap, visible[0]?.id || ""].join(":");
    const canAppend = !forceFull && nextKey === layoutKey && layoutCount <= visible.length &&
      (!layoutCount || layoutBoxes[layoutCount - 1]?.id === visible[layoutCount - 1]?.id);
    if (!canAppend) {
      layoutKey = nextKey; layoutBoxes = []; layoutById.clear();
      layoutHeights = Array(count).fill(0); tallestTile = 0; layoutCount = 0;
    }
    const w = Math.round(width);
    for (let i = layoutCount; i < visible.length; i++) {
      const p = visible[i];
      const h = Math.round(clamp(width * p.h / p.w, width * .55, width * 1.85));
      let col = 0;
      for (let c = 1; c < count; c++) { if (layoutHeights[c] < layoutHeights[col]) col = c; }
      const x = Math.round(inset + col * (width + gap)), y = Math.round(layoutHeights[col]);
      layoutHeights[col] += h + gap;
      const box = {id:p.id, photo:p, x, y, w, h};
      if (h > tallestTile) tallestTile = h;
      layoutBoxes.push(box); layoutById.set(p.id, box);
    }
    layoutCount = visible.length;
    layoutWallHeight = layoutHeights.length ? Math.max(...layoutHeights) : 0;
    wall.style.height = (layoutWallHeight + (visible.length ? 100 : 0)) + "px";
  }

  function applyTileBox(b, box) {
    if (b._layoutBox === box) return;
    b._layoutBox = box;
    b.style.cssText = 'left:' + box.x + 'px;top:' + box.y + 'px;width:' + box.w + 'px;height:' + box.h + 'px;--tile-delay:' + Math.min(200, Math.round((box.y % 520) / 520 * 190)) + 'ms';
  }

  function snapshotWall() {
    const snap = new Map();
    for (const [id, b] of tiles) { const r = b.getBoundingClientRect(); snap.set(id, {el:b, x:r.left, y:r.top}); }
    return snap;
  }
  function animateWallDiff(snap) {
    if (!snap || reduce()) return;
    const hadOld = snap.size > 0, remaining = new Map(snap);
    // Batch ALL getBoundingClientRect() reads BEFORE mutating styles/animations (zero layout thrash).
    const moves = [], enters = [];
    for (const [id, b] of tiles) {
      const old = remaining.get(id);
      if (!old) {
        if (hadOld && b.classList.contains("tile-known") && b.animate) enters.push(b);
        continue;
      }
      remaining.delete(id);
      const now = b.getBoundingClientRect();
      const dx = old.x - now.left, dy = old.y - now.top;
      if (Math.abs(dx) >= .5 || Math.abs(dy) >= .5) moves.push([b, dx, dy]);
    }
    for (const b of enters) {
      b.animate([{opacity:0, transform:"scale(.94) translateY(8px)"}, {opacity:1, transform:"none"}],
        {duration:400, easing:"cubic-bezier(.16, .84, .32, 1)"});
    }
    for (const [b, dx, dy] of moves) {
      b.getAnimations().forEach(a => a.cancel());
      b.animate([{transform:`translate(${dx}px,${dy}px)`}, {transform:"none"}],
        {duration:440, easing:"cubic-bezier(.16, .84, .32, 1)"});
    }
    const exits = [];
    for (const [, old] of remaining) {
      if (old.el && !old.el.isConnected) exits.push(old.el);
    }
    if (exits.length) {
      const frag = document.createDocumentFragment();
      for (const b of exits) { b.style.pointerEvents = "none"; frag.append(b); }
      wall.append(frag);
      for (const b of exits) {
        b.animate([{opacity:1, transform:"none"}, {opacity:0, transform:"scale(.94)"}],
          {duration:280, easing:"cubic-bezier(.4, 0, .6, 1)", fill:"forwards"}).finished.catch(() => {}).finally(() => b.remove());
      }
    }
  }

  function syncTileSelection(b, p) {
    const mode = state.selectMode, selected = mode && state.selected.has(p.id);
    if (b._selectMode === mode && b._selected === selected && b.dataset.title === p.title) return;
    b._selectMode = mode; b._selected = selected; b.dataset.title = p.title;
    if (mode) b.setAttribute("aria-pressed", String(selected));
    else b.removeAttribute("aria-pressed");
    b.setAttribute("aria-label", p.title + (mode ? "，" + (selected ? "已选择" : "未选择") : ""));
  }

  function syncTileState(b, p) {
    b.photo = p;
    const im = b.firstElementChild;
    const current = b._swapSrc || im.getAttribute("src");
    if (current !== p.src) {
      im.hidden = false;
      if (b._broken) b._broken.hidden = true;
      const known = isSrcLoaded(p.src);
      if (known || reduce() || !im.animate) {
        b._swapSrc = null;
        if (!known) im.classList.remove("is-loaded");
        im.src = p.src;
        if (im.complete && im.naturalWidth > 0) im.classList.add("is-loaded");
        b.classList.toggle("tile-known", known || im.classList.contains("is-loaded"));
      } else {
        b._swapSrc = p.src;
        const swapToken = Symbol("swap"); b._swapToken = swapToken;
        const next = el("img", "tile-img-swap is-loaded");
        next.alt = ""; next.decoding = "async"; next.draggable = false; next.style.opacity = "0";
        const cleanup = () => { next.remove(); if (b._swapToken === swapToken) b._swapSrc = null; };
        const reveal = () => {
          if (b._swapToken !== swapToken || !b.isConnected) { next.remove(); return; }
          rememberSrc(p.src);
          b.append(next); b.classList.add("tile-known");
          next.animate([{opacity:0}, {opacity:1}], {duration:340, easing:"cubic-bezier(.16, .84, .32, 1)", fill:"forwards"})
            .finished.catch(() => {}).finally(() => {
              if (b._swapToken !== swapToken || !b.isConnected) { next.remove(); return; }
              im.src = p.src; im.classList.add("is-loaded");
              if (typeof im.decode === "function") im.decode().then(cleanup, cleanup);
              else requestAnimationFrame(cleanup);
            });
        };
        next.addEventListener("error", cleanup, {once:true});
        next.addEventListener("load", () => typeof next.decode === "function" ? next.decode().then(reveal, reveal) : reveal(), {once:true});
        next.src = p.src;
      }
    }
    syncTileSelection(b, p);
  }

  function syncVisibleTiles(allowPool = true) {
    if (!isGrid() || wall.hidden) return;
    const wallTop = wall.offsetTop, viewTop = Math.max(0, scroller.scrollTop - wallTop), viewBot = viewTop + scroller.clientHeight;
    const buffer = Math.max(900, scroller.clientHeight * 1.5);
    const minY = Math.max(0, viewTop - buffer), maxY = viewBot + buffer;
    const want = new Map();
    for (let i = firstTileAt(minY - tallestTile); i < layoutBoxes.length; i++) {
      const box = layoutBoxes[i];
      if (box.y > maxY) break;
      if (box.y + box.h >= minY) want.set(box.id, box);
    }
    const focused = layoutById.get(state.focused);
    if (focused) want.set(focused.id, focused);
    for (const [id, b] of tiles) {
      if (!want.has(id)) {
        if (allowPool) releaseTile(b); else b.remove();
        tiles.delete(id);
      }
    }
    const frag = document.createDocumentFragment();
    let mountedNew = false;
    for (const [id, box] of want) {
      const priority = box.y < viewBot && box.y + box.h > viewTop ? "high" : "low";
      let b = tiles.get(id);
      if (!b) {
        b = acquireTile(box.photo, priority);
        tiles.set(id, b);
        applyTileBox(b, box);
        syncTileSelection(b, box.photo);
        frag.append(b);
        mountedNew = true;
      } else {
        if (b.firstElementChild.fetchPriority !== priority) b.firstElementChild.fetchPriority = priority;
        syncTileState(b, box.photo);
        applyTileBox(b, box);
      }
    }
    if (mountedNew) wall.append(frag);
  }

  function arrange(animate = false, anchorId = "") {
    if (!isGrid() || wall.hidden) return;
    const before = new Map();
    if (animate) for (const b of tiles.values()) before.set(b, b.getBoundingClientRect());
    let anchor = tiles.get(anchorId);
    const headerEdge = $("page-head").getBoundingClientRect().bottom;
    const visibleCheck = b => { const r = b.getBoundingClientRect(); return r.bottom > headerEdge + 4 && r.top < app.clientHeight - 4; };
    if (animate && (!anchor || !visibleCheck(anchor))) anchor = [...tiles.values()].find(visibleCheck);
    const anchorBox = anchor?.getBoundingClientRect();
    computeLayout(items(), true);
    for (const b of tiles.values()) for (const animation of b.getAnimations()) animation.cancel();
    syncVisibleTiles();
    if (animate && scroller.scrollTop > 0 && anchorBox && anchor && tiles.has(anchor.dataset.id)) {
      scroller.scrollTop += anchor.getBoundingClientRect().top - anchorBox.top;
      syncVisibleTiles();
    }
    if (animate && !reduce()) {
      const anims = [];
      for (const b of tiles.values()) {
        const a = before.get(b), z = b.getBoundingClientRect();
        if (!a || !a.width || !z.width) continue;
        if (Math.abs(a.left - z.left) + Math.abs(a.top - z.top) + Math.abs(a.width - z.width) < .3) continue;
        anims.push([b, `translate(${a.left - z.left}px,${a.top - z.top}px) scale(${a.width / z.width},${a.height / z.height})`]);
      }
      for (const [b, from] of anims) {
        b.animate([{transform:from}, {transform:"none"}], {duration:440, easing:"cubic-bezier(.16, .84, .32, 1)"});
      }
    }
    syncWallScrollbar();
  }

  function setSearch(open, restoreFocus = false) {
    if (open && !searchMorph.isOpen()) searchReturnScroll = scroller.scrollTop;
    searchMorph.setOpen(open);
    if (!open) $("find").value = "";
    if (!open && state.query) {
      state.query = "";
      if (isGrid()) {
        pendingScrollPlan = {type:"restore", top:searchReturnScroll};
        enterWallTransition(); pendingWallWave = true;
      } else pendingSectionAnim = "view-cards-in";
      render({keepScroll:true});
      if (!isGrid()) scroller.scrollTop = searchReturnScroll;
    }
    if (open) $("find").focus({preventScroll:true});
    else if (restoreFocus && lastInputKeyboard) $("search-btn").focus({preventScroll:true});
  }

  function renderActiveFilters(grid) {
    const box = $("active-filters");
    const hasFolder = Boolean(state.scopeFolder || state.folder);
    const total = (hasFolder ? 1 : 0) + state.include.length + state.exclude.length;
    if (!grid || !total || isInlineTagPhotos()) { box.replaceChildren(); box.hidden = true; return false; }
    box.hidden = false;
    const existing = new Map();
    for (const child of [...box.children]) if (child.dataset.chipKey) existing.set(child.dataset.chipKey, child);
    const nextNodes = [];
    const ensureChip = (key, text, cls, title, onClick) => {
      let btn = existing.get(key);
      if (!btn) {
        btn = el("button"); btn.type = "button"; btn.dataset.chipKey = key;
        btn.append(el("span"), albumIconNode("x", 12));
      }
      btn.className = "filter-chip" + (cls ? " " + cls : "");
      window.AlbumTooltip?.set(btn, title);
      btn.firstElementChild.textContent = text;
      btn.onclick = () => { if (reduce()) { onClick(); return; } btn.classList.add("is-leaving"); setTimeout(onClick, 110); };
      nextNodes.push(btn);
    };
    if (hasFolder) {
      ensureChip("folder", "文件夹 · " + (state.folder || "当前目录"), "", "移除文件夹筛选", () => {
        const hadFilter = hasMainWallFilter();
        state.scopeFolder = ""; state.folder = ""; lastTagsCatalog = null; tagsCatalogFetchKey = ""; clearSelection();
        prepareMainFilterScroll(hadFilter, hasMainWallFilter());
        enterWallTransition(); pendingWallWave = true;
        render({keepScroll:true});
      });
    }
    for (const t of state.include) {
      ensureChip("inc:" + t.id, t.name, "", "移除标签「" + t.name + "」", () => applyTagFilter(state.include.filter(x => x.id !== t.id), state.exclude, false));
    }
    for (const t of state.exclude) {
      ensureChip("exc:" + t.id, "排除 " + t.name, "filter-chip-exclude", "取消排除「" + t.name + "」", () => applyTagFilter(state.include, state.exclude.filter(x => x.id !== t.id), false));
    }
    if (state.include.length === 1 && !state.exclude.length) {
      const tag = state.include[0], key = "star:" + tag.id;
      let star = existing.get(key);
      if (!star) {
        star = el("button", "filter-chip filter-chip-star"); star.type = "button"; star.dataset.chipKey = key;
        star.append(albumIconNode("star", 13), el("span"));
      }
      star.setAttribute("aria-pressed", String(Boolean(tag.bookmarked)));
      star.lastElementChild.textContent = tag.bookmarked ? "已收藏标签" : "收藏标签";
      star.onclick = () => hostChange("bookmark", [tag], {tag:tag.id, value:!tag.bookmarked}, tag.bookmarked ? "已取消收藏标签" : "已收藏标签");
      nextNodes.push(star);
    }
    if (total > 1) {
      let clear = existing.get("clear");
      if (!clear) { clear = el("button", "filter-clear", "清除全部"); clear.type = "button"; clear.dataset.chipKey = "clear"; }
      clear.onclick = () => {
        const hadFilter = hasMainWallFilter();
        state.scopeFolder = ""; state.folder = ""; lastTagsCatalog = null; tagsCatalogFetchKey = "";
        state.include = []; state.exclude = []; syncTagHeading(); clearSelection();
        prepareMainFilterScroll(hadFilter, false); enterWallTransition(); pendingWallWave = true;
        render({keepScroll:true});
      };
      nextNodes.push(clear);
    }
    const sameOrder = box.children.length === nextNodes.length && nextNodes.every((n, i) => box.children[i] === n);
    if (!sameOrder) box.replaceChildren(...nextNodes);
    return true;
  }

  function updateCountReadout(scopeOverride) {
    if (AlbumSettings.isOpen()) return;
    const grid = isGrid(), inlineTags = isInlineTagPhotos();
    const scope = scopeOverride || live.current();
    if (!scope) return;
    if (inlineTags) {
      $("count").textContent = ""; window.AlbumTooltip?.clear($("count"));
      render(); // Update inline header count badge in tag workspace.
      return;
    }
    const visible = grid ? scope.rows : [];
    const activeTagCatalog = (!grid && state.page === "tags") ? (scope.catalog || lastTagsCatalog) : scope.catalog;
    const hasFilters = !$("active-filters").hidden;
    const gridCount = typeof scope.totalCount === "number"
      ? fmtNum(scope.totalCount) + " 张照片"
      : scope.done ? fmtNum(visible.length) + " 张照片"
      : visible.length ? "已载入 " + fmtNum(visible.length) + " 张"
      : (scope.totalCountLoading || scope.loading) ? "统计中…" : "";
    const count = grid ? gridCount : activeTagCatalog ? (state.page === "tags" ? "" : fmtNum(activeTagCatalog.items.length) + " 个文件夹") : "";
    if (hasFilters) {
      $("count").textContent = count || "0 张照片";
      window.AlbumTooltip?.clear($("count"));
    } else {
      const tagNames = [...state.include.map(t => t.name), ...state.exclude.map(t => "排除 " + t.name)];
      const range = [state.folder, ...tagNames].filter(Boolean).join(" · ");
      $("count").textContent = [range, count].filter(Boolean).join(" · ");
      if (range) window.AlbumTooltip?.set($("count"), range, "", {overflow:true, place:"bottom"});
      else window.AlbumTooltip?.clear($("count"));
    }
    if (quickFilter?.isOpen() && grid) {
      quickFilter.sync({include:state.include, exclude:state.exclude, loading:Boolean(pendingFilterCommit || wallTransActive || (scope.loading && !visible.length)), countText:quickFilterCountText()});
    }
  }

  function render({keepScroll = true} = {}) {
    if (AlbumSettings.isOpen()) { deferredRefresh = true; return; }
    if (!keepScroll) scroller.scrollTop = 0;
    app.dataset.page = state.page;
    const grid = isGrid(), inlineTags = isInlineTagPhotos(), isTagsWs = (!grid && state.page === "tags") || inlineTags;
    const scope = live.ensure(state, grid), visible = grid ? scope.rows : [];
    if (isTagsWs) app.dataset.tagsWs = "true"; else delete app.dataset.tagsWs;
    if (inlineTags) app.dataset.tagsInlinePhotos = "true"; else delete app.dataset.tagsInlinePhotos;
    if (!grid && state.page === "tags" && scope?.catalog) lastTagsCatalog = scope.catalog;
    if (inlineTags && !lastTagsCatalog) ensureTagsCatalog();
    const activeTagCatalog = isTagsWs ? (scope?.catalog || lastTagsCatalog) : scope?.catalog;
    const tagLoading = Boolean(!grid && state.page === "tags" && !scope?.catalog && scope?.loading);
    renderActiveFilters(grid);
    $("nav-back").hidden = !(path.length || inlineTags);
    if (!inlineTags) updateCountReadout(scope);
    else { $("count").textContent = ""; window.AlbumTooltip?.clear($("count")); }

    $("sort").hidden = !grid || inlineTags || state.page === "trash";
    $("context").querySelector("i").hidden = $("sort").hidden;
    $("sort-name").textContent = {latest:"最新导入", fit:"匹配度", random:"随机排序"}[state.sort] || "最新导入";
    $("play-btn").hidden = !grid || inlineTags || state.page === "trash" || !visible.length;
    navEl.querySelectorAll("[data-page]").forEach(b => {
      if (b.dataset.page === state.page) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    const section = $("section-body");
    wall.hidden = !grid; $("empty").hidden = true; section.hidden = grid && !inlineTags;
    if (inlineTags && pendingInlineAlign) {
      wall.style.minHeight = Math.max(scroller.clientHeight, scroller.scrollTop + scroller.clientHeight) + "px";
    }
    if (!grid || inlineTags) {
      if (activeTagCatalog) {
        const inlinePreview = inlineTags ? {
          include:state.include, exclude:state.exclude, sort:state.sort, count:visible.length,
          totalCount:typeof scope?.totalCount === "number" ? scope.totalCount : null,
          totalCountLoading:Boolean(scope?.totalCountLoading),
          done:Boolean(scope?.done), loading:Boolean(scope?.loading),
          onBack:() => exitInlineTagPhotos(true),
          onFilterAnchor:anchor => chooseFilter("include", anchor),
          onSortAnchor:anchorBtn => api.openSortMenu?.(anchorBtn, "end"),
          onBookmark:tag => hostChange("bookmark", [tag], {tag:tag.id, value:!tag.bookmarked}, tag.bookmarked ? "已取消收藏标签" : "已收藏标签"),
          onPlay:() => { const list = items(); if (list.length) openViewer(list[0], true); }
        } : null;
        AlbumSections.renderHost({
          element:section, page:state.page, catalog:activeTagCatalog, loading:tagLoading, query:state.query,
          path:state.categoryPath, saved:state.savedTags, sort:state.tagSort, folder:state.scopeFolder, draft:state.tagDraft,
          inlinePreview, forcePulse:Boolean(!grid && pendingSectionAnim),
          countPhotos:(inc, exc, signal) => countTagFilter(inc, exc, signal),
          onDraftChange:nextDraft => { state.tagDraft = nextDraft; if (!AlbumSections.updateHostDraft?.(section, nextDraft)) render(); },
          onApplyTags:(inc, exc) => openInlineTagFilter(inc, exc),
          onFolder:f => enter("folder", f), onTag:t => openInlineTagFilter([t], []),
          onPath:(p, saved = false) => { pendingInlineAlign = false; wall.style.minHeight = ""; state.include = []; state.exclude = []; state.tag = ""; if (state.sort === "fit") state.sort = "latest"; clearSelection(); state.categoryPath = p; state.savedTags = saved; render(); },
          onSearchChange:(val, quiet = false) => { state.query = val; $("find").value = val; if (!quiet) { pendingInlineAlign = false; wall.style.minHeight = ""; state.include = []; state.exclude = []; state.tag = ""; if (state.sort === "fit") state.sort = "latest"; clearSelection(); render(); } },
          onSortChange:nextSort => { state.tagSort = nextSort; render(); },
          onBookmark:t => hostChange("bookmark", [t], {tag:t.id, value:!t.bookmarked}, t.bookmarked ? "已取消收藏标签" : "已收藏标签"),
          onLoadMore:() => live.loadMoreTags(scope),
          onClearSearch:() => setSearch(false), onImport:openImportSettings,
        });
        if (!grid && pendingSectionAnim) {
          const secAnim = pendingSectionAnim; pendingSectionAnim = "";
          pulseView(section, secAnim === "view-cards-in" ? "" : secAnim);
        }
      } else if (!inlineTags) section.replaceChildren();
    }
    if (grid) {
      if (!inlineTags) section.replaceChildren();
      const staleLoading = Boolean(scope.loading && !visible.length);
      if (staleLoading && tiles.size > 0) {
        wall.classList.add("is-updating");
        if (!wallTransActive) enterWallTransition(); else wall.classList.add("is-transitioning");
      } else if (staleLoading) {
        resetVirtualWall();
        if (inlineTags && pendingInlineAlign) wall.style.minHeight = Math.max(scroller.clientHeight, scroller.scrollTop + scroller.clientHeight) + "px";
        showWallProgressDelayed();
        clearTimeout(wallLoadingTimer);
        wallLoadingTimer = setTimeout(() => {
          const cur = live.current();
          if (cur === scope && cur.loading && !cur.rows.length && $("empty").hidden) {
            const box = $("empty"); box.replaceChildren(el("strong", "", "正在读取图库…")); box.hidden = false;
          }
        }, 220);
      } else {
        clearTimeout(wallLoadingTimer); clearTimeout(emptyDelayTimer); emptyDelayToken++;
        wall.classList.remove("is-updating");
        const scopeSwap = Boolean(scope.id !== renderedWallScopeId);
        if (visible.length) {
          const wantsWave = Boolean(pendingWallWave), dirAnim = pendingWallAnim;
          const refreshSnap = scopeSwap || wantsWave || wallTransActive || reduce() ? null : snapshotWall();
          computeLayout(visible, !keepScroll || scopeSwap);
          if (inlineTags && pendingInlineAlign) {
            wall.style.minHeight = ""; pendingInlineAlign = false;
            syncVisibleTiles(!refreshSnap);
            alignInlineResults(true);
          } else {
            wall.style.minHeight = "";
            applyPendingScrollPlan(scope);
            syncVisibleTiles(!refreshSnap);
          }
          animateWallDiff(refreshSnap);
          syncWallScrollbar();
          if (scopeSwap || wantsWave || dirAnim || wallTransActive) {
            renderedWallScopeId = scope.id; pendingWallAnim = ""; pendingWallWave = false;
            scheduleWallReveal({dirAnim, wantsWave:Boolean(wantsWave || scopeSwap || wallTransActive)});
          }
        } else {
          wall.style.minHeight = ""; cancelWallTransition();
          const wasSameScopeNonEmpty = !scopeSwap && tiles.size > 0 && !reduce();
          const exitingTiles = wasSameScopeNonEmpty ? [...tiles.values()] : [];
          const showEmptyBox = () => {
            const box = $("empty");
            const t = el("strong", "", state.query ? "没有匹配的照片" : state.page === "trash" ? "回收站是空的" : state.page === "favorites" ? "还没有收藏的照片" : "这里还没有照片");
            const line = el("p", "", state.query ? "试试其他文件名或标签。" : state.page === "favorites" ? "看图时点按爱心，即可在这里找到它。" : state.page === "trash" ? "移入回收站的照片可以在这里恢复。" : "在设置中选取图片，就能在这里浏览。");
            box.replaceChildren(t, line);
            if (!scope.loading && !scope.error && !state.query && !state.include.length && !state.exclude.length && state.page === "photos") {
              line.textContent = "导入文件夹后，照片会出现在这里。";
              const btn = el("button", "album-section-action", "打开导入设置"); btn.onclick = openImportSettings; box.append(btn);
            }
            box.hidden = false;
          };
          renderedWallScopeId = scope?.id || ""; pendingWallAnim = ""; pendingWallWave = false; pendingScrollPlan = null;
          if (inlineTags && pendingInlineAlign) { pendingInlineAlign = false; alignInlineResults(true); }
          if (wasSameScopeNonEmpty) {
            tiles.clear();
            layoutKey = ""; layoutBoxes = []; layoutById.clear(); layoutHeights = []; layoutWallHeight = 0; tallestTile = 0; layoutCount = 0;
            const tok = ++emptyDelayToken;
            for (const b of exitingTiles) {
              b.style.pointerEvents = "none";
              b.animate([{opacity:1, transform:"none"}, {opacity:0, transform:"scale(.94)"}],
                {duration:280, easing:"cubic-bezier(.4, 0, .6, 1)", fill:"forwards"}).finished.catch(() => {}).finally(() => b.remove());
            }
            emptyDelayTimer = setTimeout(() => {
              if (tok !== emptyDelayToken) return;
              wall.replaceChildren(); wall.style.height = ""; showEmptyBox();
            }, 240);
          } else { resetVirtualWall(); showEmptyBox(); }
        }
      }
    } else {
      clearTimeout(wallLoadingTimer); clearTimeout(emptyDelayTimer); emptyDelayToken++;
      cancelWallTransition(); wall.classList.remove("is-updating"); wall.style.minHeight = "";
      renderedWallScopeId = ""; pendingWallAnim = ""; pendingWallWave = false; pendingInlineAlign = false;
      resetVirtualWall(); closeQuickFilter();
    }
    if (quickFilter?.isOpen() && grid) {
      quickFilter.sync({include:state.include, exclude:state.exclude, loading:Boolean(pendingFilterCommit || wallTransActive || (scope.loading && !visible.length)), countText:quickFilterCountText()});
    }
    if (!(grid ? visible.length : activeTagCatalog) && scope.error) {
      const box = $("empty"), again = el("button", "album-section-action", "重新连接");
      again.onclick = () => refreshLibrary(undefined, {animate:true});
      box.replaceChildren(el("strong", "", "暂时无法读取图库"), el("p", "", scope.error), again);
      box.hidden = false;
    } else if (!grid && !activeTagCatalog && scope.loading) {
      const box = $("empty"); box.replaceChildren(el("strong", "", "正在读取图库…")); box.hidden = false;
    }
    if (scope.error && grid && visible.length) notice("加载后续照片失败，可从浏览选项刷新");
    selectionUI();
  }

  function openImportSettings() { openSettings(); $("settings-library-tab")?.click(); }
  function openSettings() {
    cancelPendingPreview(); closeQuickFilter(); cancelWallTransition();
    const trigger = $("settings-button"), bounds = scroller.getBoundingClientRect();
    const anchor = scroller.scrollTop > 0 && document.elementFromPoint(bounds.left + bounds.width * .4, bounds.top + bounds.height * .45)?.closest(".tile");
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
    let pendingDensityChange = false;
    api.closeMenu?.();
    AlbumSettings.open({
      trigger, settings,
      onSetting(key, value) {
        settings[key] = value;
        window.DesktopSettings?.savePreference(key, value);
        if (key === "reduceMotion") document.documentElement.dataset.reduce = String(settings.reduceMotion);
        if (key === "density" && ["large","standard","small"].includes(value)) {
          sessionColumns = null;
          if (state.density !== value) { state.density = value; deferredRefresh = true; pendingDensityChange = true; }
        }
      },
      onClosed() {
        if (pendingLibraryRefresh) {
          pendingLibraryRefresh = deferredRefresh = pendingDensityChange = false;
          refreshLibrary(undefined, {animate:true});
        } else if (deferredRefresh) {
          deferredRefresh = false;
          if (pendingDensityChange && isGrid() && !wall.hidden) { pendingDensityChange = false; arrange(true, anchor?.dataset.id || state.focused); }
          else { pendingDensityChange = false; render(); if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop; }
        }
      }
    });
  }

  navEl.addEventListener("pointermove", event => {
    const button = event.target.closest("#navigation > button[data-page]");
    if (!button || reduce()) { dockLens.style.opacity = "0"; return; }
    const w = button.offsetWidth, x = button.offsetLeft;
    const reveal = dockLens.style.opacity !== "1";
    if (reveal) dockLens.style.transition = "none";
    dockLens.style.width = w + "px";
    dockLens.style.transform = `translateX(${x}px)`;
    if (reveal) { void dockLens.offsetWidth; dockLens.style.transition = ""; }
    dockLens.style.opacity = "1";
  }, {passive:true});
  navEl.addEventListener("pointerleave", () => { dockLens.style.opacity = "0"; });
  navEl.addEventListener("click", event => {
    const button = event.target.closest("#navigation > button[data-page]");
    if (!button) return;
    if (event.detail > 0) button.blur();
    const switched = button.dataset.page !== state.page || path.length > 0;
    root(button.dataset.page);
    if (switched && !reduce()) {
      const current = navEl.querySelector('[data-page="' + state.page + '"]');
      if (current) {
        current.classList.remove("dock-pop"); void current.offsetWidth; current.classList.add("dock-pop");
        current.addEventListener("animationend", () => current.classList.remove("dock-pop"), {once:true});
      }
    }
  });
  $("settings-button").onclick = e => { if (e.detail > 0) e.currentTarget.blur(); openSettings(); };
  document.addEventListener("pointerdown", cancelPendingPreview, true);
  document.addEventListener("keydown", cancelPendingPreview, true);

  const updateButton = el("button", "", "图库有更新");
  updateButton.id = "pending-library-update"; updateButton.hidden = true;
  $("context").append(updateButton);
  let updateHideTimer = 0;
  function showLibraryUpdate(text) {
    clearTimeout(updateHideTimer);
    updateButton.classList.remove("is-leaving");
    if (text) updateButton.textContent = text;
    updateButton.hidden = false;
  }
  function hideLibraryUpdate() {
    if (updateButton.hidden) return;
    clearTimeout(updateHideTimer);
    if (reduce()) { updateButton.hidden = true; return; }
    updateButton.classList.add("is-leaving");
    updateHideTimer = setTimeout(() => { updateButton.classList.remove("is-leaving"); updateButton.hidden = true; }, 170);
  }
  updateButton.onclick = () => { hideLibraryUpdate(); header?.update(); clearSelection(); refreshLibrary(undefined, {animate:true}); };

  let polling = false;
  setInterval(async () => {
    const scope = live.current();
    if (document.hidden || polling || writing || !scope || scope.loading || scope.restoring || document.querySelector("dialog[open]")) return;
    polling = true;
    try {
      const {revision} = await HostLibrary.json("/v1/revision");
      if (scope !== live.current()) return;
      if (scope.error && scope.revision === undefined) { await refreshLibrary(); return; }
      updateButton.textContent = "图库有更新";
      if (revision > scope.revision) {
        if (scroller.scrollTop < 5 && !state.selectMode && !AlbumPopover.isOpen()) await refreshLibrary();
        else { updateButton.hidden = false; header?.update(); }
      } else if (!updateButton.hidden) { hideLibraryUpdate(); header?.update(); }
    } catch { showLibraryUpdate("主机已断开 · 重新连接"); header?.update(); }
    finally { polling = false; }
  }, 6000);

  // Single unified scroll handler coalescing tile virtualization, scrollbar sync, and next-page prefetch.
  scroller.addEventListener("scroll", () => {
    cancelPendingPreview();
    if (!scrollSyncRaf) {
      scrollSyncRaf = requestAnimationFrame(() => {
        scrollSyncRaf = 0;
        if (isGrid() && !wall.hidden) syncVisibleTiles();
        syncWallScrollbar();
        pingSbActive();
        const scope = live.current();
        if (!AlbumSettings.isOpen() && scope?.type === "photos" && !scope.done && !scope.error &&
            scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 500) {
          live.next(scope);
        }
      });
    }
  }, {passive:true});

  window.addEventListener("imtage-library-refresh", () => {
    if (AlbumSettings.isOpen()) { pendingLibraryRefresh = deferredRefresh = true; return; }
    refreshLibrary(undefined, {animate:true});
  });
  window.addEventListener("blur", cancelPendingPreview);
  $("nav-back").onclick = back;
  $("tag-heading").onclick = e => chooseFilter("include", e.currentTarget);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]") || AlbumSettings.isOpen() || AlbumPopover.isOpen() || event.target.matches("input,textarea")) return;
    if (quickFilter?.isOpen()) closeQuickFilter();
    else if (state.selectMode) clearSelection(true);
    else if (searchMorph.isOpen()) setSearch(false, true);
    else if (isInlineTagPhotos()) exitInlineTagPhotos(true);
    else if (!isGrid() && state.page === "tags" && (state.tagDraft.include.length || state.tagDraft.exclude.length)) {
      state.tagDraft = {include:[], exclude:[]};
      if (!AlbumSections.updateHostDraft?.($("section-body"), state.tagDraft)) render();
    } else if (path.length) back();
  });

  const api = {
    state, render, items, isGrid, isFavorite, reshuffle, undo, scrollWall, clearSelection, selectAll,
    favorite, recycle, refresh:refreshOnly, restore:rows => recycle(rows, false),
    requestWallRefresh(mode = "wave") {
      if (isGrid() && !wall.hidden && tiles.size > 0) enterWallTransition();
      if (mode === "wave") pendingWallWave = true; else { pendingWallAnim = mode; pendingWallWave = true; }
    },
    onQueryChanged() {
      if (isGrid()) {
        pendingScrollPlan = state.query ? {type:"top"} : {type:"restore", top:searchReturnScroll};
        enterWallTransition(); pendingWallWave = true; render({keepScroll:true});
      } else { pendingSectionAnim = "view-cards-in"; render({keepScroll:false}); }
    },
    selectFilters:kind => chooseFilter(kind),
    systemRecycle:p => hostChange("system_recycle", [p], {confirmed:true}, "已移至系统回收站"),
    customColumns:() => sessionColumns,
    changeDensity(value) {
      if (state.density === value && sessionColumns === null) return;
      sessionColumns = null; state.density = value; settings.density = value;
      window.DesktopSettings?.savePreference("density", value);
      arrange(true, state.focused);
    },
    play:(photo, play = true) => openViewer(photo, play),
    open:photo => openViewer(photo),
    setSearch, searchOpen:() => searchMorph.isOpen(),
  };

  $("undo").onclick = undo;
  header = GlassHeader.mount();
  searchMorph = SearchMorph.mount($("commands"), {onToggle:setSearch});
  window.installAlbumActions(api);
  render();
  let wallWidth = scroller.clientWidth;
  new ResizeObserver(() => {
    refreshWallInset();
    if (scroller.clientWidth !== wallWidth) { wallWidth = scroller.clientWidth; arrange(); }
  }).observe(scroller);
})();
