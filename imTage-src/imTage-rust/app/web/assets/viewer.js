(() => {
  "use strict";

  const icon = (name, size = 18) => window.albumIcon(name, size);
  const bound = (value, min, max) => Math.max(min, Math.min(max, value));
  const reducedMotion = () => window.albumReducedMotion();
  let currentSession;
  let rememberedPanelOpen = true;

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function open(options) {
    const dialog = document.getElementById("viewer");
    if (!dialog || !options.items?.length) return false;
    currentSession?.dismiss(false);
    const events = new AbortController();
    const listen = (target, type, fn, opts = {}) => target.addEventListener(type, fn, {...opts, signal: events.signal});
    const start = options.startState;
    let items = [...options.items];
    let totalCount = typeof options.totalCount === "number" ? options.totalCount : (!options.loadMore ? items.length : null);
    let countRequest;
    const numFmt = new Intl.NumberFormat("zh-CN");
    const fmtCount = n => numFmt.format(Number(n) || 0);
    const savedIndex = start && items.findIndex(p => p.id === start.id);
    let index = savedIndex >= 0 && start ? savedIndex : bound(options.index ?? 0, 0, items.length - 1);
    const entryId = start?.entryId ?? items[index].id;
    let currentPhoto = items[index];
    let seconds = [3, 5, 10].includes(options.seconds) ? options.seconds : 5;
    let playMode = Boolean(options.play), running = playMode && (items.length > 1 || Boolean(options.loadMore));
    let playOrigin = null, ended = false;
    let controls = Boolean(start?.controls);
    let panelVisible = playMode ? false : (start?.panel !== undefined ? Boolean(start.panel) : rememberedPanelOpen);
    let filmOpen = Boolean(start?.film);
    let scale = 1, offsetX = 0, offsetY = 0, fit = 1, imageWidth = 0, imageHeight = 0;
    let frame = null, request = 0, ready = false, failed = false, fullscreenOwned = false;
    let timer, hideTimer, clickTimer, draftTimer, preloadTimer, drag = null, selectedTag = null, animation, outgoingFrame = null;
    let progressAnim = null, playCycleStart = 0, playCycleMs = 0, consecutivePlayErrors = 0;
    let pendingTarget = null, navDir = 0, confirmDialogOpen = false, panelConfirmClose = null;
    let sessionZoom = { mode: "fit", scale: 1 };
    let loadMore = options.loadMore, moreRequest, busy = false;
    let loadPrevious, previousRequest;
    let sequence = new AbortController(), refreshing, refreshFailed = false, tagWrite;
    const details = new WeakMap();
    const IMAGE_CACHE_MAX = 10;
    const imageCache = new Map();
    const inflightOriginals = new Map();
    const deferredRevokeUrls = new Set();
    const prefetchControllers = new Set();
    let originalRequest;

    function isUrlInStage(url) {
      if (!url) return false;
      for (const el of stage.querySelectorAll("img.av-frame")) {
        if (el.getAttribute("src") === url || el._blobUrl === url) return true;
      }
      return false;
    }
    function safeRevokeUrl(url) {
      if (!url) return;
      if (isUrlInStage(url)) {
        deferredRevokeUrls.add(url);
        return;
      }
      URL.revokeObjectURL(url);
      deferredRevokeUrls.delete(url);
    }
    function flushDeferredRevokes() {
      for (const url of [...deferredRevokeUrls]) {
        if (!isUrlInStage(url)) {
          URL.revokeObjectURL(url);
          deferredRevokeUrls.delete(url);
        }
      }
    }
    function decodeImageElement(img) {
      const loadDone = (img.complete && img.naturalWidth > 0)
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            img.addEventListener("load", resolve, { once: true });
            img.addEventListener("error", () => reject(new Error("decode_error")), { once: true });
          });
      return loadDone.then(() => typeof img.decode === "function" ? img.decode().catch(() => {}) : undefined);
    }
    function touchImageCache(key, entry) {
      imageCache.delete(key);
      imageCache.set(key, entry);
      if (imageCache.size > IMAGE_CACHE_MAX) {
        for (const [oldKey, oldEntry] of imageCache) {
          if (oldKey === key) continue;
          if (!isUrlInStage(oldEntry.blobUrl)) {
            imageCache.delete(oldKey);
            if (oldEntry.blobUrl) safeRevokeUrl(oldEntry.blobUrl);
            if (imageCache.size <= IMAGE_CACHE_MAX) break;
          }
        }
      }
    }
    function fetchOriginalCached(item, signal, priority = "high") {
      const key = item.originalSrc || item.src;
      const hit = imageCache.get(key);
      if (hit) {
        touchImageCache(key, hit);
        return Promise.resolve(hit);
      }
      if (!item.originalSrc) {
        const probe = new Image();
        probe.src = item.src;
        return decodeImageElement(probe).then(() => {
          const entry = { key, blobUrl: null, src: item.src, w: item.w || probe.naturalWidth, h: item.h || probe.naturalHeight };
          touchImageCache(key, entry);
          return entry;
        });
      }
      if (inflightOriginals.has(key)) {
        const shared = inflightOriginals.get(key);
        if (!signal) return shared;
        return new Promise((resolve, reject) => {
          if (signal.aborted) { reject(Object.assign(new Error("Aborted"), { name: "AbortError" })); return; }
          const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          signal.addEventListener("abort", onAbort, { once: true });
          shared.then(
            val => { signal.removeEventListener("abort", onAbort); resolve(val); },
            err => { signal.removeEventListener("abort", onAbort); reject(err); }
          );
        });
      }
      const ctrl = new AbortController();
      const onCallerAbort = () => ctrl.abort();
      if (signal) {
        if (signal.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const task = (async () => {
        let blobUrl = null;
        try {
          const response = await fetch(item.originalSrc, { signal: ctrl.signal, priority });
          if (!response.ok) {
            throw Object.assign(new Error(response.status === 404 ? "原图丢失" : "暂时无法读取原图"), { problem: response.status === 404 ? "原图丢失" : "暂时无法读取原图" });
          }
          const bytes = await response.blob();
          if (ctrl.signal.aborted || currentSession !== session) {
            throw Object.assign(new Error("Aborted"), { name: "AbortError" });
          }
          blobUrl = URL.createObjectURL(bytes);
          const probe = new Image();
          probe.src = blobUrl;
          await decodeImageElement(probe);
          if (currentSession !== session) {
            URL.revokeObjectURL(blobUrl);
            throw Object.assign(new Error("Aborted"), { name: "AbortError" });
          }
          const entry = { key, blobUrl, src: blobUrl, w: item.w || probe.naturalWidth, h: item.h || probe.naturalHeight };
          touchImageCache(key, entry);
          return entry;
        } catch (err) {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
          if (err.name === "AbortError") throw err;
          if (err.problem) throw err;
          throw Object.assign(err, { problem: err.message === "decode_error" ? "无法解码原图" : "无法连接图库主机" });
        } finally {
          if (signal) signal.removeEventListener("abort", onCallerAbort);
          if (inflightOriginals.get(key) === task) inflightOriginals.delete(key);
        }
      })();
      inflightOriginals.set(key, task);
      return task;
    }
    function scheduleNeighborPreload(centerIndex) {
      clearTimeout(preloadTimer);
      if (centerIndex < 0 || !items.length) return;
      preloadTimer = setTimeout(() => {
        if (currentSession !== session || leaving) return;
        const targets = [];
        if (centerIndex + 1 < items.length) targets.push(items[centerIndex + 1]);
        else if (playMode && items.length > 1 && !loadMore) targets.push(items[0]);
        if (!playMode && centerIndex - 1 >= 0) targets.push(items[centerIndex - 1]);
        for (const neighbor of targets) {
          if (!neighbor) continue;
          const key = neighbor.originalSrc || neighbor.src;
          if (imageCache.has(key) || inflightOriginals.has(key)) continue;
          const ctrl = new AbortController();
          prefetchControllers.add(ctrl);
          fetchOriginalCached(neighbor, ctrl.signal, "low").catch(() => {}).finally(() => prefetchControllers.delete(ctrl));
        }
      }, 60);
    }
    function releaseOriginals(all = false) {
      clearTimeout(draftTimer);
      originalRequest?.abort();
      originalRequest = undefined;
      if (all) {
        clearTimeout(preloadTimer);
        for (const ctrl of prefetchControllers) ctrl.abort();
        prefetchControllers.clear();
        for (const entry of imageCache.values()) {
          if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
        }
        imageCache.clear();
        inflightOriginals.clear();
        for (const url of deferredRevokeUrls) URL.revokeObjectURL(url);
        deferredRevokeUrls.clear();
      }
    }

    dialog.setAttribute("aria-label", "照片阅读器");
    dialog.tabIndex = -1;
    dialog.classList.toggle("av-play-mode", playMode);
    dialog.innerHTML =
      '<div class="av-main">' +
      '<div class="av-workspace">' +
      '<div class="av-stage"><p class="av-error" hidden>原图丢失</p></div>' +
      '<div class="av-bottom-veil" aria-hidden="true"></div>' +
      '<div class="av-bottom"><div class="av-film-wrap"><nav class="av-film" aria-label="相邻照片"></nav></div><div class="av-dock"></div></div>' +
      '<div class="av-play-progress-track" hidden><span class="av-play-progress"></span></div>' +
      '</div>' +
      '<aside class="av-panel" aria-label="照片标签">' +
      '<div class="av-panel-inner">' +
      '<div class="av-panel-spacer"></div>' +
      '<div class="av-filter-bar" hidden><div class="av-filter-bar-head"><span class="av-filter-bar-title">当前筛选</span><button type="button" class="av-fbar-clear">清空</button></div><div class="av-filter-bar-chips"></div></div>' +
      '<div class="av-search-wrap"><div class="av-search-row"><label class="av-search">' + icon("search", 13) + '<input type="search" placeholder="筛选标签" aria-label="查找照片标签"></label></div></div>' +
      '<div class="av-panel-scroll"><div class="av-groups"></div></div>' +
      '<details class="av-meta"><summary><span class="av-meta-brief">文件信息</span>' + icon("chevron", 12) + '</summary><dl></dl></details>' +
      '</div>' +
      '<div class="av-panel-confirm" hidden aria-hidden="true">' +
      '<div class="av-panel-confirm-box" role="alertdialog" aria-modal="false" aria-labelledby="av-pconf-title" aria-describedby="av-pconf-desc">' +
      '<h3 class="av-pconf-title" id="av-pconf-title"></h3>' +
      '<p class="av-pconf-desc" id="av-pconf-desc"></p>' +
      '<div class="av-pconf-actions"><button type="button" class="av-pconf-btn av-pconf-cancel">取消</button><button type="button" class="av-pconf-btn av-pconf-danger"></button></div>' +
      '</div></div>' +
      '</aside></div>' +
      '<div class="av-top-veil" aria-hidden="true"></div>' +
      '<header class="av-topbar av-win-titlebar" role="banner" aria-label="阅读器顶栏">' +
      '<div class="av-heading"><span class="av-name"></span><span class="av-sep-dot">·</span><span class="av-count"></span></div>' +
      '<div class="av-win-drag-center"><span class="av-win-grip" aria-hidden="true"></span></div>' +
      '<div class="av-top-right"></div>' +
      '</header>';

    const get = cls => dialog.querySelector(".av-" + cls);
    const workspace = get("workspace"), stage = get("stage"), topVeil = get("top-veil"), topBar = get("topbar"), bottomVeil = get("bottom-veil"), bottom = get("bottom");
    const filmWrap = get("film-wrap"), film = get("film"), dock = get("dock");
    const progressTrack = get("play-progress-track"), progressBar = get("play-progress");
    const panel = get("panel"), panelScroll = get("panel-scroll"), searchRow = get("search-row"), search = get("search").querySelector("input");
    const filterBar = get("filter-bar"), filterBarChips = get("filter-bar-chips"), fbarClear = get("fbar-clear");
    const panelConfirm = get("panel-confirm"), pconfTitle = get("pconf-title"), pconfDesc = get("pconf-desc");
    const pconfCancel = get("pconf-cancel"), pconfDanger = get("pconf-danger");
    panel.inert = !panelVisible || playMode;
    const meta = get("meta"), metaBrief = get("meta-brief"), error = get("error");
    const photo = () => currentPhoto;
    const message = element("p", "av-feedback");
    message.setAttribute("role", "status");
    message.hidden = true;
    workspace.append(message);

    window.attachWinDrag?.(topBar);

    let feedbackTimer;
    function report(text) {
      message.getAnimations?.().forEach(a => a.cancel());
      message.textContent = text;
      message.hidden = false;
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => {
        if (reducedMotion() || !message.animate) {message.hidden = true; return;}
        message.animate(
          [{opacity: 1, transform: "translate(-50%, 0)"}, {opacity: 0, transform: "translate(-50%, 6px)"}],
          {duration: 160, easing: "ease-in"}
        ).finished.then(
          () => {if (currentSession === session) message.hidden = true;},
          () => {message.hidden = true;}
        );
      }, 4000);
    }

    function readDetails(item, force = false) {
      if (!options.loadDetails) return Promise.resolve();
      if (force) details.delete(item);
      if (!details.has(item)) {
        const pending = Promise.resolve().then(() => options.loadDetails(item, force)).catch(err => {
          if (details.get(item) === pending) details.delete(item);
          throw err;
        });
        details.set(item, pending);
      }
      return details.get(item);
    }

    function syncTagCountBadge() {
      const badge = dock.querySelector(".av-tag-count");
      if (!badge) return;
      const item = photo();
      const count = item.tagRecords ? item.tagRecords.length : (item.tags?.length || 0);
      badge.textContent = count > 0 || item.detailsVersion ? String(count) : "";
    }

    function updateDetails(saved, force = false, quiet = false) {
      const item = photo();
      if (!options.loadDetails) return;
      readDetails(item, force).then(() => {
        if (currentSession !== session || item !== photo()) return;
        syncTagCountBadge();
        if (panelVisible) {
          renderTags();
          if (saved) {
            panelScroll.scrollTop = saved.scroll || 0;
            if (document.activeElement === dialog && saved.selectedTag) focusTag(saved.selectedTag);
          }
        }
      }).catch(err => {
        if (currentSession === session && !quiet && panelVisible) report(err.message);
      });
    }

    async function morePhotos() {
      if (!loadMore) return;
      const {signal} = sequence;
      if (!moreRequest) moreRequest = (async () => {
        const rows = await loadMore(items, signal);
        if (signal.aborted) return;
        const ids = new Set(items.map(item => item.id));
        items.push(...rows.filter(item => !ids.has(item.id)));
        if (!rows.length) loadMore = undefined;
        renderTitle();
        renderFilm();
      })().finally(() => {if (!signal.aborted) moreRequest = undefined;});
      return moreRequest;
    }

    function syncViewerTotalCount() {
      if (!options.countFilter || currentSession !== session) return;
      countRequest?.abort();
      const ctrl = new AbortController();
      countRequest = ctrl;
      options.countFilter(activeInclude, activeExclude, ctrl.signal).then(res => {
        if (ctrl.signal.aborted || currentSession !== session) return;
        const n = Number(res?.count);
        if (Number.isFinite(n)) {
          totalCount = n;
          renderTitle();
        }
      }).catch(() => {});
    }

    function refreshSequence() {
      if (!options.reloadSequence || currentSession !== session) return;
      sequence.abort();
      sequence = new AbortController();
      const {signal} = sequence;
      const current = photo();
      const prevItems = items, prevIndex = index, prevLoadMore = loadMore, prevLoadPrevious = loadPrevious, prevTotal = totalCount;
      // A draft for the displayed photo can still receive its full-resolution original.
      if (pendingTarget !== null && pendingTarget !== index) {
        request++;
        pendingTarget = null;
        releaseOriginals();
      }
      if (pendingTarget !== null) pendingTarget = -1;
      items = [];
      index = -1;
      totalCount = null;
      loadMore = moreRequest = undefined;
      loadPrevious = previousRequest = undefined;
      refreshFailed = false;
      clearTimeout(timer);
      syncViewerTotalCount();
      refreshing = options.reloadSequence(current, signal).then(result => {
        if (signal.aborted) return;
        items = result.items;
        loadMore = result.loadMore;
        loadPrevious = result.loadPrevious;
        if (!loadMore && !loadPrevious) totalCount = items.length;
        index = items.findIndex(item => item.id === current.id);
        if (pendingTarget !== null) pendingTarget = index;
        if (!items.length) running = false;
      }).catch(err => {
        if (signal.aborted) return;
        refreshFailed = true;
        items = prevItems;
        index = prevIndex;
        loadMore = prevLoadMore;
        loadPrevious = prevLoadPrevious;
        totalCount = prevTotal;
        report(err.message);
      }).finally(() => {
        if (signal.aborted) return;
        refreshing = undefined;
        renderSequence();
        if (running) schedule();
      });
      renderSequence();
      return refreshing;
    }

    function renderSequence() {
      renderTitle();
      renderFilm();
      renderDock();
    }

    function editTag(item, tag, action) {
      tagWrite = options.onTagEdit(item, tag, action).then(saved => {
        if (saved !== false && currentSession === session) {
          details.delete(item);
          if (activeInclude.length || activeExclude.length || options.hasSearchQuery) refreshSequence();
        }
        return saved;
      }).finally(() => {tagWrite = undefined;});
      return tagWrite;
    }

    const setTip = (el, label, shortcut = "", opts = null) => {
      if (window.AlbumTooltip) window.AlbumTooltip.set(el, label, shortcut, opts);
      else if (el) el.removeAttribute("title");
    };

    function button(label, symbol, action, className = "", showText = false, iconSize = 17, shortcut = "") {
      const node = element("button", "av-btn" + (className ? " " + className : ""));
      node.type = "button";
      setTip(node, label, shortcut);
      node.dataset.tool = symbol;
      node.setAttribute("aria-label", label);
      node.innerHTML = icon(symbol, iconSize);
      if (showText) node.append(element("span", "", label));
      node.onclick = e => {
        if (e.detail > 0) dialog.focus({preventScroll: true});
        action(e);
      };
      return node;
    }

    function winButton(label, symbol, action, className = "") {
      const node = element("button", className);
      node.type = "button";
      setTip(node, label);
      node.setAttribute("aria-label", label);
      node.innerHTML = icon(symbol, 12);
      node.onclick = e => {
        if (e.detail > 0) dialog.focus({preventScroll: true});
        action(e);
      };
      return node;
    }

    const back = button("返回相册", "return", goBack, "av-btn-icon", false, 17, "Esc");
    get("heading").prepend(back);

    const fullscreen = button("全屏", "screen", toggleScreen, "av-btn-icon", false, 15);
    const winMin = winButton("最小化", "winMin", () => window.ipc?.postMessage("win:minimize"));
    const isMax = () => document.documentElement.dataset.maximized === "true";
    const winMax = winButton(isMax() ? "还原" : "最大化", isMax() ? "winRestore" : "winMax", () => window.ipc?.postMessage("win:toggle-max"), "av-win-max");
    const winClose = winButton("关闭", "x", () => window.ipc?.postMessage("win:close"), "av-win-close");
    const winControls = element("div", "av-win-controls");
    winControls.setAttribute("role", "group");
    winControls.setAttribute("aria-label", "窗口控制");
    winControls.append(winMin, winMax, winClose);
    get("top-right").append(fullscreen, element("span", "av-win-sep"), winControls);

    function edgeButton(label, symbol, className, delta, shortcut) {
      const btn = element("button", "av-edge-zone " + className);
      btn.type = "button";
      setTip(btn, label, shortcut);
      btn.setAttribute("aria-label", label);
      const chevron = element("span", "av-edge-chevron");
      chevron.innerHTML = icon(symbol, 22);
      btn.append(chevron);
      btn.onclick = e => {
        if (e.detail > 0) dialog.focus({preventScroll: true});
        step(delta);
      };
      return btn;
    }
    const prev = edgeButton("上一张", "back", "av-prev", -1, "←");
    const next = edgeButton("下一张", "right", "av-next", 1, "→");
    workspace.insertBefore(prev, bottom);
    workspace.insertBefore(next, bottom);

    let setAddOpen = () => {};
    let editor, addToggle, addInput;
    if (options.onTagEdit) {
      addToggle = element("button", "av-add-toggle");
      addToggle.type = "button";
      setTip(addToggle, "添加人工标签");
      addToggle.setAttribute("aria-label", "添加人工标签");
      addToggle.setAttribute("aria-expanded", "false");
      addToggle.innerHTML = icon("plus", 13);
      searchRow.append(addToggle);

      editor = element("form", "av-tag-editor");
      editor.hidden = true;
      addInput = element("input");
      addInput.placeholder = "输入人工标签，回车确认";
      addInput.setAttribute("aria-label", "添加人工标签");
      const addCancel = element("button", "av-add-cancel");
      addCancel.type = "button";
      setTip(addCancel, "收起", "Esc");
      addCancel.setAttribute("aria-label", "收起添加人工标签");
      addCancel.innerHTML = icon("x", 12);

      setAddOpen = openState => {
        const show = Boolean(openState);
        editor.hidden = !show;
        addToggle.setAttribute("aria-expanded", String(show));
        addToggle.classList.toggle("is-active", show);
        if (show) addInput.focus({preventScroll: true});
        else addInput.value = "";
      };

      addToggle.onclick = e => {
        if (e.detail > 0) dialog.focus({preventScroll: true});
        setAddOpen(editor.hidden);
      };
      addCancel.onclick = () => setAddOpen(false);
      addInput.addEventListener("keydown", e => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setAddOpen(false);
          addToggle.focus({preventScroll: true});
        }
      });
      editor.addEventListener("submit", async e => {
        e.preventDefault();
        const tag = addInput.value.trim(), item = photo();
        if (!tag || busy) {if (!tag) addInput.focus(); return;}
        busy = true; addInput.disabled = true;
        try {
          if (await editTag(item, tag, "tag_add") === false) {report("标签添加未能保存"); return;}
          if (currentSession === session && photo() === item) {
            setAddOpen(false);
            updateDetails(undefined, true);
            report("已添加标签");
          }
        } catch (err) {report(err.message);}
        finally {busy = false; addInput.disabled = false;}
      });
      editor.append(addInput, addCancel);
      get("search-wrap").append(editor);
    }

    function confirmPanelTagDelete(record) {
      panelConfirmClose?.();
      return new Promise(resolve => {
        if (!panelVisible || !dialog.open) {resolve(false); return;}
        let settled = false;
        const isManual = record.source === "manual";
        pconfTitle.textContent = isManual ? "移除人工标签？" : "屏蔽自动标签？";
        pconfDesc.textContent = isManual
          ? "确认从当前图片移除「" + record.name + "」吗？"
          : "确认在当前图片屏蔽「" + record.name + "」吗？后续仍可通过标签设置恢复。";
        pconfDanger.textContent = isManual ? "移除" : "屏蔽";
        const closeBox = result => {
          if (settled) return;
          settled = true;
          panelConfirmClose = null;
          panelConfirm.hidden = true;
          panelConfirm.setAttribute("aria-hidden", "true");
          pconfCancel.onclick = null;
          pconfDanger.onclick = null;
          panelConfirm.onclick = null;
          resolve(result);
        };
        panelConfirmClose = () => closeBox(false);
        pconfCancel.onclick = () => closeBox(false);
        pconfDanger.onclick = () => closeBox(true);
        panelConfirm.onclick = e => {if (e.target === panelConfirm) closeBox(false);};
        panelConfirm.hidden = false;
        panelConfirm.setAttribute("aria-hidden", "false");
        pconfCancel.focus({preventScroll: true});
      });
    }

    let activeInclude = [...(options.activeFilter?.include || [])];
    let activeExclude = [...(options.activeFilter?.exclude || [])];
    const tagKey = t => t.id || t.name;

    function leaveForFilter(applyFn) {
      if (leaving) return;
      leaving = true;
      clearTimeout(timer);
      clearTimeout(clickTimer);
      clearTimeout(hideTimer);
      applyFn();
      if (reducedMotion() || !dialog.animate) {
        dismiss(false);
        return;
      }
      dialog.classList.add("av-returning");
      dialog.animate(
        [{opacity: 1}, {opacity: 0}],
        {duration: 165, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "forwards"}
      ).finished.catch(() => {}).then(() => {
        if (currentSession === session) dismiss(false);
      });
    }

    function updateFilter(nextInc, nextExc) {
      if (!options.onApplyFilter) return;
      activeInclude = nextInc;
      activeExclude = nextExc;
      options.onApplyFilter(nextInc, nextExc);
      refreshSequence();
      syncFilterBar();
      renderTags();
    }

    function syncFilterBar() {
      const hasAny = activeInclude.length > 0 || activeExclude.length > 0;
      filterBar.hidden = !options.onApplyFilter || !hasAny;
      if (filterBar.hidden) return;
      filterBarChips.replaceChildren();
      const mkChip = (t, isExclude) => {
        const chip = element("span", "av-fbar-chip" + (isExclude ? " is-exclude" : ""));
        const label = element("span", "", (isExclude ? "− " : "") + t.name);
        const rem = element("button", "av-fbar-rem");
        rem.type = "button";
        const remLabel = "移除筛选「" + t.name + "」";
        setTip(rem, remLabel);
        rem.setAttribute("aria-label", remLabel);
        rem.innerHTML = icon("x", 10);
        rem.onclick = () => {
          const nextInc = isExclude ? activeInclude : activeInclude.filter(x => tagKey(x) !== tagKey(t));
          const nextExc = isExclude ? activeExclude.filter(x => tagKey(x) !== tagKey(t)) : activeExclude;
          updateFilter(nextInc, nextExc);
        };
        chip.append(label, rem);
        return chip;
      };
      activeInclude.forEach(t => filterBarChips.append(mkChip(t, false)));
      activeExclude.forEach(t => filterBarChips.append(mkChip(t, true)));
    }

    fbarClear.onclick = () => updateFilter([], []);

    function applyImmediateFilterToggle(record, isExclude) {
      const key = tagKey(record);
      const itemObj = {id: record.id || record.name, name: record.name, bookmarked: Boolean(record.bookmarked)};
      let nextInc = activeInclude;
      let nextExc = activeExclude;
      if (isExclude) {
        const has = activeExclude.some(t => tagKey(t) === key);
        nextExc = has ? activeExclude.filter(t => tagKey(t) !== key) : [...activeExclude, itemObj];
        nextInc = activeInclude.filter(t => tagKey(t) !== key);
      } else {
        const has = activeInclude.some(t => tagKey(t) === key);
        nextInc = has ? activeInclude.filter(t => tagKey(t) !== key) : [...activeInclude, itemObj];
        nextExc = activeExclude.filter(t => tagKey(t) !== key);
      }
      updateFilter(nextInc, nextExc);
    }

    function snapshot() {
      return {
        id: photo().id, entryId, index, scale, offsetX, offsetY,
        controls, panel: panelVisible, film: filmOpen,
        query: search.value, scroll: panelScroll.scrollTop, metaOpen: meta.open, selectedTag
      };
    }

    const resizeObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {if (currentSession === session && !leaving) position();})
      : null;
    resizeObserver?.observe(stage);

    function dismiss(notify = true) {
      if (currentSession !== session) return;
      currentSession = undefined;
      sequence.abort();
      countRequest?.abort();
      resizeObserver?.disconnect();
      releaseOriginals(true);
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(false);
      panelConfirmClose?.();
      request++;
      clearTimeout(timer);
      clearTimeout(hideTimer);
      clearTimeout(clickTimer);
      clearTimeout(draftTimer);
      clearTimeout(preloadTimer);
      clearTimeout(feedbackTimer);
      progressAnim?.cancel();
      progressAnim = null;
      animation?.cancel();
      for (const el of stage.querySelectorAll("img.av-frame")) el.remove();
      frame = null;
      outgoingFrame = null;
      events.abort();
      if (fullscreenOwned && document.fullscreenElement) document.exitFullscreen().catch(() => {});
      // The dialog is reused. Release filled exit effects before hiding it or notifying callers.
      for (const effect of dialog.getAnimations()) effect.cancel();
      if (dialog.open) dialog.close();
      dialog.classList.remove("av-panel-open", "av-panel-instant", "av-opening", "av-returning", "av-hud-hidden", "av-play-mode", "av-film-open");
      dialog.replaceChildren();
      if (notify) options.onClose?.();
    }

    const session = {snapshot, dismiss};
    currentSession = session;

    async function toggleFavorite() {
      const item = photo();
      if (!options.onFavorite || busy || !item) return;
      const activeSession = currentSession;
      const favBtn = dock.querySelector('[data-tool="heart"]');
      busy = true;
      if (favBtn) favBtn.disabled = true;
      try {
        const ok = await options.onFavorite(item);
        if (ok === false) report("收藏状态未能保存");
        else if (!controls) report(options.isFavorite?.(item) ? "已收藏" : "已取消收藏");
      } catch (err) {
        report(err.message);
      } finally {
        busy = false;
        if (currentSession === activeSession) renderDock();
      }
    }

    function setControls(show) {
      controls = show;
      dialog.classList.toggle("av-hud-hidden", !show);
      const hidden = !show;
      topBar.inert = hidden;
      bottom.inert = hidden;
      prev.inert = hidden;
      next.inert = hidden;
      panel.inert = !panelVisible || playMode;
      if (!show && dialog.open) stage.focus({preventScroll: true});
    }

    function activity() {
      if (!playMode || !running) return;
      setControls(true);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (running && !dialog.querySelector(".av-topbar button:hover, .av-bottom button:hover, button:focus-visible") && !window.AlbumPopover.isOpen(dialog)) {
          setControls(false);
        }
      }, 2200);
    }

    function popup(label, symbol, choices, selected, choose, showIcon = false) {
      const trigger = button(label, symbol, () => {
        const activeKey = typeof selected === "function" ? selected() : selected;
        window.AlbumPopover.open({
          anchor: trigger, container: dialog, label,
          items: choices.map(([key, name]) => ({label: name, checked: key === activeKey, run: () => choose(key)})),
          onClose: () => {if (currentSession === session && running) activity();}
        });
      }, "", true, 15);
      if (!showIcon) trigger.querySelector("svg")?.remove();
      trigger.insertAdjacentHTML("beforeend", icon("chevron", 13));
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
      return trigger;
    }

    function currentZoomChoice() {
      const nativeScale = rawScale();
      const pct = Math.round(scale * 100);
      if (Math.abs(scale - 1) < .001) return {selected: "fit", label: "适屏"};
      if (Math.abs(scale - widthScale()) < .001) return {selected: "width", label: "适宽"};
      if (Math.abs(scale - nativeScale) < .001) return {selected: "raw", label: "原始像素"};
      const matchPct = [125, 150, 200].find(p => Math.abs(pct - p) <= 1);
      return {selected: matchPct ? String(matchPct) : "", label: pct + "%"};
    }
    function applySessionZoom() {
      if (!imageWidth || !imageHeight || !stage.clientWidth || !stage.clientHeight) {
        fitFrame();
        return;
      }
      fit = Math.min(stage.clientWidth / imageWidth, stage.clientHeight / imageHeight);
      offsetX = 0; offsetY = 0;
      if (sessionZoom.mode === "fit") scale = 1;
      else if (sessionZoom.mode === "width") {
        scale = widthScale();
        offsetY = Math.max(0, (imageHeight * fit * scale - stage.clientHeight) / 2);
      } else if (sessionZoom.mode === "raw") {
        scale = rawScale();
      } else if (sessionZoom.mode === "pct") {
        scale = bound(sessionZoom.pct / 100, Math.min(.25, rawScale()), Math.max(8, rawScale()));
      } else {
        scale = bound(sessionZoom.scale || 1, Math.min(.25, rawScale()), Math.max(8, rawScale()));
      }
      position();
    }
    function syncZoomUI() {
      const btn = dock.querySelector('[data-tool="zoom"]');
      if (!btn) return;
      const zc = currentZoomChoice();
      const span = btn.querySelector("span");
      if (span) span.textContent = zc.label;
      setTip(btn, "缩放：" + zc.label, "+/-", { place: "top" });
      btn.setAttribute("aria-label", "缩放：" + zc.label);
    }
    function syncProgress(restart = false) {
      progressBar.classList.remove("av-progress-active");
      if (!playMode) {
        progressAnim?.cancel();
        progressAnim = null;
        progressTrack.hidden = true;
        return;
      }
      progressTrack.hidden = false;
      if (!running || !ready || pendingTarget !== null || refreshing || reducedMotion()) {
        if (!running || reducedMotion()) {
          progressAnim?.cancel();
          progressAnim = null;
          progressBar.style.transform = "scaleX(0)";
        }
        return;
      }
      if (!restart && progressAnim && progressAnim.playState === "running") return;
      progressAnim?.cancel();
      const duration = Math.max(100, playCycleMs || seconds * 1000);
      const elapsed = restart ? 0 : Math.max(0, Math.min(duration, performance.now() - playCycleStart));
      const fromScale = elapsed / duration;
      if (progressBar.animate) {
        progressAnim = progressBar.animate(
          [{ transform: `scaleX(${fromScale})` }, { transform: "scaleX(1)" }],
          { duration: Math.max(50, duration - elapsed), easing: "linear", fill: "forwards" }
        );
      }
    }

    let dockStructKey = "";
    const dockRefs = {};
    function renderDock() {
      dialog.classList.toggle("av-play-mode", playMode);
      const zc = currentZoomChoice();
      const getZoomSelected = () => currentZoomChoice().selected;
      const zoomChoices = [["fit","适屏"],["width","适宽"],["raw","原始像素"],["125","125%"],["150","150%"],["200","200%"]];
      const showFilmToggle = items.length > 1;
      const nextStructKey = playMode
        ? "play"
        : [Boolean(options.onFavorite), showFilmToggle, Boolean(options.onRecycle), Boolean(options.onSystemRecycle), options.recycleLabel || ""].join(":");

      const patchInPlace = () => {
        if (playMode) {
          const playState = items.length === 1 && !loadMore ? "仅一张" : running ? "播放中" : "已暂停";
          dockRefs.playStateEl.textContent = playState;
          dockRefs.playStateEl.classList.toggle("av-running", running);
          const toggleLabel = running ? "暂停" : "继续";
          const toggleIcon = running ? "pause" : "play";
          if (dockRefs.toggleBtn.dataset.tool !== toggleIcon) {
            dockRefs.toggleBtn.dataset.tool = toggleIcon;
            dockRefs.toggleBtn.innerHTML = icon(toggleIcon, 14);
            dockRefs.toggleBtn.append(element("span", "", toggleLabel));
          } else {
            const sp = dockRefs.toggleBtn.querySelector("span");
            if (sp) sp.textContent = toggleLabel;
          }
          setTip(dockRefs.toggleBtn, toggleLabel, "Space", { place: "top" });
          dockRefs.toggleBtn.setAttribute("aria-label", toggleLabel);
          dockRefs.toggleBtn.disabled = items.length <= 1 && !loadMore;
          const secLabel = seconds + " 秒";
          const secSpan = dockRefs.secBtn.querySelector("span");
          if (secSpan) secSpan.textContent = secLabel;
          setTip(dockRefs.secBtn, "切换间隔：" + secLabel, "", { place: "top" });
          dockRefs.secBtn.setAttribute("aria-label", "切换间隔：" + secLabel);
          syncZoomUI();
          syncProgress(false);
          return;
        }
        if (dockRefs.favBtn) {
          const liked = Boolean(options.isFavorite?.(photo()));
          const favLabel = liked ? "已收藏" : "收藏";
          dockRefs.favBtn.classList.toggle("av-liked", liked);
          dockRefs.favBtn.setAttribute("aria-pressed", String(liked));
          setTip(dockRefs.favBtn, liked ? "取消收藏" : "收藏", "N", { place: "top" });
          dockRefs.favBtn.setAttribute("aria-label", favLabel);
          const sp = dockRefs.favBtn.querySelector("span");
          if (sp) sp.textContent = favLabel;
          dockRefs.favBtn.disabled = busy;
        }
        dockRefs.tagsBtn.classList.toggle("is-active", panelVisible);
        dockRefs.tagsBtn.setAttribute("aria-expanded", String(panelVisible));
        dockRefs.playButton.disabled = !items.length;
        if (dockRefs.filmBtn) {
          dockRefs.filmBtn.classList.toggle("is-active", filmOpen);
          dockRefs.filmBtn.setAttribute("aria-pressed", String(filmOpen));
        }
        syncZoomUI();
        syncTagCountBadge();
        syncProgress(false);
      };

      if (dockStructKey === nextStructKey && dock.childElementCount > 0) {
        patchInPlace();
        return;
      }

      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(false);
      const focusedTool = dock.contains(document.activeElement) && document.activeElement.matches(":focus-visible") && document.activeElement.dataset.tool;
      if (focusedTool) queueMicrotask(() => {
        if (dialog.open && [dialog, document.body].includes(document.activeElement))
          dock.querySelector('[data-tool="' + focusedTool + '"]')?.focus({preventScroll: true});
      });
      dockStructKey = nextStructKey;
      dock.replaceChildren();

      if (playMode) {
        const bar = element("div", "av-slide-bar");
        const playStateEl = element("span", "av-play-state", "");
        const toggleBtn = button("暂停", "pause", togglePlay, "", true, 14, "Space");
        const secBtn = popup(seconds + " 秒", "clock", [[3,"3 秒"],[5,"5 秒"],[10,"10 秒"]], () => seconds, value => {
          seconds = value;
          options.onSeconds?.(value);
          if (running) schedule();
          renderDock();
        }, false);
        const zoomBtn = popup(zc.label, "zoom", zoomChoices, getZoomSelected, changeView, false);
        bar.append(
          playStateEl,
          toggleBtn,
          element("span", "av-divider"),
          secBtn,
          element("span", "av-divider"),
          zoomBtn,
          element("span", "av-divider"),
          button("退出播放", "x", goBack, "", true, 13, "Esc")
        );
        dock.append(bar);
        dockRefs.playStateEl = playStateEl;
        dockRefs.toggleBtn = toggleBtn;
        dockRefs.secBtn = secBtn;
        dockRefs.favBtn = null;
        dockRefs.filmBtn = null;
        patchInPlace();
        return;
      }

      const grid = element("div", "av-footer-grid");
      const leftSpacer = element("div", "av-dock-left");
      leftSpacer.setAttribute("aria-hidden", "true");

      const center = element("div", "av-dock-center");
      let favBtn = null;
      if (options.onFavorite) {
        favBtn = button("收藏", "heart", toggleFavorite, "", true, 15, "N");
        center.append(favBtn);
      }

      const tagsBtn = button("标签", "tags", e => setPanel(!panelVisible, e.detail === 0, true), panelVisible ? "is-active" : "", true, 15, "M");
      tagsBtn.setAttribute("aria-expanded", String(panelVisible));
      const countBadge = element("span", "av-tag-count");
      tagsBtn.append(countBadge);
      center.append(tagsBtn, element("span", "av-divider"));

      const zoomBtn = popup(zc.label, "zoom", zoomChoices, getZoomSelected, changeView, false);
      center.append(zoomBtn);
      const playButton = button("播放", "play", beginPlay, "", true, 14, "F5");
      setTip(playButton, "幻灯片播放", "F5", { place: "top" });
      center.append(playButton);

      const right = element("div", "av-dock-right");
      let filmBtn = null;
      if (showFilmToggle) {
        filmBtn = button("缩略胶片条", "film", () => {
          filmOpen = !filmOpen;
          renderFilm();
          renderDock();
        }, "av-btn-icon" + (filmOpen ? " is-active" : ""), false, 15);
        right.append(filmBtn);
      }
      if (options.onRecycle || options.onSystemRecycle) {
        if (showFilmToggle) right.append(element("span", "av-divider"));
        const isRestore = options.recycleLabel === "恢复";
        if (options.onRecycle) {
          const trashBtn = button(
            isRestore ? "恢复照片" : "移入回收站",
            isRestore ? "replay" : "trash",
            recycle,
            "av-btn-icon" + (isRestore ? "" : " av-danger"),
            false,
            15,
            options.onSystemRecycle ? "" : "Del"
          );
          right.append(trashBtn);
        }
        if (options.onSystemRecycle) {
          right.append(button(
            "移至系统回收站",
            "trash",
            systemRecycle,
            "av-btn-icon av-danger",
            false,
            15,
            "Del"
          ));
        }
      }

      grid.append(leftSpacer, center, right);
      dock.append(grid);
      dockRefs.favBtn = favBtn;
      dockRefs.tagsBtn = tagsBtn;
      dockRefs.playButton = playButton;
      dockRefs.filmBtn = filmBtn;
      patchInPlace();
    }

    const filmNodes = new Map();
    function renderFilm() {
      const show = filmOpen && !playMode && items.length > 1;
      filmWrap.hidden = !show;
      dialog.classList.toggle("av-film-open", show);
      if (!show) {
        film.replaceChildren();
        filmNodes.clear();
        return;
      }
      const first = Math.max(0, Math.min(index - 4, items.length - 9));
      const slice = items.slice(first, first + 9);
      const wantIds = new Set(slice.map(item => item.id));
      for (const [id, btn] of filmNodes) {
        if (!wantIds.has(id)) {
          btn.remove();
          filmNodes.delete(id);
        }
      }
      const ordered = [];
      for (let i = 0; i < slice.length; i++) {
        const item = slice[i];
        const position = first + i;
        let thumb = filmNodes.get(item.id);
        if (!thumb) {
          thumb = element("button");
          thumb.type = "button";
          const img = element("img");
          img.alt = "";
          img.draggable = false;
          img.src = item.thumb || item.src;
          thumb.append(img);
          thumb.onclick = async e => {
            if (e.detail > 0) dialog.focus({preventScroll: true});
            if (tagWrite) await tagWrite.catch(() => {});
            const {signal} = sequence;
            if (refreshing) await refreshing;
            if (signal.aborted || leaving) return;
            const clicked = thumb._item;
            const target = items.findIndex(row => row.id === clicked.id);
            if (target >= 0 && index !== target) {navDir = target > index ? 1 : -1; load(target);}
          };
          filmNodes.set(item.id, thumb);
        } else {
          const img = thumb.firstElementChild;
          const desiredSrc = item.thumb || item.src;
          if (img && img.getAttribute("src") !== desiredSrc) img.src = desiredSrc;
        }
        thumb._item = item;
        thumb.setAttribute("aria-label", loadPrevious ? item.title : "第 " + (position + 1) + " 张，" + item.title);
        if (index === position) thumb.setAttribute("aria-current", "true");
        else thumb.removeAttribute("aria-current");
        ordered.push(thumb);
      }
      const sameOrder = film.children.length === ordered.length && ordered.every((n, i) => film.children[i] === n);
      if (!sameOrder) {
        for (let i = 0; i < ordered.length; i++) {
          const node = ordered[i];
          if (film.children[i] !== node) film.insertBefore(node, film.children[i] || null);
        }
      }
      const active = film.querySelector('[aria-current="true"]');
      if (active) film.scrollLeft += active.getBoundingClientRect().left - film.getBoundingClientRect().left - (film.clientWidth - active.offsetWidth) / 2;
    }

    function renderTitle() {
      const nameEl = get("name");
      nameEl.textContent = photo().title;
      setTip(nameEl, photo().title, "", { overflow: true, place: "bottom" });
      const count = get("count");
      if (refreshing) count.textContent = "正在更新筛选…";
      else if (refreshFailed) count.textContent = "更新失败，翻页重试";
      else if (index >= 0) {
        const effectiveTotal = typeof totalCount === "number" ? Math.max(totalCount, items.length) : items.length;
        count.textContent = loadPrevious
          ? (typeof totalCount === "number" ? "共 " + fmtCount(effectiveTotal) + " 张" : "附近已载入 " + fmtCount(items.length) + " 张")
          : fmtCount(index + 1) + " / " + fmtCount(effectiveTotal);
      }
      else count.textContent = items.length ? "当前照片不在筛选结果中" : "无匹配照片";
      const backLabel = playMode ? "退出播放" : "返回相册";
      setTip(back, backLabel, "Esc", { place: "bottom" });
      back.setAttribute("aria-label", backLabel);
      fullscreen.hidden = !document.fullscreenEnabled;
      const isFull = Boolean(document.fullscreenElement);
      const fsLabel = isFull ? "退出全屏" : "全屏";
      setTip(fullscreen, fsLabel, isFull ? "Esc" : "", { place: "bottom" });
      fullscreen.setAttribute("aria-label", fsLabel);
      fullscreen.innerHTML = icon(isFull ? "shrink" : "screen", 15);
      const empty = !items.length && !refreshing && !refreshFailed;
      prev.disabled = empty || (playMode ? (items.length <= 1 && !loadPrevious) : (index === 0 && !loadPrevious));
      next.disabled = empty || (playMode ? (items.length <= 1 && !loadMore) : (index >= 0 && index === items.length - 1 && !loadMore));
    }

    function focusTag(name) {
      [...get("groups").querySelectorAll("button.av-tag-main")].find(btn => btn.dataset.tagName === name)?.focus({preventScroll: true});
    }

    function renderTags() {
      const item = photo(), groups = get("groups");
      const priorFocus = groups.contains(document.activeElement) && document.activeElement.dataset.tagName;
      const needle = search.value.trim().toLocaleLowerCase();
      const tags = item.tagRecords || Array.from(new Set(item.tags || []), name => ({name}));
      groups.replaceChildren();

      const fallbackOrder = [
        "裸露", "性行为", "性交体位", "调教与束缚", "配对与关系", "性癖与题材",
        "贴身与制服", "日常服装", "身体部位", "人物属性", "外貌与神态", "姿态与动作",
        "构图与画面", "场景与物品", "元信息", "角色与作品", "其他"
      ];
      const baseOrder = Array.isArray(item.categoryOrder) && item.categoryOrder.length
        ? item.categoryOrder
        : fallbackOrder;
      const visible = tags.filter(tag => (tag.name + " " + (tag.id || "")).toLocaleLowerCase().includes(needle));
      const sections = new Map();
      for (const tag of visible) {
        const label = tag.category || "其他";
        if (!sections.has(label)) sections.set(label, []);
        sections.get(label).push(tag);
      }
      const rankOf = cat => {
        const idx = baseOrder.indexOf(cat);
        if (idx >= 0) return idx;
        return cat === "其他" ? Number.MAX_SAFE_INTEGER : baseOrder.length;
      };
      const order = [...sections.keys()].sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b, "zh-Hans"));
      for (const label of order) {
        const records = sections.get(label);
        if (!records?.length) continue;
        const group = element("section", "av-group"), heading = element("h3");
        heading.append(element("span", "", label), element("span", "av-group-count", String(records.length)));
        const list = element("div", "av-tag-list");
        records.forEach(record => {
          const tag = record.name;
          const rKey = tagKey(record);
          const inInc = activeInclude.some(t => tagKey(t) === rKey);
          const inExc = activeExclude.some(t => tagKey(t) === rKey);
          const pct = typeof record.score === "number" ? Math.round(record.score * 100) : null;
          const tier = record.source === "manual" || record.bookmarked || (pct !== null && pct >= 85)
            ? "is-high"
            : pct === null || pct >= 65
              ? "is-mid"
              : "is-low";
          const row = element("div", "av-tag-row " + tier + (inInc ? " is-inc" : inExc ? " is-exc" : ""));
          const main = element("button", "av-tag-main", tag);
          main.type = "button";
          setTip(main, options.onApplyFilter
            ? (inInc ? "点击从筛选移出「" + tag + "」" : "点击叠加筛选「" + tag + "」")
            : ("筛选标签「" + tag + "」"));
          main.dataset.tagName = tag;
          main.disabled = !options.onTag && !options.onApplyFilter;
          main.onclick = () => {
            if (options.onApplyFilter) {
              applyImmediateFilterToggle(record, false);
              return;
            }
            if (!options.onTag) return;
            selectedTag = tag;
            const state = snapshot(), cur = photo();
            leaveForFilter(() => options.onTag(tag, cur, state, record));
          };
          row.append(main);

          const trail = element("div", "av-tag-trail");
          if (inInc || inExc) {
            trail.append(element("span", "av-tag-mark " + (inInc ? "is-inc" : "is-exc"), inInc ? "+" : "−"));
          }
          if (record.source === "manual") {
            trail.append(element("span", "av-tag-manual", "人工"));
          } else if (pct !== null) {
            trail.append(element("span", "av-tag-score", pct + "%"));
          }

          const hasFilterCtrl = Boolean(options.onApplyFilter);
          const hasBookmark = Boolean(options.onTagBookmark && record.id);
          const hasRemove = Boolean(options.onTagEdit);
          if (hasFilterCtrl || hasBookmark || hasRemove) {
            const acts = element("span", "av-tag-actions");
            if (hasFilterCtrl) {
              const incBtn = element("button", "av-tag-act" + (inInc ? " is-filter-on" : ""));
              incBtn.type = "button";
              incBtn.innerHTML = icon("plus", 12);
              const incLabel = inInc ? "取消叠加筛选" : "叠加筛选";
              setTip(incBtn, incLabel);
              incBtn.setAttribute("aria-pressed", String(inInc));
              incBtn.setAttribute("aria-label", incLabel);
              incBtn.onclick = e => {
                e.stopPropagation();
                if (e.detail > 0) dialog.focus({preventScroll: true});
                applyImmediateFilterToggle(record, false);
              };
              const excBtn = element("button", "av-tag-act" + (inExc ? " is-filter-exc" : ""));
              excBtn.type = "button";
              excBtn.innerHTML = icon("minus", 12);
              const excLabel = inExc ? "取消排除" : "排除此标签";
              setTip(excBtn, excLabel);
              excBtn.setAttribute("aria-pressed", String(inExc));
              excBtn.setAttribute("aria-label", excLabel);
              excBtn.onclick = e => {
                e.stopPropagation();
                if (e.detail > 0) dialog.focus({preventScroll: true});
                applyImmediateFilterToggle(record, true);
              };
              acts.append(incBtn, excBtn);
            }
            if (hasBookmark) {
              const star = element("button", "av-tag-act" + (record.bookmarked ? " is-bookmarked" : ""));
              star.type = "button";
              star.innerHTML = icon("star", 13);
              const starLabel = record.bookmarked ? "取消收藏此标签" : "收藏此标签";
              setTip(star, starLabel);
              star.setAttribute("aria-label", starLabel);
              star.onclick = async e => {
                e.stopPropagation();
                if (e.detail > 0) dialog.focus({preventScroll: true});
                if (busy) return;
                busy = true; star.disabled = true;
                try {
                  if (await options.onTagBookmark(item, record) === false) {report("标签收藏未能保存"); return;}
                  details.delete(item);
                  if (currentSession === session && photo() === item) {
                    const msg = record.bookmarked ? "已取消收藏标签" : "已收藏标签";
                    updateDetails(undefined, true);
                    report(msg);
                  }
                } catch (err) {report(err.message);}
                finally {busy = false; star.disabled = false;}
              };
              acts.append(star);
            }
            if (hasRemove) {
              const del = element("button", "av-tag-act is-remove");
              del.type = "button";
              del.innerHTML = icon("trash", 13);
              const action = record.source === "manual" ? "tag_clear" : "tag_block";
              const delLabel = record.source === "manual" ? "移除此人工标签" : "在这张图屏蔽此标签";
              setTip(del, delLabel);
              del.setAttribute("aria-label", delLabel);
              del.onclick = async e => {
                e.stopPropagation();
                if (e.detail > 0) dialog.focus({preventScroll: true});
                if (busy || panelConfirmClose) return;
                const confirmed = await confirmPanelTagDelete(record);
                if (!confirmed || currentSession !== session || photo() !== item) return;
                busy = true; del.disabled = true;
                try {
                  if (await editTag(item, record.id || tag, action) === false) {report("标签修改未能保存"); return;}
                  if (currentSession === session && photo() === item) {
                    updateDetails(undefined, true);
                    report(record.source === "manual" ? "已移除人工标签" : "已在该图屏蔽此标签");
                  }
                } catch (err) {report(err.message);}
                finally {busy = false; del.disabled = false;}
              };
              acts.append(del);
            }
            trail.append(acts);
          }

          row.append(trail);
          list.append(row);
        });
        group.append(heading, list);
        groups.append(group);
      }
      if (!sections.size) {
        const loading = Boolean(options.loadDetails && !item.detailsVersion && !item.tagRecords);
        groups.append(element("p", "av-empty", needle ? "没有匹配的标签" : loading ? "正在读取标签…" : "这张照片还没有标签"));
      }
      if (priorFocus) focusTag(priorFocus);
      const info = meta.querySelector("dl");
      info.replaceChildren();
      const ext = (item.title.match(/\.([A-Za-z0-9]+)$/) || [])[1];
      const format = (item.format || ext || "").toUpperCase();
      const dims = item.w && item.h ? item.w + " × " + item.h : "";
      metaBrief.textContent = [format, dims, item.sizeLabel].filter(Boolean).join(" · ") || "文件信息";
      const fields = [["文件名", item.title], ["文件夹", item.folder],
        ["尺寸", dims ? dims + " px" : ""], ["格式", format], ["大小", item.sizeLabel]];
      for (const [key, value] of fields) {
        if (value) info.append(element("dt", "", key), element("dd", "", value));
      }
    }

    function setPanel(visible, focusSearch = false, persist = true) {
      panelVisible = visible;
      if (persist && !playMode) rememberedPanelOpen = visible;
      panel.inert = !visible || playMode;
      dialog.classList.toggle("av-panel-open", visible);
      if (visible) {syncFilterBar(); renderTags(); updateDetails();}
      else {
        panelConfirmClose?.();
        setAddOpen(false);
        if (panel.contains(document.activeElement)) dialog.focus({preventScroll: true});
      }
      renderDock();
      requestAnimationFrame(() => {if (currentSession === session && !leaving) position();});
      if (focusSearch) {
        const target = visible ? search : dock.querySelector('[aria-label="标签"]');
        target?.focus({preventScroll: true});
      }
    }

    function resetDetails() {
      panelConfirmClose?.();
      search.value = "";
      setAddOpen(false);
      meta.open = false;
      panelScroll.scrollTop = 0;
      selectedTag = null;
    }

    function restore(saved) {
      if (saved.preserveSessionZoom) {
        applySessionZoom();
      } else {
        scale = saved.scale ?? 1;
        offsetX = saved.offsetX ?? 0;
        offsetY = saved.offsetY ?? 0;
        sessionZoom = Math.abs(scale - 1) < .005 ? {mode: "fit", scale: 1} : {mode: "custom", scale};
      }
      search.value = saved.query || "";
      meta.open = Boolean(saved.metaOpen);
      filmOpen = Boolean(saved.film);
      selectedTag = saved.selectedTag || null;
      setPanel(Boolean(saved.panel), false, false);
      panelScroll.scrollTop = saved.scroll || 0;
      if (panelVisible && selectedTag) focusTag(selectedTag);
      setControls(saved.controls !== false);
      renderFilm();
    }

    function position() {
      if (!frame || !imageWidth || !imageHeight || !stage.clientWidth || !stage.clientHeight) return;
      fit = Math.min(stage.clientWidth / imageWidth, stage.clientHeight / imageHeight);
      const width = imageWidth * fit, height = imageHeight * fit;
      const scaledW = width * scale, scaledH = height * scale;
      const slackX = Math.min(stage.clientWidth * 0.25, scaledW * 0.45);
      const slackY = Math.min(stage.clientHeight * 0.25, scaledH * 0.45);
      const limitX = Math.abs(scaledW - stage.clientWidth) / 2 + slackX;
      const limitY = Math.abs(scaledH - stage.clientHeight) / 2 + slackY;
      offsetX = bound(offsetX, -limitX, limitX);
      offsetY = bound(offsetY, -limitY, limitY);
      const snapped = Math.abs(scale - 1) < .001 && Math.abs(offsetX) < .5 && Math.abs(offsetY) < .5;
      frame.style.width = (snapped ? Math.round(width) : width) + "px";
      frame.style.height = (snapped ? Math.round(height) : height) + "px";
      frame.style.transform = "translate(-50%, -50%) translate(" + offsetX + "px," + offsetY + "px) scale(" + scale + ")";
      stage.classList.toggle("av-zoomed", ready);
    }

    function fitFrame() {scale = 1; offsetX = 0; offsetY = 0; position();}
    function rawScale() {return 1 / (fit * (window.devicePixelRatio || 1));}
    function widthScale() {return imageWidth ? stage.clientWidth / (imageWidth * fit) : 1;}

    function animateZoom(run) {
      const before = frame && !reducedMotion() ? getComputedStyle(frame).transform : "";
      run();
      if (frame && before && before !== "none" && !reducedMotion()) {
        animation?.cancel();
        animation = frame.animate(
          [{transform: before}, {transform: frame.style.transform}],
          {duration: 200, easing: "cubic-bezier(.22, 1, .36, 1)"}
        );
      }
    }

    function changeView(value) {
      if (!ready) return;
      animation?.cancel();
      animateZoom(() => {
        fitFrame();
        if (value === "raw") {
          scale = rawScale();
          sessionZoom = {mode: "raw", scale};
        } else if (value === "width") {
          scale = widthScale();
          offsetY = Math.max(0, (imageHeight * fit * scale - stage.clientHeight) / 2);
          sessionZoom = {mode: "width", scale};
        } else if (value === "125" || value === "150" || value === "200") {
          scale = bound(Number(value) / 100, Math.min(.25, rawScale()), Math.max(8, rawScale()));
          sessionZoom = {mode: "pct", pct: Number(value)};
        } else {
          sessionZoom = {mode: "fit", scale: 1};
        }
        position();
      });
      renderDock();
    }

    function zoomAt(factor, clientX, clientY) {
      if (!ready) return;
      animation?.cancel();
      removeStaleFrames(frame);
      const rect = stage.getBoundingClientRect(), before = scale;
      scale = bound(factor, Math.min(.25, rawScale()), Math.max(8, rawScale()));
      if (Math.abs(scale - 1) < .005) {
        scale = 1;
        offsetX = 0;
        offsetY = 0;
        sessionZoom = {mode: "fit", scale: 1};
      } else {
        const ratio = scale / before, x = clientX - rect.left - rect.width / 2, y = clientY - rect.top - rect.height / 2;
        offsetX = x - (x - offsetX) * ratio;
        offsetY = y - (y - offsetY) * ratio;
        sessionZoom = {mode: "custom", scale};
      }
      position();
      syncZoomUI();
    }

    function removeStaleFrames(keepEl) {
      for (const el of stage.querySelectorAll("img.av-frame")) {
        if (el !== keepEl) el.remove();
      }
      if (outgoingFrame && outgoingFrame !== keepEl) outgoingFrame = null;
      flushDeferredRevokes();
    }

    function arrival(fromTile, dissolve = false) {
      const dir = navDir;
      navDir = 0;
      const wasOpening = dialog.classList.contains("av-opening");
      if (reducedMotion() || !frame?.animate) {
        dialog.classList.remove("av-opening");
        removeStaleFrames(frame);
        return;
      }
      const dest = frame.getBoundingClientRect(), src = options.sourceElement?.getBoundingClientRect();
      if (fromTile && src?.width > 0 && src?.height > 0 && dest.width > 0) {
        removeStaleFrames(frame);
        dialog.classList.remove("av-opening");
        const ratio = Math.max(src.width / dest.width, src.height / dest.height);
        const dx = src.left + src.width / 2 - dest.left - dest.width / 2;
        const dy = src.top + src.height / 2 - dest.top - dest.height / 2;
        const cropX = Math.max(0, (100 - src.width / (ratio * dest.width) * 100) / 2);
        const cropY = Math.max(0, (100 - src.height / (ratio * dest.height) * 100) / 2);
        dialog.animate([{backgroundColor: "transparent"}, {backgroundColor: "#08080a"}], {duration: 240, easing: "cubic-bezier(.22, 1, .36, 1)"});
        if (controls) {
          topVeil.animate([{opacity: 0}, {opacity: 1}], {duration: 220, delay: 40, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards"});
          topBar.animate([{opacity: 0}, {opacity: 1}], {duration: 220, delay: 40, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards"});
          bottomVeil.animate([{opacity: 0}, {opacity: 1}], {duration: 220, delay: 40, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards"});
          bottom.animate([{opacity: 0}, {opacity: 1}], {duration: 220, delay: 40, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards"});
        }
        if (panelVisible) {
          panel.animate([{opacity: 0, transform: "translateX(16px)"}, {opacity: 1, transform: "none"}], {duration: 240, easing: "cubic-bezier(.22, 1, .36, 1)"});
        }
        animation = frame.animate(
          [{transform: "translate(-50%,-50%) translate(" + dx + "px," + dy + "px) scale(" + ratio + ")", clipPath: "inset(" + cropY + "% " + cropX + "%)"},
           {transform: frame.style.transform, clipPath: "inset(0%)"}],
          {duration: 240, easing: "cubic-bezier(.2,.75,.25,1)"}
        );
      } else if (wasOpening) {
        removeStaleFrames(frame);
        dialog.classList.remove("av-opening");
        dialog.animate([{opacity: 0}, {opacity: 1}], {duration: 200, easing: "cubic-bezier(.22, 1, .36, 1)"});
      } else if (dissolve && outgoingFrame) {
        dialog.classList.remove("av-opening");
        const old = outgoingFrame;
        outgoingFrame = null;
        // 旧图前 40% 保持 opacity:1 垫底防漏黑，后半段平滑淡出以柔和消除不同画幅边缘
        const oldFade = old.animate(
          [{opacity: 1}, {opacity: 1, offset: .4}, {opacity: 0}],
          {duration: 340, easing: "linear", fill: "forwards"}
        );
        const zoomStart = Math.abs(scale - 1) < .001 ? " scale(1.014)" : "";
        animation = frame.animate(
          [{opacity: 0, transform: frame.style.transform + zoomStart}, {opacity: 1, transform: frame.style.transform}],
          {duration: 340, easing: "cubic-bezier(.22, 1, .36, 1)"}
        );
        Promise.allSettled([animation.finished, oldFade.finished]).finally(() => {
          old.remove();
          flushDeferredRevokes();
        });
      } else if (outgoingFrame) {
        dialog.classList.remove("av-opening");
        const old = outgoingFrame;
        outgoingFrame = null;
        const cs = getComputedStyle(dialog);
        const num = (name, fallback) => { const v = parseFloat(cs.getPropertyValue(name)); return Number.isFinite(v) && v > 0 ? v : fallback; };
        const pageMs = Math.min(220, num('--av-page-ms', 210)), pageShift = Math.min(20, num('--av-page-shift', 18));
        const slide = dir ? " translateX(" + (dir * pageShift) + "px)" : "";
        const oldFade = old.animate(
          [{opacity: 1}, {opacity: 1, offset: .42}, {opacity: 0}],
          {duration: pageMs, easing: "linear", fill: "forwards"}
        );
        animation = frame.animate(
          [{opacity: 0, transform: frame.style.transform + slide}, {opacity: 1, transform: frame.style.transform}],
          {duration: pageMs, easing: "cubic-bezier(.22, 1, .36, 1)"}
        );
        Promise.allSettled([animation.finished, oldFade.finished]).finally(() => {
          old.remove();
          flushDeferredRevokes();
        });
      } else {
        dialog.classList.remove("av-opening");
        removeStaleFrames(frame);
        animation = frame.animate([{opacity: 0}, {opacity: 1}], {duration: 180, easing: "cubic-bezier(.22, 1, .36, 1)"});
      }
    }

    function load(target, saved, fromTile = false) {
      panelConfirmClose?.();
      clearTimeout(timer);
      clearTimeout(clickTimer);
      releaseOriginals(false);
      const dissolve = playMode && running && !fromTile && !saved;
      const token = ++request, item = target < 0 ? saved.photo : items[target];
      if (!item) return;
      pendingTarget = target;
      let draft = null;
      let committed = false;

      function createFrameElement(srcUrl, blobUrl = null) {
        const el = new Image();
        el.className = "av-frame";
        el.alt = item.title;
        el.draggable = false;
        if (blobUrl) el._blobUrl = blobUrl;
        el.src = srcUrl;
        return el;
      }

      function swapFrame(nextImg, preserveOutgoing) {
        if (preserveOutgoing && frame && frame.isConnected && !reducedMotion()) {
          for (const el of stage.querySelectorAll("img.av-frame")) {
            if (el !== frame) el.remove();
          }
          outgoingFrame = frame;
          stage.insertBefore(nextImg, error);
        } else {
          stage.insertBefore(nextImg, error);
          removeStaleFrames(nextImg);
        }
        frame = nextImg;
      }

      function mountDraft(draftImg) {
        if (committed || token !== request || currentSession !== session || pendingTarget === null) return;
        animation?.cancel();
        swapFrame(draftImg, Boolean(frame && !fromTile && !saved));
        draft = draftImg;
        index = pendingTarget;
        currentPhoto = item;
        error.hidden = true;
        ready = true;
        failed = false;
        imageWidth = item.w || draftImg.naturalWidth;
        imageHeight = item.h || draftImg.naturalHeight;
        if (!saved) applySessionZoom(); else fitFrame();
        resetDetails();
        if (saved) {restore(saved); position();} else if (panelVisible) {renderTags(); updateDetails();}
        renderTitle();
        renderFilm();
        renderDock();
        updateDetails(undefined, false, true);
        if (!saved) arrival(fromTile, dissolve);
      }

      function handleFailure(problem = "原图丢失") {
        if (committed || token !== request || currentSession !== session) return;
        committed = true;
        clearTimeout(draftTimer);
        const positionInResults = pendingTarget;
        pendingTarget = null;
        dialog.classList.remove("av-opening");
        error.textContent = problem;
        if (playMode && running && items.length > 1) {
          consecutivePlayErrors++;
          if (consecutivePlayErrors < items.length) {
            report(problem + "，自动跳过下一张");
            renderDock();
            timer = setTimeout(() => {
              if (currentSession === session && playMode && running) step(1, true);
            }, 1200);
            return;
          }
          running = false;
          report("当前列表照片均无法加载，已停止播放");
        }
        if (problem !== "原图丢失" && draft) {
          failed = true;
          error.hidden = true;
          setControls(true);
          renderDock();
          report(problem + "，当前显示预览图");
          return;
        }
        animation?.cancel();
        index = positionInResults;
        currentPhoto = item;
        ready = false;
        failed = true;
        removeStaleFrames(null);
        frame = null;
        error.hidden = false;
        stage.classList.remove("av-zoomed");
        setControls(true);
        if (!saved) applySessionZoom(); else fitFrame();
        resetDetails();
        if (saved) {restore(saved); position();}
        else if (panelVisible) {renderTags(); updateDetails();}
        if (saved?.panel) updateDetails(saved);
        renderTitle();
        renderFilm();
        renderDock();
      }

      function commitSuccess(entry, decodedImg) {
        if (committed || token !== request || currentSession !== session) return;
        committed = true;
        clearTimeout(draftTimer);
        consecutivePlayErrors = 0;
        const positionInResults = pendingTarget;
        pendingTarget = null;

        // 若此前已展示了同张照片的缩略图/预览图，则原地无黑底覆盖升级为原图
        if (draft && frame === draft) {
          const old = draft;
          const upgradeIn = () => {
            if (token !== request || currentSession !== session || frame !== old) return;
            decodedImg.style.cssText = old.style.cssText;
            stage.insertBefore(decodedImg, error);
            frame = decodedImg;
            if (reducedMotion() || !decodedImg.animate) {
              old.remove();
              flushDeferredRevokes();
              return;
            }
            const fade = decodedImg.animate(
              [{opacity: 0}, {opacity: 1}],
              {duration: 180, easing: "cubic-bezier(.22, 1, .36, 1)"}
            );
            fade.finished.catch(() => {}).finally(() => {
              old.remove();
              flushDeferredRevokes();
            });
          };
          if (animation && animation.playState === "running") animation.finished.catch(() => {}).then(upgradeIn);
          else upgradeIn();
          scheduleNeighborPreload(index);
          if (running) schedule();
          return;
        }

        animation?.cancel();
        index = positionInResults;
        currentPhoto = item;
        ready = true;
        failed = false;
        swapFrame(decodedImg, Boolean(frame && !fromTile && !saved));
        error.hidden = true;
        imageWidth = entry.w || item.w || decodedImg.naturalWidth;
        imageHeight = entry.h || item.h || decodedImg.naturalHeight;
        if (!saved) applySessionZoom(); else fitFrame();
        resetDetails();
        if (saved) {restore(saved); position();}
        else if (panelVisible) {renderTags(); updateDetails();}
        if (saved?.panel) updateDetails(saved);
        renderTitle();
        renderFilm();
        renderDock();
        updateDetails(undefined, false, true);
        if (!saved) arrival(fromTile, dissolve);
        scheduleNeighborPreload(index);
        if (running) schedule();
      }

      const cacheKey = item.originalSrc || item.src;
      const cached = imageCache.get(cacheKey);
      if (cached) {
        touchImageCache(cacheKey, cached);
        const imgEl = createFrameElement(cached.src, cached.blobUrl);
        decodeImageElement(imgEl).then(
          () => commitSuccess(cached, imgEl),
          () => handleFailure("无法解码原图")
        );
        return;
      }

      // 进入大图时（fromTile）：先用已缓存的瓦片缩略图解码后立刻完成共享元素展开，再后台无缝覆盖升级原图
      if (fromTile && item.originalSrc && options.sourceElement) {
        const thumbImg = createFrameElement(item.src);
        decodeImageElement(thumbImg).then(() => mountDraft(thumbImg), () => {});
      } else if (!fromTile && item.originalSrc) {
        // 手动/播放切图且原图未命中缓存：120ms 阈值内优先直切原图；超时才回退 512px /preview 避免长等待
        draftTimer = setTimeout(() => {
          if (committed || token !== request || currentSession !== session) return;
          const previewUrl = item.previewSrc || item.src;
          if (!previewUrl) return;
          const previewImg = createFrameElement(previewUrl);
          decodeImageElement(previewImg).then(() => mountDraft(previewImg), () => {});
        }, 120);
      }

      originalRequest = new AbortController();
      fetchOriginalCached(item, originalRequest.signal, "high").then(async entry => {
        if (committed || token !== request || currentSession !== session) return;
        const imgEl = createFrameElement(entry.src, entry.blobUrl);
        await decodeImageElement(imgEl);
        commitSuccess(entry, imgEl);
      }).catch(err => {
        if (err.name === "AbortError") return;
        handleFailure(err.problem || "暂时无法读取原图");
      });
    }

    function schedule() {
      clearTimeout(timer);
      if (running && ready && pendingTarget === null && !refreshing) {
        playCycleStart = performance.now();
        playCycleMs = seconds * 1000;
        syncProgress(true);
        timer = setTimeout(() => step(1, true), playCycleMs);
      } else {
        syncProgress(false);
      }
    }

    function pause() {
      if (!playMode) return;
      running = false;
      clearTimeout(timer);
      clearTimeout(hideTimer);
      progressAnim?.cancel();
      progressAnim = null;
      if (pendingTarget !== null && frame) {request++; pendingTarget = null; releaseOriginals(false);}
      setControls(true);
      renderDock();
    }

    function togglePlay() {
      if (!playMode || (items.length <= 1 && !loadMore)) return;
      if (running) {pause(); return;}
      running = true;
      failed = false;
      consecutivePlayErrors = 0;
      ended = false;
      if (!ready && items.length) load(bound(index, 0, items.length - 1));
      else schedule();
      renderDock();
      activity();
    }

    function beginPlay() {
      if (playMode || !ready || !items.length || tagWrite) return;
      playOrigin = {...snapshot(), photo:photo()};
      setPanel(false, false, false);
      playMode = true;
      running = items.length > 1 || Boolean(loadMore);
      ended = false;
      consecutivePlayErrors = 0;
      setControls(true);
      renderTitle();
      renderFilm();
      renderDock();
      if (index < 0) load(0);
      else schedule();
      activity();
    }

    async function step(direction, automatic = false, retryCursor = true) {
      if (tagWrite) await tagWrite.catch(() => {});
      if (currentSession !== session || leaving) return;
      if (refreshFailed) refreshSequence();
      const {signal} = sequence;
      const ticket = request;
      if (refreshing) await refreshing;
      const outdated = () => signal.aborted || request !== ticket || leaving || (automatic && !running);
      if (outdated() || !items.length) return;
      const baseIndex = pendingTarget ?? index;
      const needPrevious = direction < 0 && baseIndex === 0 && loadPrevious;
      if (needPrevious || (direction > 0 && baseIndex === items.length - 1 && loadMore)) {
        try {
          if (!needPrevious) await morePhotos();
          else {
            if (!previousRequest) previousRequest = loadPrevious(items[0], signal).then(page => {
              if (signal.aborted) return;
              const current = photo(), pending = items[pendingTarget];
              items.unshift(...page.rows);
              index = items.indexOf(current);
              if (pending) pendingTarget = items.indexOf(pending);
              if (!page.hasPrevious) loadPrevious = undefined;
              renderSequence();
            }).finally(() => {if (!signal.aborted) previousRequest = undefined;});
            await previousRequest;
          }
        }
        catch (err) {
          if (outdated()) return;
          if (err.code === "reader_changed" && retryCursor) {
            refreshSequence();
            return step(direction, automatic, false);
          }
          report(err.message);
          if (automatic && playMode && running) {
            if (items.length > 1) {
              navDir = 1;
              load(0);
            } else {
              schedule();
            }
          }
          return;
        }
        if (outdated()) return;
      }
      const curPos = pendingTarget ?? index;
      let target;
      if (playMode && items.length > 1) {
        if (direction > 0 && curPos >= items.length - 1 && !loadMore) target = 0;
        else if (direction < 0 && curPos <= 0 && !loadPrevious) target = items.length - 1;
        else target = bound(curPos + direction, 0, items.length - 1);
      } else {
        target = bound(curPos + direction, 0, items.length - 1);
      }
      if (target !== index) {
        ended = false;
        navDir = direction;
        load(target);
      } else if (playMode && running && items.length > 1) {
        schedule();
      }
    }

    function confirmViewerTrash(item) {
      return new Promise(resolve => {
        if (!dialog.open || confirmDialogOpen) {resolve(false); return;}
        confirmDialogOpen = true;
        let decided = false;
        const confirmEl = element("dialog", "av-confirm-dialog");
        confirmEl.setAttribute("aria-label", "确认移入回收站");
        const box = element("div", "av-confirm-panel");
        const title = element("h3", "", "移入回收站？");
        const desc = element("p", "", "确定将「" + item.title + "」移入应用回收站吗？原图仍保留在硬盘中，可随时在回收站恢复。");
        const row = element("div", "av-confirm-actions");
        const cancelBtn = element("button", "av-confirm-btn", "取消");
        cancelBtn.type = "button";
        const okBtn = element("button", "av-confirm-btn av-confirm-danger", "移入回收站");
        okBtn.type = "button";
        const finish = result => {
          if (decided) return;
          decided = true;
          if (confirmEl.open) confirmEl.close();
          confirmDialogOpen = false;
          dialog.focus({preventScroll: true});
          resolve(result);
        };
        cancelBtn.onclick = () => finish(false);
        okBtn.onclick = () => finish(true);
        let backdropDown = false;
        confirmEl.addEventListener("pointerdown", e => {backdropDown = e.target === confirmEl;});
        confirmEl.addEventListener("click", e => {
          if (backdropDown && e.target === confirmEl) finish(false);
          backdropDown = false;
        });
        confirmEl.addEventListener("cancel", e => {e.preventDefault(); e.stopPropagation(); finish(false);});
        confirmEl.addEventListener("close", () => {
          confirmEl.remove();
          if (!decided) finish(false);
        }, {once: true});
        row.append(cancelBtn, okBtn);
        box.append(title, desc, row);
        confirmEl.append(box);
        dialog.append(confirmEl);
        confirmEl.showModal();
        cancelBtn.focus({preventScroll: true});
      });
    }

    async function systemRecycle() {
      if (!options.onSystemRecycle || busy || confirmDialogOpen || playMode) return;
      const item = photo();
      busy = true;
      try {if (await options.onSystemRecycle(item) === false) {report("照片未能移至系统回收站"); return;}}
      catch (err) {report(err.message); return;}
      finally {busy = false;}
      if (currentSession !== session) return;
      await removeFromSequence(item);
      report("已移至系统回收站");
    }

    async function recycle() {
      if (!options.onRecycle || busy || confirmDialogOpen || playMode) return;
      const item = photo();
      if (options.recycleLabel !== "恢复") {
        const ok = await confirmViewerTrash(item);
        if (!ok || currentSession !== session) return;
      }
      busy = true;
      try {if (await options.onRecycle(item) === false) {report("照片操作未能完成"); return;}}
      catch (err) {report(err.message); return;}
      finally {busy = false;}
      if (currentSession !== session) return;
      await removeFromSequence(item);
    }

    async function removeFromSequence(item) {
      while (refreshing) {
        await refreshing;
        if (currentSession !== session) return;
      }
      const target = items.findIndex(row => row.id === item.id);
      const pending = pendingTarget === null ? null : items[pendingTarget];
      if (target >= 0) {
        items.splice(target, 1);
        if (typeof totalCount === "number") totalCount = Math.max(items.length, totalCount - 1);
      }
      if (!items.length) {dismiss(); return;}
      index = items.indexOf(photo());
      if (pending) pendingTarget = items.indexOf(pending);
      if (photo().id === item.id) load(bound(target, 0, items.length - 1));
      else if (pending?.id === item.id) {
        request++;
        pendingTarget = null;
        releaseOriginals();
      }
      renderSequence();
    }

    async function toggleScreen() {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else {await document.documentElement.requestFullscreen(); fullscreenOwned = true;}
      } catch {renderTitle();}
    }

    let leaving = false;
    function returnToWall() {
      if (leaving) return;
      if (reducedMotion() || !frame || !ready) {dismiss(); return;}
      leaving = true;
      clearTimeout(timer); clearTimeout(clickTimer); clearTimeout(hideTimer);
      const tile = options.sourceElement;
      const dest = tile?.getBoundingClientRect(), box = frame.getBoundingClientRect(), view = stage.getBoundingClientRect();
      const sameTile = photo().id === entryId && tile?.isConnected && tile.dataset.id === entryId && dest.width && dest.height;
      const timing = {duration: sameTile ? 200 : 145, easing: "cubic-bezier(.22,.72,.21,1)", fill: "forwards"};
      let closing;
      if (sameTile && box.width && box.height) {
        const ratio = Math.max(dest.width / box.width, dest.height / box.height);
        const x = dest.left + dest.width / 2 - view.left - view.width / 2;
        const y = dest.top + dest.height / 2 - view.top - view.height / 2;
        const cropX = 50 * (1 - dest.width / (box.width * ratio)), cropY = 50 * (1 - dest.height / (box.height * ratio));
        const startTransform = getComputedStyle(frame).transform;
        animation?.cancel();
        if (controls) {
          topVeil.animate([{opacity: 1}, {opacity: 0}], timing);
          topBar.animate([{opacity: 1}, {opacity: 0}], timing);
          bottomVeil.animate([{opacity: 1}, {opacity: 0}], timing);
          bottom.animate([{opacity: 1}, {opacity: 0}], timing);
        }
        if (panelVisible) panel.animate([{opacity: 1}, {opacity: 0}], timing);
        dialog.animate([{backgroundColor: "#08080a"}, {backgroundColor: "transparent"}], timing);
        dialog.classList.add("av-returning");
        closing = frame.animate(
          [{transform: startTransform, clipPath: "inset(0%)"},
           {transform: "translate(-50%,-50%) translate(" + x + "px," + y + "px) scale(" + scale * ratio + ")", clipPath: "inset(" + cropY + "% " + cropX + "%)"}],
          timing
        );
      } else {
        dialog.classList.add("av-returning");
        closing = dialog.animate([{opacity: 1}, {opacity: 0}], timing);
      }
      closing.finished.catch(() => {}).then(() => {
        if (currentSession !== session) return;
        dismiss();
      });
    }

    function goBack() {
      if (playMode && playOrigin) {
        const saved = {...playOrigin, preserveSessionZoom: true};
        pause();
        playMode = false;
        playOrigin = null;
        ended = false;
        const savedIdx = items.findIndex(item => item.id === saved.id);
        load(savedIdx, saved);
      } else returnToWall();
    }

    function escape() {
      if (panelConfirmClose) {panelConfirmClose(); return;}
      if (editor && !editor.hidden) {setAddOpen(false); return;}
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(true);
      else if (document.fullscreenElement) {document.exitFullscreen().catch(() => {});}
      else if (panelVisible) setPanel(false, true, false);
      else goBack();
    }

    listen(dialog, "cancel", e => {e.preventDefault(); escape();});
    listen(dialog, "close", () => {if (!dialog.open) dismiss();});
    listen(document, "keydown", event => {
      if (currentSession !== session || !dialog.open || confirmDialogOpen || event.defaultPrevented || event.isComposing || window.AlbumPopover.isOpen(dialog)) return;
      if (event.key === "Escape") {event.preventDefault(); event.stopPropagation(); escape(); return;}
      if (panelConfirmClose) return;
      if (event.target?.closest?.("input,textarea,select,[contenteditable=true]")) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (!playMode && (event.key === "m" || event.key === "M")) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) setPanel(!panelVisible, false, true);
        return;
      }
      if (!playMode && (event.key === "n" || event.key === "N")) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) toggleFavorite();
        return;
      }
      if (!playMode && (event.key === "h" || event.key === "H")) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) setControls(!controls);
        return;
      }
      if (event.code === "Space" && playMode) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) togglePlay();
        return;
      }
      const centerZoom = factor => {
        const r = stage.getBoundingClientRect();
        animateZoom(() => zoomAt(factor, r.left + r.width / 2, r.top + r.height / 2));
      };
      const canPanY = ready && imageHeight * fit * scale > stage.clientHeight + 1;
      const panStep = 120;
      if (event.key === "ArrowLeft") {
        event.preventDefault(); event.stopPropagation(); step(-1); return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault(); event.stopPropagation(); step(1); return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault(); event.stopPropagation();
        if (canPanY) { offsetY += panStep; position(); } else step(-1);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault(); event.stopPropagation();
        if (canPanY) { offsetY -= panStep; position(); } else step(1);
        return;
      }
      if (event.key === "F5") {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) beginPlay();
        return;
      }
      if (event.key === "Delete" && !playMode && (options.onSystemRecycle || options.onRecycle)) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) {
          if (options.onSystemRecycle) systemRecycle();
          else recycle();
        }
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault(); event.stopPropagation();
        centerZoom(scale * 1.25);
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault(); event.stopPropagation();
        centerZoom(scale / 1.25);
      }
    }, {capture: true});

    listen(search, "input", () => {renderTags(); panelScroll.scrollTop = 0;});

    listen(stage, "wheel", e => {
      e.preventDefault();
      if (e.shiftKey) {
        offsetY -= (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 16 : 1);
        position();
      } else {
        const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
        zoomAt(scale * Math.exp(-bound(delta, -280, 280) * .0018), e.clientX, e.clientY);
      }
    }, {passive: false});
    stage.tabIndex = -1;
    listen(stage, "pointerdown", e => {
      if (e.button !== 0 && e.button !== 1) return;
      e.preventDefault();
      drag = {id: e.pointerId, x: e.clientX, y: e.clientY, offsetX, offsetY, moved: false, button: e.button};
      stage.setPointerCapture(e.pointerId);
      stage.focus({preventScroll: true});
    });
    listen(dialog, "pointermove", activity);
    listen(stage, "pointermove", e => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!drag.moved) {
        animation?.cancel(); clearTimeout(clickTimer);
        removeStaleFrames(frame);
        stage.classList.add("av-dragging");
      }
      drag.moved = true;
      offsetX = drag.offsetX + dx; offsetY = drag.offsetY + dy;
      position();
    });
    listen(stage, "pointerup", e => {
      if (!drag || e.pointerId !== drag.id) return;
      const tap = !drag.moved && drag.button === 0;
      drag = null;
      stage.classList.remove("av-dragging");
      if (tap) {
        clearTimeout(clickTimer);
        clickTimer = setTimeout(() => {
          if (panelVisible && matchMedia("(max-width: 740px)").matches) setPanel(false);
          else {
            setControls(!controls);
            if (controls && playMode && running) activity();
          }
        }, 230);
      }
    });
    listen(stage, "pointercancel", () => {drag = null; stage.classList.remove("av-dragging");});
    listen(stage, "dblclick", e => {
      e.preventDefault();
      clearTimeout(clickTimer);
      animateZoom(() => {
        if (Math.abs(scale - 1) > .01 || Math.hypot(offsetX, offsetY) > 6) {
          fitFrame();
          sessionZoom = {mode: "fit", scale: 1};
          syncZoomUI();
        } else {
          zoomAt(2, e.clientX, e.clientY);
        }
      });
    });
    listen(document, "fullscreenchange", () => {if (!document.fullscreenElement) fullscreenOwned = false; renderTitle();});
    listen(window, "resize", () => {position(); if (!window.AlbumPopover.isOpen(dialog)) renderDock();});

    if (!start && !reducedMotion()) dialog.classList.add("av-opening");
    if (panelVisible) {
      dialog.classList.add("av-panel-instant", "av-panel-open");
      panel.inert = false;
    }
    setControls(controls);
    dialog.showModal();
    dialog.focus({preventScroll: true});
    if (panelVisible) {
      syncFilterBar();
      renderTags();
      updateDetails();
      void stage.offsetWidth;
      requestAnimationFrame(() => dialog.classList.remove("av-panel-instant"));
    } else {
      syncFilterBar();
    }
    renderTitle();
    renderDock();
    if (totalCount === null) syncViewerTotalCount();
    load(index, start, !start);
    activity();
    return true;
  }

  window.AlbumViewer = {open, snapshot: () => currentSession?.snapshot(), close: () => currentSession?.dismiss()};
})();
