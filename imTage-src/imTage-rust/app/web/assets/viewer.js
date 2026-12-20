(() => {
  "use strict";

  const { el: element, clamp: bound, fmtNum: fmtCount, confirmDialog } = window.AlbumUI;
  const icon = (name, size = 18) => window.albumIcon(name, size);
  const iconNode = (name, size = 18) => window.albumIconNode(name, size);
  const reducedMotion = () => window.albumReducedMotion();
  const wz = (w, z) => (window.Glisse?.wz ? window.Glisse.wz(w, z) : [w * w, 2 * z * w]);
  const stepSpring = (val, vel, tgt, k, c, dt, out) => window.Glisse.stepSpring(val, vel, tgt, k, c, dt, out);
  let currentSession;
  let rememberedPanelOpen = true;

  function createTint(source) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.filter = "blur(5px) saturate(1.85)";
    ctx.drawImage(source, -4, -4, 72, 72);
    return canvas;
  }

  // During double-click detection, only reuse pixels the wall has loaded.
  // Selecting a tile must not start an original download.
  let prepared = null;
  function prepare(tile) {
    const img = tile.querySelector("img");
    prepared = null;
    if (!img?.complete || !img.naturalWidth || !img.currentSrc) return;
    try {
      prepared = { src: img.currentSrc, tint: createTint(img) };
    } catch { /* A recycled tile can lose its source during the click. */ }
  }

  function open(options) {
    const dialog = document.getElementById("viewer");
    if (!dialog || !options.items?.length) return false;
    currentSession?.dismiss(false);

    // Read the tile before the modal changes focus and invalidates layout.
    const tile = options.sourceElement;
    const sourceCard = tile?.closest(".ol-card") || tile;
    const sourceImg = tile?.querySelector("img");
    const sourceTint = prepared?.src === sourceImg?.currentSrc ? prepared?.tint : null;
    prepared = null;
    const sourceRect = (sourceImg || tile)?.getBoundingClientRect();
    const sourceStyle = sourceImg && getComputedStyle(sourceImg);
    const sourceContain = sourceStyle?.objectFit === "contain";
    const sourceTop = sourceStyle?.objectPosition.endsWith(" 0%");
    const sourceRadius = tile ? parseFloat(getComputedStyle(tile).borderRadius) || 8 : 0;

    const events = new AbortController();
    const listen = (target, type, fn, opts = {}) => target.addEventListener(type, fn, { ...opts, signal: events.signal });

    let items = [...options.items];
    let totalCount = typeof options.totalCount === "number" ? options.totalCount : (!options.loadMore ? items.length : null);
    let countRequest;
    let index = bound(options.index ?? 0, 0, items.length - 1);
    const entryId = items[index].id;
    let currentPhoto = items[index];
    let seconds = [3, 5, 10].includes(options.seconds) ? options.seconds : 5;
    let playMode = Boolean(options.play), running = playMode && (items.length > 1 || Boolean(options.loadMore));
    let playOrigin = null;
    let controls = true;
    let panelVisible = playMode ? false : rememberedPanelOpen;
    let filmOpen = false;

    // Unified world-space camera state (absScale = CSS px per image px, x/y = image center in workspace coords)
    let vw = window.innerWidth || 1160, vh = window.innerHeight || 811;
    let stageBox = null;
    let imageWidth = 0, imageHeight = 0;
    let frameBaseW = 0, frameBaseH = 0, frameBaseScale = 1;
    const cam = {
      s: 1, x: 0, y: 0,
      ts: 1, tx: 0, ty: 0,
      vs: 0, vx: 0, vy: 0,
      k: wz(20, 0.90)[0], c: wz(20, 0.90)[1],
      running: false, raf: 0, last: 0,
    };
    const camTmp = { value: 0, velocity: 0 };
    // The choice belongs to this open viewer. Only the camera uses image pixels.
    let sessionZoom = { mode: "fit" };

    let frame = null, request = 0, ready = false, failed = false, fullscreenOwned = false;
    let timer = 0, hideTimer = 0, clickTimer = 0, draftTimer = 0, preloadTimer = 0, resizeRaf = 0;
    let panelChromeTimer = 0, tagsRenderTimer = 0, openingTimer = 0;
    let drag = null, animation = null, outgoingFrame = null, outgoingAnim = null;
    // Glisse-style multi-touch pinch, trackpad smooth zoom, velocity tracker, and gesture states
    const activePointers = new Map();
    let pinchState = null;
    let velTracker = window.Glisse?.createVelocityTracker ? window.Glisse.createVelocityTracker({ sampleWindowMs: 120, maxSamples: 12 }) : null;
    let doubleTapDetector = window.Glisse?.createDoubleTapDetector ? window.Glisse.createDoubleTapDetector({ maxDelay: 300, maxDistance: 18 }) : null;
    let progressAnim = null, playCycleStart = 0, playCycleMs = 0, consecutivePlayErrors = 0;
    let pendingTarget = null, navDir = 0, confirmDialogOpen = false, panelConfirmClose = null;
    let lastTurnAt = 0;
    let loadMore = options.loadMore, moreRequest, loadedIds, busy = false;
    let loadPrevious, previousRequest;
    let sequence = new AbortController(), refreshing, refreshFailed = false, tagWrite;
    let lastTagsKey = "", lastZoomTip = "", lastZoomCustom = null;
    let leaving = false;
    const details = new WeakMap();
    const IMAGE_CACHE_MAX = 12;
    const large = p => p && (p.bytes > 32 * 1024 * 1024 || p.w * p.h > 40e6);
    const useRegions = item => window.ipc && large(item) && item.format === "jpeg" &&
      item.w > 0 && item.h > 0 && item.previewSrc && !item.hd && item.originalSrc?.startsWith("/v1/photos/");
    const workKey = p => p?.workKey || (p?.workId ? "local-" + p.workId : p?.id);
    const sameWork = (p, q) => workKey(p) === workKey(q);

    function syncWork(item, action, single = false) {
      if (!item.workId) return;
      const group = items.filter(p => sameWork(item, p));
      for (const p of group) {
        if (p !== item) p.version++;
        if (action === "favorite" && (!single || p === item)) p.pageFavorite = item.favorite;
        p.detailsVersion = undefined; details.delete(p);
      }
      for (const p of group) {
        p.favorite = group.some(n => n.pageFavorite);
        p.partialFavorite = p.favorite && !group.every(n => n.pageFavorite);
      }
    }

    const imageCache = new Map();
    const inflightOriginals = new Map();
    const deferredRevokeUrls = new Set();
    const prefetchControllers = new Map();
    let originalRequest, upgradeRequest, motionRequest;

    function isUrlInStage(url) {
      if (!url) return false;
      for (const el of stage.querySelectorAll(".av-frame")) {
        if (el.getAttribute("src") === url || el._blobUrl === url) return true;
      }
      return false;
    }
    function safeRevokeUrl(url) {
      if (!url) return;
      if (isUrlInStage(url)) { deferredRevokeUrls.add(url); return; }
      URL.revokeObjectURL(url);
      deferredRevokeUrls.delete(url);
    }
    function flushDeferredRevokes() {
      for (const url of [...deferredRevokeUrls]) {
        if (!isUrlInStage(url)) { URL.revokeObjectURL(url); deferredRevokeUrls.delete(url); }
      }
    }
    async function decodeImageElement(img) {
      if (typeof img.decode === "function") {
        try { await img.decode(); return; } catch {}
      }
      if (!img.complete) await new Promise(resolve => {
        img.onload = img.onerror = () => { img.onload = img.onerror = null; resolve(); };
      });
      if (!img.naturalWidth) throw new Error("decode_error");
    }
    function touchImageCache(key, entry) {
      imageCache.delete(key);
      imageCache.set(key, entry);
      const limit = large(entry) ? 1 : IMAGE_CACHE_MAX;
      if (imageCache.size > limit || Array.from(imageCache.values()).some(large)) {
        for (const [oldKey, oldEntry] of imageCache) {
          if (oldKey === key) continue;
          if (!isUrlInStage(oldEntry.blobUrl)) {
            imageCache.delete(oldKey);
            if (oldEntry.blobUrl) safeRevokeUrl(oldEntry.blobUrl);
            if (imageCache.size <= limit && !large(oldEntry) && !Array.from(imageCache.values()).some(large)) break;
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
          const entry = { key, blobUrl: null, src: item.src, img: probe, w: probe.naturalWidth, h: probe.naturalHeight, bytes: item.bytes };
          touchImageCache(key, entry);
          return entry;
        });
      }
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      }
      let shared = inflightOriginals.get(key);
      if (!shared) {
        const ctrl = new AbortController();
        const entryTask = { ctrl, refs: 0, settled: false, promise: null };
        entryTask.promise = (async () => {
          let blobUrl = null;
          try {
            const regions = Boolean(useRegions(item));
            const url = regions ? item.previewSrc + "&detail=1" : item.originalSrc;
            const response = await fetch(url, { signal: ctrl.signal, priority });
            if (!response.ok) {
              const problem = response.status === 404 ? "原图丢失" : (await response.json().catch(() => null))?.error || "暂时无法读取原图";
              throw Object.assign(new Error(problem), { problem });
            }
            const bytes = await response.blob();
            if (ctrl.signal.aborted || currentSession !== session) {
              throw Object.assign(new Error("Aborted"), { name: "AbortError" });
            }
            blobUrl = URL.createObjectURL(bytes);
            const probe = new Image();
            probe.src = blobUrl;
            await decodeImageElement(probe);
            if (ctrl.signal.aborted || currentSession !== session) {
              throw Object.assign(new Error("Aborted"), { name: "AbortError" });
            }
            // A region-backed frame keeps the original coordinate system.
            // Never let the fit preview change the 1:1 scale or pan bounds.
            const entry = { key, blobUrl, src: blobUrl, img: probe, regions, bytes: item.bytes,
              w: regions ? item.w : probe.naturalWidth, h: regions ? item.h : probe.naturalHeight };
            touchImageCache(key, entry);
            return entry;
          } catch (err) {
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            if (err.name === "AbortError" || err.problem) throw err;
            throw Object.assign(err, { problem: err.message === "decode_error" ? "无法解码原图" : "无法连接图库主机" });
          } finally {
            entryTask.settled = true;
            if (inflightOriginals.get(key) === entryTask) inflightOriginals.delete(key);
          }
        })();
        entryTask.promise.catch(() => {});
        inflightOriginals.set(key, entryTask);
        shared = entryTask;
      }
      shared.refs++;
      return new Promise((resolve, reject) => {
        const finish = (done, value) => {
          if (!signal) return;
          signal.removeEventListener("abort", onAbort);
          signal = null;
          if (--shared.refs === 0 && !shared.settled) {
            if (inflightOriginals.get(key) === shared) inflightOriginals.delete(key);
            shared.ctrl.abort();
          }
          done(value);
        };
        const onAbort = () => finish(reject, new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        shared.promise.then(value => finish(resolve, value), error => finish(reject, error));
      });
    }
    function scheduleNeighborPreload(centerIndex, delayMs = 0) {
      clearTimeout(preloadTimer);
      if (centerIndex < 0 || !items.length || large(items[centerIndex])) return;
      preloadTimer = setTimeout(() => {
        if (currentSession !== session || leaving) return;
        const targets = [];
        if (centerIndex + 1 < items.length) targets.push(items[centerIndex + 1]);
        else if (playMode && items.length > 1 && !loadMore) targets.push(items[0]);
        if (!playMode && centerIndex - 1 >= 0) targets.push(items[centerIndex - 1]);
        const keepKeys = new Set(targets.map(n => n.originalSrc || n.src));
        const cur = items[centerIndex];
        if (cur) keepKeys.add(cur.originalSrc || cur.src);
        for (const [k, ctrl] of prefetchControllers) {
          if (!keepKeys.has(k)) { ctrl.abort(); prefetchControllers.delete(k); }
        }
        for (const neighbor of targets) {
          if (large(neighbor) || neighbor.hdLoaded) continue;
          const key = neighbor.originalSrc || neighbor.src;
          if (imageCache.has(key) || inflightOriginals.has(key)) continue;
          const ctrl = new AbortController();
          prefetchControllers.set(key, ctrl);
          fetchOriginalCached(neighbor, ctrl.signal, "low").catch(() => {}).finally(() => {
            if (prefetchControllers.get(key) === ctrl) prefetchControllers.delete(key);
          });
        }
      }, delayMs);
    }
    function releaseOriginals(all = false) {
      clearTimeout(draftTimer);
      originalRequest?.abort(); originalRequest = undefined;
      upgradeRequest?.abort(); upgradeRequest = undefined;
      motionRequest?.abort(); motionRequest = undefined;
      if (all) {
        clearTimeout(preloadTimer);
        for (const ctrl of prefetchControllers.values()) ctrl.abort();
        prefetchControllers.clear();
        for (const shared of inflightOriginals.values()) shared.ctrl.abort();
        inflightOriginals.clear();
        for (const entry of imageCache.values()) { if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl); }
        imageCache.clear();
        for (const url of deferredRevokeUrls) URL.revokeObjectURL(url);
        deferredRevokeUrls.clear();
      }
    }

    if (dialog.dataset.theme !== "dark") dialog.dataset.theme = "dark";
    dialog.setAttribute("aria-label", "照片阅读器");
    dialog.tabIndex = -1;
    dialog.classList.toggle("av-play-mode", playMode);
    dialog.innerHTML =
      '<div class="av-backdrop" aria-hidden="true">' +
      '<div class="av-aura">' +
      '<canvas class="av-aura-layer av-aura-a" width="64" height="64"></canvas>' +
      '<canvas class="av-aura-layer av-aura-b" width="64" height="64"></canvas>' +
      '</div>' +
      '<div class="av-aura-vignette"></div></div>' +
      '<div class="av-win-drag-strip" aria-hidden="true"></div>' +
      '<div class="av-workspace">' +
      '<div class="av-stage"><p class="av-error" hidden>原图丢失</p></div>' +
      '<div class="av-film-wrap" hidden><div class="av-film-shell"><div class="av-film-glass liquid-glass lg-field" aria-hidden="true"></div><nav class="av-film" aria-label="相邻照片"></nav></div></div>' +
      '<div class="av-play-progress-track" hidden><span class="av-play-progress"></span></div>' +
      '</div>' +
      '<nav class="av-spine" aria-label="阅读器工具">' +
      '<div class="av-spine-glass liquid-glass" aria-hidden="true"></div>' +
      '<div class="av-dock av-spine-items"></div>' +
      '</nav>' +
      '<div class="av-right-col">' +
      '<header class="av-topbar av-top-cap av-win-titlebar" role="banner" aria-label="阅读器顶栏">' +
      '<div class="av-top-cap-glass liquid-glass lg-field" aria-hidden="true"></div>' +
      '<div class="av-top-cap-row">' +
      '<div class="av-cap-left"><span class="av-count" tabindex="0"></span><div class="av-name-peek" role="tooltip" aria-hidden="true"></div></div>' +
      '<div class="av-win-drag-center"><span class="av-win-grip" aria-hidden="true"></span></div>' +
      '<div class="av-top-right"></div>' +
      '</div>' +
      '</header>' +
      '<aside class="av-panel" aria-label="照片标签">' +
      '<div class="av-panel-glass liquid-glass" aria-hidden="true"></div>' +
      '<div class="av-panel-inner">' +
      '<div class="av-scroll-wrap lg-scroll" data-bar data-foot><div class="av-panel-scroll"><div class="av-groups"></div></div></div>' +
      '<div class="av-panel-head">' +
      '<div class="av-imm-head" aria-hidden="true"><span class="av-imm-title">标签</span><span class="av-imm-count"></span></div>' +
      '<div class="av-filter-bar" hidden><div class="av-filter-bar-head"><span class="av-filter-bar-title">当前筛选</span><button type="button" class="av-fbar-clear">清空</button></div><div class="av-filter-bar-chips"></div></div>' +
      '<div class="av-search-wrap"><div class="av-search-row"><label class="av-search">' + icon("search", 13) + '<input type="search" placeholder="筛选标签" aria-label="查找照片标签"><span class="av-search-count" aria-hidden="true"></span><button type="button" class="av-search-clear" aria-label="清空筛选" hidden>' + icon("x", 10) + '</button></label></div></div>' +
      '</div>' +
      '<details class="av-meta"><summary><span class="av-meta-brief">文件信息</span>' + icon("chevron", 12) + '</summary><dl></dl></details>' +
      '</div>' +
      '<div class="av-chip-bar" hidden aria-hidden="true"></div>' +
      '<div class="av-panel-confirm" hidden aria-hidden="true">' +
      '<div class="av-panel-confirm-box" role="alertdialog" aria-modal="false" aria-labelledby="av-pconf-title" aria-describedby="av-pconf-desc">' +
      '<h3 class="av-pconf-title" id="av-pconf-title"></h3>' +
      '<p class="av-pconf-desc" id="av-pconf-desc"></p>' +
      '<div class="av-pconf-actions"><button type="button" class="av-pconf-btn av-pconf-cancel">取消</button><button type="button" class="av-pconf-btn av-pconf-danger"></button></div>' +
      '</div></div>' +
      '</aside>' +
      '</div>';

    const get = cls => dialog.querySelector(".av-" + cls);
    const workspace = get("workspace"), stage = get("stage"), topBar = get("topbar"), spine = get("spine");
    const spineGlass = get("spine-glass"), topCapGlass = get("top-cap-glass");
    const topDragStrip = get("win-drag-strip"), capLeft = get("cap-left"), countEl = get("count"), namePeek = get("name-peek");
    const backdrop = get("backdrop"), auraA = get("aura-a"), auraB = get("aura-b");
    let auraFlip = false;
    const filmWrap = get("film-wrap"), filmShell = get("film-shell"), film = get("film"), dock = get("dock");
    const progressTrack = get("play-progress-track"), progressBar = get("play-progress");
    const panel = get("panel"), panelInner = get("panel-inner"), panelHead = get("panel-head");
    const scrollWrap = get("scroll-wrap"), panelScroll = get("panel-scroll"), groupsEl = get("groups");
    const searchRow = get("search-row"), search = get("search").querySelector("input");
    const searchCount = get("search-count"), searchClear = get("search-clear");
    const immCountEl = get("imm-count"), chipBar = get("chip-bar");
    const filterBar = get("filter-bar"), filterBarChips = get("filter-bar-chips"), fbarClear = get("fbar-clear");
    const panelConfirm = get("panel-confirm"), pconfTitle = get("pconf-title"), pconfDesc = get("pconf-desc");
    const pconfCancel = get("pconf-cancel"), pconfDanger = get("pconf-danger");
    panel.inert = !panelVisible || playMode;
    const meta = get("meta"), metaBrief = get("meta-brief"), metaDl = meta.querySelector("dl"), error = get("error");
    const photo = () => currentPhoto;
    const message = element("p", "av-feedback");
    message.setAttribute("role", "status");
    message.hidden = true;
    workspace.append(message);

    window.attachWinDrag?.(topBar);
    window.attachWinDrag?.(topDragStrip);

    // ── Analytical Stage Box (Zero-Reflow Layout Math) ──────────────
    function readViewport() {
      vw = dialog.clientWidth || window.innerWidth || 1160;
      vh = dialog.clientHeight || window.innerHeight || 811;
    }
    function computeStageBox() {
      const compact = vw <= 780;
      const panelShown = panelVisible && !playMode;
      let left, top, right, bottom;
      if (compact) {
        if (panelShown) { left = 64; top = 62; right = vw - 16; bottom = vh - 16; }
        else if (controls) { left = 56; top = 22; right = vw - 56; bottom = vh - 22; }
        else { left = 12; top = 12; right = vw - 12; bottom = vh - 12; }
      } else {
        const railReserve = 312 + 32; // --av-rail-w (312) + --av-gap * 2 (32)
        left = controls ? 76 : (panelShown ? 24 : 18);
        right = panelShown ? (vw - railReserve) : (controls ? vw - 76 : vw - 18);
        top = controls ? 22 : (panelShown ? 16 : 12);
        bottom = controls ? (vh - 22) : (panelShown ? vh - 16 : vh - 12);
      }
      const width = Math.max(40, right - left);
      const height = Math.max(40, bottom - top);
      return { left, top, right, bottom, width, height, cx: left + width / 2, cy: top + height / 2 };
    }
    stageBox = computeStageBox();

    // ── Coordinated Liquid Controls: Top Capsule, Panel Spring & Filmstrip Spring ──
    const isFramelessActive = () =>
      document.documentElement.classList.contains("win-frameless") && !document.fullscreenElement && document.documentElement.dataset.fullscreen !== "true";
    const capFullW = () => (vw <= 780 ? Math.min(300, vw - 32) : 312);
    const capCompactW = () => (isFramelessActive() ? 224 : 134);
    const capH = 38;

    let capCapsule = null;
    function syncCapCapsule(instant = false) {
      if (!topCapGlass) return;
      const fullW = capFullW();
      const expanded = panelVisible && !playMode;
      const targetW = expanded ? fullW : Math.min(fullW, capCompactW());
      const targetL = Math.max(0, fullW - targetW);
      if (!capCapsule && window.Glisse?.createLiquidCapsule) {
        capCapsule = window.Glisse.createLiquidCapsule(topCapGlass, {
          onFrame: ({ l }) => {
            capLeft.style.transform = Math.abs(l) > 0.05 ? `translate3d(${l.toFixed(2)}px, 0, 0)` : "none";
          },
        });
      }
      if (capCapsule) {
        capCapsule.setHostSize(fullW, capH);
        if (instant || reducedMotion()) capCapsule.jump(targetL, fullW);
        else capCapsule.animateTo(targetL, fullW, { leftOmega: 18.6, leftZeta: 0.84, rightOmega: 22, rightZeta: 0.90 });
      } else {
        capLeft.style.transform = Math.abs(targetL) > 0.05 ? `translate3d(${targetL.toFixed(2)}px, 0, 0)` : "none";
      }
    }

    // Coordinated Right Tag Panel Spring (synchronized with Top Capsule & Stage Camera!)
    const panelAnim = { val: panelVisible ? 1 : 0, vel: 0, target: panelVisible ? 1 : 0, raf: 0, last: 0 };
    function paintPanelSpring(p, settled) {
      const shown = p > 0.004 || panelAnim.target > 0.5;
      panel.style.visibility = shown ? "visible" : "hidden";
      if (!shown) {
        panel.style.opacity = "0";
        panel.style.transform = "translate3d(344px, 0, 0) scale(.97)";
        return;
      }
      if (settled && panelAnim.target === 1) {
        panel.style.opacity = "1";
        panel.style.transform = "none";
      } else {
        const dx = (1 - p) * 336;
        const sc = 0.97 + 0.03 * p;
        const op = bound(p * 1.18, 0, 1);
        panel.style.opacity = op.toFixed(3);
        panel.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0) scale(${sc.toFixed(4)})`;
      }
    }
    function animatePanelTo(openState, instant = false) {
      panelAnim.target = openState ? 1 : 0;
      if (instant || reducedMotion()) {
        cancelAnimationFrame(panelAnim.raf); panelAnim.raf = 0;
        panelAnim.val = panelAnim.target; panelAnim.vel = 0;
        paintPanelSpring(panelAnim.val, true);
        return;
      }
      const [k, c] = openState ? wz(18.6, 0.85) : wz(21.5, 0.91);
      panelAnim.last = performance.now();
      const tick = now => {
        panelAnim.raf = 0;
        if (currentSession !== session || leaving) return;
        const dt = Math.min(0.05, Math.max(1 / 480, (now - panelAnim.last) / 1000));
        panelAnim.last = now;
        const tmp = { value: 0, velocity: 0 };
        stepSpring(panelAnim.val, panelAnim.vel, panelAnim.target, k, c, dt, tmp);
        panelAnim.val = tmp.value; panelAnim.vel = tmp.velocity;
        const done = Math.abs(panelAnim.val - panelAnim.target) < 0.002 && Math.abs(panelAnim.vel) < 0.02;
        if (done) {
          panelAnim.val = panelAnim.target; panelAnim.vel = 0;
          paintPanelSpring(panelAnim.val, true);
          return;
        }
        paintPanelSpring(panelAnim.val, false);
        panelAnim.raf = requestAnimationFrame(tick);
      };
      if (!panelAnim.raf) panelAnim.raf = requestAnimationFrame(tick);
    }

    // Complete Liquid Enter/Exit Spring for Bottom Filmstrip Tray (only hides & cleans nodes after exit!)
    const filmAnim = { val: 0, vel: 0, target: 0, raf: 0, last: 0 };
    function paintFilmSpring(p, settled) {
      if (settled && filmAnim.target === 0) {
        filmWrap.hidden = true;
        filmShell.style.removeProperty("transform");
        filmShell.style.removeProperty("opacity");
        film.replaceChildren();
        filmNodes.clear();
        return;
      }
      if (settled && filmAnim.target === 1) {
        filmShell.style.transform = "none";
        filmShell.style.opacity = "1";
        return;
      }
      const ty = (1 - p) * 24;
      const sx = 0.93 + 0.07 * p;
      const sy = 0.88 + 0.12 * p;
      const op = bound(p * 1.22, 0, 1);
      filmShell.style.transform = `translate3d(0, ${ty.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      filmShell.style.opacity = op.toFixed(3);
    }
    function animateFilmTo(show, instant = false) {
      filmAnim.target = show ? 1 : 0;
      if (show) filmWrap.hidden = false;
      if (instant || reducedMotion()) {
        cancelAnimationFrame(filmAnim.raf); filmAnim.raf = 0;
        filmAnim.val = filmAnim.target; filmAnim.vel = 0;
        paintFilmSpring(filmAnim.val, true);
        return;
      }
      const [k, c] = show ? wz(19.6, 0.81) : wz(23.2, 0.91);
      filmAnim.last = performance.now();
      const tick = now => {
        filmAnim.raf = 0;
        if (currentSession !== session || leaving) return;
        const dt = Math.min(0.05, Math.max(1 / 480, (now - filmAnim.last) / 1000));
        filmAnim.last = now;
        const tmp = { value: 0, velocity: 0 };
        stepSpring(filmAnim.val, filmAnim.vel, filmAnim.target, k, c, dt, tmp);
        filmAnim.val = tmp.value; filmAnim.vel = tmp.velocity;
        const done = Math.abs(filmAnim.val - filmAnim.target) < 0.002 && Math.abs(filmAnim.vel) < 0.02;
        if (done) {
          filmAnim.val = filmAnim.target; filmAnim.vel = 0;
          paintFilmSpring(filmAnim.val, true);
          return;
        }
        paintFilmSpring(filmAnim.val, false);
        filmAnim.raf = requestAnimationFrame(tick);
      };
      if (!filmAnim.raf) filmAnim.raf = requestAnimationFrame(tick);
    }

    // Localized tactile spring press on individual spine buttons (NEVER scales the whole spine!)
    const spineBtnSprings = new WeakMap();
    function bindSpineButtonPress(btn) {
      let sp = spineBtnSprings.get(btn);
      if (sp) return;
      const spring = window.Glisse?.createSpring
        ? window.Glisse.createSpring(1, 560, 32, (v, _vel, settled) => {
            if (settled) btn.style.removeProperty("transform");
            else btn.style.transform = `scale(${v.toFixed(4)})`;
          }, { posEps: 0.0008, velEps: 0.01 })
        : null;
      spineBtnSprings.set(btn, spring);
      const release = () => {
        delete btn.dataset.pressed;
        delete spine.dataset.btnPressed;
        spring?.set(1, reducedMotion());
      };
      btn.addEventListener("pointerdown", e => {
        if (!e.isPrimary || e.button !== 0 || btn.disabled) return;
        btn.dataset.pressed = "";
        spine.dataset.btnPressed = "";
        if (spineGlass) {
          const sr = spineGlass.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          spineGlass.style.setProperty("--av-px", Math.round(br.left + br.width / 2 - sr.left) + "px");
          spineGlass.style.setProperty("--av-py", Math.round(br.top + br.height / 2 - sr.top) + "px");
        }
        spring?.set(0.905, reducedMotion());
        window.addEventListener("pointerup", release, { once: true });
        window.addEventListener("pointercancel", release, { once: true });
      });
    }

    let scrollSoften = null;
    let panelChromeRo = null;
    let panelChromeReady = false;
    function ensurePanelChrome() {
      if (scrollSoften || !panelVisible || !panelChromeReady) return;
      scrollSoften = window.Glisse?.attachScrollSoften?.(scrollWrap, panelScroll, { bar: 56, foot: 44 }) || null;
      if (!panelChromeRo && typeof ResizeObserver !== "undefined") {
        panelChromeRo = new ResizeObserver(() => syncScrollInsets());
        panelChromeRo.observe(panelHead);
        panelChromeRo.observe(meta);
      }
    }
    function syncScrollInsets() {
      if (!panelVisible || !panelInner || !panelHead || !meta) return;
      if (panelChromeReady) ensurePanelChrome();
      const headH = Math.round(panelHead.offsetHeight || 0);
      const footRaw = Math.round(meta.offsetHeight || 0);
      const footH = meta.open ? 44 : footRaw;
      panelInner.style.setProperty("--av-head-h", headH + "px");
      panelInner.style.setProperty("--av-foot-h", footRaw + "px");
      scrollSoften?.sync(headH > 4 ? headH + 10 : 24, footH > 4 ? footH + 10 : 28);
    }
    listen(meta, "toggle", () => requestAnimationFrame(syncScrollInsets));

    // ── Ambient backdrop ──────────────────────────────────────────
    // Always sources from lightweight thumbnail (never main-thread-decodes multi-MP originals!)
    // and caches 64×64 blurred ImageData per photo for 0.05ms revisit swaps.
    let auraTimer = 0, auraSeq = 0, auraAbort = null;
    const auraCache = new Map();
    const auraKeyOf = item => item?.thumb || item?.previewSrc || item?.src || item?.id || "";

    function paintAuraCanvas(srcCanvas) {
      const target = auraFlip ? auraA : auraB;
      const other = auraFlip ? auraB : auraA;
      auraFlip = !auraFlip;
      const ctx = target.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(srcCanvas, 0, 0);
      // The first tint and the base color enter as one layer.
      if (dialog.classList.contains("av-pending")) target.style.transition = "none";
      other.style.removeProperty("transition");
      target.classList.add("is-shown");
      other.classList.remove("is-shown");
    }

    function updateAura(item, sourceEl, delayMs = 0) {
      if (!auraA || !auraB) return;
      clearTimeout(auraTimer);
      auraAbort?.abort(); auraAbort = null;
      const key = auraKeyOf(item);
      const cached = (key && auraCache.get(key)) || (sourceEl === sourceImg && sourceTint);
      if (cached) {
        auraSeq++;
        if (key) auraCache.set(key, cached);
        paintAuraCanvas(cached);
        return;
      }
      const ticket = ++auraSeq;
      const run = async () => {
        if (ticket !== auraSeq || currentSession !== session || leaving) return;
        const thumbUrl = item?.thumb || item?.previewSrc || item?.src || "";
        const sw = sourceEl?.naturalWidth || sourceEl?.videoWidth || sourceEl?.width || 0;
        const sh = sourceEl?.naturalHeight || sourceEl?.videoHeight || sourceEl?.height || 0;
        let bmp = null;
        let smallDirect = null;
        try {
          if (sourceEl && sw > 0 && sh > 0 && (sourceEl === sourceImg || sw * sh <= 2600 * 2600)) {
            smallDirect = sourceEl;
          } else if (thumbUrl && typeof createImageBitmap === "function") {
            const ctrl = new AbortController();
            auraAbort = ctrl;
            const res = await fetch(thumbUrl, { signal: ctrl.signal, priority: "low" });
            if (!res.ok) return;
            const blob = await res.blob();
            if (ticket !== auraSeq || currentSession !== session || leaving) return;
            bmp = await createImageBitmap(blob, { resizeWidth: 64, resizeHeight: 64, resizeQuality: "low" });
          } else if (sourceEl && sw > 0 && sh > 0) {
            smallDirect = sourceEl;
          }
        } catch {
          return;
        } finally {
          if (auraAbort && ticket === auraSeq) auraAbort = null;
        }
        if (ticket !== auraSeq || currentSession !== session || leaving) { bmp?.close?.(); return; }
        const drawSrc = bmp || smallDirect;
        if (!drawSrc) return;
        try {
          const tint = createTint(drawSrc);
          if (!tint) return;
          if (key) {
            if (auraCache.size >= 24) auraCache.delete(auraCache.keys().next().value);
            auraCache.set(key, tint);
          }
          paintAuraCanvas(tint);
        } catch {} finally {
          bmp?.close?.();
        }
      };
      if (delayMs > 0) auraTimer = setTimeout(() => { auraTimer = 0; void run(); }, delayMs);
      else void run();
    }

    let feedbackTimer;
    function report(text) {
      message.getAnimations?.().forEach(a => a.cancel());
      message.textContent = text;
      message.hidden = false;
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => {
        if (reducedMotion() || !message.animate) { message.hidden = true; return; }
        message.animate(
          [{ opacity: 1, transform: "translate(-50%, 0)" }, { opacity: 0, transform: "translate(-50%, 6px)" }],
          { duration: 160, easing: "ease-in" }
        ).finished.then(() => { if (currentSession === session) message.hidden = true; }, () => { message.hidden = true; });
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

    function syncSearchChrome() {
      const hasQuery = Boolean(search.value.length);
      if (searchClear) searchClear.hidden = !hasQuery;
      if (searchCount) searchCount.hidden = hasQuery || !searchCount.textContent;
    }

    function syncTagCountBadge() {
      const item = photo();
      const count = item.tagRecords ? item.tagRecords.length : (item.tags?.length || 0);
      const tagsBtn = dockRefs.tagsBtn || dock.querySelector('[data-tool="tags"]');
      if (tagsBtn) {
        tagsBtn.dataset.spineTip = count > 0 ? "标签（" + count + "） · M" : "标签 · M";
      }
      if (searchCount) {
        searchCount.textContent = count > 0 ? String(count) : "";
        syncSearchChrome();
      }
      if (immCountEl) {
        immCountEl.textContent = count > 0 ? String(count) : "";
      }
    }

    function updateDetails(saved, force = false, quiet = false) {
      const item = photo();
      if (!options.loadDetails) return;
      readDetails(item, force).then(() => {
        if (currentSession !== session || item !== photo()) return;
        syncTagCountBadge();
        if (panelVisible) {
          renderTags();
          if (saved) panelScroll.scrollTop = saved.scroll || 0;
        }
      }).catch(err => {
        if (currentSession === session && !quiet && panelVisible) report(err.message);
      });
    }

    async function morePhotos() {
      if (!loadMore) return;
      const { signal } = sequence;
      if (!moreRequest) moreRequest = (async () => {
        const ids = loadedIds ??= new Set(items.map(item => item.id));
        const rows = await loadMore(items, signal, ids);
        if (signal.aborted) return;
        for (const row of rows) {
          if (ids.has(row.id)) continue;
          ids.add(row.id);
          items.push(row);
        }
        if (!rows.length) loadMore = undefined;
        renderTitle();
        renderFilm();
      })().finally(() => { if (!signal.aborted) moreRequest = undefined; });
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
        if (Number.isFinite(n)) { totalCount = n; renderTitle(); }
      }).catch(() => {});
    }

    function refreshSequence() {
      if (!options.reloadSequence || currentSession !== session) return;
      sequence.abort();
      sequence = new AbortController();
      const { signal } = sequence;
      const current = photo();
      const prevItems = items, prevIndex = index, prevLoadMore = loadMore, prevLoadPrevious = loadPrevious, prevTotal = totalCount;
      if (pendingTarget !== null && pendingTarget !== index) {
        request++; pendingTarget = null; releaseOriginals();
      }
      if (pendingTarget !== null) pendingTarget = -1;
      items = []; index = -1; totalCount = null;
      loadMore = moreRequest = loadedIds = undefined;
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
        items = prevItems; index = prevIndex; loadMore = prevLoadMore; loadPrevious = prevLoadPrevious; totalCount = prevTotal;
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

    function renderSequence() { renderTitle(); renderFilm(); renderDock(); }

    function editTag(item, tag, action) {
      tagWrite = options.onTagEdit(item, tag, action).then(saved => {
        if (saved !== false && currentSession === session) {
          syncWork(item, "tag");
          details.delete(item);
          if (activeInclude.length || activeExclude.length || options.hasSearchQuery) refreshSequence();
        }
        return saved;
      }).finally(() => { tagWrite = undefined; });
      return tagWrite;
    }

    const setTip = (el, label, shortcut = "", opts = null) => window.AlbumTooltip?.set(el, label, shortcut, opts);

    function button(label, symbol, action, className = "", showText = false, iconSize = 17, shortcut = "") {
      const node = element("button", "av-btn" + (className ? " " + className : ""));
      node.type = "button";
      setTip(node, label, shortcut);
      node.dataset.tool = symbol;
      node.setAttribute("aria-label", label);
      node.append(iconNode(symbol, iconSize));
      if (showText) node.append(element("span", "", label));
      node.onclick = e => { if (e.detail > 0) dialog.focus({ preventScroll: true }); action(e); };
      return node;
    }

    function spineButton(label, symbol, action, { className = "", iconSize = 17, shortcut = "", tool = symbol } = {}) {
      const node = element("button", "av-spine-btn" + (className ? " " + className : ""));
      node.type = "button";
      node.dataset.tool = tool;
      node.dataset.spineTip = shortcut ? label + " · " + shortcut : label;
      node.setAttribute("aria-label", label);
      node.append(iconNode(symbol, iconSize));
      bindSpineButtonPress(node);
      node.onclick = e => { if (e.detail > 0) dialog.focus({ preventScroll: true }); action(e); };
      return node;
    }

    function winButton(label, symbol, action, className = "") {
      const node = element("button", className);
      node.type = "button";
      setTip(node, label, "", { place: "bottom" });
      node.setAttribute("aria-label", label);
      node.append(iconNode(symbol, 13));
      node.onclick = e => { if (e.detail > 0) dialog.focus({ preventScroll: true }); action(e); };
      return node;
    }

    const back = button("返回相册", "vBack", goBack, "av-btn-icon av-cap-back", false, 16, "Esc");
    capLeft.prepend(back);

    const fullscreen = button("全屏", "vScreen", toggleScreen, "av-btn-icon av-cap-fs", false, 15);
    const winMin = winButton("最小化", "vWinMin", () => window.ipc?.postMessage("win:minimize"));
    const isMax = () => document.documentElement.dataset.maximized === "true";
    const winMax = winButton(isMax() ? "还原" : "最大化", isMax() ? "vWinRestore" : "vWinMax", () => window.ipc?.postMessage("win:toggle-max"), "av-win-max");
    const winClose = winButton("关闭", "vWinClose", () => window.ipc?.postMessage("win:close"), "av-win-close");
    const winControls = element("div", "av-win-controls");
    winControls.setAttribute("role", "group");
    winControls.setAttribute("aria-label", "窗口控制");
    winControls.append(winMin, winMax, winClose);
    get("top-right").append(fullscreen, element("span", "av-win-sep"), winControls);

    function edgeButton(label, symbol, className, delta, shortcut) {
      const btn = element("button", "av-edge-zone " + className);
      btn.type = "button";
      btn.setAttribute("aria-label", label);
      const chevron = element("span", "av-edge-chevron liquid-glass lg-field");
      chevron.setAttribute("data-interactive", "");
      setTip(chevron, label, shortcut);
      chevron.append(iconNode(symbol, 20));
      btn.append(chevron);
      btn.onclick = e => { if (e.detail > 0) dialog.focus({ preventScroll: true }); step(delta); };
      return btn;
    }
    const prev = edgeButton("上一张", "back", "av-prev", -1, "←");
    const next = edgeButton("下一张", "right", "av-next", 1, "→");
    workspace.insertBefore(prev, filmWrap);
    workspace.insertBefore(next, filmWrap);

    let setAddOpen = () => {};
    let editor, addToggle, addInput;
    if (options.onTagEdit) {
      addToggle = element("button", "av-add-toggle");
      addToggle.type = "button";
      addToggle.setAttribute("aria-label", "添加人工标签");
      addToggle.setAttribute("aria-expanded", "false");
      addToggle.append(iconNode("plus", 13));
      searchRow.append(addToggle);

      editor = element("form", "av-tag-editor"); editor.hidden = true;
      addInput = element("input");
      addInput.placeholder = "输入人工标签，回车确认";
      addInput.setAttribute("aria-label", "添加人工标签");
      const addCancel = element("button", "av-add-cancel");
      addCancel.type = "button";
      addCancel.setAttribute("aria-label", "收起添加人工标签");
      addCancel.append(iconNode("x", 12));

      setAddOpen = openState => {
        const show = Boolean(openState);
        editor.hidden = !show;
        addToggle.setAttribute("aria-expanded", String(show));
        addToggle.classList.toggle("is-active", show);
        if (show) addInput.focus({ preventScroll: true });
        else addInput.value = "";
      };

      addToggle.onclick = e => { if (e.detail > 0) dialog.focus({ preventScroll: true }); setAddOpen(editor.hidden); };
      addCancel.onclick = () => setAddOpen(false);
      addInput.addEventListener("keydown", e => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAddOpen(false); addToggle.focus({ preventScroll: true }); }
      });
      editor.addEventListener("submit", async e => {
        e.preventDefault();
        const tag = addInput.value.trim(), item = photo();
        if (!tag || busy) { if (!tag) addInput.focus(); return; }
        busy = true; addInput.disabled = true;
        try {
          if (await editTag(item, tag, "tag_add") === false) { report("标签添加未能保存"); return; }
          if (currentSession === session && photo() === item) {
            setAddOpen(false); updateDetails(undefined, true); report("已添加标签");
          }
        } catch (err) { report(err.message); }
        finally { busy = false; addInput.disabled = false; }
      });
      editor.append(addInput, addCancel);
      get("search-wrap").append(editor);
    }

    function confirmPanelTagDelete(record) {
      panelConfirmClose?.();
      return new Promise(resolve => {
        if (!panelVisible || !dialog.open) { resolve(false); return; }
        let settled = false;
        const isManual = record.source === "manual";
        pconfTitle.textContent = isManual ? "移除人工标签？" : "屏蔽自动标签？";
        pconfDesc.textContent = isManual
          ? "确认从当前图片移除「" + record.name + "」吗？"
          : "确认在当前图片屏蔽「" + record.name + "」吗？后续仍可通过标签设置恢复。";
        pconfDanger.textContent = isManual ? "移除" : "屏蔽";
        const closeBox = result => {
          if (settled) return;
          settled = true; panelConfirmClose = null;
          panelConfirm.hidden = true; panelConfirm.setAttribute("aria-hidden", "true");
          pconfCancel.onclick = pconfDanger.onclick = panelConfirm.onclick = null;
          resolve(result);
        };
        panelConfirmClose = () => closeBox(false);
        pconfCancel.onclick = () => closeBox(false);
        pconfDanger.onclick = () => closeBox(true);
        panelConfirm.onclick = e => { if (e.target === panelConfirm) closeBox(false); };
        panelConfirm.hidden = false; panelConfirm.setAttribute("aria-hidden", "false");
        pconfCancel.focus({ preventScroll: true });
      });
    }

    let activeInclude = [...(options.activeFilter?.include || [])];
    let activeExclude = [...(options.activeFilter?.exclude || [])];
    const tagKey = t => t.id || t.name;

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
      const frag = document.createDocumentFragment();
      const mkChip = (t, isExclude) => {
        const chip = element("span", "av-fbar-chip" + (isExclude ? " is-exclude" : ""));
        const rem = element("button", "av-fbar-rem");
        rem.type = "button";
        rem.setAttribute("aria-label", "移除筛选「" + t.name + "」");
        rem.append(iconNode("x", 10));
        rem.onclick = () => updateFilter(
          isExclude ? activeInclude : activeInclude.filter(x => tagKey(x) !== tagKey(t)),
          isExclude ? activeExclude.filter(x => tagKey(x) !== tagKey(t)) : activeExclude
        );
        chip.append(element("span", "", (isExclude ? "− " : "") + t.name), rem);
        return chip;
      };
      activeInclude.forEach(t => frag.append(mkChip(t, false)));
      activeExclude.forEach(t => frag.append(mkChip(t, true)));
      filterBarChips.replaceChildren(frag);
    }

    fbarClear.onclick = () => updateFilter([], []);

    function applyImmediateFilterToggle(record, isExclude) {
      const key = tagKey(record);
      const itemObj = { id: record.id || record.name, name: record.name, bookmarked: Boolean(record.bookmarked) };
      if (isExclude) {
        const has = activeExclude.some(t => tagKey(t) === key);
        updateFilter(
          activeInclude.filter(t => tagKey(t) !== key),
          has ? activeExclude.filter(t => tagKey(t) !== key) : [...activeExclude, itemObj]
        );
      } else {
        const has = activeInclude.some(t => tagKey(t) === key);
        updateFilter(
          has ? activeInclude.filter(t => tagKey(t) !== key) : [...activeInclude, itemObj],
          activeExclude.filter(t => tagKey(t) !== key)
        );
      }
    }

    function snapshot() {
      return {
        id: photo().id,
        controls, panel: panelVisible, film: filmOpen,
        query: search.value, scroll: panelScroll.scrollTop, metaOpen: meta.open,
      };
    }

    function dismiss(notify = true) {
      if (currentSession !== session) return;
      currentSession = undefined;
      sequence.abort();
      countRequest?.abort();
      panelChromeRo?.disconnect();
      scrollSoften?.destroy();
      capCapsule?.stop?.();
      clearRegions();
      releaseOriginals(true);
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(false);
      panelConfirmClose?.();
      request++;
      stopCamera();
      cancelAnimationFrame(panelAnim.raf); panelAnim.raf = 0;
      cancelAnimationFrame(filmAnim.raf); filmAnim.raf = 0;
      cancelAnimationFrame(sheenRaf); sheenRaf = 0;
      cancelAnimationFrame(resizeRaf); resizeRaf = 0;
      clearTimeout(auraTimer); auraTimer = 0; auraSeq++;
      auraAbort?.abort(); auraAbort = null; auraCache.clear();
      activePointers.clear();
      pinchState = null;
      drag = null;
      velTracker?.reset();
      doubleTapDetector?.reset();
      clearTimeout(timer); clearTimeout(hideTimer); clearTimeout(clickTimer);
      clearTimeout(draftTimer); clearTimeout(preloadTimer); clearTimeout(feedbackTimer);
      clearTimeout(panelChromeTimer); clearTimeout(tagsRenderTimer); clearTimeout(openingTimer);
      clearTimeout(tagSearchTimer); clearTimeout(chipBarHideTimer);
      progressAnim?.cancel(); progressAnim = null;
      animation?.cancel(); animation = null;
      outgoingAnim?.cancel(); outgoingAnim = null;
      for (const el of stage.querySelectorAll(".av-frame")) detachFrame(el);
      frame = null; outgoingFrame = null;
      events.abort();
      if (fullscreenOwned && document.fullscreenElement) document.exitFullscreen().catch(() => {});
      for (const effect of dialog.getAnimations()) effect.cancel();
      sourceCard?.classList.remove("av-lifted");
      if (dialog.open) dialog.close();
      dialog.classList.remove("av-panel-open", "av-panel-instant", "av-opening", "av-pending", "av-returning", "av-hud-hidden", "av-play-mode", "av-film-open", "av-dismissing");
      dialog.replaceChildren();
      if (notify) options.onClose?.(currentPhoto);
    }

    const session = { dismiss };
    currentSession = session;

    async function toggleFavorite(single = false) {
      single = single === true;
      const item = photo();
      if (!options.onFavorite || busy || !item) return;
      const activeSession = currentSession;
      const favBtn = dockRefs.favBtn || dock.querySelector('[data-tool="heart"]');
      busy = true;
      if (favBtn) favBtn.disabled = true;
      try {
        const ok = await (single ? options.onPageFavorite(item) : options.onFavorite(item));
        if (ok !== false) syncWork(item, "favorite", single);
        if (ok === false) report("收藏状态未能保存");
        else if (!controls) report(options.isFavorite?.(item) ? "已收藏" : "已取消收藏");
      } catch (err) { report(err.message); }
      finally { busy = false; if (currentSession === activeSession) renderDock(); }
    }

    function setControls(show, animateReflow = true) {
      const changed = controls !== show;
      controls = show;
      dialog.classList.toggle("av-hud-hidden", !show);
      const hidden = !show;
      topBar.inert = spine.inert = filmWrap.inert = prev.inert = next.inert = hidden;
      panel.inert = !panelVisible || playMode;
      if (hidden) hideChipBar?.();
      if (!show && dialog.open) stage.focus({ preventScroll: true });
      if (changed && ready && frame) reflowToStage(animateReflow);
    }

    function activity() {
      if (!playMode || !running) return;
      if (!controls) setControls(true);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (running && !dialog.querySelector(".av-topbar button:hover, .av-spine button:hover, button:focus-visible") && !window.AlbumPopover.isOpen(dialog)) {
          setControls(false);
        }
      }, 2200);
    }

    function spinePopup(label, symbol, choices, selected, choose, { tool = symbol, shortcut = "", className = "" } = {}) {
      const trigger = spineButton(label, symbol, () => {
        const activeKey = typeof selected === "function" ? selected() : selected;
        window.AlbumPopover.open({
          anchor: trigger,
          container: dialog,
          label,
          placement: "right",
          align: "start",
          items: choices.map(([key, name]) => ({ label: name, checked: key === activeKey, run: () => choose(key) })),
          onClose: () => { if (currentSession === session && running) activity(); },
        });
      }, { tool, shortcut, className });
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
      return trigger;
    }

    // ── Unified Camera Math & Spring Engine ─────────────────────────
    const fitAbs = (box = stageBox) => (imageWidth && imageHeight ? Math.min(box.width / imageWidth, box.height / imageHeight) : 1);
    const widthAbs = (box = stageBox) => (imageWidth ? box.width / imageWidth : 1);
    function rawAbs() {
      // Online preview pixels may represent several original pixels. Keep
      // 1:1 relative to the work, including while the HD file is decoding.
      const item = photo();
      const ratio = item?.hd && !item.hdLoaded && item.w > 0 && imageWidth > 0 ? item.w / imageWidth : 1;
      return ratio / (window.devicePixelRatio || 1);
    }
    const minAbs = (box = stageBox) => Math.min(0.25 * fitAbs(box), rawAbs());
    const maxAbs = (box = stageBox) => Math.max(8 * fitAbs(box), rawAbs() * 4, 8);

    function panBounds(box, s) {
      if (!imageWidth || !imageHeight) return { minX: box.cx, maxX: box.cx, minY: box.cy, maxY: box.cy };
      const sw = imageWidth * s;
      const sh = imageHeight * s;
      const ox = Math.max(0, (sw - box.width) / 2);
      const oy = Math.max(0, (sh - box.height) / 2);
      const extraBot = (filmOpen && controls && !playMode && sh > box.height + 1) ? 74 : 0;
      return {
        minX: box.cx - ox,
        maxX: box.cx + ox,
        minY: box.cy - oy - extraBot,
        maxY: box.cy + oy,
      };
    }

    const rubberClamp = (val, min, max, dim) =>
      (window.Glisse?.rubberClamp ? window.Glisse.rubberClamp(val, min, max, dim, 0.52) : val);

    function resolveModeAbsScale(box = stageBox) {
      if (sessionZoom.mode === "width") return widthAbs(box);
      if (sessionZoom.mode === "raw") return rawAbs();
      if (sessionZoom.mode === "fit") return fitAbs(box);
      return fitAbs(box) * sessionZoom.pct / 100;
    }

    function currentZoomChoice() {
      const { mode, pct } = sessionZoom;
      if (mode === "fit") return { selected: mode, label: "适屏" };
      if (mode === "width") return { selected: mode, label: "适宽" };
      if (mode === "raw") return { selected: mode, label: "原始像素" };
      const value = Math.round(pct);
      return { selected: String(value), label: value + "%" };
    }

    function syncZoomUI() {
      const btn = dockRefs.zoomBtn || dock.querySelector('[data-tool="zoom"]');
      if (!btn) return;
      const zc = currentZoomChoice();
      const custom = zc.selected !== "fit";
      const tip = "缩放：" + zc.label + " · +/-";
      if (custom !== lastZoomCustom) {
        lastZoomCustom = custom;
        btn.classList.toggle("is-zoom-custom", custom);
      }
      if (tip !== lastZoomTip) {
        lastZoomTip = tip;
        btn.dataset.spineTip = tip;
        btn.setAttribute("aria-label", "缩放：" + zc.label);
      }
    }

    function maybeAutoUpgrade() {
      const item = photo();
      if (!item?.hd || item.hdLoaded || item.upgrading || item.hdFailed || pendingTarget !== null || !ready) return;
      const f = fitAbs(stageBox);
      const activeS = Math.max(cam.s, cam.ts);
      if (activeS > f * 1.02 && activeS * (window.devicePixelRatio || 1) > 1.01) {
        void upgrade(false);
      }
    }

    // Keep the fit preview behind the detail layer at all times. Each
    // region is decoded once and only its compositor transform moves.
    let detail = null, detailJob = null, detailTimer = 0;
    function clearRegions() {
      clearTimeout(detailTimer); detailTimer = 0;
      if (detailJob) {
        // Removing src does not stop a native JPEG scan. Keep its slot
        // until it finishes so rapid page turns cannot queue old scans.
        detailJob.cancelled = true;
        if (leaving || currentSession !== session) detailJob.loading?.removeAttribute("src");
      }
      releaseParts(detail);
      detail = null;
    }

    function releaseParts(layer) {
      if (!layer) return;
      for (const {img} of layer.parts) {
        img.remove();
        img.removeAttribute("src");
      }
      layer.parts.length = 0;
    }

    function positionRegions(settled) {
      if (!detail) return;
      const scale = cam.s * detail.d, dpr = window.devicePixelRatio || 1;
      const align = v => settled && Math.abs(cam.s * dpr - 1) < 0.0001 ? Math.round(v * dpr) / dpr : v;
      const left = align(cam.x - imageWidth * cam.s / 2);
      const top = align(cam.y - imageHeight * cam.s / 2);
      for (const {img, x, y} of detail.parts) {
        img.style.transform = `translate3d(${left + x * scale}px,${top + y * scale}px,0) scale(${scale})`;
      }
    }

    function regionPlan() {
      // During a spring, fetch the final viewport, not every intermediate
      // scale. Direct pointer pans follow the live camera instead.
      const s = cam.running ? cam.ts : cam.s;
      const cx = cam.running ? cam.tx : cam.x, cy = cam.running ? cam.ty : cam.y;
      const density = s * (window.devicePixelRatio || 1);
      if (density <= frame.naturalWidth / imageWidth * 1.005) return null;
      const d = density <= .125 ? 8 : density <= .25 ? 4 : density <= .5 ? 2 : 1;
      const scale = s * d;
      const sw = Math.ceil(imageWidth / d), sh = Math.ceil(imageHeight / d);
      const l = (imageWidth * s / 2 - cx) / scale;
      const t = (imageHeight * s / 2 - cy) / scale;
      const x0 = Math.max(0, Math.floor(l)), y0 = Math.max(0, Math.floor(t));
      const x1 = Math.min(sw, Math.ceil(l + vw / scale)), y1 = Math.min(sh, Math.ceil(t + vh / scale));
      if (x1 <= x0 || y1 <= y0) return null;
      if (detail?.d === d && detail.x <= x0 && detail.y <= y0 && detail.right >= x1 && detail.bottom >= y1)
        return detail;
      // Spend spare pixels on overscan, never on a full-size offscreen canvas.
      const width = x1 - x0, height = y1 - y0;
      const spare = Math.sqrt((width - height) ** 2 + 4 * 3_600_000) - width - height;
      const margin = bound(Math.floor(spare / 4), 0, 256);
      return { d, x: Math.max(0, x0 - margin), y: Math.max(0, y0 - margin),
        right: Math.min(sw, x1 + margin), bottom: Math.min(sh, y1 + margin), parts: [] };
    }

    async function refreshRegions() {
      detailTimer = 0;
      if (!frame?._regions || leaving || currentSession !== session || detailJob) return;
      const next = regionPlan();
      if (!next) { clearRegions(); return; }
      if (next === detail) return;
      // Let a page turn settle before asking for full-resolution detail.
      const wait = lastTurnAt + 165 - performance.now();
      if (lastTurnAt && wait > 0) {
        detailTimer = setTimeout(refreshRegions, Math.ceil(wait));
        return;
      }
      const owner = frame;
      const job = detailJob = { cancelled: false };
      const width = next.right - next.x, height = next.bottom - next.y;
      // Match MAX_REGION_PIXELS. A 4K viewport at 1:1 needs a single
      // JPEG scan. For larger crops keep only one strip in flight.
      const rows = Math.max(1, Math.floor(9_000_000 / width));
      const relevant = target => target.d === next.d && target.x < next.right && target.y < next.bottom &&
        target.right > next.x && target.bottom > next.y;
      try {
        for (let y = next.y; y < next.bottom; y += rows) {
          const h = Math.min(rows, next.bottom - y);
          const img = job.loading = new Image();
          img.className = "av-region";
          img.alt = ""; img.draggable = false; img.decoding = "async";
          img.src = owner._regions + `&d=${next.d}&x=${next.x}&y=${y}&w=${width}&h=${h}`;
          await decodeImageElement(img);
          if (job.cancelled || frame !== owner || leaving) return;
          if (img.naturalWidth !== width || img.naturalHeight !== h) throw new Error("region_size");
          next.parts.push({img, x: next.x, y});
          // A zoom can make a whole set of strips obsolete. Check before
          // starting another potentially expensive scan of the same JPEG.
          if (y + h < next.bottom) {
            const target = regionPlan();
            if (!target || target === detail) return;
            if (!relevant(target)) {
              detailTimer = setTimeout(refreshRegions, 45);
              return;
            }
          }
        }
        const current = regionPlan();
        if (!current || current === detail) return;
        if (relevant(current)) {
          releaseParts(detail);
          detail = next;
          positionRegions(!cam.running && !drag);
          for (const part of detail.parts) stage.insertBefore(part.img, error);
        }
        if (regionPlan() !== detail) detailTimer = setTimeout(refreshRegions, 45);
      } catch {
        if (!job.cancelled && frame === owner && !leaving) report("无法读取原图细节，暂时显示预览图");
      } finally {
        if (next !== detail) releaseParts(next);
        if (detailJob === job) detailJob = null;
        if (job.cancelled && !leaving && currentSession === session && frame?._regions) {
          job.loading?.removeAttribute("src");
          detailTimer = setTimeout(refreshRegions, 0);
        }
      }
    }

    function paintRegions(settled) {
      if (Math.max(cam.s, cam.running ? cam.ts : 0) * (window.devicePixelRatio || 1) <= frame.naturalWidth / imageWidth * 1.005) {
        clearRegions();
        return;
      }
      positionRegions(settled);
      if (detailJob) return;
      if (settled) {
        clearTimeout(detailTimer);
        detailTimer = setTimeout(refreshRegions, 0);
      } else if (!cam.running && !detailTimer) {
        detailTimer = setTimeout(refreshRegions, 110);
      }
    }

    function setupFrameBase(el, scale = fitAbs()) {
      if (!el || !imageWidth || !imageHeight) return;
      // A thumbnail may be a square crop of a portrait, or even a different
      // page of a work. The camera tracks the requested work, but the bitmap
      // always uses its own aspect ratio inside that projected rectangle.
      const w = el._regions ? imageWidth : el.naturalWidth || el.videoWidth || imageWidth;
      const h = el._regions ? imageHeight : el.naturalHeight || el.videoHeight || imageHeight;
      const actual = Math.min(imageWidth / w, imageHeight / h) * scale;
      frameBaseW = w * actual;
      frameBaseH = h * actual;
      frameBaseScale = scale;
      el.style.width = frameBaseW.toFixed(2) + "px";
      el.style.height = frameBaseH.toFixed(2) + "px";
    }

    // Re-bake CSS display box on settle (or drag start) so Chromium rasterizes zoomed images
    // at crisp 1:1 native pixel resolution instead of upscaling a small fit-sized GPU texture!
    function bakeFrameResolution() {
      if (!frame || !imageWidth || !imageHeight || !cam.s) return;
      if (frame._regions) return;
      if (animation && animation.playState === "running") return;
      const dpr = window.devicePixelRatio || 1;
      const dispW = imageWidth * cam.s;
      const capW = Math.min(8192, Math.max(vw * 2, (imageWidth / dpr) * 1.15));
      const targetW = Math.max(1, Math.min(dispW, capW));
      const scale = targetW / imageWidth;
      if (Math.abs(scale / frameBaseScale - 1) < .001) return;
      setupFrameBase(frame, scale);
    }

    function paintCamera(settled = false) {
      if (!frame || !imageWidth || !imageHeight || !frameBaseScale) return;
      if (settled && !drag) bakeFrameResolution();
      const rs = cam.s / frameBaseScale;
      const tx = cam.x - frameBaseW / 2;
      const ty = cam.y - frameBaseH / 2;
      const snap = settled && Math.abs(rs - 1) < 0.002;
      frame.style.transform = snap
        ? `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`
        : `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${rs.toFixed(5)})`;
      const f = fitAbs(stageBox);
      const rounded = cam.s <= f * 1.015;
      frame.classList.toggle("av-frame-rounded", rounded);
      if (rounded) {
        const rad = bound(10 / Math.max(0.15, rs), 1.5, 48);
        frame.style.setProperty("--av-frame-rad", rad.toFixed(2) + "px");
      }
      stage.classList.toggle("av-zoomed", ready);
      frame.classList.toggle("is-animating", !settled);
      if (frame._regions) paintRegions(settled);
    }

    function stopCamera() {
      cam.running = false;
      if (cam.raf) { cancelAnimationFrame(cam.raf); cam.raf = 0; }
      cam.vs = cam.vx = cam.vy = 0;
    }

    function stepCameraFrame(now) {
      cam.raf = 0;
      if (!cam.running || currentSession !== session || leaving || !frame) { cam.running = false; return; }
      const dt = Math.min(0.05, Math.max(1 / 480, (now - cam.last) / 1000));
      cam.last = now;

      // Animate scale in log-space so zooming feels geometrically uniform (constant perceived speed!)
      const logCur = Math.log(Math.max(1e-4, cam.s));
      const logTgt = Math.log(Math.max(1e-4, cam.ts));
      const logVel = cam.vs / Math.max(1e-4, cam.s);
      stepSpring(logCur, logVel, logTgt, cam.k, cam.c, dt, camTmp);
      cam.s = Math.exp(camTmp.value);
      cam.vs = camTmp.velocity * cam.s;

      stepSpring(cam.x, cam.vx, cam.tx, cam.k, cam.c, dt, camTmp);
      cam.x = camTmp.value; cam.vx = camTmp.velocity;

      stepSpring(cam.y, cam.vy, cam.ty, cam.k, cam.c, dt, camTmp);
      cam.y = camTmp.value; cam.vy = camTmp.velocity;

      const sErr = Math.abs(cam.s - cam.ts) / Math.max(1e-4, cam.ts);
      const pErr = Math.max(Math.abs(cam.x - cam.tx), Math.abs(cam.y - cam.ty));
      const vErr = Math.max(Math.abs(cam.vx), Math.abs(cam.vy), Math.abs(cam.vs / Math.max(1e-4, cam.ts)) * 120);

      if (sErr < 0.0005 && pErr < 0.18 && vErr < 1.8) {
        cam.s = cam.ts; cam.x = cam.tx; cam.y = cam.ty;
        cam.vs = cam.vx = cam.vy = 0;
        cam.running = false;
        paintCamera(true);
        syncZoomUI();
        maybeAutoUpgrade();
        return;
      }

      paintCamera(false);
      maybeAutoUpgrade();
      cam.raf = requestAnimationFrame(stepCameraFrame);
    }

    function driveCamera(ts, tx, ty, { omega = 20.5, zeta = 0.90, instant = false } = {}) {
      cam.ts = ts; cam.tx = tx; cam.ty = ty;
      if (instant || reducedMotion() || !frame) {
        stopCamera();
        cam.s = ts; cam.x = tx; cam.y = ty;
        paintCamera(true);
        syncZoomUI();
        maybeAutoUpgrade();
        return;
      }
      const [k, c] = wz(omega, zeta);
      cam.k = k; cam.c = c;
      cam.running = true;
      if (frame._regions && !detailJob) {
        clearTimeout(detailTimer);
        detailTimer = setTimeout(refreshRegions, 85);
      }
      if (!cam.raf) {
        cam.last = performance.now();
        cam.raf = requestAnimationFrame(stepCameraFrame);
      }
      syncZoomUI();
      maybeAutoUpgrade();
    }

    function applySessionZoom(instant = true) {
      if (!imageWidth || !imageHeight) return;
      stageBox = computeStageBox();
      const s = resolveModeAbsScale(stageBox);
      const b = panBounds(stageBox, s);
      let x = stageBox.cx;
      let y = stageBox.cy;
      if (sessionZoom.mode === "width" && imageHeight * s > stageBox.height) {
        // Width mode on tall artwork starts cleanly from the top edge
        y = b.maxY;
      }
      x = bound(x, b.minX, b.maxX);
      y = bound(y, b.minY, b.maxY);
      driveCamera(s, x, y, { omega: 19.5, zeta: 0.88, instant });
    }

    function reflowToStage(animate = true) {
      const prevBox = stageBox || computeStageBox();
      readViewport();
      const nextBox = computeStageBox();
      stageBox = nextBox;
      if (!frame || !imageWidth || !imageHeight || !ready) return;

      // Capture the exact image content point currently centered in prevBox
      const curS = Math.max(1e-4, cam.s || fitAbs(prevBox));
      const imgU = (prevBox.cx - cam.x) / curS;
      const imgV = (prevBox.cy - cam.y) / curS;

      const nextS = resolveModeAbsScale(nextBox);
      const b = panBounds(nextBox, nextS);
      let nx, ny;
      if (sessionZoom.mode === "fit") {
        nx = nextBox.cx;
        ny = nextBox.cy;
      } else if (sessionZoom.mode === "width") {
        nx = nextBox.cx;
        ny = bound(nextBox.cy - imgV * nextS, b.minY, b.maxY);
      } else {
        nx = bound(nextBox.cx - imgU * nextS, b.minX, b.maxX);
        ny = bound(nextBox.cy - imgV * nextS, b.minY, b.maxY);
      }
      driveCamera(nextS, nx, ny, { omega: 18.8, zeta: 0.88, instant: !animate });
    }

    function changeView(value) {
      if (!ready || !imageWidth || !imageHeight) return;
      cancelElementAnimations(frame);
      removeStaleFrames(frame);
      sessionZoom = ["fit", "width", "raw"].includes(value)
        ? { mode: value }
        : { mode: "pct", pct: Number(value) };
      applySessionZoom(false);
      renderDock();
    }

    function rememberZoomScale(scale, fit = fitAbs()) {
      sessionZoom = scale === fit ? { mode: "fit" } : { mode: "pct", pct: scale / fit * 100 };
    }

    function zoomAtPoint(factor, clientX, clientY, { omega = 24.0, zeta = 0.94, allowFitSnap = true } = {}) {
      if (!ready || !frame || !imageWidth || !imageHeight) return;
      cancelElementAnimations(frame);
      removeStaleFrames(frame);
      const f = fitAbs(stageBox);
      const lo = minAbs(stageBox), hi = maxAbs(stageBox);
      // Anchor on target state so continuous wheel ticks coalesce cleanly around the exact pointer pixel!
      const baseS = Math.max(1e-4, cam.ts || cam.s);
      const baseX = cam.tx;
      const baseY = cam.ty;
      const u = (clientX - baseX) / baseS;
      const v = (clientY - baseY) / baseS;
      let nextS = bound(baseS * factor, lo, hi);

      let nx, ny;
      if (allowFitSnap && Math.abs(nextS - f) / Math.max(1e-4, f) < 0.012 && ((baseS > f && factor < 1) || (baseS < f && factor > 1))) {
        nextS = f;
        nx = stageBox.cx;
        ny = stageBox.cy;
      } else {
        const b = panBounds(stageBox, nextS);
        nx = bound(clientX - u * nextS, b.minX, b.maxX);
        ny = bound(clientY - v * nextS, b.minY, b.maxY);
      }
      rememberZoomScale(nextS, f);
      driveCamera(nextS, nx, ny, { omega, zeta });
    }

    function syncProgress(restart = false) {
      if (!playMode) {
        progressAnim?.cancel(); progressAnim = null; progressTrack.hidden = true; return;
      }
      progressTrack.hidden = false;
      if (!running || !ready || pendingTarget !== null || refreshing || reducedMotion()) {
        if (!running || reducedMotion()) {
          progressAnim?.cancel(); progressAnim = null; progressBar.style.transform = "scaleX(0)";
        }
        return;
      }
      if (!restart && progressAnim && progressAnim.playState === "running") return;
      progressAnim?.cancel();
      const duration = Math.max(100, playCycleMs || seconds * 1000);
      const elapsed = restart ? 0 : bound(performance.now() - playCycleStart, 0, duration);
      if (progressBar.animate) {
        progressAnim = progressBar.animate(
          [{ transform: `scaleX(${elapsed / duration})` }, { transform: "scaleX(1)" }],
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
      const zoomChoices = [["fit", "适屏"], ["width", "适宽"], ["raw", "原始像素"], ["125", "125%"], ["150", "150%"], ["200", "200%"]];
      const showFilmToggle = items.length > 1;
      // Keep HD slot stable across hdLoaded toggle so spine buttons NEVER shift when HD loads!
      const nextStructKey = playMode ? "play"
        : [photo().workId || "", photo().pageOnly || false, !!photo().hd, photo().animated, photo().pageFavorite, Boolean(options.onFavorite), showFilmToggle, Boolean(options.onRecycle), Boolean(options.onSystemRecycle), options.recycleLabel || ""].join(":");

      const patchInPlace = () => {
        if (playMode) {
          dockRefs.playStateDot.classList.toggle("av-running", running);
          dockRefs.playStateDot.title = items.length === 1 && !loadMore ? "仅一张" : running ? "播放中" : "已暂停";
          const toggleLabel = running ? "暂停" : "继续", toggleIcon = running ? "vPause" : "vPlay";
          if (dockRefs.toggleBtn.dataset.tool !== toggleIcon) {
            dockRefs.toggleBtn.dataset.tool = toggleIcon;
            dockRefs.toggleBtn.replaceChildren(iconNode(toggleIcon, 17));
          }
          dockRefs.toggleBtn.dataset.spineTip = toggleLabel + " · Space";
          dockRefs.toggleBtn.setAttribute("aria-label", toggleLabel);
          dockRefs.toggleBtn.disabled = items.length <= 1 && !loadMore;
          const secLabel = seconds + " 秒";
          dockRefs.secBtn.dataset.spineTip = "切换间隔：" + secLabel;
          dockRefs.secBtn.setAttribute("aria-label", "切换间隔：" + secLabel);
          syncZoomUI(); syncProgress(false);
          return;
        }
        if (dockRefs.hdBtn) {
          const done = Boolean(photo().hdLoaded);
          dockRefs.hdBtn.classList.toggle("is-hd-loaded", done);
          dockRefs.hdBtn.disabled = done;
          dockRefs.hdBtn.dataset.spineTip = done ? "已载入高清原图" : "加载高清原图";
          dockRefs.hdBtn.setAttribute("aria-label", done ? "已载入高清原图" : "加载高清原图");
        }
        if (dockRefs.favBtn) {
          const liked = Boolean(options.isFavorite?.(photo())), favLabel = liked ? "取消收藏" : "收藏";
          dockRefs.favBtn.classList.toggle("av-liked", liked);
          dockRefs.favBtn.setAttribute("aria-pressed", String(liked));
          dockRefs.favBtn.dataset.spineTip = favLabel + " · N";
          dockRefs.favBtn.setAttribute("aria-label", liked ? "已收藏" : "收藏");
          dockRefs.favBtn.disabled = busy;
        }
        dockRefs.tagsBtn.classList.toggle("is-active", panelVisible);
        dockRefs.tagsBtn.setAttribute("aria-expanded", String(panelVisible));
        dockRefs.playButton.disabled = !items.length;
        if (dockRefs.filmBtn) {
          dockRefs.filmBtn.classList.toggle("is-active", filmOpen);
          dockRefs.filmBtn.setAttribute("aria-pressed", String(filmOpen));
        }
        syncZoomUI(); syncTagCountBadge(); syncProgress(false);
      };

      if (dockStructKey === nextStructKey && dock.childElementCount > 0) { patchInPlace(); return; }
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(false);
      const focusedTool = dock.contains(document.activeElement) && document.activeElement.matches(":focus-visible") && document.activeElement.dataset.tool;
      if (focusedTool) queueMicrotask(() => {
        if (dialog.open && [dialog, document.body].includes(document.activeElement))
          dock.querySelector('[data-tool="' + focusedTool + '"]')?.focus({ preventScroll: true });
      });
      dockStructKey = nextStructKey;
      lastZoomTip = ""; lastZoomCustom = null;
      dock.replaceChildren();

      if (playMode) {
        const playStateDot = element("span", "av-play-dot");
        const toggleBtn = spineButton("暂停", "vPause", togglePlay, { tool: "vPause", shortcut: "Space" });
        const secBtn = spinePopup("切换间隔", "vClock", [[3, "3 秒"], [5, "5 秒"], [10, "10 秒"]], () => seconds, value => {
          seconds = value; options.onSeconds?.(value); if (running) schedule(); renderDock();
        }, { tool: "clock" });
        const zoomBtn = spinePopup(zc.label, "vZoom", zoomChoices, getZoomSelected, changeView, { tool: "zoom", shortcut: "+/-" });
        const exitBtn = spineButton("退出播放", "vWinClose", goBack, { tool: "exit", shortcut: "Esc", iconSize: 15 });
        dock.append(playStateDot, toggleBtn, element("span", "av-spine-sep"), secBtn, zoomBtn, element("span", "av-spine-sep"), exitBtn);
        Object.assign(dockRefs, { playStateDot, toggleBtn, secBtn, zoomBtn, hdBtn: null, favBtn: null, tagsBtn: null, playButton: null, filmBtn: null });
        patchInPlace();
        return;
      }

      const extraTools = [];
      let hdBtn = null;
      if (options.onSave && !photo().animated) {
        extraTools.push(
          spineButton("保存到本地", "vSave", () => saveOnline("all"), { tool: "save", className: "is-accent" }),
          spinePopup("选页保存", "vPages", [["current", "保存当前页"], ["select", "勾选指定页"], ["missing", "补齐未保存页"]], "", saveOnline, { tool: "pages" })
        );
      }
      if (photo().workId && photo().total > 1) {
        extraTools.push(
          spinePopup("作品选项", "vWork", [["tags", photo().pageOnly ? "编辑整件标签" : "仅编辑本页标签"],
            ["fav", photo().pageFavorite ? "取消本页收藏" : "收藏当前页"], ["recycle", photo().trashed ? "恢复当前页" : "回收当前页"]], "", key => {
              if (key === "fav") return toggleFavorite(true);
              if (key === "recycle") return recycle(true);
              const p = photo(); p.pageOnly = !p.pageOnly; lastTagsKey = ""; p.tagRecords = undefined;
              setPanel(true); updateDetails(null, true); renderDock(); report(p.pageOnly ? "编辑当前页" : "编辑整件作品");
          }, { tool: "work" })
        );
      }
      if (photo().hd) {
        hdBtn = spineButton("加载高清原图", "vHd", () => upgrade(true), { tool: "hd" });
        extraTools.push(hdBtn);
      }
      if (extraTools.length) {
        dock.append(...extraTools, element("span", "av-spine-sep"));
      }

      let favBtn = null;
      if (options.onFavorite) {
        favBtn = spineButton("收藏", "vHeart", toggleFavorite, { tool: "heart", shortcut: "N" });
        dock.append(favBtn);
      }
      const tagsBtn = spineButton("标签", "vTag", e => setPanel(!panelVisible, e.detail === 0, true), {
        tool: "tags",
        shortcut: "M",
        className: panelVisible ? "is-active" : "",
      });
      tagsBtn.setAttribute("aria-expanded", String(panelVisible));
      dock.append(tagsBtn, element("span", "av-spine-sep"));

      const zoomBtn = spinePopup(zc.label, "vZoom", zoomChoices, getZoomSelected, changeView, { tool: "zoom", shortcut: "+/-" });
      const playButton = spineButton("幻灯片播放", "vPlay", beginPlay, { tool: "play", shortcut: "F5" });
      dock.append(zoomBtn, playButton);
      let filmBtn = null;
      if (showFilmToggle) {
        filmBtn = spineButton("缩略胶片条", "vFilm", () => setFilmOpen(!filmOpen), {
          tool: "film",
          className: filmOpen ? "is-active" : "",
        });
        dock.append(filmBtn);
      }

      if (options.onRecycle || options.onSystemRecycle) {
        dock.append(element("span", "av-spine-sep"));
        const isRestore = options.recycleLabel === "恢复";
        if (options.onRecycle) {
          dock.append(spineButton(
            isRestore ? "恢复照片" : "移入回收站",
            isRestore ? "vReplay" : "vTrash",
            recycle,
            { tool: "recycle", className: isRestore ? "" : "av-danger", shortcut: options.onSystemRecycle ? "" : "Del" }
          ));
        }
        if (options.onSystemRecycle) {
          dock.append(spineButton("移至系统回收站", "vTrash", systemRecycle, { tool: "sys-recycle", className: "av-danger", shortcut: "Del" }));
        }
      }

      Object.assign(dockRefs, { hdBtn, favBtn, tagsBtn, zoomBtn, playButton, filmBtn });
      patchInPlace();
    }

    const filmNodes = new Map();
    function setFilmOpen(next, instant = false) {
      const want = Boolean(next) && !playMode && items.length > 1;
      filmOpen = want;
      dialog.classList.toggle("av-film-open", want);
      if (want) {
        populateFilmNodes();
        animateFilmTo(true, instant);
      } else {
        animateFilmTo(false, instant);
      }
      renderDock();
      // Never shrink or vertically jump image! Only softly clamp pan bounds if filmstrip closes while scrolled into extraBottom.
      if (!want && ready && frame) {
        const b = panBounds(stageBox, cam.ts);
        if (cam.ty < b.minY || cam.ty > b.maxY) {
          driveCamera(cam.ts, bound(cam.tx, b.minX, b.maxX), bound(cam.ty, b.minY, b.maxY), { omega: 20, zeta: 0.90, instant });
        }
      }
    }

    function populateFilmNodes() {
      const first = Math.max(0, Math.min(index - 4, items.length - 9));
      const slice = items.slice(first, first + 9);
      const wantIds = new Set(slice.map(item => item.id));
      for (const [id, btn] of filmNodes) { if (!wantIds.has(id)) { btn.remove(); filmNodes.delete(id); } }
      const ordered = [];
      let activeBtn = null;
      for (let i = 0; i < slice.length; i++) {
        const item = slice[i], pos = first + i;
        let thumb = filmNodes.get(item.id);
        if (!thumb) {
          thumb = element("button"); thumb.type = "button";
          const img = element("img"); img.alt = ""; img.draggable = false; img.src = item.thumb || item.src;
          thumb.append(img);
          thumb.onclick = async e => {
            if (e.detail > 0) dialog.focus({ preventScroll: true });
            if (tagWrite) await tagWrite.catch(() => {});
            const { signal } = sequence;
            if (refreshing) await refreshing;
            if (signal.aborted || leaving) return;
            const target = items.findIndex(row => row.id === thumb._item.id);
            if (target >= 0 && index !== target) { navDir = target > index ? 1 : -1; load(target); }
          };
          filmNodes.set(item.id, thumb);
        } else {
          const img = thumb.firstElementChild, desiredSrc = item.thumb || item.src;
          if (img && img.getAttribute("src") !== desiredSrc) img.src = desiredSrc;
        }
        thumb._item = item;
        thumb.setAttribute("aria-label", loadPrevious ? item.title : "第 " + (pos + 1) + " 张，" + item.title);
        if (index === pos) {
          thumb.setAttribute("aria-current", "true");
          activeBtn = thumb;
        } else thumb.removeAttribute("aria-current");
        ordered.push(thumb);
      }
      const sameOrder = film.children.length === ordered.length && ordered.every((n, i) => film.children[i] === n);
      if (!sameOrder) {
        for (let i = 0; i < ordered.length; i++) {
          if (film.children[i] !== ordered[i]) film.insertBefore(ordered[i], film.children[i] || null);
        }
      }
      if (activeBtn) {
        // Use offsetLeft (avoids forcing getBoundingClientRect() layout on both elements!)
        const targetScroll = activeBtn.offsetLeft - (film.clientWidth - activeBtn.offsetWidth) / 2;
        if (Math.abs(film.scrollLeft - targetScroll) > 1) film.scrollLeft = Math.max(0, targetScroll);
      }
    }

    function renderFilm() {
      const show = filmOpen && !playMode && items.length > 1;
      dialog.classList.toggle("av-film-open", show);
      if (!show) {
        if (!filmWrap.hidden && filmAnim.target !== 0) animateFilmTo(false, false);
        return;
      }
      if (filmWrap.hidden || filmAnim.target !== 1) animateFilmTo(true, false);
      populateFilmNodes();
    }

    let lastBackLabel = "", lastFsFull = null;
    function renderTitle() {
      const cur = photo();
      const peekText = [cur.title, cur.author, cur.total > 1 ? (cur.page + 1) + " / " + cur.total : "", cur.animated ? "动图" : "", cur.pageOnly ? "本页标签" : "", cur.partialFavorite ? "部分收藏" : ""].filter(Boolean).join("  ·  ");
      if (namePeek && namePeek.textContent !== peekText) namePeek.textContent = peekText || "";
      if (refreshing) countEl.textContent = "更新中…";
      else if (refreshFailed) countEl.textContent = "更新失败";
      else if (index >= 0) {
        const effectiveTotal = typeof totalCount === "number" ? Math.max(totalCount, items.length) : items.length;
        countEl.textContent = loadPrevious
          ? (typeof totalCount === "number" ? fmtCount(effectiveTotal) + " 张" : fmtCount(items.length) + " 张")
          : fmtCount(index + 1) + " / " + fmtCount(effectiveTotal);
      } else countEl.textContent = items.length ? "未匹配" : "0 / 0";
      const backLabel = playMode ? "退出播放" : "返回相册";
      if (backLabel !== lastBackLabel) {
        lastBackLabel = backLabel;
        setTip(back, backLabel, "Esc", { place: "bottom" });
        back.setAttribute("aria-label", backLabel);
      }
      fullscreen.hidden = !document.fullscreenEnabled;
      const isFull = Boolean(document.fullscreenElement);
      if (isFull !== lastFsFull) {
        lastFsFull = isFull;
        const fsLabel = isFull ? "退出全屏" : "全屏";
        setTip(fullscreen, fsLabel, isFull ? "Esc" : "", { place: "bottom" });
        fullscreen.setAttribute("aria-label", fsLabel);
        fullscreen.replaceChildren(iconNode(isFull ? "vShrink" : "vScreen", 15));
      }
      const empty = !items.length && !refreshing && !refreshFailed;
      prev.disabled = empty || (playMode ? (items.length <= 1 && !loadPrevious) : (index === 0 && !loadPrevious));
      next.disabled = empty || (playMode ? (items.length <= 1 && !loadMore) : (index >= 0 && index === items.length - 1 && !loadMore));
    }

    // Floating zero-reflow micro-action bar for local glass tag chips
    let activeChipRecord = null, chipBarHideTimer = 0;
    function hideChipBar(immediate = false) {
      clearTimeout(chipBarHideTimer);
      if (immediate) {
        activeChipRecord = null;
        chipBar.hidden = true;
        chipBar.setAttribute("aria-hidden", "true");
        chipBar.classList.remove("is-shown");
        return;
      }
      chipBarHideTimer = setTimeout(() => {
        activeChipRecord = null;
        chipBar.classList.remove("is-shown");
        chipBar.hidden = true;
        chipBar.setAttribute("aria-hidden", "true");
      }, 160);
    }

    async function runChipAction(act, record, triggerBtn) {
      if (!record || !act) return;
      const item = photo();
      if (act === "inc") { applyImmediateFilterToggle(record, false); return; }
      if (act === "exc") { applyImmediateFilterToggle(record, true); return; }
      if (act === "star") {
        if (busy) return;
        busy = true; if (triggerBtn) triggerBtn.disabled = true;
        try {
          if (await options.onTagBookmark(item, record) === false) { report("标签收藏未能保存"); return; }
          details.delete(item);
          if (currentSession === session && photo() === item) {
            const msg = record.bookmarked ? "已取消收藏标签" : "已收藏标签";
            updateDetails(undefined, true);
            report(msg);
          }
        } catch (err) { report(err.message); }
        finally { busy = false; if (triggerBtn) triggerBtn.disabled = false; hideChipBar(true); }
      } else if (act === "del") {
        if (busy || panelConfirmClose) return;
        hideChipBar(true);
        const confirmed = await confirmPanelTagDelete(record);
        if (!confirmed || currentSession !== session || photo() !== item) return;
        busy = true;
        try {
          const action = !item.workId && record.source === "manual" ? "tag_clear" : "tag_block";
          if (await editTag(item, record.id || record.name, action) === false) { report("标签修改未能保存"); return; }
          if (currentSession === session && photo() === item) {
            updateDetails(undefined, true);
            report(record.source === "manual" ? "已移除人工标签" : "已在该图屏蔽此标签");
          }
        } catch (err) { report(err.message); }
        finally { busy = false; }
      }
    }

    function showChipBarFor(chip) {
      if (!chip?._record || !chip.classList.contains("is-local") || panelConfirmClose) return;
      const record = chip._record;
      const hasFilterCtrl = Boolean(options.onApplyFilter);
      const hasBookmark = Boolean(options.onTagBookmark && record.id);
      const hasRemove = Boolean(options.onTagEdit);
      if (!hasFilterCtrl && !hasBookmark && !hasRemove) return;
      clearTimeout(chipBarHideTimer);
      activeChipRecord = record;
      const rKey = tagKey(record);
      const inInc = activeInclude.some(t => tagKey(t) === rKey);
      const inExc = activeExclude.some(t => tagKey(t) === rKey);
      const frag = document.createDocumentFragment();
      const mk = (cls, sym, sz, actName, aria) => {
        const b = element("button", "av-tag-act" + (cls ? " " + cls : ""));
        b.type = "button"; b.dataset.act = actName; b.setAttribute("aria-label", aria); b.title = aria;
        b.append(iconNode(sym, sz));
        return b;
      };
      if (hasFilterCtrl) {
        frag.append(
          mk(inInc ? "is-filter-on" : "", "plus", 12, "inc", inInc ? "取消叠加筛选" : "叠加筛选"),
          mk(inExc ? "is-filter-exc" : "", "minus", 12, "exc", inExc ? "取消排除" : "排除此标签")
        );
      }
      if (hasBookmark) frag.append(mk(record.bookmarked ? "is-bookmarked" : "", "star", 13, "star", record.bookmarked ? "取消收藏此标签" : "收藏此标签"));
      if (hasRemove) frag.append(mk("is-remove", "vTrash", 13, "del", record.source === "manual" ? "移除此人工标签" : "在该图屏蔽此标签"));
      chipBar.replaceChildren(frag);
      chipBar.hidden = false;
      chipBar.setAttribute("aria-hidden", "false");
      const pRect = panel.getBoundingClientRect();
      const cRect = chip.getBoundingClientRect();
      const bw = chipBar.offsetWidth || 96;
      const bh = chipBar.offsetHeight || 28;
      let left = cRect.left - pRect.left + (cRect.width - bw) / 2;
      left = bound(left, 10, Math.max(10, pRect.width - bw - 10));
      let top = cRect.top - pRect.top - bh - 5;
      if (top < 8) top = cRect.bottom - pRect.top + 5;
      chipBar.style.left = Math.round(left) + "px";
      chipBar.style.top = Math.round(top) + "px";
      chipBar.classList.add("is-shown");
    }

    listen(groupsEl, "pointerover", e => {
      const chip = e.target.closest(".av-tag-chip.is-local");
      if (chip) showChipBarFor(chip);
    });
    listen(groupsEl, "pointerout", e => {
      const chip = e.target.closest(".av-tag-chip.is-local");
      if (!chip) return;
      const to = e.relatedTarget;
      if (to && (chip.contains(to) || chipBar.contains(to))) return;
      hideChipBar(false);
    });
    listen(chipBar, "pointerenter", () => clearTimeout(chipBarHideTimer));
    listen(chipBar, "pointerleave", () => hideChipBar(false));
    listen(chipBar, "click", e => {
      const btn = e.target.closest("button[data-act]");
      if (!btn || !activeChipRecord) return;
      e.stopPropagation();
      if (e.detail > 0) dialog.focus({ preventScroll: true });
      runChipAction(btn.dataset.act, activeChipRecord, btn);
    });
    listen(panelScroll, "scroll", () => hideChipBar(true), { passive: true });

    groupsEl.addEventListener("contextmenu", e => {
      const chip = e.target.closest(".av-tag-chip");
      if (!chip?._record) return;
      e.preventDefault();
      e.stopPropagation();
      const record = chip._record;
      const raw = record.raw || record.id || record.name;
      if (!chip.classList.contains("is-local") && (options.onToggleExcludeTag || options.onSearchTag)) {
        const excluded = Boolean(options.isExcludedTag?.(record));
        const menuItems = [];
        if (options.onSearchTag) {
          menuItems.push({
            label: "搜索此标签",
            icon: "search",
            run: () => {
              const item = photo();
              dismiss();
              options.onSearchTag(record, item);
            },
          });
        }
        if (options.onToggleExcludeTag) {
          menuItems.push({
            label: excluded ? "取消全局排除" : "全局排除此标签",
            icon: excluded ? "check" : "minus",
            run: async () => {
              try {
                const ok = await options.onToggleExcludeTag(record, !excluded);
                if (ok !== false) {
                  lastTagsKey = "";
                  renderTags();
                  report((excluded ? "已取消排除标签：" : "已全局排除标签：") + (record.name || raw));
                }
              } catch (err) { report(err?.message || "操作失败"); }
            },
          });
        }
        if (raw) {
          if (menuItems.length) menuItems.push({ separator: true });
          menuItems.push({
            label: "复制标签",
            icon: "edit",
            run: () => {
              if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(raw).then(() => report("已复制标签：" + raw)).catch(() => {});
              }
            },
          });
        }
        if (menuItems.length && window.AlbumPopover?.open) {
          window.AlbumPopover.open({
            anchor: chip,
            container: dialog,
            point: { x: e.clientX, y: e.clientY },
            label: "标签操作",
            items: menuItems,
          });
          return;
        }
      }
      if (raw && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(raw).then(() => report("已复制标签：" + raw)).catch(() => {});
      }
    });
    groupsEl.addEventListener("click", async e => {
      const chip = e.target.closest(".av-tag-chip");
      if (!chip?._record) return;
      e.stopPropagation();
      if (chip.classList.contains("is-local")) {
        if (options.onApplyFilter) applyImmediateFilterToggle(chip._record, e.shiftKey);
        return;
      }
      if (options.onSearchTag) {
        const item = photo();
        dismiss();
        options.onSearchTag(chip._record, item);
      }
    });

    const fallbackOrder = [
      "画师", "角色", "作品",
      "裸露", "性行为", "性交体位", "调教与束缚", "配对与关系", "性癖与题材",
      "贴身与制服", "日常服装", "身体部位", "人物属性", "外貌与神态", "姿态与动作",
      "构图与画面", "场景与物品", "元信息", "元数据", "角色与作品", "其他"
    ];

    function renderTags() {
      hideChipBar(true);
      const item = photo();
      const needle = search.value.trim().toLocaleLowerCase();
      const incKeys = new Set(activeInclude.map(tagKey));
      const excKeys = new Set(activeExclude.map(tagKey));
      const tagsKey = JSON.stringify([item.id, item.detailsVersion ?? -1, item.tagRecords?.length ?? 0, needle, [...incKeys], [...excKeys], options.excludedKey?.() || ""]);
      if (tagsKey === lastTagsKey) return;
      lastTagsKey = tagsKey;

      const priorFocus = groupsEl.contains(document.activeElement) && document.activeElement.dataset.tagName;
      const tags = item.tagRecords || Array.from(new Set(item.tags || []), name => ({ name }));
      const baseOrder = Array.isArray(item.categoryOrder) && item.categoryOrder.length ? item.categoryOrder : fallbackOrder;
      const orderRank = new Map(baseOrder.map((c, i) => [c, i]));
      const visible = needle ? tags.filter(tag => (tag.name + " " + (tag.id || "") + " " + (tag.raw || "")).toLocaleLowerCase().includes(needle)) : tags;
      const sections = new Map();
      for (const tag of visible) {
        const label = tag.category || "其他";
        let arr = sections.get(label);
        if (!arr) { arr = []; sections.set(label, arr); }
        arr.push(tag);
      }
      const rankOf = cat => orderRank.get(cat) ?? (cat === "其他" ? Number.MAX_SAFE_INTEGER : baseOrder.length);
      const order = [...sections.keys()].sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b, "zh-Hans"));
      const hasFilterCtrl = Boolean(options.onApplyFilter);
      const hasRemove = Boolean(options.onTagEdit);
      const isOnlineTagMode = !hasFilterCtrl && !hasRemove && !options.onTagBookmark && tags.some(t => t.source === "site" || t.raw);
      const catTone = cat => cat === "画师" ? " is-cat-artist"
        : cat === "角色" ? " is-cat-character"
        : cat === "作品" ? " is-cat-copyright"
        : (cat === "元数据" || cat === "元信息") ? " is-cat-meta"
        : (cat === "裸露" || cat === "性行为" || cat === "性交体位" || cat === "调教与束缚" || cat === "性癖与题材") ? " is-cat-rose"
        : "";
      const frag = document.createDocumentFragment();

      for (const label of order) {
        const records = sections.get(label);
        if (!records?.length) continue;
        const tone = catTone(label);
        const group = element("section", "av-group" + tone), heading = element("h3");
        heading.append(element("span", "av-group-label", label), element("span", "av-group-count", String(records.length)));
        const cloud = element("div", "av-tag-cloud");

        if (isOnlineTagMode) {
          for (const record of records) {
            const isGloballyExc = Boolean(options.isExcludedTag?.(record));
            const chip = element("button", "av-tag-chip" + tone + (isGloballyExc ? " is-exc" : ""));
            chip.type = "button";
            chip._record = record;
            chip.dataset.tagName = record.name;
            if (isGloballyExc) chip.append(element("span", "av-chip-prefix", "−"));
            chip.append(element("span", "av-chip-text", record.name));
            const rawTip = record.raw && record.raw !== record.name ? record.raw + " · " : "";
            const excTip = isGloballyExc ? "已全局排除 · " : "";
            setTip(chip, rawTip + excTip + (options.onToggleExcludeTag ? "左键搜索 · 右键菜单" : options.onSearchTag ? "点击搜索 · 右键复制" : "右键复制"), "", { place: "top" });
            cloud.append(chip);
          }
        } else {
          for (const record of records) {
            const tag = record.name, rKey = tagKey(record);
            const inInc = incKeys.has(rKey), inExc = excKeys.has(rKey);
            const pct = typeof record.score === "number" ? Math.round(record.score * 100) : null;
            const tier = record.source === "manual" || record.source === "site" || record.bookmarked || (pct !== null && pct >= 85) ? "is-high"
              : pct === null || pct >= 65 ? "is-mid" : "is-low";
            const chip = element("button", "av-tag-chip is-local " + tier + tone + (inInc ? " is-inc" : inExc ? " is-exc" : "") + (record.bookmarked ? " is-bookmarked" : ""));
            chip.type = "button";
            chip._record = record;
            chip.dataset.tagName = tag;
            if (inExc) chip.append(element("span", "av-chip-prefix", "−"));
            chip.append(element("span", "av-chip-text", tag));
            if (record.bookmarked) chip.append(element("span", "av-chip-dot is-star"));
            else if (record.source === "manual") chip.append(element("span", "av-chip-dot is-manual"));
            else if (pct !== null) chip.append(element("span", "av-chip-pct", pct + "%"));
            cloud.append(chip);
          }
        }
        group.append(heading, cloud);
        frag.append(group);
      }
      if (!sections.size) {
        const loading = Boolean(options.loadDetails && !item.detailsVersion && !item.tagRecords);
        frag.append(element("p", "av-empty", needle ? "没有匹配的标签" : loading ? "正在读取标签…" : "这张照片还没有标签"));
      }
      groupsEl.replaceChildren(frag);
      if (priorFocus) [...groupsEl.querySelectorAll("button.av-tag-chip")].find(btn => btn.dataset.tagName === priorFocus)?.focus({ preventScroll: true });
      requestAnimationFrame(syncScrollInsets);

      const ext = item.title?.match(/\.([A-Za-z0-9]+)$/)?.[1];
      const format = (item.format || ext || "").toUpperCase();
      const dims = item.w && item.h ? item.w + " × " + item.h : "";
      metaBrief.textContent = [format, dims, item.sizeLabel].filter(Boolean).join(" · ") || "文件信息";
      const metaFrag = document.createDocumentFragment();
      for (const [k, v] of [[item.site ? "标题" : "文件名", item.title], ["作者", item.author], ["来源", item.site ? item.site + " · " + item.remote : ""], ["页码", item.total ? (item.page + 1) + " / " + item.total : ""], ["文件夹", item.folder], ["尺寸", dims ? dims + " px" : ""], ["格式", format], ["大小", item.sizeLabel]]) {
        if (v) metaFrag.append(element("dt", "", k), element("dd", "", v));
      }
      if (item.artistId > 0 && options.onArtist) {
        const link = button("查看画师作品", "external", () => { dismiss(); options.onArtist(item); }, "", true, 14);
        const dd = element("dd"); dd.append(link); metaFrag.append(element("dt", "", "画师"), dd);
      }
      metaDl.replaceChildren(metaFrag);
    }

    function setPanel(visible, focusSearch = false, persist = true, instant = false) {
      const next = Boolean(visible);
      panelVisible = next;
      if (persist && !playMode) rememberedPanelOpen = next;
      panel.inert = !next || playMode;
      dialog.classList.toggle("av-panel-open", next);
      if (next) {
        if (!panelChromeReady) {
          clearTimeout(panelChromeTimer);
          panelChromeTimer = setTimeout(() => {
            panelChromeTimer = 0;
            if (currentSession !== session || leaving || !panelVisible) return;
            panelChromeReady = true;
            ensurePanelChrome();
            syncScrollInsets();
          }, instant ? 0 : 220);
        } else {
          ensurePanelChrome();
        }
        syncFilterBar();
        renderTags();
        updateDetails();
      } else {
        panelConfirmClose?.(); setAddOpen(false);
        if (panel.contains(document.activeElement)) dialog.focus({ preventScroll: true });
      }
      // Lockstep coordinated liquid animation: Top Capsule + Tag Panel + Image FLIP Camera!
      syncCapCapsule(instant);
      animatePanelTo(next, instant);
      renderDock();
      reflowToStage(!instant);
      if (focusSearch) (next ? search : dockRefs.tagsBtn || dock.querySelector('[aria-label="标签"]'))?.focus({ preventScroll: true });
    }

    function resetDetails() {
      panelConfirmClose?.();
      search.value = "";
      syncSearchChrome();
      setAddOpen(false);
      meta.open = false;
      panelScroll.scrollTop = 0;
      lastTagsKey = "";
    }

    function restore(saved) {
      search.value = saved.query || "";
      syncSearchChrome();
      meta.open = Boolean(saved.metaOpen);
      setPanel(Boolean(saved.panel), false, false, true);
      setFilmOpen(Boolean(saved.film), true);
      panelScroll.scrollTop = saved.scroll || 0;
      setControls(saved.controls !== false, false);
      applySessionZoom(true);
    }

    // Draft, HD and motion decoders can all replace the dimensions mid-zoom.
    // Retarget the existing spring without changing the user's percentage.
    function updateFrameSize(item, w, h) {
      imageWidth = w;
      imageHeight = h;
      if (!item.hd || item.hdLoaded || !(item.w > 0 && item.h > 0)) {
        item.w = w;
        item.h = h;
      }
      const target = resolveModeAbsScale();
      const ratio = target / cam.ts;
      cam.s *= ratio;
      cam.vs *= ratio;
      cam.ts = target;
      frameBaseScale = frameBaseW / w;
      frameBaseH = h * frameBaseScale;
      const b = panBounds(stageBox, target);
      cam.tx = bound(cam.tx, b.minX, b.maxX);
      cam.ty = bound(cam.ty, b.minY, b.maxY);
      if (!cam.running && !drag) {
        cam.x = cam.tx;
        cam.y = cam.ty;
      }
    }

    async function saveOnline(mode) {
      try { const msg = await options.onSave(photo(), mode); if (msg) report(msg); }
      catch (err) { report(err.message); }
    }

    async function upgrade(explicit = false) {
      const item = photo();
      if (!item?.hd || item.hdLoaded || item.upgrading || (!explicit && item.hdFailed) || pendingTarget !== null || !ready) return;
      const ticket = request;
      item.upgrading = true;
      try {
        upgradeRequest?.abort();
        const ctrl = new AbortController();
        upgradeRequest = ctrl;
        const entry = await fetchOriginalCached({ ...item, originalSrc: item.hd }, ctrl.signal);
        if (ticket !== request || currentSession !== session || item !== photo() || leaving) return;
        item.originalSrc = item.hd;
        item.hdLoaded = true;

        updateFrameSize(item, entry.w, entry.h);

        const old = frame;
        const el = (entry.img && !entry.img.isConnected) ? entry.img : createImgNode(entry.src, item.title, entry.blobUrl);
        cancelElementAnimations(el);
        el.className = "av-frame";
        el.draggable = false;
        el.alt = item.title;
        el.style.cssText = "";
        el.style.width = frameBaseW.toFixed(2) + "px";
        el.style.height = frameBaseH.toFixed(2) + "px";
        if (entry.blobUrl) el._blobUrl = entry.blobUrl;

        stage.insertBefore(el, error);
        frame = el;
        paintCamera(!cam.running);

        if (old && old !== el) {
          if (reducedMotion() || !el.animate) { detachFrame(old); flushDeferredRevokes(); }
          else {
            el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "cubic-bezier(.22, 1, .36, 1)" })
              .finished.catch(() => {}).finally(() => { if (old !== frame) detachFrame(old); flushDeferredRevokes(); });
          }
        }
        renderDock();
        lastTagsKey = "";
        if (panelVisible) renderTags();
        if (explicit) report("已载入原图");
      } catch (e) {
        if (ticket === request && e.name !== "AbortError") {
          item.hdFailed = true;
          if (explicit) report(e.message);
        }
      } finally {
        item.upgrading = false;
      }
    }

    function createImgNode(srcUrl, title, blobUrl = null) {
      const el = new Image();
      el.className = "av-frame";
      el.alt = title || "";
      el.draggable = false;
      if (blobUrl) el._blobUrl = blobUrl;
      el.src = srcUrl;
      return el;
    }

    function cancelElementAnimations(el) {
      for (const anim of el?.getAnimations?.() || []) anim.cancel();
    }

    function detachFrame(el) {
      if (!el) return;
      if (el === frame && el._regions) clearRegions();
      cancelElementAnimations(el);
      if (el._stopMotion) { try { el._stopMotion(); } catch {} el._stopMotion = null; }
      if (el.tagName === "VIDEO") { try { el.pause(); el.removeAttribute("src"); el.load(); } catch {} }
      if (el._motionUrl) { URL.revokeObjectURL(el._motionUrl); el._motionUrl = null; }
      el.remove();
    }

    function removeStaleFrames(keepEl) {
      outgoingAnim?.cancel(); outgoingAnim = null;
      for (const el of stage.querySelectorAll(".av-frame")) { if (el !== keepEl) detachFrame(el); }
      if (outgoingFrame && outgoingFrame !== keepEl) outgoingFrame = null;
      flushDeferredRevokes();
    }

    function swapFrame(nextImg, preserveOutgoing) {
      clearRegions();
      if (preserveOutgoing && frame && frame !== nextImg && frame.isConnected && !reducedMotion()) {
        // Keep at most ONE outgoing frame so rapid switching never piles up ghosts!
        outgoingAnim?.cancel(); outgoingAnim = null;
        for (const el of stage.querySelectorAll(".av-frame")) { if (el !== frame && el !== nextImg) detachFrame(el); }
        outgoingFrame = frame;
        stage.insertBefore(nextImg, error);
      } else {
        stage.insertBefore(nextImg, error);
        removeStaleFrames(nextImg);
      }
      frame = nextImg;
    }

    function upgradeMotionInViewer(item, token) {
      if (!item?.animated || !item.motionKind || reducedMotion()) return;
      if (item.motionKind !== "ugoira" && !item.motion) return;
      motionRequest?.abort();
      const ctrl = new AbortController();
      motionRequest = ctrl;
      (async () => {
        try {
          if (animation && dialog.classList.contains("av-opening")) {
            await animation.finished.catch(() => {});
            if (ctrl.signal.aborted || token !== request || currentSession !== session || leaving) return;
          }
          let nextEl = null, w = imageWidth, h = imageHeight;
          if (item.motionKind === "ugoira") {
            const res = await fetch("/desktop/online/ugoira/" + encodeURIComponent(item.remote), { signal: ctrl.signal });
            if (!res.ok) return;
            const buf = await res.arrayBuffer();
            if (ctrl.signal.aborted || token !== request || currentSession !== session) return;
            const view = new DataView(buf);
            const hlen = view.getUint32(0, true);
            const metaInfo = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen)));
            let off = 4 + hlen;
            const frames = [];
            for (const f of metaInfo.frames) {
              if (ctrl.signal.aborted || token !== request || currentSession !== session) {
                for (const d of frames) d.bitmap?.close?.();
                return;
              }
              const blob = new Blob([new Uint8Array(buf, off, f.len)], { type: metaInfo.mime });
              off += f.len;
              frames.push({ bitmap: await createImageBitmap(blob), delay: f.delay || 60 });
            }
            if (!frames.length || ctrl.signal.aborted || token !== request || currentSession !== session) {
              for (const d of frames) d.bitmap?.close?.();
              return;
            }
            const canvas = document.createElement("canvas");
            canvas.className = "av-frame";
            canvas.width = w = frames[0].bitmap.width;
            canvas.height = h = frames[0].bitmap.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(frames[0].bitmap, 0, 0);
            let idx = 0, nextAt = performance.now() + frames[0].delay, raf = 0;
            const tick = now => {
              if (!canvas.isConnected) return;
              if (now >= nextAt) {
                idx = (idx + 1) % frames.length;
                ctx.drawImage(frames[idx].bitmap, 0, 0);
                nextAt = now + frames[idx].delay;
              }
              raf = requestAnimationFrame(tick);
            };
            raf = requestAnimationFrame(tick);
            canvas._stopMotion = () => {
              cancelAnimationFrame(raf);
              for (const d of frames) d.bitmap?.close?.();
            };
            nextEl = canvas;
          } else if (item.motionKind === "video") {
            const res = await fetch("/desktop/online/motion/" + encodeURIComponent(item.motion), { signal: ctrl.signal });
            if (!res.ok) return;
            const blob = await res.blob();
            if (ctrl.signal.aborted || token !== request || currentSession !== session) return;
            const blobUrl = URL.createObjectURL(blob);
            const video = document.createElement("video");
            video.className = "av-frame";
            video.muted = true; video.loop = true; video.autoplay = true; video.playsInline = true;
            video.src = blobUrl; video._motionUrl = blobUrl;
            await new Promise((ok, fail) => {
              video.addEventListener("loadeddata", ok, { once: true });
              video.addEventListener("error", fail, { once: true });
              ctrl.signal.addEventListener("abort", () => fail(new DOMException("Aborted", "AbortError")), { once: true });
            });
            if (ctrl.signal.aborted || token !== request || currentSession !== session) {
              URL.revokeObjectURL(blobUrl); return;
            }
            w = video.videoWidth || w; h = video.videoHeight || h;
            void video.play().catch(() => {});
            nextEl = video;
          } else if (item.motionKind === "image") {
            const res = await fetch("/desktop/online/motion/" + encodeURIComponent(item.motion), { signal: ctrl.signal });
            if (!res.ok) return;
            const blob = await res.blob();
            if (ctrl.signal.aborted || token !== request || currentSession !== session) return;
            const blobUrl = URL.createObjectURL(blob);
            const img = createImgNode(blobUrl, item.title, null);
            img._motionUrl = blobUrl;
            await decodeImageElement(img);
            if (ctrl.signal.aborted || token !== request || currentSession !== session) {
              URL.revokeObjectURL(blobUrl); return;
            }
            w = img.naturalWidth || w; h = img.naturalHeight || h;
            nextEl = img;
          }
          if (!nextEl || token !== request || currentSession !== session || leaving) {
            detachFrame(nextEl); return;
          }
          const old = frame;
          updateFrameSize(item, w, h);
          nextEl.style.width = frameBaseW.toFixed(2) + "px";
          nextEl.style.height = frameBaseH.toFixed(2) + "px";
          stage.insertBefore(nextEl, error);
          frame = nextEl;
          paintCamera(!cam.running);
          if (old && old !== nextEl) detachFrame(old);
        } catch {}
      })();
    }

    // ── Redesigned Enter & Zero-Ghosting Directional Page-Turn ──────
    function arrival(fromTile, dissolve = false) {
      const dir = navDir; navDir = 0;
      const wasOpening = dialog.classList.contains("av-pending");
      dialog.classList.remove("av-pending");
      if (reducedMotion() || !frame?.animate) {
        dialog.classList.remove("av-opening");
        removeStaleFrames(frame);
        return;
      }

      if (wasOpening && fromTile && sourceRect) {
        const src = sourceRect;
        if (src.width > 4 && src.height > 4 && frameBaseW > 4 && frameBaseH > 4) {
          removeStaleFrames(frame);
          // Match the tile's object-fit and object-position, including the
          // top crop for tall strips. Never animate X and Y scales separately.
          const fit = sourceContain ? Math.min : Math.max;
          const startScale = fit(src.width / frameBaseW, src.height / frameBaseH);
          const sw = frameBaseW * startScale, sh = frameBaseH * startScale;
          const srcCx = src.left + src.width / 2;
          const srcCy = src.top + (sourceTop ? sh : src.height) / 2;
          const startTx = srcCx - frameBaseW / 2;
          const startTy = srcCy - frameBaseH / 2;
          const start = {
            transform: `translate3d(${startTx.toFixed(2)}px, ${startTy.toFixed(2)}px, 0) scale(${startScale.toFixed(5)})`,
          };
          const end = { transform: frame.style.transform };
          // Uncropped tiles only need a compositor transform.
          if (sw - src.width > 1 || sh - src.height > 1) {
            const x = Math.max(0, (1 - src.width / sw) * 50);
            const y = Math.max(0, (1 - src.height / sh) * 100);
            const top = sourceTop ? 0 : y / 2;
            const rad = bound(sourceRadius / startScale, 2, 120);
            start.clipPath = `inset(${top}% ${x}% ${y - top}% round ${rad}px)`;
            end.clipPath = "inset(0% 0% 0% round 10px)";
          }
          sourceCard.classList.add("av-lifted");
          backdrop.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 215, easing: "cubic-bezier(.22, 1, .36, 1)" });
          if (controls) {
            for (const node of [topBar, spine]) {
              if (node) node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 210, delay: 35, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards" });
            }
          }
          if (panelVisible) {
            panel.animate([{ opacity: 0, transform: "translate3d(24px, 0, 0) scale(.98)" }, { opacity: 1, transform: "none" }], { duration: 245, easing: "cubic-bezier(.22, 1, .36, 1)" });
          }
          const intro = animation = frame.animate([start, end], { duration: 240, easing: "cubic-bezier(.2, .82, .24, 1)" });
          const finish = () => {
            if (currentSession !== session || leaving) return;
            sourceCard.classList.remove("av-lifted");
            dialog.classList.remove("av-opening");
            if (animation === intro) animation = null;
          };
          intro.finished.then(finish, finish);
          return;
        }
      }

      if (wasOpening) {
        removeStaleFrames(frame);
        dialog.classList.remove("av-opening");
        dialog.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 195, easing: "cubic-bezier(.22, 1, .36, 1)" });
        return;
      }

      if (outgoingFrame) {
        dialog.classList.remove("av-opening");
        const old = outgoingFrame; outgoingFrame = null;
        const now = performance.now();
        const rapid = !dissolve && (now - lastTurnAt) < 145;
        lastTurnAt = now;

        if (dissolve) {
          // Slideshow preserves its gentle, unhurried soft cross-dissolve rhythm
          const dur = 340;
          const oldT = old.style.transform || "none";
          const newT = frame.style.transform || "none";
          outgoingAnim = old.animate(
            [{ opacity: 1, transform: oldT }, { opacity: 0, transform: oldT + " scale(0.992)" }],
            { duration: dur, easing: "cubic-bezier(.38, 0, .24, 1)", fill: "forwards" }
          );
          animation = frame.animate(
            [{ opacity: 0, transform: newT + " scale(1.012)" }, { opacity: 1, transform: newT }],
            { duration: dur, easing: "cubic-bezier(.22, 1, .36, 1)" }
          );
        } else {
          // Manual directional page-turn: outgoing clears via fast ease-out so portrait/landscape
          // wings vanish before incoming peaks — crisp directional motion with ZERO ghosting!
          const d = dir || 1;
          const outDur = rapid ? 55 : 85;
          const inDur = rapid ? 135 : 175;
          const outShift = -d * (rapid ? 16 : 24);
          const inShift = d * (rapid ? 18 : 26);
          const oldT = getComputedStyle(old).transform;
          const oldBase = oldT && oldT !== "none" ? oldT : (old.style.transform || "");
          const newBase = frame.style.transform || "";
          outgoingAnim = old.animate(
            [
              { opacity: parseFloat(getComputedStyle(old).opacity) || 1, transform: oldBase },
              { opacity: 0, transform: `translate3d(${outShift}px, 0, 0) ${oldBase}` },
            ],
            { duration: outDur, easing: "cubic-bezier(.16, .88, .30, 1)", fill: "forwards" }
          );
          animation = frame.animate(
            [
              { opacity: 0, transform: `translate3d(${inShift}px, 0, 0) ${newBase}` },
              { opacity: 1, transform: newBase },
            ],
            { duration: inDur, easing: "cubic-bezier(.22, 1, .36, 1)" }
          );
        }
        const curOld = old, curOutAnim = outgoingAnim;
        Promise.allSettled([animation.finished, curOutAnim.finished]).finally(() => {
          curOutAnim.cancel();
          if (outgoingAnim === curOutAnim) outgoingAnim = null;
          if (curOld !== frame) detachFrame(curOld);
          flushDeferredRevokes();
        });
        return;
      }

      dialog.classList.remove("av-opening");
      removeStaleFrames(frame);
      animation = frame.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 170, easing: "cubic-bezier(.22, 1, .36, 1)" });
    }

    function load(target, saved, fromTile = false) {
      panelConfirmClose?.();
      clearTimeout(timer); clearTimeout(clickTimer); clearTimeout(preloadTimer);
      // The current image remains visible while the next one decodes. Let
      // its zoom finish even if the user immediately reverses direction.
      releaseOriginals(false);
      const dissolve = playMode && running && !fromTile && !saved;
      const token = ++request, item = target < 0 ? saved.photo : items[target];
      if (!item) return;
      pendingTarget = target;

      let draft = null, draftItem = item, committed = false;

      // Helper to mount a decoded image in-place over an existing draft with ZERO jump
      function upgradeDraftInPlace(entry, decodedImg, newItem) {
        const old = draft;
        const doSwap = () => {
          if (token !== request || currentSession !== session || frame !== old || leaving) return;
          updateFrameSize(newItem, entry.w, entry.h);
          decodedImg.style.cssText = "";
          decodedImg.style.width = frameBaseW.toFixed(2) + "px";
          decodedImg.style.height = frameBaseH.toFixed(2) + "px";
          stage.insertBefore(decodedImg, error);
          frame = decodedImg;
          if (decodedImg._regions) setupFrameBase(decodedImg);
          paintCamera(!cam.running);
          maybeAutoUpgrade();
          if (reducedMotion() || !decodedImg.animate) { if (old !== frame) detachFrame(old); flushDeferredRevokes(); return; }
          decodedImg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: "cubic-bezier(.22, 1, .36, 1)" })
            .finished.catch(() => {}).finally(() => { if (old !== frame) detachFrame(old); flushDeferredRevokes(); });
        };
        if (animation && animation.playState === "running") animation.finished.catch(() => {}).then(doSwap);
        else doSwap();
      }

      function scheduleTagsAndDetails(activeItem, isRapid) {
        clearTimeout(tagsRenderTimer);
        if (!panelVisible) {
          if (!playMode) updateDetails(undefined, false, true);
          return;
        }
        if (isRapid || fromTile) {
          tagsRenderTimer = setTimeout(() => {
            tagsRenderTimer = 0;
            if (currentSession !== session || leaving || photo() !== activeItem || !panelVisible) return;
            renderTags();
            updateDetails();
          }, fromTile ? 80 : 65);
        } else {
          renderTags();
          updateDetails();
        }
      }

      function mountDraft(draftImg) {
        if (committed || token !== request || currentSession !== session || pendingTarget === null || leaving) return;
        if (!draftImg.naturalWidth || !draftImg.naturalHeight) return;
        const isRapid = !fromTile && !saved && (performance.now() - lastTurnAt) < 160;
        animation?.cancel();
        swapFrame(draftImg, Boolean(frame && !fromTile && !saved));
        draft = draftImg;
        index = pendingTarget; currentPhoto = draftItem;
        error.hidden = true; ready = true; failed = false;
        const sized = draftItem.w > 0 && draftItem.h > 0;
        imageWidth = sized ? draftItem.w : draftImg.naturalWidth;
        imageHeight = sized ? draftItem.h : draftImg.naturalHeight;
        setupFrameBase(draftImg);
        if (!saved) applySessionZoom(true);
        resetDetails();
        if (saved) { restore(saved); }
        else scheduleTagsAndDetails(draftItem, isRapid);
        renderTitle(); renderFilm(); renderDock();
        updateAura(draftItem, fromTile && sourceImg?.naturalWidth ? sourceImg : draftImg, fromTile ? 0 : (isRapid ? 190 : 95));
        if (!saved) arrival(fromTile, dissolve);
      }

      function handleFailure(problem = "原图丢失") {
        if (committed || token !== request || currentSession !== session) return;
        committed = true; clearTimeout(draftTimer);
        const positionInResults = pendingTarget; pendingTarget = null;
        dialog.classList.remove("av-opening", "av-pending");
        error.textContent = problem;
        if (playMode && running && items.length > 1) {
          consecutivePlayErrors++;
          if (consecutivePlayErrors < items.length) {
            report(problem + "，自动跳过下一张"); renderDock();
            timer = setTimeout(() => { if (currentSession === session && playMode && running) step(1, true); }, 1200);
            return;
          }
          running = false; report("当前列表照片均无法加载，已停止播放");
        }
        if (problem !== "原图丢失" && draft) {
          failed = true; error.hidden = true; renderDock();
          report(problem + "，当前显示预览图");
          return;
        }
        animation?.cancel();
        index = positionInResults; currentPhoto = item;
        ready = false; failed = true;
        removeStaleFrames(null); frame = null;
        error.hidden = false; stage.classList.remove("av-zoomed"); setControls(true);
        resetDetails();
        if (saved) restore(saved); else if (panelVisible) { renderTags(); updateDetails(); }
        if (saved?.panel) updateDetails(saved);
        renderTitle(); renderFilm(); renderDock();
      }

      function commitSuccess(entry, decodedImg, activeItem = item) {
        if (committed || token !== request || currentSession !== session) return;
        if (entry.regions) {
          decodedImg._regions = activeItem.originalSrc.replace("/original?", "/region?");
          decodedImg.classList.add("av-overview");
        }
        committed = true; clearTimeout(draftTimer); consecutivePlayErrors = 0;
        const positionInResults = pendingTarget; pendingTarget = null;

        options.onRead?.(activeItem);
        if (draft && frame === draft) {
          upgradeDraftInPlace(entry, decodedImg, activeItem);
          scheduleNeighborPreload(index, fromTile ? 300 : 120);
          if (running) schedule();
          upgradeMotionInViewer(activeItem, token);
          return;
        }

        const isRapid = !fromTile && !saved && (performance.now() - lastTurnAt) < 160;
        animation?.cancel();
        index = positionInResults; currentPhoto = activeItem;
        ready = true; failed = false;
        imageWidth = entry.w || activeItem.w || decodedImg.naturalWidth || 1;
        imageHeight = entry.h || activeItem.h || decodedImg.naturalHeight || 1;
        setupFrameBase(decodedImg);
        swapFrame(decodedImg, Boolean(frame && !fromTile && !saved));
        error.hidden = true;
        if (!saved) applySessionZoom(true);
        resetDetails();
        if (saved) restore(saved);
        else scheduleTagsAndDetails(activeItem, isRapid);
        if (saved?.panel) updateDetails(saved);
        renderTitle(); renderFilm(); renderDock();
        updateAura(activeItem, decodedImg, fromTile ? 0 : (isRapid ? 190 : 95));
        if (!saved) arrival(fromTile, dissolve);
        scheduleNeighborPreload(index, fromTile ? 300 : 150);
        if (running) schedule();
        upgradeMotionInViewer(activeItem, token);
      }

      function mountEntryImage(entry, activeItem = item) {
        if (entry.img && !entry.img.isConnected && entry.img.complete && entry.img.naturalWidth > 0) {
          const el = entry.img;
          cancelElementAnimations(el);
          el.className = "av-frame";
          el.alt = activeItem.title || "";
          el.draggable = false;
          el.style.cssText = "";
          if (entry.blobUrl) el._blobUrl = entry.blobUrl;
          commitSuccess(entry, el, activeItem);
          return;
        }
        const imgEl = createImgNode(entry.src, activeItem.title, entry.blobUrl);
        decodeImageElement(imgEl).then(() => commitSuccess(entry, imgEl, activeItem), () => handleFailure("无法解码原图"));
      }

      function fetchAndCommit(activeItem) {
        const cacheKey = activeItem.originalSrc || activeItem.src;
        const cached = imageCache.get(cacheKey);
        if (cached) {
          touchImageCache(cacheKey, cached);
          mountEntryImage(cached, activeItem);
          return;
        }
        const reqCtrl = new AbortController();
        originalRequest = reqCtrl;
        fetchOriginalCached(activeItem, reqCtrl.signal, "high").then(entry => {
          if (committed || token !== request || currentSession !== session) return;
          mountEntryImage(entry, activeItem);
        }).catch(err => {
          if (err.name === "AbortError" && (reqCtrl.signal.aborted || token !== request || currentSession !== session)) return;
          handleFailure(err.problem || "暂时无法读取原图");
        });
      }

      // Reuse the visible tile's decoded resource, not a still-loading srcset
      // or a CSS-sized placeholder. Fetch the full image in parallel.
      if (fromTile && tile) {
        const thumb = (sourceImg?.complete && sourceImg.naturalWidth && sourceImg.currentSrc) || item.thumb || item.previewSrc || item.src;
        if (thumb) {
          const thumbImg = createImgNode(thumb, item.title);
          if (thumbImg.complete && thumbImg.naturalWidth > 0) mountDraft(thumbImg);
          else decodeImageElement(thumbImg).then(() => mountDraft(thumbImg), () => {});
        }
      }

      // 2. Multi-page / online work expansion runs CONCURRENTLY in background without blocking initial opening!
      if (options.expand && (item.workId || item.lookup) && !item.expanded && target >= 0) {
        if (!fromTile && item.src && !draft) {
          draftTimer = setTimeout(() => {
            if (committed || token !== request || currentSession !== session) return;
            const pImg = createImgNode(item.previewSrc || item.src, item.title);
            decodeImageElement(pImg).then(() => mountDraft(pImg), () => {});
          }, 35);
        }
        Promise.resolve(options.expand(item)).then(rows => {
          if (request !== token || currentSession !== session || leaving) return;
          if (!rows.length) throw new Error("作品没有可用页面");
          items.splice(target, 1, ...rows);
          if (loadedIds) for (const row of rows) loadedIds.add(row.id);
          if (typeof totalCount === "number") totalCount += rows.length - 1;
          const resumeByPage = item.resume > 0 ? rows.findIndex(r => r.page === item.resume) : -1;
          const resume = resumeByPage >= 0 ? resumeByPage : rows.findIndex(r => r.id === item.coverId || r.page === item.resume);
          const offset = fromTile && resume >= 0 ? resume : navDir < 0 ? rows.length - 1 : 0;
          const resolvedIdx = target + offset;
          const resolvedItem = items[resolvedIdx];
          if ((fromTile || (draft && frame === draft)) && offset === (item.resume || 0)) {
            // Start the request now. Only the DOM swap needs to wait for
            // the entrance animation; a late thumbnail can still join it.
            index = pendingTarget = resolvedIdx;
            currentPhoto = draftItem = resolvedItem;
            fetchAndCommit(resolvedItem);
            if (draft) {
              renderTitle(); renderFilm(); renderDock();
              lastTagsKey = "";
              scheduleTagsAndDetails(resolvedItem, false);
            }
          } else {
            // Different resumed page or no draft mounted yet: transition cleanly
            load(resolvedIdx, saved, false);
          }
        }).catch(e => {
          if (request !== token || currentSession !== session) return;
          if (item.src) {
            item.expanded = true;
            fetchAndCommit(item);
          } else {
            handleFailure(e.message || "无法读取作品");
          }
        });
        return;
      }

      // 3. Regular single-photo / already-expanded load
      const cacheKey = item.originalSrc || item.src;
      if (imageCache.has(cacheKey)) {
        const cached = imageCache.get(cacheKey);
        touchImageCache(cacheKey, cached);
        mountEntryImage(cached, item);
        return;
      }

      if (!fromTile && item.originalSrc && !useRegions(item)) {
        // Swift 35ms draft fallback keeps rapid continuous flipping instant even on uncached large PNGs
        draftTimer = setTimeout(() => {
          if (committed || token !== request || currentSession !== session) return;
          const previewUrl = item.previewSrc || item.src;
          if (!previewUrl) return;
          const previewImg = createImgNode(previewUrl, item.title);
          decodeImageElement(previewImg).then(() => mountDraft(previewImg), () => {});
        }, 35);
      }

      fetchAndCommit(item);
    }

    function schedule() {
      clearTimeout(timer);
      if (running && ready && pendingTarget === null && !refreshing) {
        playCycleStart = performance.now();
        playCycleMs = seconds * 1000;
        syncProgress(true);
        timer = setTimeout(() => step(1, true), playCycleMs);
      } else syncProgress(false);
    }

    function pause() {
      if (!playMode) return;
      running = false; clearTimeout(timer); clearTimeout(hideTimer);
      progressAnim?.cancel(); progressAnim = null;
      if (pendingTarget !== null && frame) { request++; pendingTarget = null; releaseOriginals(false); }
      setControls(true); renderDock();
    }

    function togglePlay() {
      if (!playMode || (items.length <= 1 && !loadMore)) return;
      if (running) { pause(); return; }
      running = true; failed = false; consecutivePlayErrors = 0;
      if (!ready && items.length) load(bound(index, 0, items.length - 1));
      else schedule();
      renderDock(); activity();
    }

    function beginPlay() {
      if (playMode || !ready || !items.length || tagWrite) return;
      playOrigin = { ...snapshot(), photo: photo() };
      setPanel(false, false, false, false);
      setFilmOpen(false, false);
      playMode = true;
      running = items.length > 1 || Boolean(loadMore);
      consecutivePlayErrors = 0;
      syncCapCapsule(false);
      setControls(true, true);
      renderSequence();
      if (index < 0) load(0); else schedule();
      activity();
    }

    async function skipWork(direction) {
      const at = pendingTarget ?? index;
      let target = at + direction;
      while (items[target] && sameWork(items[at], items[target])) target += direction;
      if (target === items.length && loadMore) try { await morePhotos(); } catch (e) { report(e.message); return; }
      if (!items[target]) return;
      if (direction < 0) while (target > 0 && sameWork(items[target - 1], items[target])) target--;
      navDir = direction; load(target);
    }

    async function step(direction, automatic = false, retryCursor = true) {
      if (tagWrite) await tagWrite.catch(() => {});
      if (currentSession !== session || leaving) return;
      if (refreshFailed) refreshSequence();
      const { signal } = sequence, ticket = request;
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
              if (loadedIds) for (const row of page.rows) loadedIds.add(row.id);
              index = items.indexOf(current);
              if (pending) pendingTarget = items.indexOf(pending);
              if (!page.hasPrevious) loadPrevious = undefined;
              renderSequence();
            }).finally(() => { if (!signal.aborted) previousRequest = undefined; });
            await previousRequest;
          }
        } catch (err) {
          if (outdated()) return;
          if (err.code === "reader_changed" && retryCursor) { refreshSequence(); return step(direction, automatic, false); }
          report(err.message);
          if (automatic && playMode && running) {
            if (items.length > 1) { navDir = 1; load(0); } else schedule();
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
      } else target = bound(curPos + direction, 0, items.length - 1);
      if (target !== index) { navDir = direction; load(target); }
      else if (pendingTarget !== null && pendingTarget !== index) {
        request++; pendingTarget = null; releaseOriginals(false);
        if (playMode && running && items.length > 1) schedule();
      } else if (playMode && running && items.length > 1) schedule();
    }

    async function systemRecycle() {
      if (!options.onSystemRecycle || busy || confirmDialogOpen || playMode) return;
      const item = photo();
      busy = true;
      try { if (await options.onSystemRecycle(item) === false) { report("照片未能移至系统回收站"); return; } }
      catch (err) { report(err.message); return; }
      finally { busy = false; }
      if (currentSession !== session) return;
      await removeFromSequence(item);
      report("已移至系统回收站");
    }

    async function recycle(single = false) {
      single = single === true;
      if (!options.onRecycle || busy || confirmDialogOpen || playMode) return;
      const item = photo();
      if (options.recycleLabel !== "恢复") {
        confirmDialogOpen = true;
        const ok = await confirmDialog({
          title: "移入回收站？",
          message: "确定将" + (single ? "当前页" : item.workId ? "整件作品" : "") + "「" + item.title + "」移入应用回收站吗？原图仍保留在硬盘中，可随时在回收站恢复。",
          confirmLabel: "移入回收站",
          ariaLabel: "确认移入回收站",
          container: dialog,
          dark: true,
        });
        confirmDialogOpen = false;
        dialog.focus({ preventScroll: true });
        if (!ok || currentSession !== session) return;
      }
      busy = true;
      try { if (await options.onRecycle(item, single) === false) { report("照片操作未能完成"); return; } }
      catch (err) { report(err.message); return; }
      finally { busy = false; }
      if (currentSession !== session) return;
      if (item.workId) {
        syncWork(item, "trash");
        if (!single) {
          const before = items.length;
          items = items.filter(p => p === item || !sameWork(p, item));
          if (typeof totalCount === "number") totalCount -= before - items.length;
        } else {
          const peers = items.filter(p => p !== item && sameWork(p, item));
          for (const p of peers) { p.repId = peers[0].id; p.favorite = peers.some(x => x.pageFavorite); }
        }
      }
      await removeFromSequence(item);
    }

    async function removeFromSequence(item) {
      while (refreshing) { await refreshing; if (currentSession !== session) return; }
      const target = items.findIndex(row => row.id === item.id);
      const pending = pendingTarget === null ? null : items[pendingTarget];
      if (target >= 0) {
        items.splice(target, 1);
        loadedIds?.delete(item.id);
        if (typeof totalCount === "number") totalCount = Math.max(items.length, totalCount - 1);
      }
      if (!items.length) { dismiss(); return; }
      index = items.indexOf(photo());
      if (pending) pendingTarget = items.indexOf(pending);
      if (photo().id === item.id) load(bound(target, 0, items.length - 1));
      else if (pending?.id === item.id) { request++; pendingTarget = null; releaseOriginals(); }
      renderSequence();
    }

    async function toggleScreen() {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else { await document.documentElement.requestFullscreen(); fullscreenOwned = true; }
      } catch { renderTitle(); }
    }

    // ── Reliable Source-Card Return Animation ───────────────────────
    function findExitTarget(cur) {
      if (!cur) return null;
      let tile = options.resolveSourceElement?.(cur) || null;
      if (!tile && options.sourceElement?.isConnected) {
        const sid = options.sourceElement.dataset?.id;
        const swk = options.sourceElement.dataset?.workKey;
        if (cur.id === entryId || (sid && (sid === cur.id || sid === cur.coverId || sid === cur.repId)) || (swk && swk === workKey(cur))) {
          tile = options.sourceElement;
        }
      }
      if (!tile || !tile.isConnected) return null;
      const boxEl = tile.classList?.contains("is-local-stack") ? (tile.firstElementChild || tile) : tile;
      const dest = boxEl.getBoundingClientRect();
      if (dest.width < 8 || dest.height < 8) return null;
      // Must be meaningfully visible inside viewport (not scrolled off-screen!)
      if (dest.bottom <= 4 || dest.top >= vh - 4 || dest.right <= 4 || dest.left >= vw - 4) return null;
      return { tile: boxEl, dest };
    }

    function returnToWall() {
      if (leaving) return;
      if (reducedMotion() || !frame || !ready) {
        options.onBeforeClose?.(photo());
        dismiss();
        return;
      }
      leaving = true;
      clearRegions();
      sourceCard?.classList.remove("av-lifted");
      stopCamera();
      clearTimeout(timer); clearTimeout(clickTimer); clearTimeout(hideTimer);
      clearTimeout(auraTimer);
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(false);
      removeStaleFrames(frame);

      const cur = photo();
      options.onBeforeClose?.(cur);
      const hit = findExitTarget(cur);
      const box = frame.getBoundingClientRect();
      let closing;

      if (hit && box.width > 4 && box.height > 4) {
        const { tile, dest } = hit;
        const timing = { duration: 205, easing: "cubic-bezier(.22, .80, .24, 1)", fill: "forwards" };
        const curRenderScale = cam.s / frameBaseScale;
        const ratio = Math.max(dest.width / box.width, dest.height / box.height);
        const endScale = curRenderScale * ratio;
        const endTx = dest.left + dest.width / 2 - frameBaseW / 2;
        const endTy = dest.top + dest.height / 2 - frameBaseH / 2;
        const cropX = Math.max(0, 50 * (1 - dest.width / (box.width * ratio)));
        const cropY = Math.max(0, 50 * (1 - dest.height / (box.height * ratio)));
        const tileRad = parseFloat(getComputedStyle(tile).borderRadius) || 10;
        const endRad = bound(tileRad / Math.max(0.08, endScale), 2, 120);
        const startRad = frame.classList.contains("av-frame-rounded") ? bound(10 / Math.max(0.15, curRenderScale), 1.5, 48) : 0;
        const startTransform = getComputedStyle(frame).transform;
        animation?.cancel();
        if (controls) {
          for (const node of [topBar, spine, filmWrap]) {
            if (node && !node.hidden) node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out", fill: "forwards" });
          }
        }
        if (panelVisible) panel.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out", fill: "forwards" });
        backdrop.animate([{ opacity: getComputedStyle(backdrop).opacity }, { opacity: 0 }], timing);
        dialog.classList.remove("av-dismissing");
        dialog.classList.add("av-returning");
        closing = frame.animate(
          [
            {
              transform: startTransform && startTransform !== "none" ? startTransform : frame.style.transform,
              clipPath: `inset(0% round ${startRad.toFixed(1)}px)`,
            },
            {
              transform: `translate3d(${endTx.toFixed(2)}px, ${endTy.toFixed(2)}px, 0) scale(${endScale.toFixed(5)})`,
              clipPath: `inset(${cropY.toFixed(2)}% ${cropX.toFixed(2)}% round ${endRad.toFixed(1)}px)`,
            },
          ],
          timing
        );
      } else {
        const timing = { duration: 155, easing: "cubic-bezier(.32, 0, .68, 1)", fill: "forwards" };
        dialog.classList.add("av-returning");
        const startT = frame.style.transform || "none";
        frame.animate([{ transform: startT, opacity: 1 }, { transform: startT + " scale(0.955)", opacity: 0 }], timing);
        closing = dialog.animate([{ opacity: 1 }, { opacity: 0 }], timing);
      }

      closing.finished.catch(() => {}).then(() => {
        if (currentSession !== session) return;
        dismiss();
      });
    }

    function goBack() {
      if (playMode && playOrigin) {
        const saved = playOrigin;
        pause(); playMode = false; playOrigin = null;
        load(items.findIndex(item => item.id === saved.id), saved);
      } else returnToWall();
    }

    function escape() {
      if (panelConfirmClose) { panelConfirmClose(); return; }
      if (editor && !editor.hidden) { setAddOpen(false); return; }
      if (window.AlbumPopover.isOpen(dialog)) window.AlbumPopover.close(true);
      else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (panelVisible) setPanel(false, true, false);
      else goBack();
    }

    listen(dialog, "cancel", e => { e.preventDefault(); escape(); });
    listen(dialog, "close", () => { if (!dialog.open) dismiss(); });
    listen(document, "keydown", event => {
      if (currentSession !== session || !dialog.open || confirmDialogOpen || event.defaultPrevented || event.isComposing || window.AlbumPopover.isOpen(dialog)) return;
      if (playMode && running && event.key !== "Escape") activity();
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); escape(); return; }
      if (event.ctrlKey && ["ArrowLeft", "ArrowRight"].includes(event.key) && !event.target.closest?.("input,textarea,select")) {
        event.preventDefault(); event.stopPropagation(); skipWork(event.key === "ArrowLeft" ? -1 : 1); return;
      }
      if (panelConfirmClose || event.target?.closest?.("input,textarea,select,[contenteditable=true]") || event.altKey || event.ctrlKey || event.metaKey) return;
      const k = event.key.toLowerCase();
      if (!playMode && k === "m") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) setPanel(!panelVisible, false, true); return; }
      if (!playMode && k === "n") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) toggleFavorite(); return; }
      if (!playMode && k === "h") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) setControls(!controls); return; }
      if (event.code === "Space" && playMode) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) togglePlay(); return; }
      const b = panBounds(stageBox, cam.ts);
      const canPanY = ready && (b.maxY - b.minY) > 1;
      if (event.key === "ArrowLeft") { event.preventDefault(); event.stopPropagation(); step(-1); return; }
      if (event.key === "ArrowRight") { event.preventDefault(); event.stopPropagation(); step(1); return; }
      if (event.key === "ArrowUp") {
        event.preventDefault(); event.stopPropagation();
        if (canPanY) driveCamera(cam.ts, cam.tx, bound(cam.ty + 130, b.minY, b.maxY), { omega: 22, zeta: 0.92 });
        else step(-1);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault(); event.stopPropagation();
        if (canPanY) driveCamera(cam.ts, cam.tx, bound(cam.ty - 130, b.minY, b.maxY), { omega: 22, zeta: 0.92 });
        else step(1);
        return;
      }
      if (event.key === "F5") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) beginPlay(); return; }
      if (event.key === "Delete" && !playMode && (options.onSystemRecycle || options.onRecycle)) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) (options.onSystemRecycle ? systemRecycle : recycle)();
        return;
      }
      if (event.key === "+" || event.key === "=") { event.preventDefault(); event.stopPropagation(); zoomAtPoint(1.25, stageBox.cx, stageBox.cy, { omega: 20, zeta: 0.90 }); return; }
      if (event.key === "-" || event.key === "_") { event.preventDefault(); event.stopPropagation(); zoomAtPoint(1 / 1.25, stageBox.cx, stageBox.cy, { omega: 20, zeta: 0.90 }); }
    }, { capture: true });

    let tagSearchTimer = 0, tagComposing = false;
    const applyTagSearch = (immediate = false) => {
      syncSearchChrome();
      clearTimeout(tagSearchTimer);
      const run = () => { renderTags(); panelScroll.scrollTop = 0; };
      if (immediate || !search.value) run();
      else tagSearchTimer = setTimeout(run, 80);
    };
    listen(search, "compositionstart", () => { tagComposing = true; });
    listen(search, "compositionend", () => { tagComposing = false; applyTagSearch(true); });
    listen(search, "input", e => { if (!tagComposing && !e.isComposing) applyTagSearch(false); });
    if (searchClear) {
      listen(searchClear, "click", e => {
        e.preventDefault(); e.stopPropagation();
        search.value = "";
        applyTagSearch(true);
        search.focus({ preventScroll: true });
      });
    }

    function handleDoubleZoom(clientX, clientY) {
      if (!ready || !frame || !imageWidth || !imageHeight) return;
      clearTimeout(clickTimer);
      const f = fitAbs(stageBox);
      const curS = cam.ts || cam.s || f;
      const zoomed = Math.abs(curS - f) / Math.max(1e-4, f) > 0.02 || Math.hypot(cam.tx - stageBox.cx, cam.ty - stageBox.cy) > 6;
      if (zoomed) {
        sessionZoom = { mode: "fit" };
        driveCamera(f, stageBox.cx, stageBox.cy, { omega: 22, zeta: 0.90 });
        syncZoomUI();
      } else {
        const targetScale = Math.max(f * 2.0, rawAbs());
        const clampedTarget = bound(targetScale, minAbs(stageBox), maxAbs(stageBox));
        const factor = clampedTarget / Math.max(1e-4, f);
        zoomAtPoint(factor, clientX, clientY, { omega: 22, zeta: 0.90, allowFitSnap: false });
      }
    }

    // ── Unified Multi-Touch, Trackpad, Swipe-to-Dismiss & Double-Zoom Handlers ──
    listen(workspace, "wheel", e => {
      if (e.target.closest(".av-film-wrap")) return;
      e.preventDefault();
      if (playMode && running) activity();
      if (!ready || !frame) return;
      if (e.ctrlKey) {
        // Trackpad smooth continuous pinch zoom anchored around cursor
        const ratio = window.Glisse?.trackpadZoomRatio ? window.Glisse.trackpadZoomRatio(e.deltaY) : Math.exp(-e.deltaY * 0.008);
        zoomAtPoint(ratio, e.clientX, e.clientY, { omega: 26, zeta: 0.95, allowFitSnap: true });
      } else if (e.shiftKey) {
        const delta = (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 16 : 1);
        const b = panBounds(stageBox, cam.ts);
        driveCamera(cam.ts, cam.tx, bound(cam.ty - delta, b.minY, b.maxY), { omega: 24, zeta: 0.94 });
      } else {
        const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
        zoomAtPoint(Math.exp(-bound(delta, -280, 280) * 0.0018), e.clientX, e.clientY, { omega: 24, zeta: 0.94 });
      }
    }, { passive: false });

    stage.tabIndex = -1;
    listen(workspace, "pointerdown", e => {
      if (e.target.closest(".av-edge-zone, .av-film-wrap, button, a, input, [role='tooltip']")) return;
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
      e.preventDefault();
      if (playMode && running) activity();
      try { workspace.setPointerCapture(e.pointerId); } catch {}
      activePointers.set(e.pointerId, {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        t: performance.now(),
        pointerType: e.pointerType,
        button: e.button,
      });

      if (activePointers.size === 1) {
        const liveX = cam.x, liveY = cam.y;
        stopCamera();
        if (frame && frameBaseScale && Math.abs(cam.s / frameBaseScale - 1) > 0.18) {
          bakeFrameResolution();
          paintCamera(false);
        }
        drag = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          startCamX: liveX,
          startCamY: liveY,
          lastX: e.clientX,
          lastY: e.clientY,
          lastT: performance.now(),
          vx: 0,
          vy: 0,
          moved: false,
          isDismiss: false,
          isPan: false,
          button: e.button,
          pointerType: e.pointerType,
        };
        velTracker?.reset();
        velTracker?.add(e.clientX, e.clientY);
        stage.focus({ preventScroll: true });
      } else if (activePointers.size === 2) {
        // Multi-touch pinch zoom initiation
        stopCamera();
        if (drag?.isDismiss) {
          dialog.classList.remove("av-dismissing");
          backdrop.style.removeProperty("transition");
          backdrop.style.removeProperty("opacity");
          topBar.style.removeProperty("opacity");
          spine.style.removeProperty("opacity");
          prev.style.removeProperty("opacity");
          next.style.removeProperty("opacity");
          if (panelVisible) panel.style.removeProperty("opacity");
          if (filmOpen && !filmWrap.hidden) filmShell.style.removeProperty("opacity");
        }
        drag = null;
        stage.classList.remove("av-dragging");
        const pts = Array.from(activePointers.values());
        const d0 = window.Glisse.touchDistance(pts[0], pts[1]);
        const m0 = window.Glisse.touchMidpoint(pts[0], pts[1]);
        pinchState = {
          d0: Math.max(1, d0),
          m0: { x: m0.x, y: m0.y },
          s: cam.s,
          x: cam.x,
          y: cam.y,
        };
      }
    });

    let sheenRaf = 0, sheenEvent = null;
    const glassRectCache = new WeakMap();
    listen(dialog, "pointermove", e => {
      if (playMode && running) activity();
      sheenEvent = e;
      if (sheenRaf) return;
      sheenRaf = requestAnimationFrame(() => {
        sheenRaf = 0;
        const ev = sheenEvent;
        if (!ev) return;
        const glass = ev.target?.closest?.(".av-spine, .av-panel, .av-film-shell");
        const surf = glass?.querySelector?.(".av-spine-glass, .av-panel-glass, .av-film-glass");
        if (!surf) return;
        const now = performance.now();
        let cached = glassRectCache.get(surf);
        if (!cached || now - cached.t > 450) {
          cached = { r: surf.getBoundingClientRect(), t: now };
          glassRectCache.set(surf, cached);
        }
        surf.style.setProperty("--av-px", Math.round(ev.clientX - cached.r.left) + "px");
        surf.style.setProperty("--av-py", Math.round(ev.clientY - cached.r.top) + "px");
      });
    }, { passive: true });

    listen(workspace, "pointermove", e => {
      const ptr = activePointers.get(e.pointerId);
      if (ptr) {
        ptr.x = e.clientX;
        ptr.y = e.clientY;
      }

      if (activePointers.size === 2 && pinchState) {
        const pts = Array.from(activePointers.values());
        const d1 = window.Glisse.touchDistance(pts[0], pts[1]);
        const m1 = window.Glisse.touchMidpoint(pts[0], pts[1]);
        const rawRatio = d1 / pinchState.d0;
        let targetScale = pinchState.s * rawRatio;
        const lo = minAbs(stageBox), hi = maxAbs(stageBox);
        targetScale = window.Glisse.rubberClamp(targetScale, lo, hi, stageBox.width, 0.4);
        const anchored = window.Glisse.anchorScale({
          currentScale: pinchState.s,
          targetScale,
          cameraX: pinchState.x,
          cameraY: pinchState.y,
          focalX: pinchState.m0.x,
          focalY: pinchState.m0.y,
        });
        cam.s = cam.ts = anchored.scale;
        rememberZoomScale(bound(cam.s, lo, hi));
        syncZoomUI();
        cam.x = cam.tx = anchored.x + (m1.x - pinchState.m0.x);
        cam.y = cam.ty = anchored.y + (m1.y - pinchState.m0.y);
        paintCamera(false);
        return;
      }

      if (!drag || e.pointerId !== drag.id || !ready || !frame) return;

      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      const dist = Math.hypot(dx, dy);

      if (!drag.moved && dist < 5) return;

      if (!drag.moved) {
        drag.moved = true;
        animation?.cancel();
        clearTimeout(clickTimer);
        removeStaleFrames(frame);

        // Decide gesture mode: Swipe-to-Dismiss vs Normal Pan
        const f = fitAbs(stageBox);
        const b = panBounds(stageBox, cam.s);
        const isFitOrTop = (cam.s <= f * 1.025) || (cam.y >= b.maxY - 2);
        // Only trigger swipe-to-dismiss when downward vertical displacement dominates horizontal displacement (|dy| > |dx| and dy > 0)
        if (isFitOrTop && dy > 0 && dy > Math.abs(dx) * 1.15) {
          drag.isDismiss = true;
          dialog.classList.add("av-dismissing");
        } else {
          drag.isPan = true;
          stage.classList.add("av-dragging");
        }
      }

      velTracker?.add(e.clientX, e.clientY);
      const now = performance.now();
      const dt = Math.max(0.004, (now - drag.lastT) / 1000);
      drag.vx = drag.vx * 0.55 + ((e.clientX - drag.lastX) / dt) * 0.45;
      drag.vy = drag.vy * 0.55 + ((e.clientY - drag.lastY) / dt) * 0.45;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastT = now;

      if (drag.isDismiss) {
        const pullY = Math.max(0, dy);
        const scaleFactor = 1.0 - 0.18 * Math.min(1, pullY / 350);
        cam.s = cam.ts = resolveModeAbsScale() * scaleFactor;
        cam.x = cam.tx = drag.startCamX + dx * 0.35;
        cam.y = cam.ty = drag.startCamY + pullY;
        paintCamera(false);

        const alpha = Math.max(0, 1 - pullY / 350);
        backdrop.style.opacity = alpha.toFixed(3);
        topBar.style.opacity = spine.style.opacity = prev.style.opacity = next.style.opacity = alpha.toFixed(3);
        if (panelVisible) panel.style.opacity = alpha.toFixed(3);
        if (filmOpen && !filmWrap.hidden) filmShell.style.opacity = alpha.toFixed(3);
        return;
      }

      // Normal Pan with Glisse rubberClamp at boundaries
      const b = panBounds(stageBox, cam.s);
      cam.x = cam.tx = window.Glisse.rubberClamp(drag.startCamX + dx, b.minX, b.maxX, stageBox.width, 0.52);
      cam.y = cam.ty = window.Glisse.rubberClamp(drag.startCamY + dy, b.minY, b.maxY, stageBox.height, 0.52);
      paintCamera(false);
    });

    function endDrag(e) {
      if (e) {
        activePointers.delete(e.pointerId);
        try { workspace.releasePointerCapture(e.pointerId); } catch {}
      }

      if (pinchState && activePointers.size < 2) {
        // Store a pinch before the gesture changes into a one-finger pan.
        pinchState = null;
        const scale = resolveModeAbsScale();
        const b = panBounds(stageBox, scale);
        driveCamera(scale, bound(cam.x, b.minX, b.maxX), bound(cam.y, b.minY, b.maxY), { instant: activePointers.size === 1 });
        if (!activePointers.size) return;
      }

      // When transitioning from 2 fingers to 1 finger (or lifting a touch),
      // immediately re-anchor the remaining pointer's drag start coordinates
      // to avoid any single-frame positional jump.
      if (activePointers.size === 1) {
        const rem = activePointers.values().next().value;
        const liveX = cam.x, liveY = cam.y;
        drag = {
          id: rem.id,
          x: rem.x,
          y: rem.y,
          startCamX: liveX,
          startCamY: liveY,
          lastX: rem.x,
          lastY: rem.y,
          lastT: performance.now(),
          vx: 0,
          vy: 0,
          moved: true,
          isDismiss: false,
          isPan: true,
          button: 0,
          pointerType: rem.pointerType || "touch",
        };
        stage.classList.add("av-dragging");
        velTracker?.reset();
        velTracker?.add(rem.x, rem.y);
        return;
      }

      if (activePointers.size > 1) {
        return;
      }

      if (!drag) return;
      const d = drag;
      drag = null;
      stage.classList.remove("av-dragging");
      dialog.classList.remove("av-dismissing");

      if (!d.moved) {
        if (cam.s !== cam.ts || cam.x !== cam.tx || cam.y !== cam.ty) driveCamera(cam.ts, cam.tx, cam.ty);
        if (d.pointerType === "touch" && doubleTapDetector && e) {
          const res = doubleTapDetector.record(e);
          if (res.isDoubleTap) {
            clearTimeout(clickTimer);
            handleDoubleZoom(res.x, res.y);
            return;
          }
        }
        if (e?.type === "pointerup" && d.button === 0) {
          clearTimeout(clickTimer);
          clickTimer = setTimeout(() => {
            if (panelVisible && vw <= 780) setPanel(false);
            else {
              setControls(!controls);
              if (controls && playMode && running) activity();
            }
          }, 175);
        }
        return;
      }

      if (d.isDismiss) {
        const pullY = (e ? e.clientY : d.lastY) - d.y;
        const v = velTracker?.getVelocity() || { vx: d.vx, vy: d.vy };
        const isFlickDown = v.vy > 600;
        const isFarEnough = pullY > 120;
        if (isFarEnough || isFlickDown) {
          returnToWall();
        } else {
          // Cancel dismissal without changing the selected zoom.
          backdrop.style.transition = "opacity 220ms var(--av-hud-ease)";
          backdrop.style.opacity = "1";
          topBar.style.removeProperty("opacity");
          spine.style.removeProperty("opacity");
          prev.style.removeProperty("opacity");
          next.style.removeProperty("opacity");
          if (panelVisible) panel.style.removeProperty("opacity");
          if (filmOpen && !filmWrap.hidden) filmShell.style.removeProperty("opacity");

          setTimeout(() => {
            backdrop.style.removeProperty("transition");
            backdrop.style.removeProperty("opacity");
          }, 230);

          const scale = resolveModeAbsScale();
          const bounds = panBounds(stageBox, scale);
          driveCamera(scale, bound(d.startCamX, bounds.minX, bounds.maxX), bound(d.startCamY, bounds.minY, bounds.maxY), { omega: 22, zeta: 0.90 });
        }
        return;
      }

      // Normal Pan Momentum Coasting
      const b = panBounds(stageBox, cam.ts);
      const v = velTracker?.getVelocity() || { vx: d.vx, vy: d.vy };
      const stale = (performance.now() - d.lastT) > 80;
      const vx = stale ? 0 : bound(v.vx, -2400, 2400);
      const vy = stale ? 0 : bound(v.vy, -2400, 2400);

      const outX = cam.x < b.minX || cam.x > b.maxX;
      const outY = cam.y < b.minY || cam.y > b.maxY;

      const coastDistX = outX ? 0 : vx * 0.12;
      const coastDistY = outY ? 0 : vy * 0.12;

      const targetX = bound(cam.x + coastDistX, b.minX, b.maxX);
      const targetY = bound(cam.y + coastDistY, b.minY, b.maxY);

      cam.vx = outX ? vx * 0.15 : vx * 0.45;
      cam.vy = outY ? vy * 0.15 : vy * 0.45;

      driveCamera(cam.ts, targetX, targetY, { omega: (outX || outY) ? 22 : 18.5, zeta: 0.91 });
    }
    listen(workspace, "pointerup", endDrag);
    listen(workspace, "pointercancel", endDrag);
    listen(workspace, "lostpointercapture", endDrag);

    listen(workspace, "dblclick", e => {
      if (e.target.closest(".av-edge-zone, .av-film-wrap, button, a, input")) return;
      e.preventDefault();
      clearTimeout(clickTimer);
      if (!ready || !frame) return;
      handleDoubleZoom(e.clientX, e.clientY);
    });

    listen(document, "fullscreenchange", () => {
      if (!document.fullscreenElement) fullscreenOwned = false;
      renderTitle();
      syncCapCapsule(false);
    });
    listen(window, "resize", () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (currentSession !== session || leaving) return;
        reflowToStage(false);
        syncCapCapsule(true);
        if (!window.AlbumPopover.isOpen(dialog)) renderDock();
      });
    });

    // ── Boot Viewer Open Sequence ───────────────────────────────────
    if (!reducedMotion()) dialog.classList.add("av-opening", "av-pending");
    if (panelVisible) {
      dialog.classList.add("av-panel-instant", "av-panel-open");
      panel.inert = false;
    }
    paintPanelSpring(panelVisible ? 1 : 0, true);
    setControls(controls, false);
    syncCapCapsule(true);
    syncFilterBar();
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    readViewport();
    stageBox = computeStageBox();
    if (panelVisible) {
      requestAnimationFrame(() => {
        if (currentSession !== session || leaving) return;
        dialog.classList.remove("av-panel-instant");
      });
      // Defer 8-stage SVG scroll-soften filter mount until after the 240ms tile-open animation settles
      panelChromeTimer = setTimeout(() => {
        panelChromeTimer = 0;
        if (currentSession !== session || leaving || !panelVisible) return;
        panelChromeReady = true;
        ensurePanelChrome();
        syncScrollInsets();
      }, 270);
    }
    if (totalCount === null) setTimeout(() => { if (currentSession === session && !leaving) syncViewerTotalCount(); }, 260);
    load(index, undefined, true);
    if (!ready) {
      renderTitle();
      renderDock();
      // Don't leave an invisible modal blocking the wall while a missing
      // thumbnail or a slow first page is still loading.
      openingTimer = setTimeout(() => {
        if (currentSession !== session || leaving || ready || failed) return;
        dialog.classList.remove("av-opening", "av-pending");
        error.textContent = "正在加载…";
        error.hidden = false;
        if (!reducedMotion()) backdrop.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160 });
      }, 120);
    }
    if (playMode && running) activity();
    return true;
  }

  window.AlbumViewer = { open, prepare, close: () => currentSession?.dismiss() };
})();
