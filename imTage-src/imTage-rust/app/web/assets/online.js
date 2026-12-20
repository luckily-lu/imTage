(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const { el, clamp, confirmDialog, makeVarSetter } = AlbumUI;
  const mix = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const setTip = (node, label, shortcut = "", opts = {}) => {
    if (!node) return;
    if (window.AlbumTooltip?.set) window.AlbumTooltip.set(node, label, shortcut, opts);
    else node.setAttribute("aria-label", label);
  };

  const sources = { pixiv: "Pixiv", danbooru: "Danbooru", yandere: "Yande.re", safebooru: "Safebooru" };
  const sourceDescriptions = {
    pixiv: "可浏览公开榜单。登录后可看推荐、最新和画师作品，也可搜索",
    danbooru: "热门插画，支持多标签搜索",
    yandere: "高分辨率插画，支持标签搜索",
    safebooru: "仅全年龄作品，支持标签搜索",
  };
  const tabs = {
    discover: ["推荐", "compass"],
    latest: ["最新", "clock"],
    rank: ["排行", "rank"],
    tags: ["标签", "tags"],
    favorites: ["收藏", "heart"],
  };
  const periodChoices = [["day", "日榜"], ["week", "周榜"], ["month", "月榜"]];
  const ratingTiers = [
    ["general", "全年龄"],
    ["sensitive", "敏感"],
    ["r18", "成人（R-18）"],
    ["r18g", "血腥（R-18G）"],
  ];
  const ratingOrder = ["general", "sensitive", "r18", "r18g"];
  const normRating = value => value === "nonExplicit" ? "general" : (["", "adult", "general", "strict"].includes(value) ? value : "");
  function normRatings(cfg) {
    if (Array.isArray(cfg?.ratings) && cfg.ratings.length) {
      const set = new Set(cfg.ratings.filter(x => ratingOrder.includes(x)));
      if (set.size) return ratingOrder.filter(x => set.has(x));
    }
    const legacy = normRating(cfg?.rating);
    if (legacy === "strict") return ["general"];
    if (legacy === "general") return ["general", "sensitive"];
    if (legacy === "adult") return ["r18", "r18g"];
    return [...ratingOrder];
  }
  function ratingSummary(list) {
    const set = new Set(list);
    const g = set.has("general"), s = set.has("sensitive"), r = set.has("r18"), x = set.has("r18g");
    if (g && s && r && x) return "全部内容";
    if (g && s && r && !x) return "不含血腥";
    if (g && s && !r && !x) return "全年龄 · 敏感";
    if (g && !s && !r && !x) return "仅全年龄";
    if (!g && !s && r && !x) return "仅 R-18";
    if (!g && !s && r && x) return "仅成人内容";
    if (!g && !s && !r && x) return "仅 R-18G";
    const short = { general: "全年龄", sensitive: "敏感", r18: "R-18", r18g: "R-18G" };
    return ratingOrder.filter(k => set.has(k)).map(k => short[k]).join(" · ") || "全部内容";
  }
  const ratingsKey = cfg => normRatings(cfg).join(",");
  const isAdultOnlyRatings = list => !list.includes("general") && !list.includes("sensitive") && (list.includes("r18") || list.includes("r18g"));
  // Serialize quick choices from both menus so a late response cannot undo
  // a newer choice. Only refresh the gallery once the last write settles.
  let filterSave = Promise.resolve();
  let filterChanged = false;
  async function commitFilterChange(patch, onToast, refresh = true) {
    const pending = filterSave.then(() => {
      // Source switches are independent controls but share one disabled list.
      const changes = typeof patch === "function" ? patch(state.cfg) : patch;
      return api("config", { ...changes, save: true });
    });
    const saved = pending.catch(() => {});
    filterSave = saved;
    try {
      const updated = await pending;
      if (!state.cfg.disabled?.includes("pixiv") && updated.disabled?.includes("pixiv")) {
        window.ipc?.postMessage("online:cancel-login");
      }
      state.cfg = { ...state.cfg, ...updated };
      if (refresh) filterChanged = true;
      if (patch.ratings) onToast?.("内容分级 · " + ratingSummary(normRatings(state.cfg)));
      return true;
    } catch (err) {
      onToast?.(err.message);
      return false;
    } finally {
      if (saved === filterSave && filterChanged) {
        filterChanged = false;
        refreshFilteredWorks();
      }
    }
  }

  function refreshFilteredWorks() {
    clearMotionCaches();
    clearTagCoverMemory();
    if (!state.active) state.feeds.clear();
    else if (state.tab === "tags") void loadOnlineTags(true);
    else reset();
  }
  const aiChoices = [["", "全部"], ["exclude", "隐藏"], ["only", "只看"]];
  const qualityChoices = [["hd", "高清"], ["standard", "标准"]];
  const routeChoices = [
    ["", "跟随系统"],
    ["direct", "直连"],
    ["custom", "自定义代理"],
    ["nosni", "无代理直连（HTTP/3 + 免 SNI）"],
  ];
  const labelOf = (pairs, value) => (pairs.find(([k]) => k === (value || "")) || pairs[0])[1];

  const post = (path, data = {}) => HostLibrary.json(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const api = (op, body) => post("/desktop/online/" + op, body);
  const local = body => post("/v1/admin/artwork", body);
  const media = key => key ? "/desktop/online/media/" + key : "";
  const uid = row => row.site + "-" + row.remote;
  const reduceMotion = () => window.albumReducedMotion?.() || false;
  const fmtTagNum = n => {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
    if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, "") + "万";
    return window.AlbumUI?.fmtNum ? window.AlbumUI.fmtNum(v) : String(v);
  };

  const state = {
    active: false,
    started: false,
    tab: "discover",
    period: "day",
    q: "",
    artistId: 0,
    source: "",
    discoverSeed: "",
    rows: [],
    feeds: new Map(),
    selected: new Set(),
    last: "",
    epoch: 0,
    scroll: 0,
    remember: new Map(),
    cfg: {},
    tasks: [],
    pending: new Set(),
    favRows: [],
    favBusy: false,
    favError: "",
    selectMode: false,
    searchOpen: false,
    tagsReturn: null,
    tagsState: {
      q: "",
      sort: "count",
      page: 1,
      items: [],
      more: false,
      busy: false,
      error: "",
      loadedKey: "",
      reqSeq: 0,
      draft: { include: [], exclude: [] },
    },
  };
  let tipTimer, saveTimer, searchTimer, refreshing = false, starting = false, lastClick, pendingOlTap = null;
  let pendingColumnAnchor = null;
  const resolvingWorks = new Map();
  let activeSettingsDialog = null, activeSettingsTabId = "", settingsNoticeTimer = 0;
  let expandedOnlineCard = "", openQueueKeys = new Set();

  const normTagKey = v => String(v || "").trim().toLowerCase().replace(/_/g, " ");
  function tagAliasesOf(x) {
    const rawList = typeof x === "string" ? [x] : [x?.raw, x?.id, x?.name];
    const out = new Set();
    for (const s of rawList) {
      const n = normTagKey(s);
      if (!n) continue;
      out.add(n);
      out.add(n.replace(/\s+/g, "_"));
      const compact = n.replace(/-/g, "");
      if (compact === "r18" || compact === "r18g") out.add(compact);
    }
    return out;
  }
  function isTagExcluded(recordOrStr) {
    const list = state.cfg.excludedTags || [];
    if (!list.length) return false;
    const cand = tagAliasesOf(recordOrStr);
    if (!cand.size) return false;
    for (const ex of list) {
      for (const k of tagAliasesOf(ex)) {
        if (cand.has(k)) return true;
      }
    }
    return false;
  }
  function isTagBookmarked(tag) {
    const list = state.cfg.bookmarkedTags || [];
    if (!list.length) return false;
    const key = normTagKey(tag?.id || tag?.raw || tag?.name);
    const raw = normTagKey(tag?.raw);
    return list.some(b => normTagKey(b.id) === key || (raw && normTagKey(b.raw) === raw));
  }
  function pruneExcludedWorks() {
    let removed = 0;
    for (const f of state.feeds.values()) {
      const before = f.items.length;
      f.items = f.items.filter(w => !(w.tags || []).some(t => isTagExcluded(t)));
      removed += before - f.items.length;
    }
    if (removed > 0) {
      merge();
      render();
    }
  }
  async function toggleGlobalExclude(tagOrStr, wantExclude) {
    const term = typeof tagOrStr === "string"
      ? tagOrStr.trim()
      : String(tagOrStr?.raw || tagOrStr?.id || tagOrStr?.name || "").trim();
    if (!term) return false;
    const patch = wantExclude ? { addExcludedTag: term, save: true } : { removeExcludedTag: term, save: true };
    state.cfg = await api("config", patch);
    if (wantExclude) pruneExcludedWorks();
    if (state.tab === "tags") renderTagsWorkspace();
    if (activeSettingsDialog?.isConnected && activeSettingsTabId === "settings-online-tab") {
      void settings(activeSettingsDialog, activeSettingsTabId);
    }
    return true;
  }
  async function toggleBookmarkTag(tag) {
    const id = String(tag?.id || tag?.raw || tag?.name || "").trim();
    if (!id) return false;
    state.cfg = await api("config", {
      toggleBookmarkedTag: {
        id,
        raw: String(tag?.raw || id).trim(),
        name: String(tag?.name || id).trim(),
        site: String(tag?.site || "").trim(),
      },
      save: true,
    });
    if (state.tab === "tags") renderTagsWorkspace();
    return true;
  }

  // Bounded client-side caches for smooth hover-to-play animations (revoked on eviction/reset).
  const motionBlobCache = new Map();
  const ugoiraCache = new Map();
  function cacheMotionBlob(key, url) {
    if (motionBlobCache.has(key)) {
      const existing = motionBlobCache.get(key);
      motionBlobCache.delete(key);
      motionBlobCache.set(key, existing);
      return existing;
    }
    motionBlobCache.set(key, url);
    while (motionBlobCache.size > 10) {
      const [oldKey, oldUrl] = motionBlobCache.entries().next().value;
      motionBlobCache.delete(oldKey);
      URL.revokeObjectURL(oldUrl);
    }
    return url;
  }
  function cacheUgoira(remote, entry) {
    if (ugoiraCache.has(remote)) {
      const existing = ugoiraCache.get(remote);
      ugoiraCache.delete(remote);
      ugoiraCache.set(remote, existing);
      return existing;
    }
    ugoiraCache.set(remote, entry);
    while (ugoiraCache.size > 5) {
      const [oldKey, oldEntry] = ugoiraCache.entries().next().value;
      ugoiraCache.delete(oldKey);
      for (const f of oldEntry.frames) f.bitmap?.close?.();
    }
    return entry;
  }
  function clearMotionCaches() {
    for (const url of motionBlobCache.values()) URL.revokeObjectURL(url);
    motionBlobCache.clear();
    for (const entry of ugoiraCache.values()) {
      for (const f of entry.frames) f.bitmap?.close?.();
    }
    ugoiraCache.clear();
  }

  function hint(message) {
    const node = $("ol-note");
    node.hidden = false;
    node.textContent = message;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { node.hidden = true; }, 3500);
  }
  function action(btn, fn) {
    btn.addEventListener("click", async e => {
      e.stopPropagation();
      if (e.detail > 0) btn.blur();
      try { await fn(e); } catch (err) { hint(err.message); }
    });
    return btn;
  }
  function button(label, fn, icon, className = "ol-button") {
    const b = el("button", className, label);
    b.type = "button";
    if (icon) b.prepend(albumIconNode(icon, 16));
    return action(b, fn);
  }
  function tool(label, icon, fn, tipPlace = "top") {
    const b = button("", fn, icon);
    b.setAttribute("aria-label", label);
    setTip(b, label, "", { place: tipPlace });
    return b;
  }
  function liqTool(label, icon, fn, role) {
    const b = button("", fn, icon, "ol-liq-btn");
    b.dataset.role = role;
    b.setAttribute("aria-label", label);
    setTip(b, label, "", { place: "top" });
    return b;
  }

  // ── Online Rating / R18 / R18G / AI Badge Resolver (R18G overrides R18; AI displays independently) ──
  const OL_GORE_TAGS = new Set([
    "r-18g", "r18g", "guro", "gore", "ryona", "snuff", "decapitation", "dismemberment",
    "amputation", "disembowelment", "evisceration", "necrophilia", "severed head",
    "beheading", "impaled", "cannibalism", "corpse", "dead body", "execution", "hanging",
    "torture", "entrails", "internal organs", "intestines", "bloodbath", "blood splatter",
    "extreme violence", "grotesque", "mutilation", "bisection", "flaying", "vivisection",
    "body horror", "eye trauma", "missing limb", "headless", "slit throat", "skewered",
    "laceration", "guts", "グロ", "グロテスク", "リョナ", "欠損", "四肢切断", "斬首",
    "斬首死体", "死体", "猟奇", "残酷", "内臓", "解体", "肢解", "断肢", "分尸",
    "斩首", "血腥", "猎奇", "尸体", "残酷描写", "尸奸", "尸体奸", "切割",
  ]);
  const OL_AI_TAGS = new Set(["ai-generated", "ai generated", "ai生成", "ai-assisted"]);

  function normBadgeTag(raw) {
    return String(raw || "").trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");
  }

  function resolveOnlineBadges(row) {
    let rating = String(row?.rating || "").toLowerCase();
    let gore = Boolean(row?.gore);
    let ai = Boolean(row?.ai);
    // Fallback for legacy saved works (Online Favorites imported before persisted rating/gore/ai columns)
    if (!rating) {
      const tagPool = Array.isArray(row?.siteTags) && row.siteTags.length
        ? row.siteTags
        : (Array.isArray(row?.tags) ? row.tags : null);
      if (tagPool) {
        for (const entry of tagPool) {
          const vals = typeof entry === "string"
            ? [entry]
            : [entry?.id, entry?.raw, entry?.name];
          for (const v of vals) {
            const n = normBadgeTag(v);
            if (!n) continue;
            const compact = n.replace(/[-\s]/g, "");
            if (!gore && (compact.includes("r18g") || OL_GORE_TAGS.has(n))) gore = true;
            if (!rating && (compact === "r18" || compact === "r18g")) rating = "explicit";
            if (!ai && OL_AI_TAGS.has(n)) ai = true;
          }
        }
      }
    }
    const age = gore ? "R18G" : (rating === "explicit" ? "R18" : "");
    return { age, ai };
  }

  // ── Lazy Glisse L1 Dual-Edge Liquid Capsule Physics (0 idle RAF, wakes only on card hover/focus) ──
  const olLiqActive = new Set();
  let olLiqRaf = 0, olLiqLastTs = 0;

  function olStepSpring(val, vel, target, stiffness, damping, dt, out) {
    if (window.Glisse?.stepSpring) {
      window.Glisse.stepSpring(val, vel, target, stiffness, damping, dt, out);
      return;
    }
    const cur = val + vel * dt;
    const diff = target - cur;
    out.value = cur + diff * Math.min(1, 12 * dt);
    out.velocity = (out.value - val) / dt;
  }

  function olLiqWake(ctrl) {
    olLiqActive.add(ctrl);
    if (!olLiqRaf) {
      olLiqLastTs = performance.now();
      olLiqRaf = requestAnimationFrame(olLiqTick);
    }
  }
  function olLiqTick(ts) {
    const dt = Math.min(0.05, Math.max(0.001, (ts - olLiqLastTs) / 1000));
    olLiqLastTs = ts;
    for (const ctrl of Array.from(olLiqActive)) {
      if (!ctrl.step(dt)) olLiqActive.delete(ctrl);
    }
    olLiqRaf = olLiqActive.size ? requestAnimationFrame(olLiqTick) : 0;
  }
  function clearOlLiqSprings() {
    olLiqActive.clear();
    if (olLiqRaf) {
      cancelAnimationFrame(olLiqRaf);
      olLiqRaf = 0;
    }
  }

  function mountCardL1Liquid(card, host, shell, inner, lens, saveBtn, heartBtn) {
    const wz = (w, z) => [w * w, 2 * z * w];
    const [kL, dL] = wz(18.5, 0.70);
    const [kR, dR] = wz(22.0, 0.78);
    const [kA, dA] = wz(24.0, 0.90);
    const [kLens, dLens] = wz(24.0, 0.78);
    const tmp = { value: 0, velocity: 0 };

    const dims = () => {
      const narrow = card.classList.contains("is-narrow");
      const single = host.classList.contains("is-single");
      const H = narrow ? 22 : 26;
      const W = single ? H : (narrow ? 44 : 52);
      const restL = single ? H * 0.28 : (W - H * 0.72);
      return { W, H, single, restL };
    };

    let d0 = dims();
    let l = d0.restL, vl = 0;
    let r = d0.W, vr = 0;
    let a = 0, va = 0;
    let open = false;

    const paint = () => {
      const { W, H, single, restL } = dims();
      const op = clamp(a, 0, 1);
      const span = Math.max(H * 0.68, r - l);
      const speed = Math.abs(vl) + Math.abs(vr);
      const neckY = 1 - clamp(speed / 1200, 0, 0.14);
      const drawH = H * neckY;
      const drawY = (H - drawH) * 0.5;
      shell.style.width = span.toFixed(2) + "px";
      shell.style.height = drawH.toFixed(2) + "px";
      shell.style.transform = l || drawY ? `translate3d(${l.toFixed(2)}px, ${drawY.toFixed(2)}px, 0)` : "";
      shell.style.opacity = op.toFixed(3);
      shell.style.visibility = op > 0.002 ? "visible" : "hidden";
      host.style.pointerEvents = (op > 0.65 && !host.hidden && screen.dataset.selecting !== "true") ? "auto" : "none";

      if (single) {
        const hOp = smooth(0.08, 0.75, op);
        heartBtn.style.opacity = hOp.toFixed(3);
        heartBtn.style.transform = hOp === 1 ? "" : `scale(${(0.78 + 0.22 * hOp).toFixed(3)})`;
      } else {
        const ratio = clamp((span - H * 0.72) / Math.max(1, W - H * 0.72), 0, 1);
        const hOp = smooth(0.18, 0.63, ratio) * op;
        const sOp = smooth(0.50, 0.92, ratio) * op;
        heartBtn.style.opacity = hOp.toFixed(3);
        heartBtn.style.transform = hOp === 1 ? "" : `scale(${(0.76 + 0.24 * hOp).toFixed(3)})`;
        saveBtn.style.opacity = sOp.toFixed(3);
        saveBtn.style.transform = sOp === 1 ? "" : `translate3d(${(4 * (1 - sOp)).toFixed(2)}px, 0, 0) scale(${(0.72 + 0.28 * sOp).toFixed(3)})`;
      }
    };

    const shellCtrl = {
      step(dt) {
        if (!host.isConnected) {
          card.classList.remove("is-liq-anim");
          return false;
        }
        const { W, restL } = dims();
        const tl = open ? 0 : restL, tr = W, ta = open ? 1 : 0;
        olStepSpring(l, vl, tl, kL, dL, dt, tmp); l = tmp.value; vl = tmp.velocity;
        olStepSpring(r, vr, tr, kR, dR, dt, tmp); r = tmp.value; vr = tmp.velocity;
        olStepSpring(a, va, ta, kA, dA, dt, tmp); a = tmp.value; va = tmp.velocity;
        paint();
        const alive = Math.abs(l - tl) > 0.12 || Math.abs(vl) > 0.8 || Math.abs(r - tr) > 0.12 || Math.abs(a - ta) > 0.008;
        if (!alive) {
          l = tl; r = tr; a = ta; vl = vr = va = 0;
          paint();
          card.classList.remove("is-liq-anim");
        }
        return alive;
      },
    };

    // Inner Glisse sliding hover lens
    let lx = 0, lvx = 0, ltx = 0, lensOn = false;
    const lensCtrl = {
      step(dt) {
        if (!lens.isConnected) return false;
        olStepSpring(lx, lvx, ltx, kLens, dLens, dt, tmp);
        const vel = Math.abs(tmp.velocity);
        lx = tmp.value; lvx = tmp.velocity;
        const sx = 1 + clamp(vel / 620, 0, 0.24);
        const sy = 1 - clamp(vel / 1600, 0, 0.10);
        lens.style.transform = `translate3d(${lx.toFixed(2)}px, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
        const alive = Math.abs(lx - ltx) > 0.15 || Math.abs(lvx) > 1.2;
        if (!alive) {
          lx = ltx; lvx = 0;
          lens.style.transform = `translate3d(${lx.toFixed(2)}px, 0, 0)`;
        }
        return alive;
      },
    };

    for (const btn of [saveBtn, heartBtn]) {
      btn.addEventListener("pointerenter", () => {
        if (btn.hidden || host.hidden) return;
        const vis = [saveBtn, heartBtn].filter(b => !b.hidden);
        const idx = vis.indexOf(btn);
        if (idx < 0) return;
        const slotW = btn.offsetWidth || ((inner.offsetWidth - 4) / Math.max(1, vis.length));
        ltx = idx * slotW;
        if (!lensOn || reduceMotion()) {
          lx = ltx; lvx = 0;
          lens.style.transform = `translate3d(${lx.toFixed(2)}px, 0, 0)`;
        }
        lensOn = true;
        lens.style.opacity = "1";
        if (!reduceMotion()) olLiqWake(lensCtrl);
      });
    }
    inner.addEventListener("pointerleave", () => {
      lensOn = false;
      lens.style.opacity = "0";
    });

    const setOpen = (next, instant = false) => {
      if (next && (host.hidden || screen.dataset.selecting === "true")) next = false;
      if (open === next && !instant) return;
      open = next;
      const { W, restL, single } = dims();
      if (instant || reduceMotion()) {
        olLiqActive.delete(shellCtrl);
        olLiqActive.delete(lensCtrl);
        card.classList.remove("is-liq-anim");
        l = open ? 0 : restL; r = W; a = open ? 1 : 0; vl = vr = va = 0;
        if (!open) { lensOn = false; lens.style.opacity = "0"; }
        paint();
        return;
      }
      if (!open) { lensOn = false; lens.style.opacity = "0"; }
      else if (single) { vl -= 26; vr += 12; }
      else { vl -= 42; vr += 18; }
      card.classList.add("is-liq-anim");
      olLiqWake(shellCtrl);
    };

    paint();
    card.addEventListener("pointerenter", () => setOpen(true));
    card.addEventListener("pointerleave", () => setOpen(false));
    card.addEventListener("focusin", e => {
      if (host.contains(e.target)) setOpen(true);
    });
    card.addEventListener("focusout", e => {
      if (!card.contains(e.relatedTarget) && !card.matches(":hover")) setOpen(false);
    });

    return {
      setOpen,
      collapse() {
        if (open || olLiqActive.has(shellCtrl) || olLiqActive.has(lensCtrl)) setOpen(false, true);
      },
      sync() {
        if (host.hidden || screen.dataset.selecting === "true") {
          setOpen(false, true);
          return;
        }
        if (!olLiqActive.has(shellCtrl)) {
          const { W, restL } = dims();
          l = open ? 0 : restL; r = W; a = open ? 1 : 0; vl = vr = va = 0;
          paint();
        }
      },
      dispose() {
        olLiqActive.delete(shellCtrl);
        olLiqActive.delete(lensCtrl);
        card.classList.remove("is-liq-anim");
      },
    };
  }

  // Mount online workspace with the exact 4-layer progressive Gaussian blur header & floating pill scrollbar.
  const screen = el("main", "ol-scroll");
  screen.id = "online";
  screen.hidden = true;
  screen.innerHTML = `
    <header id="ol-head" class="ol-glass-header">
      <div class="ol-title-block">
        <button id="ol-back" class="liquid-glass" type="button" aria-label="返回列表" hidden></button>
        <h1 id="ol-title" aria-live="polite">推荐</h1>
        <div id="ol-context">
          <span id="ol-count">0 件作品</span>
          <i id="ol-count-dot"></i>
          <span id="ol-inline-filters">
            <button id="ol-period-btn" class="ol-ctx-btn" type="button" aria-haspopup="menu" aria-expanded="false" hidden><span>日榜</span></button>
            <i id="ol-filter-dot" hidden></i>
            <button id="ol-source-btn" class="ol-ctx-btn" type="button" aria-haspopup="menu" aria-expanded="false"><span>全部图源</span></button>
          </span>
          <span id="ol-sel-hint" hidden>单击增减选择 · Shift 连选</span>
        </div>
      </div>
      <div id="ol-commands" role="group" aria-label="在线浏览工具">
        <form id="ol-search-wrap" class="liquid-glass" role="search" data-open="false">
          <button id="ol-search-toggle" type="button" aria-label="在线搜索" aria-expanded="false" aria-controls="ol-query"></button>
          <input id="ol-query" type="search" placeholder="搜索作品或标签，- 排除" aria-label="在线搜索" autocomplete="off">
          <button id="ol-search-close" type="button" aria-label="关闭搜索"></button>
          <div id="ol-suggest" class="liquid-glass" hidden></div>
        </form>
        <button id="ol-more" class="ol-round-btn liquid-glass" type="button" aria-label="浏览选项" aria-haspopup="menu"></button>
      </div>
      <div id="ol-batch" hidden></div>
    </header>
    <div id="ol-errors"></div>
    <section id="ol-tags-ws" class="album-sections tag-ws-root" hidden></section>
    <div id="ol-wall" aria-label="在线照片墙"></div>
    <div id="ol-more-footer" role="status"></div>`;
  $("app").insertBefore(screen, $("wall-scrollbar"));

  const olTagPill = el("div", "tag-multi-pill");
  olTagPill.id = "ol-tag-pill";
  olTagPill.setAttribute("role", "region");
  olTagPill.setAttribute("aria-label", "多标签筛选栏");
  $("app").insertBefore(olTagPill, $("wall-scrollbar"));

  const olSb = el("div");
  olSb.id = "ol-scrollbar";
  olSb.setAttribute("aria-hidden", "true");
  const olSbThumb = el("div", "wall-sb-thumb");
  olSb.append(olSbThumb);
  $("app").insertBefore(olSb, $("win-resize-nw"));

  const olHead = $("ol-head");
  const materials = [
    "gh-material gh-paper",
    "gh-material gh-titlebar-frost",
  ].map(cls => {
    const layer = el("span", cls);
    layer.setAttribute("aria-hidden", "true");
    return layer;
  });
  const olDragArea = el("span", "gh-drag-area");
  olDragArea.setAttribute("aria-hidden", "true");
  olHead.prepend(...materials, olDragArea);
  window.attachWinDrag?.(olDragArea);

  const dock = el("nav");
  dock.id = "ol-nav";
  dock.inert = true;
  dock.setAttribute("aria-hidden", "true");
  dock.setAttribute("aria-label", "在线导航");
  const olDockLens = el("span", "dock-hover-lens");
  olDockLens.setAttribute("aria-hidden", "true");
  const olDockDrop = el("span", "dock-travel-drop");
  olDockDrop.setAttribute("aria-hidden", "true");
  dock.append(olDockLens, olDockDrop);
  ($("dock-nav-deck") || $("dock")).append(dock);

  const note = el("div");
  note.id = "ol-note";
  note.hidden = true;
  document.body.append(note);

  const wall = $("ol-wall"), tagsWs = $("ol-tags-ws"), input = $("ol-query"), suggest = $("ol-suggest");
  const searchWrap = $("ol-search-wrap"), searchToggle = $("ol-search-toggle"), searchClose = $("ol-search-close");
  const backBtn = $("ol-back"), periodBtn = $("ol-period-btn"), sourceBtn = $("ol-source-btn");
  const moreBtn = $("ol-more"), commandsEl = $("ol-commands"), tools = $("ol-batch"), moreFooter = $("ol-more-footer");
  const modeBtn = $("mode-switch-button");
  const cards = new Map();

  // Wire header icons & tooltips
  backBtn.append(albumIconNode("back", 20));
  setTip(backBtn, "返回列表", "Esc", { place: "bottom" });
  action(backBtn, () => {
    const ret = state.tagsReturn;
    state.tagsReturn = null;
    state.q = input.value = "";
    state.artistId = 0;
    setSearchOpen(false);
    if (ret) {
      state.tab = "tags";
      reset();
      requestAnimationFrame(() => { screen.scrollTop = ret.scroll || 0; });
      return;
    }
    reset();
  });

  periodBtn.append(albumIconNode("chevron", 12));
  sourceBtn.append(albumIconNode("chevron", 12));

  searchToggle.append(albumIconNode("search", 19));
  setTip(searchToggle, "在线搜索", "Ctrl+F", { place: "bottom" });
  searchClose.append(albumIconNode("x", 15));
  setTip(searchClose, "关闭搜索", "Esc", { place: "bottom" });

  const moreDot = el("span", "ol-more-dot");
  moreDot.hidden = true;
  moreBtn.append(albumIconNode("more", 20), moreDot);
  setTip(moreBtn, "浏览选项", "", { place: "bottom" });

  // Scheme A Liquid Glass Title Capsule physics (1:1 twin of glass-header.js).
  const setHeadVar = makeVarSetter();
  const titleBlock = olHead.querySelector(".ol-title-block");
  const olTitleEl = $("ol-title");
  const contextEl = $("ol-context"), inlineFiltersEl = $("ol-inline-filters");
  const olTitlePill = el("span", "ol-title-pill liquid-glass");
  olTitlePill.setAttribute("aria-hidden", "true");
  const olPillSep = el("span", "ol-pill-sep");
  olPillSep.setAttribute("aria-hidden", "true");
  titleBlock.prepend(olTitlePill, olPillSep);

  let olMeasureCtx = null;
  function measureOlText(text, sizePx, fontFamily) {
    if (!text) return 0;
    if (!olMeasureCtx) olMeasureCtx = document.createElement("canvas").getContext("2d");
    if (!olMeasureCtx) return text.length * sizePx;
    olMeasureCtx.font = `700 ${sizePx}px ${fontFamily || "sans-serif"}`;
    return Math.ceil(olMeasureCtx.measureText(text).width);
  }

  let headRaf = 0, headDims = null, headNeedsMeasure = true, headLastKey = "";
  let olPillReady = false;
  let olTargetPillW = 158;
  let olPillMorphing = false;
  const olPillWidthSpring = window.Glisse?.createSpring
    ? window.Glisse.createSpring(158, 360, 32, (v, _vel, settled) => {
        setHeadVar(olHead, "--gh-pill-w", v.toFixed(2) + "px");
        if (olPillMorphing && settled) {
          olPillMorphing = false;
          setHeadVar(olHead, "--gh-pill-w", Math.round(olTargetPillW) + "px");
          window.Glisse?.endMorph?.(olTitlePill);
        }
      }, { posEps: 0.2, velEps: 1.5 })
    : { set: v => setHeadVar(olHead, "--gh-pill-w", Math.round(v) + "px"), stop() {} };

  let olCapGeomDirty = true;
  let olCachedAuxOffset = 0, olCachedAuxWidth = 0, olCachedTitleBlockW = 300;
  function computeOlCapsule(d) {
    const hasFilters = !inlineFiltersEl.hidden && !state.selectMode;
    if (olCapGeomDirty) {
      olCachedAuxOffset = hasFilters ? inlineFiltersEl.offsetLeft : 0;
      olCachedAuxWidth = hasFilters ? inlineFiltersEl.offsetWidth : 0;
      olCachedTitleBlockW = titleBlock.clientWidth || 300;
      olCapGeomDirty = false;
    }
    const auxOffset = hasFilters ? olCachedAuxOffset : 0;
    const auxWidth = hasFilters ? olCachedAuxWidth : 0;
    const labelText = (olTitleEl?.textContent || "").trim();
    const compactSize = d.actionSize >= 40 ? 16 : 14;
    const rawTitleW = measureOlText(labelText, compactSize, d.fontFamily) + 4;
    const textInset = !backBtn.hidden ? d.actionSize + 10 : 0;
    const availW = Math.max(88, olCachedTitleBlockW - textInset - 6);
    const padL = 16;
    const padR = hasFilters ? 8 : 16;
    const sepGap = hasFilters ? 19 : 0;
    const safeAuxW = hasFilters ? Math.min(auxWidth, Math.max(54, availW - padL - sepGap - padR - 44)) : 0;
    const maxTitleW = Math.max(44, availW - padL - sepGap - safeAuxW - padR);
    const compactTitleW = Math.min(Math.max(28, rawTitleW), maxTitleW);
    const pillW = Math.min(availW, Math.max(66, Math.round(padL + compactTitleW + sepGap + safeAuxW + padR)));
    const sepX = Math.round(padL + compactTitleW + 9);
    const targetAuxX = Math.round(padL + compactTitleW + sepGap);
    return {
      hasFilters,
      auxOffset,
      compactSize,
      compactTitleW,
      availW,
      padL,
      pillW,
      sepX,
      targetAuxX,
      sig: `${labelText}|${hasFilters}|${auxOffset}|${auxWidth}|${textInset}|${Math.round(availW)}`,
    };
  }

  function measureOlHeader() {
    const style = getComputedStyle(olHead);
    const expanded = olHead.offsetHeight || 172;
    const compact = parseFloat(style.getPropertyValue("--gh-compact")) || 102;
    const actionSize = parseFloat(style.getPropertyValue("--gh-button-size")) || 42;
    const activeRight = !tools.hidden ? tools : commandsEl;
    const leading = titleBlock.offsetLeft || 34;
    const frameless = document.documentElement.classList.contains("win-frameless");
    const titlebar = frameless && document.documentElement.dataset.fullscreen !== "true" ? 36 : 0;
    const compactContent = Math.max(52, compact - titlebar);
    const narrow = window.innerWidth <= 740;
    const titleSize = frameless ? (narrow ? 36 : 44) : (narrow ? 37 : 46);
    const titleY = titlebar + (narrow && frameless ? 16 : 24);
    const rightSpace = state.searchOpen && tools.hidden
      ? (olSearchTargetW() + actionSize + 9)
      : (activeRight.offsetWidth || (actionSize * 2 + 9));
    headDims = {
      expanded, compact, titlebar, compactContent, actionSize, titleSize, titleY,
      contextHeight: contextEl.offsetHeight || 22,
      commandsWidth: rightSpace + leading + 14,
      fontFamily: getComputedStyle(olTitleEl).fontFamily,
    };
    setHeadVar(olHead, "--gh-command-space", headDims.commandsWidth + "px");
    headNeedsMeasure = false;
    olCapGeomDirty = true;
    headLastKey = "";
  }

  function paintOlHeader() {
    headRaf = 0;
    if (!state.active) return;
    if (headNeedsMeasure || !headDims) measureOlHeader();
    const d = headDims;
    const distance = Math.max(1, d.expanded - d.compact);
    const rise = clamp(screen.scrollTop, 0, distance);
    const cap = computeOlCapsule(d);
    const key = `${rise}|${cap.sig}`;
    if (key === headLastKey) return;
    const riseChanged = !headLastKey || !headLastKey.startsWith(rise + "|");
    headLastKey = key;

    const progress = rise / distance;
    const t = smooth(0, 1, progress);
    const dpr = window.devicePixelRatio || 1;
    const snap = v => Math.round(v * dpr) / dpr;

    olHead.classList.toggle("is-scrolled", rise > 0);
    olHead.classList.toggle("is-pill", progress > 0.45);

    const cmdStartY = d.titleY + 8;
    const cmdCompactY = d.titlebar + (d.compactContent - d.actionSize) / 2;
    const cmdY = mix(cmdStartY, cmdCompactY, progress);

    const displaySize = mix(d.titleSize, cap.compactSize, t);
    const compactTitleY = cmdCompactY + (d.actionSize - cap.compactSize * 1.25) / 2;
    const titleY = mix(d.titleY, compactTitleY, t);
    const titleX = mix(0, cap.padL, t);
    const titleMax = progress <= 0.01 ? "100%" : Math.ceil(mix(cap.availW, cap.compactTitleW + 2, t)) + "px";

    const contextStartY = d.titleY + d.titleSize * 1.25 + 7;
    const compactContextY = cmdCompactY + (d.actionSize - d.contextHeight) / 2;
    const contextY = mix(contextStartY, compactContextY, t);
    const sortShift = cap.hasFilters ? mix(0, cap.targetAuxX - cap.auxOffset, t) : 0;

    const pillA = smooth(0.22, 0.90, progress);
    const pillS = mix(0.93, 1, smooth(0.18, 0.96, progress));
    const sepA = cap.hasFilters ? smooth(0.58, 1, progress) : 0;

    const instantPill = !olPillReady || progress <= 0.1 || riseChanged;
    const widthChanged = Math.abs(cap.pillW - olTargetPillW) > 0.5;
    olTargetPillW = cap.pillW;
    if (!instantPill && widthChanged) {
      if (!olPillMorphing) {
        olPillMorphing = true;
        window.Glisse?.beginMorph?.(olTitlePill);
      }
    } else if (olPillMorphing && instantPill) {
      olPillMorphing = false;
      window.Glisse?.endMorph?.(olTitlePill);
    }
    olPillWidthSpring.set(cap.pillW, instantPill);
    olPillReady = true;

    setHeadVar(olHead, "--gh-rise", snap(rise) + "px");
    setHeadVar(document.documentElement, "--gh-progress", String(progress));
    setHeadVar(olHead, "--gh-title-y", snap(titleY) + "px");
    setHeadVar(olHead, "--gh-title-x", snap(titleX) + "px");
    setHeadVar(olHead, "--gh-title-size", snap(displaySize) + "px");
    setHeadVar(olHead, "--gh-title-max", titleMax);
    setHeadVar(olHead, "--gh-context-y", snap(contextY) + "px");
    setHeadVar(olHead, "--gh-command-y", snap(cmdY) + "px");
    setHeadVar(olHead, "--gh-paper", String(1 - smooth(0, 0.85, progress)));
    setHeadVar(olHead, "--gh-aux", String(1 - smooth(0.02, 0.52, progress)));
    setHeadVar(olHead, "--gh-aux-shift", snap(-4 * progress) + "px");
    setHeadVar(olHead, "--gh-sort-shift", snap(sortShift) + "px");
    setHeadVar(olHead, "--gh-blur", (14 * progress) + "px");
    setHeadVar(olHead, "--gh-titlebar-tint", String(progress * 0.48));
    setHeadVar(olHead, "--gh-secondary", String(Math.round(mix(54, 24, progress))));
    setHeadVar(olHead, "--gh-pill-a", String(pillA));
    setHeadVar(olHead, "--gh-pill-s", pillS.toFixed(4));
    setHeadVar(olHead, "--gh-sep-x", snap(cap.sepX) + "px");
    setHeadVar(olHead, "--gh-sep-a", String(sepA));
  }

  function updateOlHeader() {
    headNeedsMeasure = true;
    olCapGeomDirty = true;
    if (!headRaf) headRaf = requestAnimationFrame(paintOlHeader);
  }
  window.addEventListener("resize", updateOlHeader);
  const headResizeObs = new ResizeObserver(updateOlHeader);
  headResizeObs.observe(olHead);
  headResizeObs.observe(titleBlock);
  headResizeObs.observe(tools);
  new MutationObserver(updateOlHeader).observe(document.documentElement, { attributes: true, attributeFilter: ["data-fullscreen", "data-maximized"] });
  new MutationObserver(() => {
    olCapGeomDirty = true;
    if (!headRaf) headRaf = requestAnimationFrame(paintOlHeader);
  }).observe(titleBlock, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["hidden"],
  });

  // Floating overlay pill scrollbar for #online (1:1 twin of #wall-scrollbar).
  let olSbIdle = 0, olSbDrag = null;
  function olSbMetrics() {
    const maxScroll = Math.max(0, screen.scrollHeight - screen.clientHeight);
    const trackH = olSb.clientHeight;
    if (maxScroll <= 6 || trackH <= 0) return null;
    const thumbH = Math.max(36, Math.min(trackH, Math.round(trackH * (screen.clientHeight / screen.scrollHeight))));
    const travel = Math.max(0, trackH - thumbH);
    const thumbY = travel ? Math.round((screen.scrollTop / maxScroll) * travel) : 0;
    return { maxScroll, trackH, thumbH, travel, thumbY };
  }
  function syncOlScrollbar() {
    if (!state.active) { olSb.classList.remove("is-scrollable", "is-active"); return; }
    const m = olSbMetrics();
    if (!m) { olSb.classList.remove("is-scrollable", "is-active"); return; }
    olSb.classList.add("is-scrollable");
    olSbThumb.style.height = m.thumbH + "px";
    olSbThumb.style.transform = `translateY(${m.thumbY}px)`;
  }
  function pingOlSbActive() {
    if (!olSb.classList.contains("is-scrollable")) return;
    olSb.classList.add("is-active");
    clearTimeout(olSbIdle);
    olSbIdle = setTimeout(() => olSb.classList.remove("is-active"), 1400);
  }
  olSb.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    const m = olSbMetrics(); if (!m) return;
    e.preventDefault();
    const rect = olSb.getBoundingClientRect();
    let startScroll = screen.scrollTop;
    if (e.target !== olSbThumb && !olSbThumb.contains(e.target) && m.travel > 0) {
      screen.scrollTop = clamp((e.clientY - rect.top - m.thumbH / 2) / m.travel, 0, 1) * m.maxScroll;
      startScroll = screen.scrollTop;
    }
    olSbDrag = { id: e.pointerId, startY: e.clientY, startScroll };
    olSb.classList.add("is-dragging", "is-active");
    clearTimeout(olSbIdle);
    olSb.setPointerCapture(e.pointerId);
  });
  olSb.addEventListener("pointermove", e => {
    if (!olSbDrag || e.pointerId !== olSbDrag.id) return;
    const m = olSbMetrics(); if (!m || m.travel <= 0) return;
    screen.scrollTop = clamp(olSbDrag.startScroll + ((e.clientY - olSbDrag.startY) / m.travel) * m.maxScroll, 0, m.maxScroll);
  });
  const endOlSbDrag = e => {
    if (!olSbDrag || (e && e.pointerId !== olSbDrag.id)) return;
    olSbDrag = null; olSb.classList.remove("is-dragging"); pingOlSbActive();
  };
  olSb.addEventListener("pointerup", endOlSbDrag);
  olSb.addEventListener("pointercancel", endOlSbDrag);
  olSb.addEventListener("wheel", e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    let dy = e.deltaY;
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 32;
    else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= screen.clientHeight * 0.85;
    if (!dy) return;
    e.preventDefault(); screen.scrollTop += dy;
  }, { passive: false });

  // Populate online bottom dock tabs matching local dock's exact DOM structure & hover lens.
  for (const [key, [name, symbol]] of Object.entries(tabs)) {
    const b = el("button");
    b.type = "button";
    b.dataset.tab = key;
    b.append(albumIconNode(symbol, 24), el("span", "dock-label", name));
    action(b, () => navigate(key));
    dock.append(b);
  }
  dock.addEventListener("pointermove", event => {
    if (window.Glisse) return;
    const btn = event.target.closest("#ol-nav > button[data-tab]");
    if (!btn || reduceMotion()) { olDockLens.style.opacity = "0"; return; }
    const w = btn.offsetWidth, x = btn.offsetLeft;
    const reveal = olDockLens.style.opacity !== "1";
    if (reveal) olDockLens.style.transition = "none";
    olDockLens.style.width = w + "px";
    olDockLens.style.transform = `translateX(${x}px)`;
    if (reveal) { void olDockLens.offsetWidth; olDockLens.style.transition = ""; }
    olDockLens.style.opacity = "1";
  }, { passive: true });
  dock.addEventListener("pointerleave", () => { olDockLens.style.opacity = "0"; });

  // Unified embedded mode-switch toggle inside the Liquid Glass dock pill.
  let modeAnimSeq = 0, modeAnimTimer = 0, olDockDropAnim = null;
  if (modeBtn) {
    const localGlyph = el("span", "dock-mode-icon is-local");
    localGlyph.setAttribute("aria-hidden", "true");
    localGlyph.append(albumIconNode("photo", 20));
    const onlineGlyph = el("span", "dock-mode-icon is-online");
    onlineGlyph.setAttribute("aria-hidden", "true");
    onlineGlyph.append(albumIconNode("globe", 20));
    modeBtn.replaceChildren(localGlyph, onlineGlyph);
  }
  function syncModeSwitch(animate = false) {
    if (!modeBtn) return;
    const online = state.active;
    modeBtn.setAttribute("aria-pressed", String(online));
    const tip = online ? "当前：在线图库 · 点击返回本地" : "当前：本地图库 · 点击切换至在线";
    modeBtn.setAttribute("aria-label", tip);
    setTip(modeBtn, tip, "", { place: "top" });
    if (animate && !reduceMotion()) {
      modeBtn.classList.remove("is-switching");
      void modeBtn.offsetWidth;
      modeBtn.classList.add("is-switching");
      modeBtn.addEventListener("animationend", () => modeBtn.classList.remove("is-switching"), { once: true });
    }
  }
  syncModeSwitch(false);
  if (modeBtn) action(modeBtn, () => switchMode(!state.active));

  // Inline context menu helpers (period & source)
  function syncContextButtons() {
    periodBtn.firstElementChild.textContent = labelOf(periodChoices, state.period);
    sourceBtn.firstElementChild.textContent = state.source ? sources[state.source] : "全部图源";
  }
  function openPeriodMenu(anchor, align = "start", extra = null) {
    window.AlbumPopover.open({
      anchor,
      label: "榜单周期",
      align,
      ...(extra || {}),
      items: periodChoices.map(([val, label]) => ({
        label,
        checked: state.period === val,
        run() {
          if (state.period === val) return;
          state.period = val;
          syncContextButtons();
          reset();
        },
      })),
    });
  }
  function openSourceMenu(anchor, align = "start", extra = null) {
    const disabled = state.cfg.disabled || [];
    const options = [["", "全部图源"], ...Object.entries(sources).filter(([k]) => !disabled.includes(k) || state.tab === "favorites")];
    window.AlbumPopover.open({
      anchor,
      label: "筛选图源",
      align,
      ...(extra || {}),
      items: options.map(([val, label]) => ({
        label,
        checked: state.source === val,
        run() {
          if (state.source === val) return;
          state.source = val;
          state.artistId = 0;
          syncContextButtons();
          if (state.tab === "tags") {
            void loadOnlineTags(true);
            render();
          } else {
            reset();
          }
        },
      })),
    });
  }
  periodBtn.addEventListener("pointerdown", e => {
    if (e.isPrimary && e.button === 0 && olHead.classList.contains("is-pill")) window.Glisse?.liquidPulse?.(olTitlePill, 0.024);
  }, { passive: true });
  sourceBtn.addEventListener("pointerdown", e => {
    if (e.isPrimary && e.button === 0 && olHead.classList.contains("is-pill")) window.Glisse?.liquidPulse?.(olTitlePill, 0.024);
  }, { passive: true });
  periodBtn.addEventListener("click", e => {
    e.stopPropagation();
    if (e.detail > 0) periodBtn.blur();
    openPeriodMenu(periodBtn, "start");
  });
  sourceBtn.addEventListener("click", e => {
    e.stopPropagation();
    if (e.detail > 0) sourceBtn.blur();
    openSourceMenu(sourceBtn, "start");
  });

  // Zero-Reflow iOS 26 Liquid Glass Online Search Capsule (mirrors local SearchMorph 1:1)
  let olSearchMorphing = false;
  let olSearchFullW = 300;
  let olSearchDiam = 42;
  const olSearchTargetW = () => Math.round(window.innerWidth <= 740 ? Math.min(260, window.innerWidth * 0.64) : clamp(window.innerWidth * 0.34, 236, 356));
  const olSmoothstep = t => {
    const c = clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
  };
  const olMoreRecoil = window.Glisse?.createSpring
    ? window.Glisse.createSpring(0, 420, 29, (v, _vel, settled) => {
        if (settled && Math.abs(v) < 0.05) moreBtn.style.removeProperty("transform");
        else moreBtn.style.transform = `translate3d(${v.toFixed(2)}px, 0, 0)`;
      }, { posEps: 0.05, velEps: 0.6 })
    : { set() {} };

  const finishOlSearchMorph = () => {
    if (!olSearchMorphing) return;
    olSearchMorphing = false;
    window.Glisse?.endMorph?.(searchWrap);
  };
  let olInputVis = "";
  let olCloseVis = "";
  const paintOlSearchFrame = ({ l, r, w, settled }) => {
    const base = olSearchDiam;
    const full = olSearchFullW;
    searchToggle.style.transform = Math.abs(l) > 0.05 ? `translate3d(${l.toFixed(2)}px, 0, 0)` : "none";
    const spanRatio = clamp((w - base) / Math.max(1, full - base), 0, 1);
    const edgeShort = Math.max(Math.max(0, l), Math.max(0, full - r));
    const textAlpha = state.searchOpen
      ? olSmoothstep(1 - edgeShort / 22) * olSmoothstep((spanRatio - 0.72) / 0.24)
      : olSmoothstep(1 - edgeShort / 10) * olSmoothstep((spanRatio - 0.84) / 0.14);
    const closeAlpha = state.searchOpen
      ? olSmoothstep((spanRatio - 0.72) / 0.24)
      : olSmoothstep((spanRatio - 0.80) / 0.16);
    if (textAlpha < 0.004) {
      if (olInputVis !== "hidden") {
        input.style.visibility = "hidden";
        input.style.opacity = "0";
        input.style.removeProperty("clip-path");
        olInputVis = "hidden";
      }
    } else {
      if (olInputVis !== "visible") {
        input.style.visibility = "visible";
        olInputVis = "visible";
      }
      input.style.opacity = textAlpha.toFixed(3);
      input.style.transform = textAlpha < 0.995 ? `translate3d(${(5 * (1 - textAlpha)).toFixed(2)}px, 0, 0)` : "none";
      if (!settled && edgeShort > 0.5) {
        input.style.clipPath = `inset(0 ${Math.max(0, full - r).toFixed(1)}px 0 ${Math.max(0, l).toFixed(1)}px)`;
      } else {
        input.style.removeProperty("clip-path");
      }
    }
    if (closeAlpha < 0.004) {
      if (olCloseVis !== "hidden") {
        searchClose.style.visibility = "hidden";
        searchClose.style.opacity = "0";
        olCloseVis = "hidden";
      }
    } else {
      if (olCloseVis !== "visible") {
        searchClose.style.visibility = "visible";
        olCloseVis = "visible";
      }
      const closeX = r - full;
      const closeScale = 0.84 + 0.16 * closeAlpha;
      searchClose.style.opacity = closeAlpha.toFixed(3);
      searchClose.style.transform = (Math.abs(closeX) > 0.05 || closeAlpha < 0.995)
        ? `translate3d(${closeX.toFixed(2)}px, 0, 0) scale(${closeScale.toFixed(4)})`
        : "none";
    }
  };
  const olSearchCapsule = window.Glisse?.createLiquidCapsule
    ? window.Glisse.createLiquidCapsule(searchWrap, {
        onFrame: paintOlSearchFrame,
        onRest: finishOlSearchMorph,
      })
    : null;

  searchToggle.addEventListener("pointerenter", () => { searchWrap.dataset.toggleHover = ""; }, { passive: true });
  searchToggle.addEventListener("pointerleave", () => { delete searchWrap.dataset.toggleHover; }, { passive: true });
  const releaseOlSearchPress = () => olSearchCapsule?.setPressed(false);
  searchToggle.addEventListener("pointerdown", e => {
    if (!e.isPrimary || e.button !== 0 || state.searchOpen) return;
    olSearchCapsule?.setPressed(true);
    window.addEventListener("pointerup", releaseOlSearchPress, { once: true });
    window.addEventListener("pointercancel", releaseOlSearchPress, { once: true });
  });

  function syncOlSearchGeom() {
    olSearchDiam = headDims?.actionSize || 42;
    olSearchFullW = olSearchTargetW();
    searchWrap.style.setProperty("--ol-search-full", olSearchFullW + "px");
    if (olSearchCapsule) {
      olSearchCapsule.setHostSize(olSearchFullW, olSearchDiam);
      if (state.searchOpen) olSearchCapsule.jump(0, olSearchFullW);
      else olSearchCapsule.jump(olSearchFullW - olSearchDiam, olSearchFullW);
    }
    window.Glisse?.prewarmBackdropLens?.(searchWrap, olSearchFullW, olSearchDiam, olSearchDiam / 2);
  }
  syncOlSearchGeom();

  const olSuggestInner = el("div", "ol-suggest-inner");
  const olSuggestHover = el("div", "ol-suggest-hover");
  olSuggestHover.setAttribute("aria-hidden", "true");
  olSuggestInner.append(olSuggestHover);
  suggest.append(olSuggestInner);
  const olSuggestPill = window.Glisse?.attachSpringHoverPill?.(olSuggestInner, olSuggestHover, "button");
  let olSuggestVisible = false;
  function showSuggest(show) {
    if (show) {
      const wasHidden = suggest.hidden;
      suggest.hidden = false;
      olSuggestVisible = true;
      if (wasHidden) window.Glisse?.liquidDropIn?.(suggest, olSuggestInner, { omega: 18.5, zeta: 0.83 });
    } else if (!suggest.hidden && olSuggestVisible) {
      olSuggestVisible = false;
      olSuggestPill?.hide();
      window.Glisse?.liquidDropOut?.(suggest, olSuggestInner, {
        omega: 22.5,
        zeta: 0.92,
        onDone: () => { if (!olSuggestVisible) suggest.hidden = true; },
      });
    } else {
      suggest.hidden = true;
      olSuggestVisible = false;
    }
  }

  function setSearchOpen(open, focus = false) {
    state.searchOpen = Boolean(open);
    searchWrap.dataset.open = String(state.searchOpen);
    searchToggle.setAttribute("aria-expanded", String(state.searchOpen));
    setTip(searchToggle, state.searchOpen ? "执行搜索" : "在线搜索", state.searchOpen ? "Enter" : "Ctrl+F", { place: "bottom" });
    const instant = reduceMotion();
    if (!instant) {
      olSearchMorphing = true;
      window.Glisse?.beginMorph?.(searchWrap);
    } else {
      olSearchMorphing = false;
    }
    olSearchCapsule?.setPressed(false);
    const base = olSearchDiam;
    const full = olSearchFullW;
    if (state.searchOpen) {
      olSearchCapsule?.animateTo(0, full, {
        leftOmega: 17.8, leftZeta: 0.80,
        rightOmega: 21.0, rightZeta: 0.84,
        kickL: -210, kickR: 48,
        instant,
      });
      if (!instant) olMoreRecoil.set(0, false, 44);
      if (focus) requestAnimationFrame(() => { input.focus(); input.select(); });
    } else {
      olSearchCapsule?.animateTo(full - base, full, {
        leftOmega: 22.0, leftZeta: 0.86,
        rightOmega: 19.6, rightZeta: 0.86,
        kickL: 160, kickR: -28,
        instant,
      });
      if (!instant) olMoreRecoil.set(0, false, -30);
      showSuggest(false);
      input.blur();
    }
    if (instant) finishOlSearchMorph();
    if (headDims) {
      const rightSpace = state.searchOpen && tools.hidden ? (full + base + 9) : (base * 2 + 9);
      setHeadVar(olHead, "--gh-command-space", (rightSpace + (titleBlock.offsetLeft || 34) + 14) + "px");
    }
  }
  window.addEventListener("resize", () => syncOlSearchGeom());
  searchToggle.addEventListener("click", e => {
    e.stopPropagation();
    if (!state.searchOpen) {
      setSearchOpen(true, true);
    } else if (input.value.trim()) {
      searchWrap.requestSubmit();
    } else {
      setSearchOpen(false);
    }
  });
  searchClose.addEventListener("click", e => {
    e.stopPropagation();
    const hadQuery = Boolean(state.q);
    state.q = input.value = "";
    setSearchOpen(false);
    if (hadQuery) reset();
  });
  searchWrap.onsubmit = e => {
    e.preventDefault();
    state.q = input.value.trim();
    showSuggest(false);
    state.artistId = 0;
    state.tagsReturn = null;
    if (state.q) void api("taste/event", { kind: "search", q: state.q }).catch(() => {});
    if (state.tab === "rank" || state.tab === "tags") state.tab = "discover";
    if (!state.q) setSearchOpen(false);
    input.blur();
    reset();
  };
  input.oninput = () => {
    clearTimeout(searchTimer);
    const term = input.value.split(/\s+/).pop().replace(/^-/, "");
    if (!term || state.tab === "favorites") { showSuggest(false); return; }
    searchTimer = setTimeout(async () => {
      const list = await api("suggest", { q: term }).catch(() => []);
      if (document.activeElement !== input) return;
      olSuggestInner.replaceChildren(olSuggestHover);
      olSuggestPill?.hide();
      for (const t of list) {
        const b = button(t.name, () => {
          input.value = input.value.replace(/[^-\s][^\s]*$/, () => t.id + " ");
          showSuggest(false);
          input.focus();
        }, null, "");
        b.append(el("small", "", t.id));
        olSuggestInner.append(b);
      }
      showSuggest(Boolean(list.length));
    }, 140);
  };
  suggest.onpointerdown = e => e.preventDefault();
  input.onblur = () => setTimeout(() => {
    showSuggest(false);
    if (state.searchOpen && !input.value.trim() && !state.q && document.activeElement !== searchToggle) {
      setSearchOpen(false);
    }
  }, 150);

  // More options popover menu (•••) — mirrors local #more cleanly.
  moreBtn.addEventListener("click", e => {
    e.stopPropagation();
    if (e.detail > 0) moreBtn.blur();
    const isFav = state.tab === "favorites";
    const isTags = state.tab === "tags";
    const running = state.tasks.filter(live).length;
    const attention = state.tasks.filter(t => ["duplicate", "failed", "trash"].includes(t.state)).length;
    const paused = state.tasks.filter(t => t.state === "paused").length;
    const dlSuffix = running ? ` · 下载中 ${running}` : attention ? ` · 需处理 ${attention}` : paused ? ` · 已暂停 ${paused}` : "";

    const filterGroup = [
      {
        label: "图源 · " + (state.source ? sources[state.source] : "全部图源"),
        icon: "globe",
        submenu: true,
        run: glassState => openSourceMenu(moreBtn, "end", glassState ? { fromState: glassState, handoff: true } : null),
      },
    ];
    if (state.tab === "rank") {
      filterGroup.push({
        label: "榜单周期 · " + labelOf(periodChoices, state.period),
        icon: "rank",
        submenu: true,
        run: glassState => openPeriodMenu(moreBtn, "end", glassState ? { fromState: glassState, handoff: true } : null),
      });
    }
    if (!isFav) {
      let curRatings = normRatings(state.cfg);
      filterGroup.push({
        label: "内容分级 · " + ratingSummary(curRatings),
        icon: "sliders",
        submenu: true,
        run: glassState => window.AlbumPopover.open({
          anchor: moreBtn,
          label: "内容分级（可多选）",
          fromState: glassState || null,
          handoff: Boolean(glassState),
          items: ratingTiers.map(([val, label]) => ({
            label,
            multi: true,
            checked: curRatings.includes(val),
            run() {
              const has = curRatings.includes(val);
              if (has && curRatings.length <= 1) {
                hint("至少保留一个内容分级");
                return null;
              }
              curRatings = has
                ? curRatings.filter(k => k !== val)
                : ratingOrder.filter(k => k === val || curRatings.includes(k));
              void commitFilterChange({ ratings: curRatings }, hint);
              return !has;
            },
          })),
        }),
      });
      const ai = state.cfg.ai || "";
      filterGroup.push({
        label: "AI 作品 · " + labelOf(aiChoices, ai),
        icon: "sparkles",
        submenu: true,
        run: glassState => window.AlbumPopover.open({
          anchor: moreBtn,
          label: "AI 作品",
          fromState: glassState || null,
          handoff: Boolean(glassState),
          items: aiChoices.map(([value, text]) => ({
            label: value ? text + " AI" : text,
            checked: value === ai,
            run() {
              if (value !== ai) void commitFilterChange({ ai: value }, hint);
            },
          })),
        }),
      });
    }
    if (!isTags) {
      const customCols = window.PhotoWall?.customColumns?.();
      const curDensity = window.PhotoWall?.density?.() || "standard";
      filterGroup.push({
        label: customCols != null ? `网格密度 · ${customCols} 列` : "网格密度",
        icon: "grid",
        submenu: true,
        run: glassState => window.AlbumPopover.open({
          anchor: moreBtn,
          label: "网格密度",
          fromState: glassState || null,
          handoff: Boolean(glassState),
          items: [["large", "大缩略图"], ["standard", "标准缩略图"], ["small", "小缩略图"]].map(([val, label]) => ({
            label,
            checked: customCols == null && curDensity === val,
            run: () => window.PhotoWall?.changeDensity?.(val),
          })),
        }),
      });
    }

    const manageGroup = [
      {
        label: "下载管理" + dlSuffix,
        icon: "download",
        run: () => window.PhotoWall?.openSettings?.("settings-downloads-tab"),
      },
    ];
    if (!isFav && !isTags && state.rows.length) {
      manageGroup.push({
        label: state.selectMode || state.selected.size ? "退出多选" : "多选保存",
        icon: "check",
        run: () => {
          if (state.selectMode || state.selected.size) {
            state.selectMode = false;
            state.selected.clear();
          } else {
            state.selectMode = true;
          }
          render();
        },
      });
    }

    const actionGroup = [
      {
        label: "刷新",
        icon: "refresh",
        key: "Ctrl+R",
        run: () => {
          if (isTags) void loadOnlineTags(true);
          else reset();
        },
      },
      { label: "在线图库设置", icon: "settings", run: () => window.PhotoWall?.openSettings?.("settings-online-tab") },
    ];

    const groups = [filterGroup, manageGroup, actionGroup].filter(g => g.length);
    const items = groups.flatMap((g, idx) => idx ? [{ separator: true }, ...g] : g);
    window.AlbumPopover.open({ anchor: moreBtn, label: "浏览选项", items });
  });

  async function start() {
    if (state.started) return true;
    const s = await api("config");
    if (!s.consent && !await confirmDialog({
      title: "启用在线图库？",
      message: "搜索词和图片请求会发往启用的图源。你的本地文件、路径、标签和浏览记录会留在本机。可在设置中管理图源与账号。",
      confirmLabel: "同意并进入",
      ariaLabel: "确认联网",
    })) return false;
    state.cfg = await api("session/start", { consent: true });
    state.started = true;
    return true;
  }

  function travelOlDockDrop(fromBtn, toBtn) {
    if (!fromBtn || !toBtn || fromBtn === toBtn || reduceMotion()) return;
    olDockDropAnim?.cancel();
    const x1 = fromBtn.offsetLeft, x2 = toBtn.offsetLeft, w = toBtn.offsetWidth;
    const stretch = Math.min(1.24, 1 + Math.abs(x2 - x1) / 280);
    olDockDrop.style.width = w + "px";
    olDockDropAnim = olDockDrop.animate([
      { opacity: .78, transform: `translateX(${x1}px) scaleX(1)` },
      { opacity: .94, transform: `translateX(${(x1 + x2) / 2}px) scaleX(${stretch})`, offset: .48 },
      { opacity: 0, transform: `translateX(${x2}px) scaleX(1)` },
    ], { duration: 310, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "forwards" });
    olDockDropAnim.finished.catch(() => {}).then(() => { olDockDrop.style.opacity = "0"; });
  }

  async function switchMode(online) {
    if (starting || state.active === online) return;
    starting = true;
    try {
      if (online && !await start()) return;
      if (!online) {
        stopAllHoverMotion();
        state.scroll = screen.scrollTop;
        state.epoch++;
        void api("session/cancel").catch(() => {});
      }
      const seq = ++modeAnimSeq;
      clearTimeout(modeAnimTimer);
      modeAnimTimer = 0;

      // Clear any lingering hover lens on both nav strips before cross-transitioning.
      olDockLens.style.opacity = "0";
      const localLens = document.querySelector("#navigation .dock-hover-lens");
      if (localLens) localLens.style.opacity = "0";

      const localNav = $("navigation");
      const animate = !reduceMotion();
      document.body.classList.remove("mode-to-online", "mode-to-local");

      state.active = online;
      $("scroller").inert = online;
      screen.inert = !online;
      if (localNav) {
        localNav.inert = online;
        localNav.setAttribute("aria-hidden", String(online));
      }
      dock.inert = !online;
      dock.setAttribute("aria-hidden", String(!online));

      if (online) {
        screen.hidden = false;
      } else if (!animate) {
        screen.hidden = true;
      }

      document.body.classList.toggle("online-mode", online);
      if (animate) {
        void document.body.offsetWidth;
        document.body.classList.add(online ? "mode-to-online" : "mode-to-local");
        modeAnimTimer = setTimeout(() => {
          if (seq !== modeAnimSeq) return;
          document.body.classList.remove("mode-to-online", "mode-to-local");
          if (!state.active) screen.hidden = true;
        }, 440);
      }

      syncModeSwitch(true);
      window.Glisse?.mountDockLens?.(online ? dock : localNav)?.sync?.(true);
      if (online) {
        if (state.tab === "favorites") {
          void loadFavorites();
        } else if (state.tab === "tags") {
          render();
          if (state.tagsState.loadedKey !== currentTagsKey()) void loadOnlineTags(true);
        } else if (!state.feeds.size) {
          reset();
        } else {
          render();
          screen.scrollTop = state.scroll;
          for (const f of state.feeds.values()) {
            if (f.pending) load(f);
          }
        }
        for (const img of wall.querySelectorAll("img")) {
          if (!img.naturalWidth && img.complete) img.src = img.src;
        }
        updateOlHeader();
        syncOlScrollbar();
        poll();
        if (state.tab !== "favorites" && state.tab !== "tags") void statuses(state.rows);
      } else {
        for (const card of cards.values()) card._liq?.setOpen(false, true);
        clearOlLiqSprings();
        resetTagCoverLoader();
        olTagPill.classList.remove("is-on");
        syncOlScrollbar();
        window.PhotoWall?.syncColumns?.();
        window.PhotoWall?.syncHeader?.();
        if (state.changed) {
          window.dispatchEvent(new Event("imtage-library-refresh"));
          state.changed = false;
        }
      }
    } finally { starting = false; }
  }

  function navigate(tab) {
    if (tab === state.tab) {
      screen.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const fromBtn = dock.querySelector('[data-tab="' + state.tab + '"]');
    const toBtn = dock.querySelector('[data-tab="' + tab + '"]');
    state.tab = tab;
    state.q = input.value = "";
    state.artistId = 0;
    state.tagsReturn = null;
    state.selectMode = false;
    setSearchOpen(false);
    if (!window.Glisse) travelOlDockDrop(fromBtn, toBtn);
    if (!reduceMotion() && toBtn) {
      toBtn.classList.remove("dock-pop");
      void toBtn.offsetWidth;
      toBtn.classList.add("dock-pop");
      toBtn.addEventListener("animationend", () => toBtn.classList.remove("dock-pop"), { once: true });
    }
    reset();
  }

  function reset() {
    stopAllHoverMotion();
    state.epoch++;
    if (state.started) void api("session/cancel").catch(() => {});
    state.selected.clear();
    state.selectMode = false;
    state.feeds.clear();
    state.rows = [];
    state.last = "";
    screen.scrollTop = 0;
    clearOlLiqSprings();
    cards.clear();
    wall.replaceChildren();
    syncContextButtons();
    if (state.tab === "favorites") {
      wall.hidden = false;
      tagsWs.hidden = true;
      olTagPill.classList.remove("is-on");
      render();
      void loadFavorites();
      poll();
      return;
    }
    if (state.tab === "tags") {
      wall.hidden = true;
      tagsWs.hidden = false;
      render();
      if (state.tagsState.loadedKey !== currentTagsKey()) {
        void loadOnlineTags(true);
      } else {
        renderTagsWorkspace();
      }
      poll();
      return;
    }
    wall.hidden = false;
    tagsWs.hidden = true;
    olTagPill.classList.remove("is-on");
    if (state.tab === "discover" && !state.q && !state.artistId) {
      state.discoverSeed = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    }
    const activeRatings = normRatings(state.cfg);
    const adultOnly = isAdultOnlyRatings(activeRatings);
    for (const site of Object.keys(sources)) {
      const pixivAnonUnsupported = site === "pixiv" && !state.cfg.pixiv
        && (adultOnly || state.tab === "latest" || Boolean(state.q) || Boolean(state.artistId));
      const safebooruUnsupported = site === "safebooru" && !activeRatings.includes("general");
      if (state.cfg.disabled?.includes(site) || (state.source && site !== state.source) || (state.artistId && site !== "pixiv") || pixivAnonUnsupported || safebooruUnsupported) continue;
      const f = { site, page: 1, cursor: "", items: [], more: true, pending: null };
      state.feeds.set(site, f);
      load(f);
    }
    render();
  }

  async function loadFavorites() {
    const epoch = state.epoch;
    state.favBusy = true;
    state.favError = "";
    render();
    try {
      const res = await local({ op: "favorites", site: state.source, q: state.q });
      if (epoch !== state.epoch) return;
      const rows = (res.items || []).map(item => ({
        ...item,
        isLocalFav: true,
        localThumb: HostLibrary.thumbnail(item.coverId, item.thumbnailVersion),
        pages: [],
      }));
      state.favRows = rows;
      state.rows = rows;
    } catch (e) {
      if (epoch === state.epoch) state.favError = e.message;
    } finally {
      if (epoch === state.epoch) {
        state.favBusy = false;
        render();
      }
    }
  }

  // Scrolling, an underfilled wall and the viewer can all ask for the same
  // page. Keep one promise per source through the entire empty-page scan.
  const canLoadNext = f => f.more && !f.pending && !f.error;

  function load(f) {
    if (!state.active || !f.more || state.feeds.get(f.site) !== f) return;
    const epoch = state.epoch;
    if (f.pending && f.epoch === epoch) return f.pending;
    f.epoch = epoch;
    f.error = "";
    f.pending = fetchNextWorks(f, epoch).catch(err => {
      if (epoch === state.epoch) f.error = err?.message || "加载失败";
    }).finally(() => {
      if (epoch !== state.epoch) return;
      f.pending = null;
      merge();
      render();
    });
    return f.pending;
  }

  async function fetchNextWorks(f, epoch) {
    const seen = new Set(f.items.map(uid));
    // Site pagination is computed before rating, AI and tag filtering.
    // Skip sparse pages, but bound requests even if a site repeats a cursor.
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await api("feed", {
        site: f.site,
        mode: state.tab,
        period: state.period,
        q: state.q,
        page: f.page,
        cursor: f.cursor || "",
        limit: 30,
        artistId: state.artistId,
        seed: state.tab === "discover" ? state.discoverSeed : "",
      });
      if (epoch !== state.epoch) return;
      if (result.unsupported) {
        f.more = false;
        f.unsupported = true;
        f.unsupportedReason = result.reason || "";
        return;
      }
      const fresh = [];
      for (const work of result.items || []) {
        if (!work?.remote || !coverUrlOf(work)) continue;
        const key = uid(work);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(work);
      }
      if (fresh.length) harvestTagCoversFromWorks(fresh);
      f.items.push(...fresh);
      f.page++;
      f.cursor = result.nextCursor || "";
      f.more = Boolean(result.more);
      void statuses(fresh);
      if (fresh.length || !f.more) return;
    }
    f.more = false;
    f.filtered = true;
  }

  function merge() {
    if (state.tab === "favorites") {
      state.rows = state.favRows;
      return;
    }
    if (state.tab === "tags") {
      state.rows = [];
      return;
    }
    const all = Array.from(state.feeds.values(), f => f.items).filter(a => a.length);
    if (state.tab === "discover" && !state.q && !state.artistId && all.length > 1) {
      // Score-driven multi-source merge with source diversity (max 2 consecutive from same source).
      const heads = all.map(list => ({ list, idx: 0 }));
      const out = [];
      let lastSite = "", runLen = 0;
      while (true) {
        let best = null, bestScore = -Infinity;
        let alt = null, altScore = -Infinity;
        for (const h of heads) {
          if (h.idx >= h.list.length) continue;
          const item = h.list[h.idx];
          const sc = Number.isFinite(item.recScore) ? item.recScore : 0;
          if (sc > bestScore) { bestScore = sc; best = h; }
          if ((item.site !== lastSite || runLen < 2) && sc > altScore) { altScore = sc; alt = h; }
        }
        if (!best) break;
        const chosen = alt && (bestScore - altScore <= 0.45) ? alt : best;
        const picked = chosen.list[chosen.idx++];
        out.push(picked);
        if (picked.site === lastSite) runLen++;
        else { lastSite = picked.site; runLen = 1; }
      }
      state.rows = out;
      return;
    }
    const out = [];
    const length = Math.max(0, ...all.map(a => a.length));
    for (let i = 0; i < length; i++) for (const rows of all) if (rows[i]) out.push(rows[i]);
    if (state.tab === "latest") out.sort((a, b) => b.time - a.time);
    state.rows = out;
  }

  // ── Online Tags Workspace ───────────────────────────────────────────
  const currentTagsKey = () => [state.source, state.tagsState.q.trim(), ratingsKey(state.cfg), state.cfg.ai || "", (state.cfg.disabled || []).join(",")].join("|");
  let olTagsUi = null, olTagsSearchTimer = 0;

  function openTagsQuery(queryStr) {
    const q = String(queryStr || "").trim();
    if (!q) return;
    state.tagsReturn = { scroll: screen.scrollTop };
    state.q = input.value = q;
    state.artistId = 0;
    state.tab = "discover";
    void api("taste/event", { kind: "search", q }).catch(() => {});
    setSearchOpen(true, false);
    reset();
  }

  function draftKeyOf(tag) {
    return normTagKey(tag?.raw || tag?.id || tag?.name);
  }
  function draftStatus(tag) {
    const k = draftKeyOf(tag);
    if (!k) return "";
    if (state.tagsState.draft.include.some(t => draftKeyOf(t) === k)) return "include";
    if (state.tagsState.draft.exclude.some(t => draftKeyOf(t) === k)) return "exclude";
    return "";
  }
  function setDraftTag(tag, mode) {
    const k = draftKeyOf(tag);
    if (!k) return;
    const d = state.tagsState.draft;
    d.include = d.include.filter(t => draftKeyOf(t) !== k);
    d.exclude = d.exclude.filter(t => draftKeyOf(t) !== k);
    const entry = {
      id: tag.id || tag.raw || tag.name,
      raw: tag.raw || tag.id || tag.name,
      name: tag.name || tag.raw || tag.id,
      site: tag.site || "",
    };
    if (mode === "include") d.include.push(entry);
    else if (mode === "exclude") d.exclude.push(entry);
    renderTagsWorkspace();
  }
  function toggleDraftTag(tag, preferExclude = false) {
    const cur = draftStatus(tag);
    if (preferExclude) setDraftTag(tag, cur === "exclude" ? "" : "exclude");
    else setDraftTag(tag, cur === "include" ? "" : "include");
  }
  function syncTagMultiPill() {
    const d = state.tagsState.draft;
    const total = d.include.length + d.exclude.length;
    const show = state.active && state.tab === "tags" && !state.q && total > 0;
    olTagPill.classList.toggle("is-on", show);
    tagsWs.classList.toggle("has-multi-pill", show);
    if (!show) {
      olTagPill.replaceChildren();
      return;
    }
    const chips = el("div", "tag-multi-chips");
    const mkChip = (t, isExclude) => {
      const wrap = el("span", "tag-draft-chip" + (isExclude ? " is-exclude" : " is-include"));
      const flipBtn = el("button", "tag-draft-toggle", (isExclude ? "排除 " : "") + (t.name || t.raw));
      flipBtn.type = "button";
      setTip(flipBtn, isExclude ? "点击切换为包含" : "点击切换为排除", "", { place: "top" });
      flipBtn.onclick = () => setDraftTag(t, isExclude ? "include" : "exclude");
      const remBtn = el("button", "tag-draft-remove");
      remBtn.type = "button";
      remBtn.setAttribute("aria-label", "移除「" + (t.name || t.raw) + "」");
      remBtn.append(albumIconNode("x", 11));
      remBtn.onclick = () => setDraftTag(t, "");
      wrap.append(flipBtn, remBtn);
      return wrap;
    };
    for (const t of d.include) chips.append(mkChip(t, false));
    for (const t of d.exclude) chips.append(mkChip(t, true));

    const parts = [chips];
    if (state.source === "danbooru" && total > 2) {
      parts.push(el("span", "ol-tag-pill-note", "Danbooru 匿名上限 2 标签"));
    }
    const clearBtn = el("button", "tag-multi-clear", "清空");
    clearBtn.type = "button";
    clearBtn.onclick = () => {
      state.tagsState.draft = { include: [], exclude: [] };
      renderTagsWorkspace();
    };
    const goBtn = el("button", "tag-multi-go", "浏览作品");
    goBtn.type = "button";
    goBtn.onclick = () => {
      const tokens = [
        ...d.include.map(t => (t.raw || t.id).replace(/\s+/g, "_")),
        ...d.exclude.map(t => "-" + (t.raw || t.id).replace(/\s+/g, "_")),
      ];
      openTagsQuery(tokens.join(" "));
    };
    parts.push(clearBtn, goBtn);
    olTagPill.replaceChildren(...parts);
  }

  function ensureOnlineTagsUi() {
    if (olTagsUi && olTagsUi.bar.isConnected) return olTagsUi;
    const bar = el("div", "tag-ws-bar");
    const crumb = el("nav", "tag-ws-crumb");
    crumb.setAttribute("aria-label", "在线标签路径");

    const toolsWrap = el("div", "tag-ws-tools");
    const searchLabel = el("label", "tag-ws-search");
    const searchInput = el("input");
    searchInput.id = "ol-tag-ws-search";
    searchInput.type = "search";
    searchInput.placeholder = "搜索或筛选在线标签（中/英文）";
    searchInput.setAttribute("aria-label", "搜索在线标签");
    const clearX = el("button", "tag-ws-search-clear");
    clearX.type = "button";
    clearX.setAttribute("aria-label", "清除标签搜索");
    clearX.append(albumIconNode("x", 12));
    clearX.hidden = true;
    let composing = false;
    const emit = (val, immediate = false) => {
      clearTimeout(olTagsSearchTimer);
      clearX.hidden = !val;
      const run = () => {
        if (state.tagsState.q === val) return;
        state.tagsState.q = val;
        void loadOnlineTags(true);
      };
      if (immediate || !val) run();
      else olTagsSearchTimer = setTimeout(run, 180);
    };
    clearX.onclick = () => { searchInput.value = ""; emit("", true); searchInput.focus(); };
    searchInput.addEventListener("compositionstart", () => { composing = true; });
    searchInput.addEventListener("compositionend", () => { composing = false; emit(searchInput.value.trim(), true); });
    searchInput.addEventListener("input", e => { if (!composing && !e.isComposing) emit(searchInput.value.trim(), false); });
    searchInput.addEventListener("keydown", e => {
      if (e.key === "Escape" && searchInput.value && !composing && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        searchInput.value = "";
        emit("", true);
      }
    });
    const searchIcon = el("span", "album-section-icon");
    searchIcon.append(albumIconNode("search", 14));
    searchLabel.append(searchIcon, searchInput, clearX);

    const sortSeg = el("div", "tag-sort-seg");
    sortSeg.setAttribute("role", "group");
    sortSeg.setAttribute("aria-label", "标签排序");
    const sortCountBtn = el("button", "tag-sort-btn", "按热度");
    sortCountBtn.type = "button";
    const sortNameBtn = el("button", "tag-sort-btn", "按名称");
    sortNameBtn.type = "button";
    sortCountBtn.onclick = () => { if (state.tagsState.sort !== "count") { state.tagsState.sort = "count"; renderTagsWorkspace(); } };
    sortNameBtn.onclick = () => { if (state.tagsState.sort !== "name") { state.tagsState.sort = "name"; renderTagsWorkspace(); } };
    sortSeg.append(sortCountBtn, sortNameBtn);

    toolsWrap.append(searchLabel, sortSeg);
    bar.append(crumb, toolsWrap);

    const savedSlot = el("div", "tag-sec");
    savedSlot.hidden = true;
    const gridSlot = el("div", "tag-sec");
    const moreSlot = el("div", "ol-tags-more");

    tagsWs.replaceChildren(bar, savedSlot, gridSlot, moreSlot);
    olTagsUi = { bar, crumb, searchInput, clearX, sortCountBtn, sortNameBtn, savedSlot, gridSlot, moreSlot };
    return olTagsUi;
  }

  const primaryTagSite = tag => tag?.site || (Array.isArray(tag?.sites) ? tag.sites[0] : "") || "";
  const tagCoverCacheKey = tag => [
    ratingsKey(state.cfg),
    state.cfg.ai || "",
    primaryTagSite(tag),
    normTagKey(tag?.raw || tag?.id || tag?.name).replace(/\s+/g, "_"),
  ].join("|");

  const olTagCoverCache = new Map(); // cacheKey -> { thumb, fallback } | null
  const OL_TAG_COVER_MAX = 600;
  function setOlTagCoverCache(key, val) {
    if (olTagCoverCache.size >= OL_TAG_COVER_MAX) olTagCoverCache.delete(olTagCoverCache.keys().next().value);
    olTagCoverCache.set(key, val);
  }
  const olFeedTagThumbs = new Map(); // normalized tag token -> { thumb, fallback }
  const olLexiconAliasCache = new Map(); // raw/zh query -> ascii booru tag | ""
  function harvestTagCoversFromWorks(works) {
    if (!Array.isArray(works)) return;
    for (const w of works) {
      if (!w?.thumb || w.animated || !Array.isArray(w.tags)) continue;
      const val = { thumb: w.thumb, fallback: w.thumbFallback || "" };
      for (const t of w.tags) {
        for (const token of [t?.id, t?.raw, t?.name]) {
          if (!token) continue;
          const k = normTagKey(token).replace(/\s+/g, "_");
          if (k && !olFeedTagThumbs.has(k)) {
            if (olFeedTagThumbs.size >= 800) olFeedTagThumbs.delete(olFeedTagThumbs.keys().next().value);
            olFeedTagThumbs.set(k, val);
          }
        }
      }
    }
  }
  function lookupFeedHarvestedCover(tag) {
    for (const token of [tag?.id, tag?.raw, tag?.name]) {
      if (!token) continue;
      const hit = olFeedTagThumbs.get(normTagKey(token).replace(/\s+/g, "_"));
      if (hit?.thumb) return hit;
    }
    return null;
  }
  const isAsciiBooruTag = s => typeof s === "string" && s.length > 0 && /^[\x21-\x7e]+$/.test(s.trim());
  async function resolveAsciiBooruAlias(tag) {
    for (const direct of [tag?.id, tag?.raw, tag?.name]) {
      if (typeof direct === "string" && /^[\x20-\x7e]+$/.test(direct.trim()) && /[a-z0-9]/i.test(direct)) {
        return direct.trim().toLowerCase().replace(/\s+/g, "_");
      }
    }
    for (const term of [tag?.name, tag?.raw]) {
      const q = typeof term === "string" ? term.trim() : "";
      if (!q) continue;
      if (olLexiconAliasCache.has(q)) {
        const cached = olLexiconAliasCache.get(q);
        if (cached) return cached;
        continue;
      }
      try {
        const res = await api("suggest", { q });
        const list = Array.isArray(res) ? res : (res?.items || []);
        const exact = list.find(it => (it?.name === q || it?.raw === q) && typeof it?.id === "string" && /^[\x20-\x7e]+$/.test(it.id));
        const alias = exact ? exact.id.trim().toLowerCase().replace(/\s+/g, "_") : "";
        if (olLexiconAliasCache.size >= 400) olLexiconAliasCache.delete(olLexiconAliasCache.keys().next().value);
        olLexiconAliasCache.set(q, alias);
        if (alias) return alias;
      } catch {
        break;
      }
    }
    return "";
  }
  function pickFallbackBooruSite(excludeSite = "") {
    const disabled = new Set(state.cfg.disabled || []);
    const ratings = normRatings(state.cfg);
    const hasGeneral = ratings.includes("general");
    const order = hasGeneral ? ["danbooru", "safebooru", "yandere"] : ["danbooru", "yandere"];
    return order.find(s => s !== excludeSite && !disabled.has(s)) || "";
  }
  const olTagCoverCards = new Map(); // cacheKey -> Set<HTMLElement>
  const olTagCoverQueued = new Map(); // cacheKey -> { tag, cacheKey }
  const olTagCoverInflight = new Set();
  let olTagCoverFlushTimer = 0, olTagCoverActiveBatches = 0, olTagCoverGen = 0;

  function resetTagCoverLoader() {
    olTagCoverGen++;
    clearTimeout(olTagCoverFlushTimer);
    olTagCoverFlushTimer = 0;
    olTagCoverQueued.clear();
    olTagCoverInflight.clear();
    olTagCoverCards.clear();
    olTagCoverObs?.disconnect?.();
  }
  function clearTagCoverMemory() {
    olTagCoverCache.clear();
    resetTagCoverLoader();
  }

  function attachTagCardCover(card, thumb, fallback) {
    if (!card?.isConnected || !thumb) return;
    const mediaBox = card.querySelector(".tag-card-media");
    if (!mediaBox) return;
    card.classList.remove("is-cover-loading");
    let img = mediaBox.querySelector("img.tag-card-img");
    const primaryUrl = media(thumb);
    if (!primaryUrl) return;
    if (img && img.dataset.thumbKey === thumb) return;
    if (!img) {
      img = el("img", "tag-card-img");
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.draggable = false;
      mediaBox.append(img);
    }
    img.hidden = false;
    img.classList.remove("is-loaded");
    img.dataset.thumbKey = thumb;
    delete img.dataset.fellBack;
    const fallbackUrl = fallback ? media(fallback) : "";
    const markReady = () => {
      img.classList.add("is-loaded");
      card.classList.add("has-cover", "is-art-ready");
    };
    img.onload = markReady;
    img.onerror = () => {
      if (fallbackUrl && !img.dataset.fellBack && fallbackUrl !== primaryUrl) {
        img.dataset.fellBack = "1";
        img.src = fallbackUrl;
        return;
      }
      img.hidden = true;
      card.classList.remove("has-cover", "is-art-ready");
    };
    img.src = primaryUrl;
    if (img.complete && img.naturalWidth > 0) markReady();
  }

  function scheduleCoverRetry(entry, delayMs) {
    const gen = olTagCoverGen;
    setTimeout(() => {
      if (gen !== olTagCoverGen || !state.active || state.tab !== "tags") return;
      const { cacheKey } = entry;
      if (olTagCoverCache.has(cacheKey) || olTagCoverInflight.has(cacheKey) || olTagCoverQueued.has(cacheKey)) return;
      const holders = olTagCoverCards.get(cacheKey);
      if (!holders || ![...holders].some(c => c.isConnected)) return;
      olTagCoverQueued.set(cacheKey, entry);
      if (!olTagCoverFlushTimer) olTagCoverFlushTimer = setTimeout(flushTagCoverQueue, 40);
    }, delayMs);
  }

  function settleTagCoverMiss(cacheKey, permanent = false) {
    if (permanent) setOlTagCoverCache(cacheKey, null);
    const holders = olTagCoverCards.get(cacheKey);
    if (holders) {
      for (const c of holders) c.classList.remove("is-cover-loading");
    }
  }

  function applyResolvedTagCover(tag, cacheKey, val) {
    setOlTagCoverCache(cacheKey, val);
    tag.thumb = val.thumb;
    tag.thumbFallback = val.fallback;
    const holders = olTagCoverCards.get(cacheKey);
    if (holders) {
      for (const c of holders) attachTagCardCover(c, val.thumb, val.fallback);
    }
  }

  function flushTagCoverQueue() {
    olTagCoverFlushTimer = 0;
    if (!state.active || state.tab !== "tags" || !state.started) return;
    while (olTagCoverActiveBatches < 2 && olTagCoverQueued.size > 0) {
      const batch = [];
      for (const [k, entry] of olTagCoverQueued) {
        olTagCoverQueued.delete(k);
        if (olTagCoverCache.has(k) || olTagCoverInflight.has(k)) continue;
        // Skip cards that already scrolled off or detached.
        const holders = olTagCoverCards.get(k);
        if (!holders || ![...holders].some(c => c.isConnected)) continue;
        const harvested = !entry.overrideSite ? lookupFeedHarvestedCover(entry.tag) : null;
        if (harvested?.thumb) {
          applyResolvedTagCover(entry.tag, k, harvested);
          continue;
        }
        olTagCoverInflight.add(k);
        batch.push(entry);
        // Keep batch <= 6 so even a prebuilt backend with pending cap 8 never silently drops tail items!
        if (batch.length >= 6) break;
      }
      if (!batch.length) break;
      const gen = olTagCoverGen;
      olTagCoverActiveBatches++;
      const payload = {
        items: batch.map(entry => {
          const { tag, cacheKey, overrideSite, overrideTerm } = entry;
          const site = overrideSite || primaryTagSite(tag);
          const raw = overrideTerm || tag.raw || tag.id || tag.name;
          const id = overrideTerm || (isAsciiBooruTag(tag.id) ? tag.id : (tag.id || tag.raw || tag.name));
          return {
            key: cacheKey,
            site,
            sites: Array.isArray(tag.sites) ? tag.sites : [],
            raw,
            id,
            name: tag.name || "",
          };
        }),
      };
      api("tags/covers", payload).then(async res => {
        if (gen !== olTagCoverGen) return;
        const map = res?.covers || {};
        const misses = Array.isArray(res?.misses) ? new Set(res.misses) : null;
        for (const entry of batch) {
          const { tag, cacheKey } = entry;
          const hit = map[cacheKey];
          if (hit?.thumb) {
            applyResolvedTagCover(tag, cacheKey, { thumb: hit.thumb, fallback: hit.fallback || "" });
            continue;
          }
          // Try cross-site Booru alias fallback when primary site (e.g. Pixiv) had no cover!
          const curSite = entry.overrideSite || primaryTagSite(tag);
          if (!entry.triedBooru) {
            const fbSite = pickFallbackBooruSite(curSite);
            const alias = fbSite ? await resolveAsciiBooruAlias(tag) : "";
            if (gen !== olTagCoverGen) return;
            if (fbSite && alias) {
              scheduleCoverRetry({
                ...entry,
                triedBooru: true,
                overrideSite: fbSite,
                overrideTerm: alias,
                retries: 0,
              }, 80);
              continue;
            }
          }
          // If backend reported a transient failure (key not in explicit misses) and retries remain, backoff & retry!
          const isExplicitMiss = misses ? misses.has(cacheKey) : false;
          const retries = entry.retries || 0;
          if (!isExplicitMiss && retries < 1) {
            scheduleCoverRetry({ ...entry, retries: retries + 1 }, 950);
          } else {
            settleTagCoverMiss(cacheKey, isExplicitMiss);
          }
        }
      }).catch(() => {
        if (gen !== olTagCoverGen) return;
        for (const entry of batch) {
          const retries = entry.retries || 0;
          if (retries < 2) {
            scheduleCoverRetry({ ...entry, retries: retries + 1 }, 900 * (retries + 1));
          } else {
            settleTagCoverMiss(entry.cacheKey, false);
          }
        }
      }).finally(() => {
        for (const { cacheKey } of batch) olTagCoverInflight.delete(cacheKey);
        olTagCoverActiveBatches = Math.max(0, olTagCoverActiveBatches - 1);
        if (gen === olTagCoverGen && olTagCoverQueued.size > 0 && !olTagCoverFlushTimer) {
          olTagCoverFlushTimer = setTimeout(flushTagCoverQueue, 50);
        }
      });
    }
  }

  const olTagCoverObs = new IntersectionObserver(entries => {
    let added = false;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const card = entry.target;
      olTagCoverObs.unobserve(card);
      const tag = card._olTag;
      const cacheKey = card._olCoverKey;
      if (!tag || !cacheKey) continue;
      if (tag.thumb) {
        attachTagCardCover(card, tag.thumb, tag.thumbFallback);
        continue;
      }
      if (olTagCoverCache.has(cacheKey)) {
        const hit = olTagCoverCache.get(cacheKey);
        if (hit?.thumb) attachTagCardCover(card, hit.thumb, hit.fallback);
        else card.classList.remove("is-cover-loading");
        continue;
      }
      if (!olTagCoverInflight.has(cacheKey) && !olTagCoverQueued.has(cacheKey)) {
        olTagCoverQueued.set(cacheKey, { tag, cacheKey });
        added = true;
      }
    }
    if (added && !olTagCoverFlushTimer) {
      olTagCoverFlushTimer = setTimeout(flushTagCoverQueue, 65);
    }
  }, { root: screen, rootMargin: "280px 0px" });

  function buildOnlineTagCard(tag, idx, { isRail = false } = {}) {
    const siteKey = primaryTagSite(tag);
    const coverKey = tagCoverCacheKey(tag);
    const cachedCover = olTagCoverCache.get(coverKey);
    const effectiveThumb = tag.thumb || cachedCover?.thumb || "";
    const effectiveFallback = tag.thumbFallback || cachedCover?.fallback || "";
    const status = draftStatus(tag);
    const bookmarked = isTagBookmarked(tag);
    const globallyExc = isTagExcluded(tag);
    const card = el(
      "article",
      "tag-card"
        + (isRail ? " is-rail" : "")
        + (!effectiveThumb && cachedCover !== null ? " is-cover-loading" : "")
        + (status === "include" ? " is-sel" : status === "exclude" ? " is-exc" : "")
        + (globallyExc ? " is-global-exc" : "")
    );
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    if (siteKey) card.dataset.site = siteKey;
    if (idx < 16) card.style.setProperty("--stagger", String(idx));
    card._olTag = tag;
    card._olCoverKey = coverKey;

    const mediaBox = el("div", "tag-card-media");
    const ph = el("span", "tag-card-ph");
    const ic = el("span", "album-section-icon");
    ic.append(albumIconNode("tags", 22));
    ph.append(ic);
    mediaBox.append(ph);
    card.append(mediaBox, el("div", "tag-card-glass-tint"));

    if (effectiveThumb) {
      attachTagCardCover(card, effectiveThumb, effectiveFallback);
    } else if (cachedCover !== null) {
      let set = olTagCoverCards.get(coverKey);
      if (!set) { set = new Set(); olTagCoverCards.set(coverKey, set); }
      set.add(card);
      olTagCoverObs.observe(card);
    }

    if (globallyExc) {
      card.append(el("span", "ol-tag-global-exc-badge", "已排除"));
    }
    if (bookmarked) {
      const star = el("span", "tag-card-star");
      star.append(albumIconNode("star", 13));
      card.append(star);
    }

    const checkBtn = el("button", "tag-card-check");
    checkBtn.type = "button";
    checkBtn.setAttribute("aria-label", status ? "移出多标签筛选" : "加入多标签筛选");
    checkBtn.append(albumIconNode(status === "exclude" ? "minus" : "check", 12));
    setTip(checkBtn, status === "include" ? "移出多标签筛选" : status === "exclude" ? "取消本次排除" : "加入多标签筛选", "", { place: "top" });
    checkBtn.onclick = e => {
      e.stopPropagation();
      toggleDraftTag(tag, false);
    };
    card.append(checkBtn);

    const foot = el("div", "tag-card-foot");
    const r1 = el("div", "tag-card-r1");
    const displayName = tag.name || tag.raw || tag.id;
    r1.append(el("span", "tag-card-name", displayName));
    if (Number(tag.count) > 0) {
      r1.append(el("span", "tag-card-num", fmtTagNum(tag.count)));
    }
    foot.append(r1);
    const subLabel = (tag.category && tag.category !== "其他" && tag.category !== "元数据")
      ? tag.category
      : (siteKey && sources[siteKey] ? sources[siteKey] : "");
    const rawLabel = tag.raw && normTagKey(tag.raw) !== normTagKey(displayName)
      ? tag.raw
      : (tag.id && normTagKey(tag.id) !== normTagKey(displayName) ? tag.id : "");
    if (!isRail && (subLabel || rawLabel)) {
      const r2 = el("div", "tag-card-r2");
      if (subLabel) r2.append(el("span", "tag-card-sub", subLabel));
      if (rawLabel) r2.append(el("span", "tag-card-en", rawLabel));
      foot.append(r2);
    }
    card.append(foot);

    const activate = e => {
      const hasDraft = state.tagsState.draft.include.length + state.tagsState.draft.exclude.length > 0;
      if (hasDraft || e?.ctrlKey || e?.metaKey || e?.shiftKey) {
        toggleDraftTag(tag, Boolean(e?.shiftKey));
        return;
      }
      const term = (tag.raw || tag.id || tag.name || "").trim();
      if (term) openTagsQuery(term);
    };
    card.addEventListener("click", activate);
    card.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate(e);
      }
    });
    card.addEventListener("contextmenu", e => {
      e.preventDefault();
      e.stopPropagation();
      const term = (tag.raw || tag.id || tag.name || "").trim();
      const curStatus = draftStatus(tag);
      const curBookmarked = isTagBookmarked(tag);
      const curExc = isTagExcluded(tag);
      window.AlbumPopover.open({
        anchor: card,
        point: { x: e.clientX, y: e.clientY },
        label: displayName,
        items: [
          { label: "浏览此标签作品", icon: "search", run: () => openTagsQuery(term) },
          {
            label: curStatus === "include" ? "移出多标签筛选" : "加入多标签筛选",
            icon: curStatus === "include" ? "check" : "plus",
            run: () => setDraftTag(tag, curStatus === "include" ? "" : "include"),
          },
          {
            label: curStatus === "exclude" ? "取消本次排除" : "本次筛选排除",
            icon: "minus",
            run: () => setDraftTag(tag, curStatus === "exclude" ? "" : "exclude"),
          },
          { separator: true },
          {
            label: curBookmarked ? "取消收藏标签" : "收藏此标签",
            icon: "star",
            run: async () => {
              try {
                await toggleBookmarkTag(tag);
                hint(curBookmarked ? "已取消收藏标签" : "已收藏标签：" + displayName);
              } catch (err) { hint(err.message); }
            },
          },
          {
            label: curExc ? "取消全局排除" : "全局排除此标签",
            icon: curExc ? "check" : "x",
            run: async () => {
              try {
                await toggleGlobalExclude(tag, !curExc);
                hint((curExc ? "已取消排除标签：" : "已全局排除标签：") + displayName);
              } catch (err) { hint(err.message); }
            },
          },
          { separator: true },
          {
            label: "复制标签名",
            icon: "edit",
            run: () => {
              if (term && navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(term).then(() => hint("已复制标签：" + term)).catch(() => {});
              }
            },
          },
        ],
      });
    });
    return card;
  }

  async function loadOnlineTags(resetPage = true) {
    if (!state.started) return;
    const ts = state.tagsState;
    if (!resetPage && (ts.busy || !ts.more)) return;
    const reqSeq = ++ts.reqSeq;
    const key = currentTagsKey();
    if (resetPage) {
      ts.page = 1;
      ts.items = [];
      ts.more = false;
      ts.error = "";
    }
    ts.busy = true;
    ts.loadedKey = key;
    renderTagsWorkspace();
    try {
      const res = await api("tags", {
        site: state.source,
        q: ts.q,
        page: ts.page,
        limit: 80,
      });
      if (reqSeq !== ts.reqSeq) return;
      const incoming = Array.isArray(res.items) ? res.items : [];
      const previousCount = ts.items.length;
      const seen = new Set(ts.items.map(t => primaryTagSite(t) + ":" + normTagKey(t.raw || t.id)));
      for (const item of incoming) {
        const k = primaryTagSite(item) + ":" + normTagKey(item.raw || item.id);
        if (item.thumb) {
          setOlTagCoverCache(tagCoverCacheKey(item), { thumb: item.thumb, fallback: item.thumbFallback || "" });
        }
        if (!seen.has(k)) {
          seen.add(k);
          ts.items.push(item);
        }
      }
      ts.page += 1;
      ts.more = Boolean(res.more) && ts.items.length > previousCount;
      ts.error = "";
    } catch (e) {
      if (reqSeq === ts.reqSeq) ts.error = e.message || "加载在线标签失败";
    } finally {
      if (reqSeq === ts.reqSeq) {
        ts.busy = false;
        renderTagsWorkspace();
        if (state.tab === "tags") {
          $("ol-count").textContent = ts.q ? ("匹配 " + ts.items.length + " 个标签") : (ts.items.length + " 个热门标签");
          updateOlHeader();
          syncOlScrollbar();
        }
      }
    }
  }

  function renderTagsWorkspace() {
    if (state.tab !== "tags") {
      resetTagCoverLoader();
      syncTagMultiPill();
      return;
    }
    resetTagCoverLoader();
    const ui = ensureOnlineTagsUi();
    const ts = state.tagsState;
    const hasDraft = ts.draft.include.length + ts.draft.exclude.length > 0;
    if (document.activeElement !== ui.searchInput && ui.searchInput.value !== ts.q) {
      ui.searchInput.value = ts.q;
    }
    ui.clearX.hidden = !ui.searchInput.value;
    ui.sortCountBtn.setAttribute("aria-pressed", String(ts.sort === "count"));
    ui.sortNameBtn.setAttribute("aria-pressed", String(ts.sort === "name"));

    // Breadcrumb & excluded-count shortcut
    const crumbNodes = [];
    if (ts.q) {
      const rootBtn = el("button", "tag-ws-crumb-btn", "全部标签");
      rootBtn.type = "button";
      rootBtn.onclick = () => {
        ui.searchInput.value = "";
        ts.q = "";
        void loadOnlineTags(true);
      };
      crumbNodes.push(
        rootBtn,
        el("span", "tag-ws-crumb-sep", "›"),
        el("span", "tag-ws-crumb-cur", "搜索 “" + ts.q + "”")
      );
    } else {
      crumbNodes.push(el("span", "tag-ws-crumb-cur", state.source ? sources[state.source] + " 热门标签" : "全部图源热门标签"));
    }
    crumbNodes.push(el("span", "tag-ws-total", ts.items.length + " 个"));
    const exclCount = (state.cfg.excludedTags || []).length;
    if (exclCount > 0) {
      const exclBtn = el("button", "ol-tag-excl-pill", "已全局排除 " + exclCount);
      exclBtn.type = "button";
      setTip(exclBtn, "打开设置管理全局排除标签", "", { place: "top" });
      exclBtn.onclick = () => window.PhotoWall?.openSettings?.("settings-online-tab");
      crumbNodes.push(exclBtn);
    }
    ui.crumb.replaceChildren(...crumbNodes);

    // Bookmarked online tags rail (when not searching)
    const bookmarked = (state.cfg.bookmarkedTags || []).filter(t => !state.source || !t.site || t.site === state.source);
    if (!ts.q && bookmarked.length) {
      ui.savedSlot.hidden = false;
      const head = el("div", "tag-sec-head");
      const title = el("h2", "tag-sec-title", "已收藏标签");
      title.append(el("span", "tag-sec-num", String(bookmarked.length)));
      head.append(title);
      const railWrap = el("div", "tag-rail-wrap");
      const rail = el("div", "tag-rail" + (hasDraft ? " is-multi" : ""));
      bookmarked.forEach((tag, i) => rail.append(buildOnlineTagCard(tag, i, { isRail: true })));
      rail.addEventListener("wheel", e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || !e.deltaY || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
        const max = rail.scrollWidth - rail.clientWidth;
        if (max <= 2) return;
        e.preventDefault();
        rail.scrollLeft += e.deltaY * 0.9;
      }, { passive: false });
      railWrap.append(rail);
      ui.savedSlot.replaceChildren(head, railWrap);
    } else {
      ui.savedSlot.hidden = true;
      ui.savedSlot.replaceChildren();
    }

    // Main tag grid
    const sorted = ts.items.slice();
    if (ts.sort === "name") {
      sorted.sort((a, b) => (a.name || a.raw || "").localeCompare(b.name || b.raw || "", "zh-Hans"));
    } else if (!ts.q) {
      sorted.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
    }

    const head = el("div", "tag-sec-head");
    const secTitle = el("h2", "tag-sec-title", ts.q ? "匹配标签" : "热门标签");
    secTitle.append(el("span", "tag-sec-num", String(sorted.length)));
    head.append(secTitle);

    if (ts.error && !sorted.length) {
      const empty = el("div", "ol-empty-box");
      empty.append(
        el("strong", "", "获取在线标签失败"),
        el("p", "", ts.error),
        button("重试", () => loadOnlineTags(true))
      );
      ui.gridSlot.replaceChildren(head, empty);
    } else if (ts.busy && !sorted.length) {
      const empty = el("div", "ol-empty-box");
      empty.append(el("strong", "", "正在加载在线标签…"), el("p", "", "正在从已启用的图源汇总热门与匹配标签"));
      ui.gridSlot.replaceChildren(head, empty);
    } else if (!sorted.length) {
      const empty = el("div", "ol-empty-box");
      empty.append(
        el("strong", "", ts.q ? "没有找到匹配的在线标签" : "暂无可展示的在线标签"),
        el("p", "", ts.q ? "可直接按右上角搜索框按关键词检索，或尝试英文/日文标签名。" : "请检查图源启用状态或网络连接后重试。")
      );
      ui.gridSlot.replaceChildren(head, empty);
    } else {
      const grid = el("div", "tag-card-grid ol-tag-grid" + (hasDraft ? " is-multi" : ""));
      sorted.forEach((tag, i) => grid.append(buildOnlineTagCard(tag, i)));
      ui.gridSlot.replaceChildren(head, grid);
    }

    ui.moreSlot.replaceChildren();
    if (ts.busy && sorted.length) {
      ui.moreSlot.append(el("span", "ol-muted", "正在加载更多标签…"));
    } else if (ts.error && sorted.length) {
      ui.moreSlot.append(button("标签加载失败 · 重试", () => loadOnlineTags(false)));
    } else if (ts.more && !ts.busy) {
      schedulePagination();
    }
    syncTagMultiPill();
  }

  async function statuses(rows) {
    const epoch = state.epoch;
    const onlineRows = rows.filter(r => !r.isLocalFav);
    if (!onlineRows.length) return;
    try {
      for (let i = 0; i < onlineRows.length; i += 250) {
        const slice = onlineRows.slice(i, i + 250);
        const v = await local({ op: "status", keys: slice.map(({ site, remote }) => ({ site, remote })) });
        if (epoch !== state.epoch) return;
        slice.forEach((w, idx) => { w.saved = v[idx]; updateCard(w); });
      }
    } catch (e) { if (epoch === state.epoch) hint(e.message); }
  }

  function syncDownloadIndicators() {
    const running = state.tasks.filter(live).length;
    const attention = state.tasks.filter(t => ["duplicate", "failed", "trash"].includes(t.state)).length;
    const paused = state.tasks.filter(t => t.state === "paused").length;
    if (running > 0) {
      moreDot.hidden = false;
      moreDot.className = "ol-more-dot";
      setTip(moreBtn, "浏览选项 · 正在下载 " + running + " 项", "", { place: "bottom" });
    } else if (attention > 0) {
      moreDot.hidden = false;
      moreDot.className = "ol-more-dot is-danger";
      setTip(moreBtn, "浏览选项 · " + attention + " 项下载需处理", "", { place: "bottom" });
    } else if (paused > 0) {
      moreDot.hidden = false;
      moreDot.className = "ol-more-dot is-warn";
      setTip(moreBtn, "浏览选项 · " + paused + " 项下载已暂停", "", { place: "bottom" });
    } else {
      moreDot.hidden = true;
      setTip(moreBtn, "浏览选项", "", { place: "bottom" });
    }
    syncSettingsDot(activeSettingsDialog || $("settings-modal"));
  }

  function syncSettingsDot(dialog) {
    if (!dialog) return;
    const dot = dialog.querySelector("#settings-downloads-tab .settings-tab-dot");
    if (!dot) return;
    const active = state.tasks.some(t => live(t) || ["duplicate", "failed", "trash"].includes(t.state));
    dot.hidden = !active;
  }

  function render() {
    const isFav = state.tab === "favorites";
    const isTags = state.tab === "tags";
    const selecting = (state.selectMode || state.selected.size > 0) && !isFav && !isTags;
    const isRank = state.tab === "rank";
    screen.dataset.selecting = String(selecting);

    backBtn.hidden = !(state.q || state.artistId);
    $("ol-title").textContent = selecting
      ? (state.selected.size ? "已选择 " + state.selected.size + " 件" : "选择作品")
      : state.artistId ? "画师作品"
      : (state.q && !isFav && !isTags) ? state.q
      : tabs[state.tab][0];

    $("ol-count").textContent = isTags
      ? (state.tagsState.q ? ("匹配 " + state.tagsState.items.length + " 个标签") : (state.tagsState.items.length + " 个热门标签"))
      : (state.rows.length + " 件作品");
    $("ol-count").hidden = selecting;
    $("ol-count-dot").hidden = selecting;
    inlineFiltersEl.hidden = selecting;
    $("ol-sel-hint").hidden = !selecting;
    periodBtn.hidden = !isRank;
    $("ol-filter-dot").hidden = !isRank;
    syncContextButtons();

    commandsEl.hidden = selecting;
    tools.hidden = !selecting;
    tools.replaceChildren();
    if (selecting) {
      if (state.selected.size) {
        tools.append(
          button("保存", () => batchSave(false), "download", "liquid-glass"),
          button("收藏", () => batchSave(true), "heart", "liquid-glass")
        );
      }
      tools.append(button("完成", () => { state.selectMode = false; state.selected.clear(); render(); }, null, "liquid-glass"));
    }

    for (const b of dock.querySelectorAll("button[data-tab]")) {
      const current = b.dataset.tab === state.tab;
      if (current) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }

    const errBox = $("ol-errors");
    moreFooter.replaceChildren();
    if (isTags) {
      errBox.replaceChildren();
      wall.hidden = true;
      tagsWs.hidden = false;
      renderTagsWorkspace();
      updateOlHeader();
      syncOlScrollbar();
      return;
    }
    wall.hidden = false;
    tagsWs.hidden = true;
    olTagPill.classList.remove("is-on");
    if (isFav) {
      errBox.replaceChildren(...(state.favError ? [button("读取收藏失败 · " + state.favError + " · 重试", () => loadFavorites())] : []));
      if (state.favBusy && !state.rows.length) {
        moreFooter.textContent = "正在读取收藏…";
      } else if (!state.rows.length) {
        const empty = el("div", "ol-empty-box");
        empty.append(
          el("strong", "", state.q || state.source ? "没有匹配的收藏作品" : "还没有收藏的在线作品"),
          el("p", "", state.q || state.source ? "试试清除搜索词或切换图源筛选。" : "浏览推荐、最新或排行时点按爱心，作品会自动保存并出现在这里。")
        );
        moreFooter.append(empty);
      }
      layout();
      updateOlHeader();
      return;
    }

    const feeds = [...state.feeds.values()];
    const failed = feeds.filter(f => f.error);
    const retries = failed.map(f => button(sources[f.site] + " · " + f.error + " · 重试", () => {
      load(f);
      render();
    }));
    errBox.replaceChildren(...(state.rows.length ? [] : retries));
    const loading = feeds.some(f => f.pending);
    const hasMore = feeds.some(canLoadNext);
    if (loading || hasMore) {
      if (loading) moreFooter.textContent = "正在加载…";
      if (hasMore) schedulePagination();
    } else if (failed.length) {
      if (!state.rows.length) moreFooter.textContent = "暂时无法加载作品";
    } else if (state.rows.length) {
      moreFooter.textContent = feeds.some(f => f.filtered) ? "连续几页没有新作品，试试调整筛选" : "已到底";
    } else {
      const allDisabled = Object.keys(sources).every(s => state.cfg.disabled?.includes(s));
      const activeRatings = normRatings(state.cfg);
      const adultOnly = isAdultOnlyRatings(activeRatings);
      const unsupportedFeed = feeds.find(f => f.unsupportedReason);
      const adultBlocked = (adultOnly || !activeRatings.includes("general")) && (
        (state.source === "safebooru" && !activeRatings.includes("general"))
        || (state.source === "pixiv" && adultOnly && !state.cfg.pixiv)
        || feeds.length === 0
      );
      const empty = el("div", "ol-empty-box");
      empty.append(
        el("strong", "", allDisabled ? "尚未启用任何图源"
          : adultBlocked ? "当前图源不支持「仅成人内容」"
          : unsupportedFeed ? "当前筛选无可用结果"
          : "没有可显示的作品"),
        el("p", "", allDisabled ? "在设置的「在线图库」中打开想要浏览的图源。"
          : adultBlocked ? (state.source === "safebooru"
            ? "Safebooru 仅提供全年龄内容，请切换至其他图源或调整内容分级。"
            : state.source === "pixiv"
              ? "Pixiv 成人内容需先在设置中完成网页登录。"
              : "请启用支持成人分级的图源（Danbooru、Yande.re 或登录后的 Pixiv），或切换内容分级。")
          : unsupportedFeed ? unsupportedFeed.unsupportedReason
          : feeds.some(f => f.filtered) ? "连续几页没有新作品，试试调整筛选。"
          : "可以切换筛选条件，或稍后刷新重试。")
      );
      moreFooter.append(empty);
    }
    if (state.rows.length && retries.length) moreFooter.append(...retries);
    layout();
    updateOlHeader();
  }

  let layoutDimRaf = 0;
  function scheduleDimLayout() {
    if (layoutDimRaf) return;
    layoutDimRaf = requestAnimationFrame(() => {
      layoutDimRaf = 0;
      layout();
    });
  }

  let olLayoutRows = null, olLayoutKey = "", olPlaced = [], olHeights = [];
  function layout() {
    if (!state.active || wall.hidden) return;
    const width = wall.clientWidth;
    if (!width) return;
    // Generous, breathable gallery gutters so hover interactions & stacked decks breathe cleanly.
    const count = PhotoWall.columns();
    const gap = width > 750 ? 12 : 8;
    const inset = width > 750 ? 20 : 10;
    const w = Math.max(20, (width - inset * 2 - (count - 1) * gap) / count);
    const roundW = Math.round(w);
    const nextKey = [count, width, gap, inset].join(":");
    const rows = state.rows;

    let anchorNewY = null;
    const anchor = pendingColumnAnchor;
    pendingColumnAnchor = null;

    if (olLayoutRows !== rows || olLayoutKey !== nextKey || anchor) {
      olLayoutRows = rows;
      olLayoutKey = nextKey;
      olHeights = Array(count).fill(0);
      olPlaced = new Array(rows.length);
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const stackMetrics = !row.animated && Number(row.total) > 1 ? window.AlbumStack?.metrics(row.total, w) : null;
        const stackExtra = stackMetrics ? stackMetrics.extra : 0;
        const box = PhotoWall.placeTile({ w: row.width, h: row.height }, w, inset, gap, olHeights, stackExtra);
        box.stackMetrics = stackMetrics;
        box.row = row;
        olPlaced[i] = box;
        if (anchor && uid(row) === anchor.key) anchorNewY = box.y;
      }
      wall.style.height = Math.max(0, ...olHeights) + "px";
    }

    if (anchor && anchorNewY !== null) {
      screen.scrollTop = Math.max(0, wall.offsetTop + anchorNewY - anchor.offset);
    }
    const wallTop = wall.offsetTop;
    const min = screen.scrollTop - wallTop - 600, max = min + screen.clientHeight + 1250;
    const keep = new Set();
    for (let i = 0; i < olPlaced.length; i++) {
      const box = olPlaced[i];
      if (!box) continue;
      const { x, y, h, imageH, fit, stackMetrics, row } = box;
      if (y + h < min || y > max) continue;
      const id = uid(row);
      keep.add(id);
      if (!cards.has(id)) createCard(row);
      const card = cards.get(id);
      if (card._layoutBox !== box) {
        card._layoutBox = box;
        card._cardW = roundW;
        card._imageH = imageH;
        card._stackMetrics = stackMetrics;
        const isTall = fit === "extreme-tall", isWide = fit === "extreme-wide";
        card.classList.toggle("is-extreme-tall", isTall);
        card.classList.toggle("is-extreme-wide", isWide);
        card.tile.classList.toggle("is-extreme-tall", isTall);
        card.tile.classList.toggle("is-extreme-wide", isWide);
        card.style.left = x + "px";
        card.style.top = y + "px";
        card.style.width = roundW + "px";
        card.style.height = h + "px";
        if (stackMetrics) {
          window.AlbumStack?.applyGeometry(card, imageH, stackMetrics);
        } else {
          card.style.setProperty("--ih", Math.round(imageH) + "px");
          card.style.setProperty("--stack-extra", "0px");
          card.classList.toggle("is-narrow", roundW < 170);
          card.classList.remove("is-stack-thick");
        }
      }
      const sel = state.selected.has(id);
      if (card._row !== row || card._selected !== sel || card._favVer !== state.favVersion) {
        card._selected = sel;
        card._favVer = state.favVersion;
        updateCard(row);
      }
    }
    for (const [id, card] of cards) {
      if (!keep.has(id)) {
        clearTimeout(card._prefetchTimer);
        card._turnToken = (card._turnToken || 0) + 1;
        stopCardMotion(card);
        card._liq?.dispose();
        card.remove();
        cards.delete(id);
      }
    }
    syncOlScrollbar();
  }

  function captureVisibleOnlineAnchor(clientX, clientY) {
    const sRect = screen.getBoundingClientRect();
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      const hitTile = document.elementFromPoint(clientX, clientY)?.closest?.(".ol-card > .tile");
      const key = hitTile?.dataset?.workKey;
      if (key) {
        const card = cards.get(key);
        if (card) return { key, offset: card.getBoundingClientRect().top - sRect.top };
      }
    }
    let best = null;
    for (const [key, card] of cards) {
      const top = card.getBoundingClientRect().top - sRect.top;
      const bottom = card.getBoundingClientRect().bottom - sRect.top;
      if (bottom < 80) continue;
      if (!best || top < best.offset) best = { key, offset: top };
    }
    return best;
  }

  let olDensityWheelAcc = 0, olDensityWheelReset = 0;
  screen.addEventListener("wheel", e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (!state.active || wall.hidden || state.tab === "tags" || document.querySelector("dialog[open]") || window.AlbumPopover?.isOpen?.()) return;
    e.preventDefault();
    e.stopPropagation();
    let dy = e.deltaY;
    if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 20;
    else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= screen.clientHeight * 0.4;
    if (!dy) return;
    if ((olDensityWheelAcc > 0 && dy < 0) || (olDensityWheelAcc < 0 && dy > 0)) olDensityWheelAcc = 0;
    olDensityWheelAcc += dy;
    clearTimeout(olDensityWheelReset);
    olDensityWheelReset = setTimeout(() => { olDensityWheelAcc = 0; }, 220);
    if (Math.abs(olDensityWheelAcc) < 48) return;
    const stepDir = olDensityWheelAcc > 0 ? 1 : -1;
    olDensityWheelAcc = 0;
    pendingColumnAnchor = captureVisibleOnlineAnchor(e.clientX, e.clientY);
    window.PhotoWall?.stepColumns?.(stepDir);
  }, { passive: false });

  function arrangeOnline(animate = true) {
    if (!state.active || wall.hidden || state.tab === "tags") return;
    if (!animate || window.albumReducedMotion?.()) {
      layout();
      return;
    }
    const before = new Map();
    for (const [id, card] of cards) {
      for (const anim of card.getAnimations()) anim.cancel();
      card.classList.remove("is-flip-moving");
      before.set(id, card.getBoundingClientRect());
    }
    if (!pendingColumnAnchor) pendingColumnAnchor = captureVisibleOnlineAnchor();
    layout();
    const anims = [];
    const entering = [];
    for (const [id, card] of cards) {
      const z = card.getBoundingClientRect();
      if (!z.width || !z.height) continue;
      const a = before.get(id);
      if (a && a.width > 0 && a.height > 0) {
        if (Math.abs(a.left - z.left) + Math.abs(a.top - z.top) + Math.abs(a.width - z.width) < 0.3) continue;
        anims.push([
          card,
          `translate(${(a.left - z.left).toFixed(2)}px, ${(a.top - z.top).toFixed(2)}px) scale(${(a.width / z.width).toFixed(5)}, ${(a.height / z.height).toFixed(5)})`,
        ]);
      } else {
        entering.push(card);
      }
    }
    for (const [card, from] of anims) {
      card.classList.add("is-flip-moving");
      card.animate(
        [{ transform: from }, { transform: "none" }],
        { duration: 440, easing: "cubic-bezier(.16, .84, .32, 1)" }
      ).finished.then(() => card.classList.remove("is-flip-moving"), () => card.classList.remove("is-flip-moving"));
    }
    for (const card of entering) {
      card.classList.add("is-flip-moving");
      card.animate(
        [{ opacity: 0, transform: "translateY(8px) scale(.94)" }, { opacity: 1, transform: "none" }],
        { duration: 380, easing: "cubic-bezier(.16, .84, .32, 1)" }
      ).finished.then(() => card.classList.remove("is-flip-moving"), () => card.classList.remove("is-flip-moving"));
    }
  }

  window.addEventListener("imtage-columns-changed", () => {
    if (!state.active || wall.hidden || state.tab === "tags") return;
    arrangeOnline(true);
  });

  // Hover-to-play animation controller (video / gif / apng / animated webp / Pixiv ugoira).
  function stopCardMotion(card) {
    if (!card) return;
    clearTimeout(card._motionTimer);
    card._motionTimer = 0;
    if (card._motionAbort) { card._motionAbort.abort(); card._motionAbort = null; }
    if (card._motionRaf) { cancelAnimationFrame(card._motionRaf); card._motionRaf = 0; }
    if (card._motionNode) {
      if (card._motionNode.tagName === "VIDEO") {
        try { card._motionNode.pause(); card._motionNode.removeAttribute("src"); card._motionNode.load(); } catch {}
      }
      card._motionNode.remove();
      card._motionNode = null;
    }
    card.classList.remove("is-buffering", "is-playing");
  }
  function stopAllHoverMotion() {
    // A modal sends pointerleave to the tile under the mouse. Settle its
    // controls first so their width spring won't lay out the wall behind it.
    for (const card of cards.values()) {
      card._liq?.collapse();
      stopCardMotion(card);
    }
  }

  async function fetchUgoiraFrames(remote, signal) {
    if (ugoiraCache.has(remote)) return cacheUgoira(remote, ugoiraCache.get(remote));
    const res = await fetch("/desktop/online/ugoira/" + encodeURIComponent(remote), { signal });
    if (!res.ok) throw new Error("无法加载动图");
    const buf = await res.arrayBuffer();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const view = new DataView(buf);
    const headerLen = view.getUint32(0, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headerLen)));
    let offset = 4 + headerLen;
    const blobs = [];
    for (const f of meta.frames) {
      blobs.push({ blob: new Blob([new Uint8Array(buf, offset, f.len)], { type: meta.mime }), delay: f.delay || 60 });
      offset += f.len;
    }
    const decoded = [];
    for (const item of blobs) {
      if (signal.aborted) {
        for (const d of decoded) d.bitmap?.close?.();
        throw new DOMException("Aborted", "AbortError");
      }
      const bitmap = await createImageBitmap(item.blob);
      decoded.push({ bitmap, delay: item.delay });
    }
    return cacheUgoira(remote, { frames: decoded });
  }

  async function fetchMotionUrl(key, signal) {
    if (motionBlobCache.has(key)) return cacheMotionBlob(key, motionBlobCache.get(key));
    const res = await fetch("/desktop/online/motion/" + encodeURIComponent(key), { signal });
    if (!res.ok) throw new Error("无法加载动图媒体");
    const blob = await res.blob();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return cacheMotionBlob(key, URL.createObjectURL(blob));
  }

  function startCardMotion(card, row) {
    if (!row.animated || !row.motionKind || state.cfg.hoverMotion === false || reduceMotion()) return;
    if (row.motionKind !== "ugoira" && !row.motion) return;
    stopCardMotion(card);
    card._motionTimer = setTimeout(async () => {
      card._motionTimer = 0;
      if (!card.isConnected || !state.active) return;
      const ac = new AbortController();
      card._motionAbort = ac;
      card.classList.add("is-buffering");
      try {
        if (row.motionKind === "ugoira") {
          const { frames } = await fetchUgoiraFrames(row.remote, ac.signal);
          if (ac.signal.aborted || !card.isConnected || !frames.length) return;
          const canvas = el("canvas", "ol-motion-el");
          canvas.width = frames[0].bitmap.width;
          canvas.height = frames[0].bitmap.height;
          const ctx = canvas.getContext("2d");
          card.tile.append(canvas);
          card._motionNode = canvas;
          let idx = 0, nextAt = performance.now() + frames[0].delay;
          ctx.drawImage(frames[0].bitmap, 0, 0);
          card.classList.remove("is-buffering");
          card.classList.add("is-playing");
          requestAnimationFrame(() => canvas.classList.add("is-ready"));
          const tick = now => {
            if (!card.isConnected || card._motionNode !== canvas) return;
            if (now >= nextAt) {
              idx = (idx + 1) % frames.length;
              ctx.drawImage(frames[idx].bitmap, 0, 0);
              nextAt = now + frames[idx].delay;
            }
            card._motionRaf = requestAnimationFrame(tick);
          };
          card._motionRaf = requestAnimationFrame(tick);
        } else if (row.motionKind === "video") {
          const blobUrl = await fetchMotionUrl(row.motion, ac.signal);
          if (ac.signal.aborted || !card.isConnected) return;
          const video = el("video", "ol-motion-el");
          video.muted = true;
          video.loop = true;
          video.autoplay = true;
          video.playsInline = true;
          video.preload = "auto";
          video.src = blobUrl;
          card.tile.append(video);
          card._motionNode = video;
          const reveal = () => {
            if (card._motionNode !== video || ac.signal.aborted) return;
            card.classList.remove("is-buffering");
            card.classList.add("is-playing");
            video.classList.add("is-ready");
          };
          video.addEventListener("playing", reveal, { once: true });
          video.addEventListener("loadeddata", reveal, { once: true });
          void video.play().catch(() => {});
        } else if (row.motionKind === "image") {
          const blobUrl = await fetchMotionUrl(row.motion, ac.signal);
          if (ac.signal.aborted || !card.isConnected) return;
          const img = el("img", "ol-motion-el");
          img.alt = "";
          img.draggable = false;
          img.src = blobUrl;
          await img.decode().catch(() => {});
          if (ac.signal.aborted || !card.isConnected) return;
          card.tile.append(img);
          card._motionNode = img;
          card.classList.remove("is-buffering");
          card.classList.add("is-playing");
          requestAnimationFrame(() => img.classList.add("is-ready"));
        }
      } catch (e) {
        if (e.name !== "AbortError") card.classList.remove("is-buffering");
      } finally {
        if (card._motionAbort === ac) card._motionAbort = null;
      }
    }, 160);
  }

  // ── Online Multi-Page Halo Stack + Right-Click Area Flip + V4 4× Light Shift ──
  const preloadedPageImgs = new Map();
  const PRELOAD_IMG_MAX = 140;
  function preloadPageUrl(url) {
    if (!url) return Promise.resolve(null);
    let prom = preloadedPageImgs.get(url);
    if (prom) {
      preloadedPageImgs.delete(url);
      preloadedPageImgs.set(url, prom);
      return prom;
    }
    prom = new Promise(resolveImg => {
      const im = new Image();
      im.decoding = "async";
      im.src = url;
      if (typeof im.decode === "function") {
        im.decode().then(() => resolveImg(im), () => {
          if (im.complete && im.naturalWidth > 0) resolveImg(im);
          else resolveImg(null);
        });
      } else {
        im.onload = () => resolveImg(im);
        im.onerror = () => resolveImg(null);
      }
    });
    if (preloadedPageImgs.size >= PRELOAD_IMG_MAX) preloadedPageImgs.delete(preloadedPageImgs.keys().next().value);
    preloadedPageImgs.set(url, prom);
    return prom;
  }

  function coverUrlOf(row) {
    return row.isLocalFav ? row.localThumb : media(row.thumb || row.pages?.[0]?.preview || row.thumbFallback);
  }

  function pageUrlsOf(row) {
    if (row.isLocalFav) return Array.isArray(row._localPageUrls) && row._localPageUrls.length ? row._localPageUrls : null;
    if (Array.isArray(row.pages) && row.pages.length >= Number(row.total || 1) && row.pages.length > 1) {
      if (!row._pageUrls || row._pageUrls.length !== row.pages.length) {
        row._pageUrls = row.pages.map((p, idx) => idx === 0 ? coverUrlOf(row) : media(p.preview || p.original || row.thumb));
      }
      return row._pageUrls;
    }
    return null;
  }

  function ensureRowPages(row) {
    const existing = pageUrlsOf(row);
    if (existing) return Promise.resolve(existing);
    if (row.isLocalFav) {
      const k = "localfav:" + uid(row);
      let prom = resolvingWorks.get(k);
      if (!prom) {
        prom = PhotoWall.artwork({ op: "info", workId: row.workId }).then(data => {
          const pages = (data?.pages || []).filter(p => !p.missing && !p.recycled);
          row._localPageUrls = pages.map((p, idx) => idx === 0 ? row.localThumb : HostLibrary.thumbnail(p.id, p.thumbnailVersion || row.thumbnailVersion));
          if (pages.length) row.total = pages.length;
          return row._localPageUrls;
        }).finally(() => {
          if (resolvingWorks.get(k) === prom) resolvingWorks.delete(k);
        });
        resolvingWorks.set(k, prom);
      }
      return prom;
    }
    return resolve(row).then(() => pageUrlsOf(row) || [coverUrlOf(row)]);
  }

  function prewarmNeighbors(row, curIdx) {
    const urls = pageUrlsOf(row);
    if (!urls || urls.length <= 1) return;
    const n = urls.length;
    const targets = [
      (curIdx + 1) % n,
      (curIdx + 2) % n,
      (curIdx + 3) % n,
      (curIdx - 1 + n) % n,
    ];
    for (const i of new Set(targets)) {
      if (i !== curIdx && urls[i]) void preloadPageUrl(urls[i]);
    }
  }

  function syncCardStackVisual(card, row, { instantHalo = false } = {}) {
    if (!card?._stack || row.animated || !(Number(row.total) > 1)) return;
    const n = Number(row.total) || 1;
    const urls = pageUrlsOf(row);
    const idx = Math.max(0, Math.min(n - 1, card._pageIdx || 0));
    const m = card._stackMetrics || window.AlbumStack.metrics(n, card._cardW || card.clientWidth || 220);
    const frontImg = card.tile.firstElementChild;
    const curUrl = (urls && urls[idx]) || coverUrlOf(row);
    const coverSample = window.AlbumStack.sampleArt(frontImg, curUrl) || window.AlbumStack.sampleArt(null, coverUrlOf(row));
    if (coverSample) window.AlbumStack.paintHalo(card, card._stack, coverSample, instantHalo);
    window.AlbumStack.syncSheets(card._stack, {
      total: n,
      index: idx,
      base: m.base,
      realUrls: urls,
      fallbackUrl: coverSample?.dataUrl || "",
    });
  }

  function setCardPageInstant(card, row, targetIdx) {
    if (!card || !row || row.animated || !(Number(row.total) > 1)) return;
    const n = Number(row.total) || 1;
    const idx = Math.max(0, Math.min(n - 1, targetIdx || 0));
    const urls = pageUrlsOf(row);
    card._pageIdx = idx;
    state.remember.set(uid(row), idx);
    if (urls && urls[idx]) {
      const frontImg = card.tile.firstElementChild;
      if (frontImg && frontImg.getAttribute("src") !== urls[idx]) {
        frontImg.src = urls[idx];
        frontImg.classList.add("is-loaded");
        card.tile.classList.add("is-art-ready");
      }
    }
    syncCardStackVisual(card, row, { instantHalo: true });
  }

  async function turnCardPage(card, row, toIdx, dir) {
    const n = Number(row.total) || 1;
    if (n <= 1 || !card?._stack || !card.isConnected) return;
    const urls = pageUrlsOf(row);
    if (!urls || urls.length <= 1) return;
    const clampedTo = ((toIdx % n) + n) % n;
    const fromIdx = card._pageIdx || 0;
    if (clampedTo === fromIdx) return;

    const token = (card._turnToken = (card._turnToken || 0) + 1);
    const nextUrl = urls[clampedTo] || coverUrlOf(row);
    const decodedImg = await preloadPageUrl(nextUrl);
    if (token !== card._turnToken || !card.isConnected) return;

    const frontImg = card.tile.firstElementChild;
    const oldUrl = frontImg.currentSrc || frontImg.getAttribute("src") || urls[fromIdx] || coverUrlOf(row);

    const now = performance.now();
    const rapid = Boolean(card._animActive) || (now - (card._lastTurnAt || 0)) < 520;
    card._lastTurnAt = now;
    card._pageIdx = clampedTo;
    state.remember.set(uid(row), clampedTo);

    // Cleanly settle any in-flight page-turn animations before starting the next turn
    for (const anim of card.tile.getAnimations({ subtree: true })) {
      try { anim.cancel(); } catch {}
    }
    for (const s of card._stack.sheets) {
      for (const anim of s.getAnimations()) { try { anim.cancel(); } catch {} }
    }
    for (const oldG of card.tile.querySelectorAll(".ol-stack-ghost")) oldG.remove();

    const m = card._stackMetrics || window.AlbumStack.metrics(n, card._cardW || card.clientWidth || 220);
    const W = card._cardW || card.clientWidth || 220;

    // Update front image & badge/sheets to new target state
    frontImg.src = nextUrl;
    frontImg.classList.add("is-loaded");
    card.tile.classList.add("is-art-ready");

    // Sample new page for B-halo crossfade (1200ms normal 4x / 360ms rapid)
    const sample = window.AlbumStack.sampleArt(decodedImg || frontImg, nextUrl);
    if (sample) {
      const haloDur = reduceMotion() ? "0ms" : (rapid ? "360ms" : "1200ms");
      for (const c of card._stack.canvases) c.style.transitionDuration = haloDur;
      window.AlbumStack.paintHalo(card, card._stack, sample, reduceMotion());
    }

    window.AlbumStack.syncSheets(card._stack, {
      total: n,
      index: clampedTo,
      base: m.base,
      realUrls: urls,
      fallbackUrl: sample?.dataUrl || "",
    });
    prewarmNeighbors(row, clampedTo);

    if (reduceMotion() || !frontImg.animate) return;

    // V4 Light Shift + 4x Slow-Mo (800ms page/stack, 1280ms diagonal sheen) | Rapid (~240ms + 360ms light sheen)
    const D = rapid ? 240 : 800;
    const sweepDur = rapid ? 360 : 1280;
    const ease = "cubic-bezier(.22, 1, .36, 1)";
    const sg = dir >= 0 ? 1 : -1;

    card.classList.add("is-stack-animating");
    card._animActive = true;

    const anims = [];
    const shift = Math.min(7, Math.max(3, Math.round(W * 0.026)));
    const overscan = (1 + (shift * 2.3) / Math.max(100, W)).toFixed(4);

    // 1. Outgoing ghost inside stationary 8px rounded .tile (overscan guarantees zero edge gap & zero corner aliasing)
    if (oldUrl && oldUrl !== nextUrl) {
      const ghost = new Image();
      ghost.className = "ol-stack-ghost";
      ghost.alt = "";
      ghost.draggable = false;
      ghost.src = oldUrl;
      card.tile.append(ghost);
      const ga = ghost.animate(
        [
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          { opacity: 0, transform: `translate3d(${-sg * shift}px, 0, 0) scale(${overscan})` },
        ],
        { duration: D, easing: ease, fill: "forwards" }
      );
      ga.onfinish = ga.oncancel = () => ghost.remove();
      anims.push(ga.finished);
    }

    // 2. Incoming front image gentle directional glide inside clipped 8px frame (settles at crisp 1:1 scale(1))
    const fa = frontImg.animate(
      [
        { transform: `translate3d(${sg * shift}px, 0, 0) scale(${overscan})` },
        { transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: D, easing: ease }
    );
    anims.push(fa.finished);

    // 3. V4 Diagonal Light Sheen Sweep (1280ms slow-mo / 360ms subtle rapid)
    if (card._sweep) {
      const peak = rapid ? 0.52 : 0.92;
      const sa = card._sweep.animate(
        [
          { transform: `translate3d(${-sg * 125}%, 0, 0)`, opacity: 0 },
          { transform: `translate3d(${-sg * 55}%, 0, 0)`, opacity: peak, offset: 0.22 },
          { transform: `translate3d(${sg * 55}%, 0, 0)`, opacity: peak * 0.85, offset: 0.72 },
          { transform: `translate3d(${sg * 125}%, 0, 0)`, opacity: 0 },
        ],
        { duration: sweepDur, easing: ease }
      );
      anims.push(sa.finished);
    }

    // 4. Bottom physical sheet FLIP step (exact integer geometry at rest, temporary FLIP during motion!)
    const Y = [0, 5, 10, 14, 17];
    const IX = [0, m.s1x, m.s2x, m.s3x, m.s3x + 4];
    for (let k = 0; k < 3; k++) {
      const sheet = card._stack.sheets[k];
      if (sheet.classList.contains("is-hidden")) continue;
      const fromSlot = sg > 0 ? k + 2 : k;
      const clampedFrom = Math.min(4, Math.max(0, fromSlot));
      const dy = Y[clampedFrom] - Y[k + 1];
      const fromW = Math.max(20, W - 2 * IX[clampedFrom]);
      const toW = Math.max(20, W - 2 * IX[k + 1]);
      const sx = fromW / toW;
      const entering = sg > 0 && fromSlot > m.base;
      const sha = sheet.animate(
        [
          { transform: `translate3d(0, ${dy}px, 0) scaleX(${sx.toFixed(4)})`, opacity: entering ? 0 : 1 },
          { transform: "translate3d(0, 0, 0) scaleX(1)", opacity: 1 },
        ],
        { duration: D, easing: ease }
      );
      anims.push(sha.finished);
    }

    Promise.allSettled(anims).finally(() => {
      if (token !== card._turnToken) return;
      card._animActive = false;
      card.classList.remove("is-stack-animating");
      for (const c of card._stack.canvases) c.style.removeProperty("transition-duration");
    });
  }

  function createCard(row) {
    const shell = el("article", "ol-card");
    const isMulti = !row.animated && Number(row.total) > 1;

    const tile = PhotoWall.buildTileShell();
    tile.setAttribute("aria-label", row.title);
    tile.dataset.workKey = uid(row);
    if (row.saved?.id) tile.dataset.id = row.saved.id;
    const img = tile.firstElementChild;
    const sweep = el("span", "ol-stack-sweep");
    sweep.setAttribute("aria-hidden", "true");
    tile.append(sweep);

    const savedUrls = isMulti ? pageUrlsOf(row) : null;
    const initialIdx = isMulti && savedUrls ? Math.max(0, Math.min(savedUrls.length - 1, state.remember.get(uid(row)) || 0)) : 0;
    shell._pageIdx = initialIdx;
    shell._sweep = sweep;
    shell._row = row;

    img.addEventListener("load", () => {
      tile.classList.add("is-art-ready");
      if ((!(row.width > 0) || !(row.height > 0)) && img.naturalWidth > 0 && img.naturalHeight > 0) {
        row.width = img.naturalWidth;
        row.height = img.naturalHeight;
        scheduleDimLayout();
      }
      if (shell._stack) syncCardStackVisual(shell, row, { instantHalo: true });
    });
    if (initialIdx > 0 && savedUrls?.[initialIdx]) {
      img.src = savedUrls[initialIdx];
    } else {
      const primary = coverUrlOf(row);
      const fallback = row.thumbFallback ? media(row.thumbFallback) : "";
      if (fallback && fallback !== primary) {
        img.addEventListener("error", () => {
          if (img.dataset.fellBack) return;
          img.dataset.fellBack = "1";
          img.hidden = false;
          img.src = fallback;
        });
      }
      img.src = primary;
    }
    if (img.complete && img.naturalWidth > 0) {
      img.classList.add("is-loaded");
      tile.classList.add("is-art-ready");
    }

    const pick = e => {
      if (row.isLocalFav) return;
      const id = uid(row);
      const a = state.rows.findIndex(w => uid(w) === state.last), b = state.rows.indexOf(row);
      if (e.shiftKey && a >= 0) {
        for (const r of state.rows.slice(Math.min(a, b), Math.max(a, b) + 1)) state.selected.add(uid(r));
      } else if (state.selected.has(id)) {
        state.selected.delete(id);
      } else {
        state.selected.add(id);
      }
      state.last = id;
      render();
    };
    tile.onclick = e => {
      clearTimeout(lastClick);
      if (pendingOlTap) { pendingOlTap.classList.remove("is-tap-pending"); pendingOlTap = null; }
      if (!row.isLocalFav && e.detail >= 2) {
        state.selectMode = true;
        state.selected.add(uid(row));
        state.last = uid(row);
        render();
      } else if (!row.isLocalFav && (state.selectMode || state.selected.size || e.ctrlKey || e.shiftKey)) {
        pick(e);
      } else {
        const waitMs = !row.isLocalFav && e.detail ? 165 : 0;
        if (waitMs > 0) {
          tile.classList.add("is-tap-pending");
          AlbumViewer.prepare(tile);
          pendingOlTap = tile;
          // Pre-warm online work metadata during the short double-click disambiguation window!
          void resolve(row).catch(() => {});
        }
        lastClick = setTimeout(() => {
          if (pendingOlTap === tile) { tile.classList.remove("is-tap-pending"); pendingOlTap = null; }
          if (state.active && tile.isConnected) openWork(row, tile);
        }, waitMs);
      }
    };

    // Hover 450ms silent prefetch for multi-page cards (replaces blurred sheets with real pages 2~4!)
    shell.addEventListener("pointerenter", () => {
      if (row.animated && row.motionKind) { startCardMotion(shell, row); return; }
      if (row.animated || !(Number(row.total) > 1)) return;
      if (pageUrlsOf(row)) {
        syncCardStackVisual(shell, row, { instantHalo: true });
        prewarmNeighbors(row, shell._pageIdx || 0);
        return;
      }
      clearTimeout(shell._prefetchTimer);
      shell._prefetchTimer = setTimeout(() => {
        shell._prefetchTimer = 0;
        if (!shell.isConnected) return;
        ensureRowPages(row).then(() => {
          if (!shell.isConnected) return;
          syncCardStackVisual(shell, row, { instantHalo: true });
          prewarmNeighbors(row, shell._pageIdx || 0);
        }).catch(() => {});
      }, 450);
    });
    shell.addEventListener("pointerleave", () => {
      clearTimeout(shell._prefetchTimer);
      shell._prefetchTimer = 0;
      if (row.animated && row.motionKind) stopCardMotion(shell);
    });

    // Right-click area page turn on online multi-page cards:
    // Right half -> next page (+1), Left half -> prev page (-1), wrap-around!
    shell.addEventListener("contextmenu", e => {
      if (row.animated || !(Number(row.total) > 1)) return;
      if (e.target.closest?.(".ol-card-tools, .ol-saved-dot")) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(lastClick);
      if (pendingOlTap) { pendingOlTap.classList.remove("is-tap-pending"); pendingOlTap = null; }
      const rect = tile.getBoundingClientRect();
      const dir = (e.clientX - rect.left) >= rect.width * 0.5 ? 1 : -1;
      const n = Number(row.total) || 1;
      if (!pageUrlsOf(row)) {
        clearTimeout(shell._prefetchTimer);
        shell._prefetchTimer = 0;
        shell._queuedSteps = (shell._queuedSteps || 0) + dir;
        shell._queuedDir = dir;
        shell.classList.add("is-stack-fetching");
        if (!shell._fetchingPages) {
          shell._fetchingPages = true;
          ensureRowPages(row).then(() => {
            shell._fetchingPages = false;
            shell.classList.remove("is-stack-fetching");
            if (!shell.isConnected) return;
            const steps = shell._queuedSteps || 0;
            const lastDir = shell._queuedDir || 1;
            shell._queuedSteps = 0;
            const totalNow = Number(row.total) || 1;
            const target = ((shell._pageIdx || 0) + steps + totalNow * 100) % totalNow;
            syncCardStackVisual(shell, row, { instantHalo: true });
            if (target !== (shell._pageIdx || 0)) void turnCardPage(shell, row, target, lastDir);
          }).catch(() => {
            shell._fetchingPages = false;
            shell._queuedSteps = 0;
            shell.classList.remove("is-stack-fetching");
          });
        }
        return;
      }
      const nextIdx = ((shell._pageIdx || 0) + dir + n) % n;
      void turnCardPage(shell, row, nextIdx, dir);
    });

    const motionDot = el("span", "ol-motion-dot");
    motionDot.setAttribute("aria-hidden", "true");
    const motionSpin = el("span", "ol-motion-spin");
    const motionLabel = el("span", "", "GIF");
    motionDot.append(albumIconNode("play", 9), motionSpin, motionLabel);
    motionDot.hidden = true;

    const savedDot = el("button", "ol-saved-dot");
    savedDot.type = "button";
    const icCheck = el("span", "ol-ic-check");
    icCheck.append(albumIconNode("check", 12));
    const icFolder = el("span", "ol-ic-folder");
    icFolder.append(albumIconNode("folder", 12));
    savedDot.append(icCheck, icFolder);
    savedDot.setAttribute("aria-label", "已保存 · 点击在本地查看");
    setTip(savedDot, "已保存 · 点击在本地查看", "", { place: "top" });
    action(savedDot, () => {
      if (shell._row?.saved?.id) return locateWork(shell._row.saved);
    });
    savedDot.hidden = true;

    const blBadges = el("div", "ol-bl-badges");
    blBadges.setAttribute("aria-hidden", "true");
    const ageChip = el("span", "ol-badge");
    ageChip.hidden = true;
    const aiChip = el("span", "ol-badge ol-badge-ai", "AI");
    aiChip.hidden = true;
    blBadges.append(ageChip, aiChip);
    blBadges.hidden = true;

    const save = liqTool("保存整件作品", "download", async () => { const msg = await saveWork(shell._row, "all"); if (msg) hint(msg); }, "save");
    const heart = liqTool("保存并收藏", "heart", () => toggle(shell._row), "heart");
    const toolsHost = el("div", "ol-card-tools");
    const l1Shell = el("div", "ol-l1-shell");
    const l1Inner = el("div", "ol-l1-inner");
    const l1Lens = el("div", "ol-liq-lens");
    l1Lens.setAttribute("aria-hidden", "true");
    l1Inner.append(l1Lens, save, heart);
    l1Shell.append(l1Inner);
    toolsHost.append(l1Shell);

    if (isMulti && window.AlbumStack) {
      const ch = window.AlbumStack.createChrome();
      shell._stack = ch;
      blBadges.prepend(ch.badge);
      shell.append(ch.halo, ch.sheets[2], ch.sheets[1], ch.sheets[0], tile, motionDot, savedDot, blBadges, toolsHost);
    } else {
      shell.append(tile, motionDot, savedDot, blBadges, toolsHost);
    }
    shell._liq = mountCardL1Liquid(shell, toolsHost, l1Shell, l1Inner, l1Lens, save, heart);
    Object.assign(shell, { tile, motionDot, motionLabel, savedDot, blBadges, ageChip, aiChip, toolsHost, save, heart });
    cards.set(uid(row), shell);
    wall.append(shell);
  }

  function updateCard(row) {
    const card = cards.get(uid(row));
    if (!card) return;
    card._row = row;
    const saved = row.saved, n = saved?.saved?.length || 0;
    const selected = state.selected.has(uid(row));
    card.tile.setAttribute("aria-pressed", String(selected));

    const isMulti = !row.animated && Number(row.total) > 1;
    card.classList.toggle("is-stack", isMulti);
    card.classList.toggle("is-stack-deep", isMulti && Number(row.total) >= 3);
    if (isMulti && !card._stack && window.AlbumStack) {
      const ch = window.AlbumStack.createChrome();
      card._stack = ch;
      card.insertBefore(ch.halo, card.tile);
      card.insertBefore(ch.sheets[2], card.tile);
      card.insertBefore(ch.sheets[1], card.tile);
      card.insertBefore(ch.sheets[0], card.tile);
      card.blBadges.prepend(ch.badge);
    }
    if (card._stack?.badge) card._stack.badge.hidden = !isMulti;
    if (isMulti && card._stack) {
      syncCardStackVisual(card, row, { instantHalo: true });
    }

    // Online-only Proposal C bottom-left badges (R18G overrides R18; AI coexists independently)
    const { age, ai } = resolveOnlineBadges(row);
    if (age === "R18G") {
      card.ageChip.textContent = "R18G";
      card.ageChip.className = "ol-badge ol-badge-r18g";
      card.ageChip.hidden = false;
    } else if (age === "R18") {
      card.ageChip.textContent = "R18";
      card.ageChip.className = "ol-badge ol-badge-r18";
      card.ageChip.hidden = false;
    } else {
      card.ageChip.hidden = true;
    }
    card.aiChip.hidden = !ai;
    card.blBadges.hidden = !isMulti && !age && !ai;

    card.motionDot.hidden = !row.animated;
    if (row.animated) {
      const nextMotionLabel = row.motionKind === "video" ? "VID" : "GIF";
      if (card.motionLabel.textContent !== nextMotionLabel) card.motionLabel.textContent = nextMotionLabel;
    }

    const canLocate = !row.animated && (row.isLocalFav ? Boolean(saved?.id) : n > 0);
    card.savedDot.hidden = !canLocate;
    card.savedDot.classList.toggle("is-fav-locate", Boolean(row.isLocalFav));
    if (canLocate) {
      const savedTip = row.isLocalFav ? "在本地查看" : "已保存 · 点击在本地查看";
      if (card.savedDot.getAttribute("aria-label") !== savedTip) {
        card.savedDot.setAttribute("aria-label", savedTip);
        setTip(card.savedDot, savedTip, "", { place: "top" });
      }
    }

    card.save.hidden = Boolean(row.animated || row.isLocalFav);
    card.heart.hidden = Boolean(row.animated);
    card.toolsHost.hidden = Boolean(row.animated);
    card.toolsHost.classList.toggle("is-single", !card.heart.hidden && card.save.hidden);
    card.heart.classList.toggle("liked", !!saved?.favorite);
    const heartTip = saved?.partialFavorite ? "部分收藏 · 点击全部收藏" : saved?.favorite ? "取消收藏（保留文件）" : "保存并收藏";
    if (card.heart.getAttribute("aria-label") !== heartTip) {
      card.heart.setAttribute("aria-label", heartTip);
      setTip(card.heart, heartTip, "", { place: "top" });
    }
    card._liq?.sync();
  }

  let paginationFrame = 0;
  function schedulePagination() {
    if (paginationFrame) return;
    paginationFrame = requestAnimationFrame(() => {
      paginationFrame = 0;
      if (!state.active || !screen.clientHeight || state.tab === "favorites") return;
      // Include the dock clearance when checking whether the first page
      // fills the window. Subsequent pages prefetch just before the bottom.
      const remaining = screen.scrollHeight - screen.scrollTop - screen.clientHeight;
      if (remaining > (screen.scrollTop > 0 ? 600 : 170)) return;
      if (state.tab === "tags") {
        if (!state.tagsState.error) void loadOnlineTags(false);
        return;
      }
      // A slow or unavailable site must not stall the remaining sources.
      const next = [...state.feeds.values()].filter(canLoadNext);
      if (!next.length) return;
      for (const f of next) load(f);
      render();
    });
  }

  let olScrollRaf = 0;
  screen.onscroll = () => {
    if (!olScrollRaf) {
      olScrollRaf = requestAnimationFrame(() => {
        olScrollRaf = 0;
        paintOlHeader();
        layout();
        pingOlSbActive();
        schedulePagination();
      });
    }
  };
  new ResizeObserver(() => { olLayoutKey = ""; layout(); syncOlScrollbar(); schedulePagination(); }).observe(screen);
  new ResizeObserver(schedulePagination).observe(wall);

  function makePage(row, p) {
    const cover = coverUrlOf(row);
    const preview = media(p.preview) || cover;
    return {
      id: uid(row) + "/" + p.page,
      workKey: uid(row),
      row,
      page: p.page,
      total: row.total,
      thumb: p.page === 0 ? cover : preview,
      title: row.title,
      artistId: row.artistId,
      author: row.author,
      site: sources[row.site],
      remote: row.remote,
      animated: row.animated,
      motion: row.motion || "",
      motionKind: row.motionKind || "",
      w: p.width || row.width,
      h: p.height || row.height,
      src: p.page === 0 ? cover || preview : preview,
      originalSrc: preview,
      previewSrc: preview,
      hd: media(p.original),
      tags: row._tagNames ??= (row.tags || []).map(t => t.name),
      tagRecords: row.tags || [],
      detailsVersion: 1,
      expanded: true,
    };
  }

  function resolve(row) {
    if (!row.animated && (row.pages?.length !== row.total || !row.pages?.[0]?.original)) {
      const k = uid(row);
      let prom = resolvingWorks.get(k);
      if (!prom) {
        prom = api("detail", { site: row.site, remote: row.remote }).then(full => {
          row.pages = full.pages;
          row._pageUrls = null;
          row.total = full.total;
          row.animated = full.animated;
          if (full.rating) row.rating = full.rating;
          if (typeof full.gore === "boolean") row.gore = full.gore;
          if (typeof full.ai === "boolean") row.ai = full.ai;
          if (full.tags?.length) {
            row.tags = full.tags;
            row._tagNames = null;
          }
          if (document.getElementById("viewer")?.classList.contains("av-opening")) {
            setTimeout(() => updateCard(row), 260);
          } else {
            updateCard(row);
          }
          return row;
        }).finally(() => {
          if (resolvingWorks.get(k) === prom) resolvingWorks.delete(k);
        });
        resolvingWorks.set(k, prom);
      }
      return prom;
    }
    return Promise.resolve(row);
  }

  const lookup = row => {
    const resume = Math.max(0, Math.min(Math.max(0, (Number(row.total) || 1) - 1), state.remember.get(uid(row)) || 0));
    const seedPage = row.pages?.[resume] || row.pages?.[0] || { page: resume, preview: row.thumb, original: null, width: row.width, height: row.height };
    return {
      ...makePage(row, seedPage),
      expanded: false,
      lookup: true,
      resume,
    };
  };

  function openWork(row, tile) {
    stopAllHoverMotion();
    const prefs = PhotoWall.preferences();
    if (row.isLocalFav) {
      const list = state.rows.map(r => {
        const resume = Math.max(0, Math.min(Math.max(0, (Number(r.total) || 1) - 1), state.remember.get(uid(r)) || 0));
        return {
          id: r.saved.id,
          coverId: r.coverId,
          workId: r.workId,
          workKey: "local-" + r.workId,
          site: r.site,
          remote: r.remote,
          title: r.title,
          author: r.author,
          total: r.total,
          page: resume || r.page,
          resume,
          w: r.width,
          h: r.height,
          favorite: true,
          partialFavorite: r.saved.partialFavorite,
          version: r.saved.version,
          thumbnailVersion: r.thumbnailVersion,
          src: (r._localPageUrls && r._localPageUrls[resume]) || r.localThumb,
          previewSrc: HostLibrary.preview(r.coverId, r.thumbnailVersion),
          originalSrc: "/v1/photos/" + encodeURIComponent(r.coverId) + "/original?v=" + r.thumbnailVersion,
          trashed: false,
          tags: [],
        };
      });
      const reading = new Map();
      const resolveOnlineFavTile = item => {
        if (!item || !state.active || wall.hidden) return null;
        const wk = item.workKey || (item.workId ? "local-" + item.workId : "");
        const direct = (wk && cards.get(wk)?.tile) || null;
        if (direct?.isConnected) return direct;
        for (const r of state.rows) {
          if ((item.workId && r.workId === item.workId) || (item.coverId && r.coverId === item.coverId) || (item.id && r.saved?.id === item.id)) {
            const c = cards.get(uid(r))?.tile;
            if (c?.isConnected) return c;
          }
        }
        return null;
      };
      AlbumViewer.open({
        items: list,
        index: state.rows.indexOf(row),
        sourceElement: tile,
        resolveSourceElement: resolveOnlineFavTile,
        seconds: prefs.seconds,
        expand: PhotoWall.expandArtwork,
        loadDetails: PhotoWall.workDetail,
        onRead: p => {
          if (p.workId) {
            reading.set(p.workId, p.page);
            const match = state.rows.find(r => r.workId === p.workId);
            if (match) state.remember.set(uid(match), p.page);
          }
        },
        onBeforeClose: cur => {
          if (!cur?.workId) return;
          const match = state.rows.find(r => r.workId === cur.workId);
          if (!match) return;
          const c = cards.get(uid(match));
          if (c) setCardPageInstant(c, match, cur.page || 0);
        },
        isFavorite: p => p.favorite,
        onFavorite: p => PhotoWall.hostChange("favorite", [p], { value: !(p.favorite && !p.partialFavorite) }, p.favorite && !p.partialFavorite ? "已取消收藏" : "已收藏", "favorite", { value: p.favorite && !p.partialFavorite }),
        onPageFavorite: p => PhotoWall.hostChange("favorite", [p], { value: !p.pageFavorite, pageOnly: true }, "已更新本页收藏", "favorite", { value: p.pageFavorite, pageOnly: true }),
        onClose: async () => {
          for (const [workId, page] of reading) {
            try { await PhotoWall.artwork({ op: "read", workId, page }); } catch {}
          }
          if (state.tab === "favorites") void loadFavorites();
        },
      });
      return;
    }

    const list = state.rows.slice();
    void api("taste/event", {
      kind: "open",
      work: { site: row.site, remote: row.remote, author: row.author, tags: row.tags || [] },
    }).catch(() => {});
    const resolveOnlineTile = item => {
      if (!item || !state.active || wall.hidden) return null;
      const key = item.workKey || (item.row ? uid(item.row) : "");
      const direct = key ? cards.get(key)?.tile : null;
      if (direct?.isConnected) return direct;
      return null;
    };
    const syncViewedCard = cur => {
      if (!cur?.row) return;
      const key = uid(cur.row);
      const pageIdx = Number(cur.page) || 0;
      state.remember.set(key, pageIdx);
      const c = cards.get(key);
      if (c) setCardPageInstant(c, cur.row, pageIdx);
    };
    AlbumViewer.open({
      items: list.map(lookup),
      index: list.indexOf(row),
      sourceElement: tile,
      resolveSourceElement: resolveOnlineTile,
      seconds: prefs.seconds,
      expand: async item => {
        const full = await resolve(item.row);
        return full.pages.map(p => makePage(full, p));
      },
      onRead: p => {
        if (p?.row) state.remember.set(uid(p.row), p.page);
      },
      onBeforeClose: syncViewedCard,
      onClose: syncViewedCard,
      isFavorite: p => !!p.row.saved?.favorite,
      onFavorite: p => toggle(p.row),
      onSave: (p, mode) => saveWork(p.row, mode, p.page),
      onArtist: state.cfg.pixiv ? p => {
        state.artistId = p.artistId;
        state.source = "pixiv";
        state.q = input.value = "";
        state.tab = "discover";
        state.tagsReturn = null;
        setSearchOpen(false);
        syncContextButtons();
        reset();
      } : undefined,
      onSearchTag: (tag, item) => {
        const term = tag.raw || tag.id || tag.name;
        if (!term) return;
        state.q = input.value = term;
        state.artistId = 0;
        state.tagsReturn = null;
        void api("taste/event", { kind: "search", q: term }).catch(() => {});
        if (state.tab === "rank" || state.tab === "favorites" || state.tab === "tags") state.tab = "discover";
        if (item?.row?.site && state.source && state.source !== item.row.site) {
          state.source = item.row.site;
          syncContextButtons();
        }
        setSearchOpen(true, false);
        reset();
      },
      isExcludedTag: tag => isTagExcluded(tag),
      excludedKey: () => (state.cfg.excludedTags || []).join("\0"),
      onToggleExcludeTag: (tag, wantExclude) => toggleGlobalExclude(tag, wantExclude),
      loadMore: async items => {
        const seen = new Set(items.map(p => uid(p.row)));
        if (!state.rows.some(r => !seen.has(uid(r)))) {
          await Promise.all([...state.feeds.values()].filter(f => f.more && !f.error).map(load));
        }
        return state.rows.filter(r => !seen.has(uid(r))).map(lookup);
      },
    });
  }

  function choose(row, current) {
    return new Promise(resolve => {
      const d = el("dialog", "ol-picker liquid-glass"), grid = el("div", "ol-checks");
      d.append(el("h2", "", "选择要保存的页面"), grid);
      for (const p of row.pages) {
        const label = el("label"), cb = el("input"), img = el("img"), foot = el("span", "ol-check-foot");
        cb.type = "checkbox";
        cb.value = p.page;
        cb.checked = p.page === current;
        img.loading = "lazy";
        img.src = media(p.preview);
        foot.append(cb, document.createTextNode("第 " + (p.page + 1) + " 页"));
        label.append(img, foot);
        grid.append(label);
      }
      const buttons = el("div", "ol-line");
      buttons.append(
        button("全选", () => grid.querySelectorAll("input").forEach(n => { n.checked = true; })),
        button("取消", () => d.close()),
        button("保存所选", () => d.close("save"), "download", "ol-button ol-primary")
      );
      d.append(buttons);
      d.onclose = () => {
        resolve(d.returnValue === "save" ? [...grid.querySelectorAll("input:checked")].map(x => +x.value) : []);
        d.remove();
      };
      document.body.append(d);
      d.showModal();
    });
  }

  async function change(act, rows, values = {}) {
    if (!rows.length) return;
    const result = await HostLibrary.json("/v1/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": HostLibrary.key() },
      body: JSON.stringify({ action: act, ids: rows.map(r => r.id), versions: Object.fromEntries(rows.map(r => [r.id, r.version])), ...values }),
    });
    const failed = result.items.find(i => !i.ok);
    if (failed) throw new Error(failed.error);
    state.changed = true;
  }

  async function ensureRoot() {
    if (state.cfg.root) return true;
    const cfg = await api("config", { pick: true });
    if (cfg.cancelled) return false;
    state.cfg = cfg;
    return true;
  }

  function trashChoice(pages) {
    return new Promise(resolve => {
      const d = el("dialog", "ol-picker liquid-glass");
      d.append(
        el("h2", "", "已在回收站"),
        el("p", "", pages.length + " 页已被回收。恢复会保留现有文件，重新下载会校验原图并保留同名冲突文件。")
      );
      const line = el("div", "ol-line");
      line.append(
        button("取消", () => d.close()),
        button("重新下载", () => d.close("again")),
        button("恢复", () => d.close("restore"), null, "ol-button ol-primary")
      );
      d.append(line);
      d.onclose = () => { resolve(d.returnValue); d.remove(); };
      document.body.append(d);
      d.showModal();
    });
  }

  async function saveWork(row, mode = "all", page = 0, heart = false) {
    if (row.animated) throw new Error("动态作品暂不支持直接保存原图");
    if (!await ensureRoot()) return;
    await resolve(row);
    let pages = mode === "current" ? [page] : mode === "select" ? await choose(row, page) : row.pages.map(p => p.page);
    if (!pages.length) return;
    await statuses([row]);
    const trash = row.saved?.trash.filter(t => pages.includes(t.page)) || [];
    let redownload = false;
    if (trash.length) {
      const result = await trashChoice(trash);
      if (!result) return;
      if (result === "restore") {
        if (trash.length === row.saved.trash.length) {
          await change("restore", [trash[0]]);
          await statuses([row]);
        } else {
          for (const t of trash) {
            const current = row.saved.trash.find(p => p.id === t.id);
            if (!current) continue;
            await change("restore", [current], { pageOnly: true });
            await statuses([row]);
          }
        }
      } else {
        redownload = true;
      }
    }
    if (heart && row.saved?.id) {
      await api("downloads/heart", { site: row.site, remote: row.remote, value: true });
      await change("favorite", [row.saved], { value: true });
      await statuses([row]);
    }
    pages = pages.filter(p => !row.saved?.saved.includes(p));
    if (!pages.length) return heart ? "已加入收藏" : "所选页面已在本地";
    const work = { ...row, saved: undefined };
    await api("downloads/submit", { work, pages, heart, redownload, selected: mode === "current" || mode === "select" });
    state.pending.add(uid(row));
    poll();
    if (heart) {
      row.saved = { ...row.saved, saved: row.saved?.saved || [], trash: row.saved?.trash || [], favorite: true };
      updateCard(row);
      if (row.site === "pixiv") void api("pixiv/bookmark", { remote: row.remote, value: true }).catch(() => {});
    }
    return pages.length + " 页已加入下载队列";
  }

  async function toggle(row) {
    if (row.isLocalFav) {
      await change("favorite", [row.saved], { value: false });
      hint("已取消收藏，文件仍保留在本地");
      void loadFavorites();
      return true;
    }
    if (row.saved?.favorite && !row.saved.partialFavorite) {
      await api("downloads/heart", { site: row.site, remote: row.remote, value: false });
      if (row.site === "pixiv") void api("pixiv/bookmark", { remote: row.remote, value: false }).catch(() => {});
      await statuses([row]);
      if (!row.saved?.id) {
        row.saved = { ...row.saved, favorite: false };
        updateCard(row);
        return true;
      }
      await change("favorite", [row.saved], { value: false });
      await statuses([row]);
      return true;
    }
    const result = await saveWork(row, "all", 0, true);
    if (result) {
      if (row.site === "pixiv") void api("pixiv/bookmark", { remote: row.remote, value: true }).catch(() => {});
      hint(result);
    }
    return !!result;
  }

  async function batchSave(heart) {
    const rows = state.rows.filter(r => state.selected.has(uid(r)) && !r.animated);
    if (!rows.length) { hint("仅支持静态作品"); return; }
    const total = rows.reduce((n, r) => n + r.total, 0);
    const title = heart ? "保存并收藏" : "批量保存";
    if (!await confirmDialog({
      title,
      message: rows.length + " 件静态作品，共 " + total + " 页。已入库的页面会跳过。",
      confirmLabel: title,
      ariaLabel: title,
    })) return;
    if (!await ensureRoot()) return;
    const errors = [];
    for (const r of rows) {
      try { await saveWork(r, "all", 0, heart); state.selected.delete(uid(r)); }
      catch (e) { errors.push(e.message); }
    }
    if (!state.selected.size) state.selectMode = false;
    render();
    hint(errors.length ? errors.length + " 件未提交 · " + errors[0] : "已提交下载");
  }

  async function locateWork(info) {
    if (!info?.id) return;
    if (window.AlbumSettings?.isOpen?.()) {
      document.querySelector("#settings-modal .settings-back")?.click();
    }
    await switchMode(false);
    window.dispatchEvent(new CustomEvent("imtage-locate", { detail: info }));
  }

  // Download queue & native Settings panels.
  const stateLabels = {
    waiting: "等待中", downloading: "下载中", verifying: "校验中", importing: "入库中",
    paused: "已暂停", done: "完成", duplicate: "内容重复", failed: "失败", trash: "已回收", skipped: "已放弃",
  };
  const live = t => ["waiting", "downloading", "verifying", "importing"].includes(t.state);

  async function job(act, id) {
    await api("downloads/" + act, id ? { id } : {});
    await poll();
  }

  function settingsGroup(title, rows, headerAction) {
    const section = el("div", "host-group"), content = el("div", "settings-group");
    if (title || headerAction) {
      const head = el("div", "host-group-head");
      if (title) head.append(el("h4", "host-group-title", title));
      if (headerAction) head.append(headerAction);
      section.append(head);
    }
    content.append(...rows);
    section.append(content);
    return section;
  }
  function settingsRow(label, detail, right) {
    const r = el("div", "settings-row"), left = el("div");
    left.append(el("span", "settings-label", label));
    if (detail) left.append(el("span", "settings-detail", detail));
    r.append(left);
    if (right !== undefined) r.append(typeof right === "string" ? el("span", "settings-value", right) : right);
    return r;
  }
  function settingsSwitchRow(label, detail, checked, onChange, extraBadge) {
    const toggleBtn = el("button", "settings-row");
    toggleBtn.type = "button";
    toggleBtn.setAttribute("role", "switch");
    toggleBtn.setAttribute("aria-checked", String(checked));
    const left = el("div");
    const head = el("span", "ol-settings-subhead");
    head.append(el("span", "settings-label", label));
    if (extraBadge) head.append(extraBadge);
    left.append(head);
    if (detail) left.append(el("span", "settings-detail", detail));
    toggleBtn.append(left, el("span", "settings-switch"));
    toggleBtn.onclick = async e => {
      if (e.detail > 0) toggleBtn.blur();
      if (toggleBtn.hasAttribute("aria-busy")) return;
      const wasOn = toggleBtn.getAttribute("aria-checked") === "true";
      // Keep the mounted thumb and its focus while the host saves.
      toggleBtn.setAttribute("aria-checked", String(!wasOn));
      toggleBtn.setAttribute("aria-busy", "true");
      try {
        if (!await onChange(!wasOn)) toggleBtn.setAttribute("aria-checked", String(wasOn));
      } finally {
        toggleBtn.removeAttribute("aria-busy");
      }
    };
    return toggleBtn;
  }
  function settingsSelectRow(dialog, label, detail, choices, current, onPick) {
    const btn = el("button", "settings-row");
    btn.type = "button";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    const left = el("div");
    left.append(el("span", "settings-label", label));
    if (detail) left.append(el("span", "settings-detail", detail));
    const right = el("span", "settings-current");
    const valSpan = el("span", "", labelOf(choices, current));
    const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chev.setAttribute("aria-hidden", "true");
    chev.setAttribute("viewBox", "0 0 16 20");
    chev.innerHTML = '<path d="m4 7 4-4 4 4m-8 6 4 4 4-4"/>';
    right.append(valSpan, chev);
    btn.append(left, right);
    btn.onclick = e => {
      if (e.detail > 0) btn.blur();
      window.AlbumPopover.open({
        anchor: btn,
        label,
        container: dialog,
        items: choices.map(([value, text]) => ({
          label: text,
          checked: (current || "") === value,
          run() { onPick(value); },
        })),
      });
    };
    return btn;
  }
  function hostAction(label, fn, tone = "") {
    const b = el("button", "host-action" + (tone ? " " + tone : ""), label);
    b.type = "button";
    return action(b, fn);
  }
  function statusBadge(text, tone = "neutral") {
    return el("span", "status-badge is-" + tone, text);
  }

  function showSettingsFeedback(dialog, message) {
    if (!dialog?.isConnected || !message) return;
    window.AlbumSettings?.toast?.(message);
  }

  let dlDoneExpanded = false;
  function isUnfetchableTask(item) {
    if (!item || item.state !== "failed") return false;
    if (typeof item.unfetchable === "boolean") return item.unfetchable;
    const raw = String(item.error || "").trim();
    const low = raw.toLowerCase();
    if (!raw) return false;
    for (const tr of ["timeout", "timed out", "超时", "connection", "reset", "dns", "429", "500", "502", "503", "504", "速率", "冷却", "请重试", "暂存文件发生变化", "写入下载暂存区失败"]) {
      if (low.includes(tr) || raw.includes(tr)) return false;
    }
    for (const perm of ["404", "403", "410", "451", "400", "422", "不存在", "已下架", "已删除", "已过滤", "不可用", "不可见", "缺少原图", "无法获取", "获取失败", "页码超出", "超过 128 mib", "动态作品", "原图来源不匹配", "无效任务", "无效的页序", "无权", "deleted", "not found", "gone", "forbidden", "unavailable", "removed", "private"]) {
      if (low.includes(perm) || raw.includes(perm)) return true;
    }
    return false;
  }

  function renderDownloadQueueCards(container, dialogRef = activeSettingsDialog) {
    if (!container) return;
    const refresh = () => renderDownloadQueueCards(container, dialogRef);
    const toast = msg => showSettingsFeedback(dialogRef, msg);

    if (!state.started) {
      container.replaceChildren(
        settingsGroup("下载任务", [
          settingsRow(
            "在线引擎尚未启动",
            "进入在线模式或手动打开队列后可查看并恢复未完成的下载任务",
            hostAction("打开下载管理", async () => {
              if (await start()) {
                await poll();
                refresh();
              }
            }, "is-primary")
          ),
        ])
      );
      return;
    }

    const totalTasks = state.tasks.length;
    const activeTasks = state.tasks.filter(live).length;
    const pausedTasks = state.tasks.filter(t => t.state === "paused").length;
    const doneTasks = state.tasks.filter(t => t.state === "done").length;
    const skippedTasks = state.tasks.filter(t => t.state === "skipped").length;
    const dupTasks = state.tasks.filter(t => t.state === "duplicate").length;
    const failedTasks = state.tasks.filter(t => t.state === "failed").length;
    const unfetchableTasks = state.tasks.filter(isUnfetchableTask).length;
    const trashTasks = state.tasks.filter(t => t.state === "trash").length;
    const issueTasks = dupTasks + failedTasks + trashTasks;
    const clearableIssues = dupTasks + unfetchableTasks;
    const finishedCount = doneTasks + skippedTasks;

    const hero = el("div", "settings-row ol-dl-hero");
    const stats = el("div", "ol-dl-stats host-num");
    const metric = (label, count, tone) => {
      const cell = el("div", count ? tone : "");
      cell.append(el("span", "", label), el("strong", "", String(count)));
      return cell;
    };
    stats.append(
      metric("进行中", activeTasks, "is-active"),
      metric("已暂停", pausedTasks, ""),
      metric("待处理", issueTasks, "is-warn"),
      metric("已完成", doneTasks, "")
    );
    hero.append(stats);

    // Only show progress while work is pending. Terminal results are listed
    // once in the summary and in the corresponding work's page list.
    const progress = (done, count) => {
      const bar = el("progress", "ol-dl-progress");
      bar.max = count;
      bar.value = done;
      bar.setAttribute("aria-label", "已完成页数");
      return bar;
    };
    if (activeTasks || pausedTasks) hero.append(progress(doneTasks, totalTasks - skippedTasks));

    const toolbar = el("div", "ol-dl-toolbar");
    const batch = (label, count, fn, tone = "") => {
      if (!count) return;
      const b = hostAction(label, fn, tone);
      b.title = label + "（" + count + " 项）";
      toolbar.append(b);
    };
    batch("全部暂停", activeTasks, () => job("pause"));
    batch("全部继续", pausedTasks, () => job("resume"));
    batch("重试失败", failedTasks, async () => {
      const res = await api("downloads/retry-failed", {});
      await poll();
      toast("已重新加入 " + (Number(res?.retried) || 0) + " 项任务");
    }, "is-primary");
    const clearLabel = dupTasks && unfetchableTasks ? "清理重复和失效项" : dupTasks ? "清理重复项" : "清理失效项";
    batch(clearLabel, clearableIssues, async () => {
      const res = await api("downloads/clear-issues", {});
      await poll();
      toast("已清理 " + (Number(res?.cleared) || 0) + " 条记录");
    }, "is-danger");
    batch(skippedTasks ? "清理历史记录" : "清理已完成", finishedCount, async () => {
      await job("clear");
      toast("已清理下载记录");
    });
    if (toolbar.childElementCount) hero.append(toolbar);

    const sections = [settingsGroup("队列总览", [hero])];

    if (!totalTasks) {
      sections.push(
        settingsGroup("下载任务", [
          settingsRow("当前没有下载任务", "在在线图库保存或收藏作品后，下载进度会按状态分区显示在这里"),
        ])
      );
      container.replaceChildren(...sections);
      return;
    }

    // Group jobs by work and bucket into 3 clear categories:
    // 1. 进行中与已暂停  2. 异常与重复（统一归类重复 + 无法获取/失败 + 已回收）  3. 已完成与已放弃
    const workMap = new Map();
    for (const t of state.tasks) {
      const k = uid(t);
      if (!workMap.has(k)) workMap.set(k, []);
      workMap.get(k).push(t);
    }

    const activeCards = [];
    const issueCards = [];
    const doneCards = [];

    const buildWorkCard = (key, list, defaultExpand) => {
      list.sort((a, b) => a.page - b.page);
      const t = list[0];
      const submitted = list.length;
      const done = list.filter(x => x.state === "done").length;
      const skipped = list.filter(x => x.state === "skipped").length;
      const dup = list.filter(x => x.state === "duplicate").length;
      const unfetch = list.filter(isUnfetchableTask).length;
      const retryFail = list.filter(x => x.state === "failed" && !isUnfetchableTask(x)).length;
      const trash = list.filter(x => x.state === "trash").length;
      const running = list.filter(live).length;
      const paused = list.filter(x => x.state === "paused").length;
      const hasIssues = dup + unfetch + retryFail + trash > 0;

      const card = el("div", "settings-row ol-dl-work");
      const top = el("button", "ol-dl-summary");
      top.type = "button";
      const info = el("span", "ol-dl-info");
      const title = el("span", "settings-label", t.title || ("#" + t.remote));
      title.title = title.textContent;
      const pages = submitted < t.total ? "已选 " + submitted + " / " + t.total + " 页" : submitted + " 页";
      const source = sources[t.site] || t.site;
      info.append(title, el("span", "ol-dl-source host-num", source + " · " + pages));
      const details = el("span", "ol-dl-status host-num");
      for (const [label, count, tone] of [
        ["完成", done, "ok"], ["下载中", running, "active"], ["暂停", paused, "warn"],
        ["重复", dup, "warn"], ["失效", unfetch, "danger"], ["失败", retryFail, "danger"],
        ["已回收", trash, "warn"], ["已放弃", skipped, "neutral"],
      ]) {
        if (count) details.append(el("span", "is-" + tone, submitted === 1 ? label : label + " " + count));
      }
      top.append(info, details, albumIconNode("chevron", 16));
      card.append(top);
      if ((running || paused) && submitted > 1) card.append(progress(done, submitted));

      const renderPages = () => {
        const pageBox = el("div", "ol-task-pages");
        for (const item of list) {
          const line = el("div", "ol-task-page-row");
          const meta = el("div", "ol-task-page-meta");
          const itemUnfetch = isUnfetchableTask(item);
          let stText = stateLabels[item.state] || item.state;
          let stTone = "neutral";
          if (item.state === "done") stTone = "ok";
          else if (live(item)) stTone = "active";
          else if (item.state === "duplicate" || item.state === "paused" || item.state === "trash") stTone = "warn";
          else if (item.state === "failed") { stText = itemUnfetch ? "无法获取" : "网络失败"; stTone = "danger"; }
          meta.append(el("span", "host-num", "第 " + (item.page + 1) + " 页"), el("span", "is-" + stTone, stText));
          const acts = el("div", "ol-task-page-actions");
          if (live(item)) acts.append(hostAction("暂停", () => job("pause", item.id)));
          if (["paused", "failed"].includes(item.state)) {
            acts.append(hostAction(item.state === "paused" ? "继续" : "重试", () => job("retry", item.id), "is-primary"));
          }
          if (item.existing) {
            acts.append(hostAction(
              item.state === "duplicate" ? "查看已有" : "本地查看",
              () => locateWork({ id: item.existing, workId: item.workId })
            ));
          }
          if (item.state === "duplicate") acts.append(hostAction("仍然保存", () => job("force", item.id), "is-primary"));
          if (item.state === "trash") {
            acts.append(
              hostAction("恢复", async () => {
                const p = await HostLibrary.json("/v1/photos/" + encodeURIComponent(item.existing));
                await change("restore", [p], { pageOnly: true });
                await job("skip", item.id);
              }, "is-primary"),
              hostAction("重新下载", () => job("redownload", item.id))
            );
          }
          if (["duplicate", "failed", "trash", "paused"].includes(item.state)) {
            acts.append(hostAction("放弃", () => job("skip", item.id), "is-danger"));
          }
          line.append(meta, acts);
          if (item.error && item.error !== stText) line.append(el("span", "ol-task-page-err", item.error));
          pageBox.append(line);
        }
        return pageBox;
      };

      const expanded = openQueueKeys.has(key) || (defaultExpand && !openQueueKeys.has("closed:" + key));
      top.setAttribute("aria-expanded", String(expanded));
      if (expanded) card.append(renderPages());
      top.onclick = () => {
        const show = top.getAttribute("aria-expanded") !== "true";
        top.setAttribute("aria-expanded", String(show));
        openQueueKeys.delete(key);
        openQueueKeys.delete("closed:" + key);
        if (show) {
          openQueueKeys.add(key);
          const pages = renderPages();
          card.append(pages);
          if (!reduceMotion()) pages.animate([{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], { duration: 180, easing: "ease-out" });
        } else {
          if (defaultExpand) openQueueKeys.add("closed:" + key);
          card.querySelector(".ol-task-pages")?.remove();
        }
      };

      if (running > 0 || paused > 0) activeCards.push(card);
      else if (hasIssues) issueCards.push(card);
      else doneCards.push(card);
    };

    for (const [key, list] of workMap) {
      const hasActive = list.some(x => live(x) || x.state === "paused");
      const hasIssue = list.some(x => ["duplicate", "failed", "trash"].includes(x.state));
      buildWorkCard(key, list, !hasActive && hasIssue);
    }

    if (activeCards.length) {
      sections.push(settingsGroup(`下载队列 · ${activeCards.length}`, activeCards));
    }
    if (issueCards.length) {
      sections.push(settingsGroup(`待处理 · ${issueCards.length}`, issueCards));
    }
    if (doneCards.length) {
      const limit = 4;
      let shown = doneCards;
      if (!dlDoneExpanded && doneCards.length > limit + 1) {
        shown = [
          ...doneCards.slice(0, limit),
          settingsRow(`还有 ${doneCards.length - limit} 条记录`, "", hostAction("展开全部", () => {
            dlDoneExpanded = true;
            refresh();
          })),
        ];
      } else if (dlDoneExpanded && doneCards.length > limit + 1) {
        shown = [
          ...doneCards,
          settingsRow(`共 ${doneCards.length} 条记录`, "", hostAction("收起列表", () => {
            dlDoneExpanded = false;
            refresh();
          })),
        ];
      }
      sections.push(settingsGroup(`已结束 · ${doneCards.length}`, shown));
    }
    container.replaceChildren(...sections);
  }

  async function poll() {
    if (!state.started || refreshing) return;
    refreshing = true;
    clearTimeout(saveTimer);
    try {
      const { tasks } = await api("downloads/list");
      const changed = JSON.stringify(tasks) !== JSON.stringify(state.tasks);
      state.tasks = tasks;
      syncDownloadIndicators();
      if (changed) {
        const ids = new Set(tasks.map(uid));
        if (state.tab === "favorites" && state.active) void loadFavorites();
        else if (state.tab !== "tags") await statuses(state.rows.filter(r => ids.has(uid(r))));
        state.changed = true;
        if (!state.active) window.dispatchEvent(new Event("imtage-library-refresh"));
        const dlList = $("ol-settings-queue");
        if (dlList?.isConnected) renderDownloadQueueCards(dlList, activeSettingsDialog);
      }
    } catch (e) {
      hint(e.message);
    } finally {
      refreshing = false;
      if (state.tasks.some(live) || state.pending.size) {
        saveTimer = setTimeout(poll, 900);
        state.pending.clear();
      }
    }
  }

  window.addEventListener("imtage-online-auth", async event => {
    const detail = event.detail || {};
    if (detail.opened || detail.retrying) {
      if (activeSettingsDialog?.isConnected) {
        showSettingsFeedback(activeSettingsDialog, detail.retrying
          ? "登录页未能连接，正在尝试备用直连线路…"
          : "请在 Pixiv 登录窗口完成授权");
      }
      return;
    }
    if (detail.ok) {
      try {
        state.cfg = await api("config");
        if (state.active) {
          if (state.tab === "tags") void loadOnlineTags(true);
          else reset();
        } else {
          state.feeds.clear();
        }
      } catch {}
      const msg = detail.webError
        ? "Pixiv 应用已登录，网页会话未保存。" + detail.webError
        : detail.webSession
          ? "Pixiv 登录成功，网页会话已加密保存"
          : detail.awaitingWeb
            ? "Pixiv 应用已登录，可在登录窗口继续确认网页会话"
            : "Pixiv 应用已登录";
      if (activeSettingsDialog?.isConnected && ["settings-online-tab", "settings-network-tab"].includes(activeSettingsTabId)) {
        await settings(activeSettingsDialog, activeSettingsTabId);
        showSettingsFeedback(activeSettingsDialog, msg);
      } else {
        hint(msg);
      }
    } else if (detail.error) {
      if (activeSettingsDialog?.isConnected && ["settings-online-tab", "settings-network-tab"].includes(activeSettingsTabId)) {
        showSettingsFeedback(activeSettingsDialog, "Pixiv 登录失败：" + detail.error);
      } else {
        hint("Pixiv 登录失败：" + detail.error);
      }
    }
  });

  function copyWithToast(dialog, label, text) {
    return async () => {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showSettingsFeedback(dialog, "已复制" + label);
      } catch {
        showSettingsFeedback(dialog, "复制失败，请检查剪贴板权限");
      }
    };
  }

  function buildOnlineRootRow(dialog, cfg, onUpdated) {
    const acts = el("div", "host-choices");
    if (cfg.root) {
      acts.append(hostAction("复制路径", copyWithToast(dialog, "下载根目录", cfg.root)));
    }
    acts.append(hostAction("更改位置…", async () => {
      const next = await api("config", { pick: true });
      if (next.cancelled) return;
      state.cfg = next;
      state.tasks = [];
      await onUpdated?.();
      showSettingsFeedback(dialog, "已更新下载根目录");
    }, "is-primary"));
    const row = settingsRow(
      "imTageOL 根目录",
      cfg.root || "首次保存作品时将提示选择父目录",
      acts
    );
    row.querySelector(".settings-detail")?.classList.add("host-mono");
    return row;
  }

  function settingsMultiRatingRow(dialog, cfg) {
    let cur = normRatings(cfg);
    const btn = el("button", "settings-row");
    btn.type = "button";
    btn.id = "ol-setting-ratings";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    const left = el("div");
    left.append(el("span", "settings-label", "内容分级"));
    const right = el("span", "settings-current");
    const valSpan = el("span", "", ratingSummary(cur));
    const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chev.setAttribute("aria-hidden", "true");
    chev.setAttribute("viewBox", "0 0 16 20");
    chev.innerHTML = '<path d="m4 7 4-4 4 4m-8 6 4 4 4-4"/>';
    right.append(valSpan, chev);
    btn.append(left, right);
    btn.onclick = e => {
      if (e.detail > 0) btn.blur();
      cur = normRatings(state.cfg);
      window.AlbumPopover.open({
        anchor: btn,
        label: "内容分级（可多选）",
        container: dialog,
        items: ratingTiers.map(([value, text]) => ({
          label: text,
          multi: true,
          checked: cur.includes(value),
          run() {
            const has = cur.includes(value);
            if (has && cur.length <= 1) {
              showSettingsFeedback(dialog, "至少需要保留一个内容分级");
              return null;
            }
            cur = has
              ? cur.filter(k => k !== value)
              : ratingOrder.filter(k => k === value || cur.includes(k));
            valSpan.textContent = ratingSummary(cur);
            const requested = cur;
            commitFilterChange({ ratings: cur }, msg => showSettingsFeedback(dialog, msg)).then(ok => {
              if (ok || cur !== requested) return;
              cur = normRatings(state.cfg);
              valSpan.textContent = ratingSummary(cur);
              if (btn.getAttribute("aria-expanded") === "true") window.AlbumPopover.close(false);
            });
            return !has;
          },
        })),
      });
    };
    return btn;
  }

  function settingsAiRow(dialog, cfg) {
    const group = el("div", "ol-ai-options");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", "AI 作品");
    for (const [value, text] of aiChoices) {
      const label = el("label");
      const radio = el("input");
      radio.type = "radio";
      radio.name = "ol-ai-filter";
      radio.value = value;
      radio.checked = value === (cfg.ai || "");
      radio.onchange = async () => {
        const ok = await commitFilterChange({ ai: value }, msg => showSettingsFeedback(dialog, msg));
        if (!ok && radio.checked) {
          for (const opt of group.querySelectorAll("input")) opt.checked = opt.value === (state.cfg.ai || "");
        }
      };
      label.append(radio, el("span", "", text));
      group.append(label);
    }
    const row = settingsRow("AI 作品", "", group);
    row.title = "以图源标记为准";
    return row;
  }

  async function settings(dialog, id) {
    activeSettingsDialog = dialog;
    activeSettingsTabId = id;
    const handledTabs = [
      "settings-browsing-tab",
      "settings-host-tab",
      "settings-online-tab",
      "settings-network-tab",
      "settings-downloads-tab",
    ];
    if (!handledTabs.includes(id)) return;
    try {
      await filterSave;
      const cfg = await api("config");
      state.cfg = { ...state.cfg, ...cfg };
      if (!dialog.isConnected) return;

      const savePatch = async (patch, successMsg, needsReset = true) => {
        try {
          state.cfg = await api("config", { ...patch, save: true });
          if ("route" in patch || patch.disabled?.includes("pixiv") || patch.clearPixiv ||
              "token" in patch || "refresh" in patch || "clientId" in patch || "clientSecret" in patch) {
            window.ipc?.postMessage("online:cancel-login");
          }
          if (needsReset) {
            refreshFilteredWorks();
          } else if (state.tab === "tags") {
            renderTagsWorkspace();
          }
          await settings(dialog, id);
          if (successMsg) showSettingsFeedback(dialog, successMsg);
          return true;
        } catch (e) {
          showSettingsFeedback(dialog, e.message);
          return false;
        }
      };

      // 1. 通用与浏览 -> 在线画质与动图扩展分组
      if (id === "settings-browsing-tab") {
        const slot = dialog.querySelector("#settings-browsing-online-slot");
        if (!slot) return;
        slot.replaceChildren(
          settingsGroup("在线画质与动图", [
            settingsSelectRow(dialog, "缩略图画质", cfg.route === "nosni"
              ? "无代理直连时，Yande.re 和 Safebooru 优先使用轻量缩略图，打开作品后再加载大图"
              : "标准画质更省流量", qualityChoices, cfg.thumbQuality || "hd", value => {
              void savePatch({ thumbQuality: value }, "缩略图画质 · " + labelOf(qualityChoices, value));
            }),
            settingsSwitchRow(
              "悬停播放动图",
              "鼠标移到动图上时循环播放",
              cfg.hoverMotion !== false,
              value => commitFilterChange({ hoverMotion: value }, msg => showSettingsFeedback(dialog, msg), false)
            ),
          ])
        );
        return;
      }

      // 2. 存储与共享 -> 在线保存目录槽位
      if (id === "settings-host-tab") {
        const slot = dialog.querySelector("#settings-host-online-slot");
        if (!slot) return;
        slot.replaceChildren(
          settingsGroup("在线保存目录", [
            buildOnlineRootRow(dialog, cfg, () => settings(dialog, id)),
          ])
        );
        return;
      }

      // 3. 下载管理（总览 + 3 分区进度队列 + 保存位置）
      if (id === "settings-downloads-tab") {
        const panel = dialog.querySelector("#settings-downloads");
        if (!panel) return;
        const queueContainer = el("div", "ol-dl-section-stack");
        queueContainer.id = "ol-settings-queue";
        const storageGroup = settingsGroup("保存位置与规则", [
          buildOnlineRootRow(dialog, cfg, () => settings(dialog, id)),
          settingsRow(
            "下载与入库",
            "同时下载 2 页原图。关闭窗口后暂停，重启后可手动继续。在「文件夹与导入」中可开启自动标注"
          ),
        ]);
        panel.replaceChildren(queueContainer, storageGroup);
        renderDownloadQueueCards(queueContainer, dialog);
        if (state.started) void poll();
        return;
      }

      // 4. 图源与筛选（多选内容分级 + AI 筛选 + 全局排除标签 + 图源开关）
      if (id === "settings-online-tab") {
        const panel = dialog.querySelector("#settings-online");
        if (!panel) return;
        const disabled = new Set(cfg.disabled || []);
        const sourceRows = Object.entries(sources).map(([key, name]) => {
          let extra = null;
          if (key === "pixiv") extra = statusBadge(cfg.pixiv ? "已登录" : "公开排行", cfg.pixiv ? "ok" : "neutral");
          else if (key === "danbooru" && cfg.danbooru) extra = statusBadge("已配密钥", "ok");
          const toggleSource = enabled => commitFilterChange(current => {
            const next = new Set(current.disabled || []);
            if (enabled) next.delete(key); else next.add(key);
            return { disabled: [...next] };
          }, msg => showSettingsFeedback(dialog, msg));
          return settingsSwitchRow(name, sourceDescriptions[key], !disabled.has(key), toggleSource, extra);
        });

        const filterRows = [
          settingsMultiRatingRow(dialog, cfg),
          settingsAiRow(dialog, cfg),
        ];

        {
          const excludedList = Array.isArray(cfg.excludedTags) ? cfg.excludedTags : [];
          const exclCard = el("div", "settings-row source-card ol-excl-card");
          const head = el("div", "source-card-head");
          const titleWrap = el("div", "source-card-title");
          titleWrap.append(el("span", "settings-label", "屏蔽标签"));
          if (excludedList.length) titleWrap.append(el("span", "ol-excl-count host-num", String(excludedList.length)));
          const acts = el("div", "source-card-actions");
          if (excludedList.length) {
            acts.append(hostAction("清空", () => savePatch({ excludedTags: [] }, "已清空屏蔽标签"), "is-danger"));
          }
          head.append(titleWrap, acts);
          exclCard.append(head);

          if (excludedList.length) {
            const chips = el("div", "ol-excl-chips");
            for (const tag of excludedList) {
              const chip = el("span", "ol-excl-chip");
              const name = el("span", "", tag);
              name.title = tag;
              chip.append(name);
              const rem = el("button");
              rem.type = "button";
              rem.setAttribute("aria-label", "取消屏蔽「" + tag + "」");
              rem.append(albumIconNode("x", 12));
              action(rem, () => savePatch({ removeExcludedTag: tag }, "已取消屏蔽「" + tag + "」"));
              chip.append(rem);
              chips.append(chip);
            }
            exclCard.append(chips);
          }

          const addWrap = el("div", "ol-excl-add");
          const addInput = el("input", "ol-settings-input");
          addInput.type = "text";
          addInput.autocomplete = "off";
          addInput.placeholder = "输入标签，按回车添加";
          addInput.setAttribute("aria-label", "添加屏蔽标签");
          const sugBox = el("div", "ol-excl-suggest");
          sugBox.hidden = true;
          let exclSugTimer = 0;

          const commitAdd = async rawVal => {
            const term = String(rawVal ?? addInput.value).trim();
            if (!term || addInput.readOnly) return;
            clearTimeout(exclSugTimer);
            sugBox.hidden = true;
            addInput.readOnly = true;
            const ok = await savePatch({ addExcludedTag: term }, "已屏蔽「" + term + "」", false);
            addInput.readOnly = false;
            if (ok) pruneExcludedWorks();
          };
          const addButton = hostAction("添加", () => commitAdd(), "is-primary");
          addButton.disabled = true;
          addInput.addEventListener("input", () => {
            clearTimeout(exclSugTimer);
            const q = addInput.value.trim();
            addButton.disabled = !q;
            if (!q || !state.started) { sugBox.hidden = true; return; }
            exclSugTimer = setTimeout(async () => {
              try {
                const list = await api("suggest", { q });
                if (document.activeElement !== addInput || q !== addInput.value.trim() || addInput.readOnly) return;
                sugBox.replaceChildren();
                for (const t of list.slice(0, 8)) {
                  const b = el("button");
                  b.type = "button";
                  b.append(el("span", "", t.name), el("small", "", t.id));
                  b.onpointerdown = e => e.preventDefault();
                  b.onclick = () => { void commitAdd(t.id || t.name); };
                  sugBox.append(b);
                }
                sugBox.hidden = !list.length;
              } catch { sugBox.hidden = true; }
            }, 150);
          });
          addInput.addEventListener("keydown", e => {
            if (e.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              void commitAdd();
            } else if (e.key === "Escape") {
              sugBox.hidden = true;
            }
          });
          addInput.addEventListener("blur", () => setTimeout(() => { sugBox.hidden = true; }, 140));
          addWrap.append(addInput, addButton, sugBox);
          exclCard.append(addWrap);
          filterRows.push(exclCard);
        }

        const goAccountBtn = hostAction("账号与网络 →", () => window.AlbumSettings?.switchTab?.("settings-network-tab"));
        panel.replaceChildren(
          settingsGroup("内容筛选", filterRows),
          settingsGroup("启用图源", sourceRows, goAccountBtn)
        );
        return;
      }

      // 5. 账号与网络（站点账号 + 代理 / 镜像）
      const panel = dialog.querySelector("#settings-network");
      if (!panel) return;

      const accountRows = [];
      {
        const pixCard = el("div", "settings-row source-card");
        const head = el("div", "source-card-head");
        const titleWrap = el("div", "source-card-title");
        const pixStatusText = cfg.pixiv
          ? (cfg.pixivUser ? "已登录 · " + cfg.pixivUser : "已登录")
          : "公开排行";
        titleWrap.append(
          el("span", "settings-label", "Pixiv"),
          statusBadge(pixStatusText, cfg.pixiv ? "ok" : "neutral")
        );
        if (cfg.pixiv && cfg.pixivWeb) titleWrap.append(statusBadge("R-18 发现就绪", "active"));
        if (cfg.oauth) titleWrap.append(statusBadge("自定义 OAuth", "neutral"));

        let inToken, inCid, inCsec, inRef;
        const launchPixivWebLogin = async () => {
          if (cfg.disabled?.includes("pixiv")) {
            showSettingsFeedback(dialog, "请先在「启用图源」中打开 Pixiv");
            return;
          }
          const typedCid = inCid?.value.trim() || "";
          const typedCsec = inCsec?.value.trim() || "";
          if (typedCid) {
            const patch = { clientId: typedCid };
            if (typedCsec) patch.clientSecret = typedCsec;
            const ok = await savePatch(patch, null, false);
            if (!ok) return;
          }
          try {
            if (!await start()) return;
            showSettingsFeedback(dialog, state.cfg.route === "nosni"
              ? "正在为 Pixiv 登录页选择直连线路…"
              : "正在打开 Pixiv 登录窗口…");
            window.ipc.postMessage("online:login");
          } catch (error) {
            showSettingsFeedback(dialog, error.message || "无法打开 Pixiv 登录窗口");
          }
        };

        const acts = el("div", "source-card-actions");
        acts.append(hostAction(cfg.pixiv && !cfg.pixivWeb ? "重新网页登录" : "网页登录", launchPixivWebLogin, "is-primary"));
        if (cfg.pixiv || cfg.oauth || cfg.pixivWeb) {
          acts.append(hostAction("退出登录", () => savePatch({ clearPixiv: true }, "已清除 Pixiv 登录凭据"), "is-danger"));
        }
        acts.append(hostAction(expandedOnlineCard === "pixiv" ? "收起" : "高级凭据", () => {
          expandedOnlineCard = expandedOnlineCard === "pixiv" ? "" : "pixiv";
          void settings(dialog, id);
        }));
        head.append(titleWrap, acts);
        const pixDetail = cfg.pixiv && !cfg.pixivWeb
          ? "已登录 Pixiv App 接口；若需在「仅成人内容」下解锁 Pixiv 网页 R-18 发现，可点击「重新网页登录」补获网页会话"
          : "凭据由 Windows DPAPI 仅限当前用户加密保管；一键网页登录即可解锁推荐、最新、搜索、画师与 R-18 发现";
        pixCard.append(head, el("span", "settings-detail", pixDetail));

        if (expandedOnlineCard === "pixiv") {
          const form = el("div", "ol-settings-form");
          const mkField = (lbl, type, ph, fieldId = "") => {
            const wrap = el("div", "ol-field-row");
            wrap.append(el("span", "ol-field-label", lbl));
            const inp = el("input", "ol-settings-input");
            if (fieldId) inp.id = fieldId;
            inp.type = type;
            inp.autocomplete = "off";
            inp.placeholder = ph;
            wrap.append(inp);
            return [wrap, inp];
          };
          const [fCid, cidInput] = mkField("自定义 OAuth 客户端 ID（可选）", "text", cfg.oauth ? "已覆盖默认配置，留空保留" : "留空使用内置客户端", "ol-pixiv-cid");
          const [fCsec, csecInput] = mkField("自定义 OAuth 客户端密钥（可选）", "password", "留空使用内置密钥");
          const [fRef, refInput] = mkField("刷新令牌（Refresh Token）", "password", "可选；通常由「网页登录」自动获取");
          const [fToken, tokInput] = mkField("访问令牌（Access Token）", "password", "可选；直接填写有效访问令牌");
          inCid = cidInput; inCsec = csecInput; inRef = refInput; inToken = tokInput;

          const foot = el("div", "ol-settings-actions");
          foot.append(
            hostAction("取消", () => { expandedOnlineCard = ""; void settings(dialog, id); }),
            hostAction("保存凭据", async () => {
              const patch = {};
              if (inToken.value.trim()) patch.token = inToken.value.trim();
              if (inCid.value.trim()) patch.clientId = inCid.value.trim();
              if (inCsec.value.trim()) patch.clientSecret = inCsec.value.trim();
              if (inRef.value.trim()) patch.refresh = inRef.value.trim();
              if (!Object.keys(patch).length) { showSettingsFeedback(dialog, "未填写新的凭据"); return; }
              expandedOnlineCard = "";
              await savePatch(patch, "Pixiv 凭据已加密保存");
            }, "is-primary")
          );
          form.append(
            el("div", "ol-settings-divider", "高级：手动覆盖 OAuth 或令牌"),
            fCid, fCsec, fRef, fToken,
            foot
          );
          pixCard.append(form);
        }
        accountRows.push(pixCard);
      }

      {
        const danCard = el("div", "settings-row source-card");
        const head = el("div", "source-card-head");
        const titleWrap = el("div", "source-card-title");
        titleWrap.append(
          el("span", "settings-label", "Danbooru"),
          statusBadge(cfg.danbooru ? "已保存凭据" : "匿名浏览", cfg.danbooru ? "ok" : "neutral")
        );
        const acts = el("div", "source-card-actions");
        if (cfg.danbooru) {
          acts.append(hostAction("清除凭据", () => savePatch({ clearDan: true }, "已清除 Danbooru 凭据"), "is-danger"));
        }
        acts.append(hostAction(expandedOnlineCard === "danbooru" ? "收起" : "配置凭据", () => {
          expandedOnlineCard = expandedOnlineCard === "danbooru" ? "" : "danbooru";
          void settings(dialog, id);
        }));
        head.append(titleWrap, acts);
        danCard.append(head, el("span", "settings-detail", "可选配置账号用户名与 API 密钥，用于提升请求限额与检索能力"));
        if (expandedOnlineCard === "danbooru") {
          const form = el("div", "ol-settings-form");
          const w1 = el("div", "ol-field-row"), inLogin = el("input", "ol-settings-input");
          inLogin.autocomplete = "off"; inLogin.placeholder = "Danbooru 用户名";
          w1.append(el("span", "ol-field-label", "用户名"), inLogin);
          const w2 = el("div", "ol-field-row"), inKey = el("input", "ol-settings-input");
          inKey.type = "password"; inKey.autocomplete = "off"; inKey.placeholder = "API 密钥（留空保留已存密钥）";
          w2.append(el("span", "ol-field-label", "API 密钥"), inKey);
          const foot = el("div", "ol-settings-actions");
          foot.append(
            hostAction("取消", () => { expandedOnlineCard = ""; void settings(dialog, id); }),
            hostAction("保存凭据", async () => {
              const patch = {};
              if (inLogin.value.trim()) patch.login = inLogin.value.trim();
              if (inKey.value.trim()) patch.key = inKey.value.trim();
              if (!Object.keys(patch).length) { showSettingsFeedback(dialog, "未填写新的凭据"); return; }
              expandedOnlineCard = "";
              await savePatch(patch, "Danbooru 凭据已加密保存");
            }, "is-primary")
          );
          form.append(w1, w2, foot);
          danCard.append(form);
        }
        accountRows.push(danCard);
      }

      const netRows = [
        settingsSelectRow(dialog, "连接方式", "无代理直连支持 Pixiv 网页登录。通过加密 DNS 选址，优先使用 HTTP/3 或免 SNI，必要时改用常规 HTTPS（实验）", routeChoices, cfg.route, value => {
          if (value === "custom" && !cfg.proxySet) {
            expandedOnlineCard = "proxy";
            void settings(dialog, id);
            showSettingsFeedback(dialog, "请先填写并保存代理地址");
            return;
          }
          void savePatch({ route: value }, "已切换为" + labelOf(routeChoices, value));
        }),
      ];

      {
        const proxyCard = el("div", "settings-row source-card");
        const head = el("div", "source-card-head");
        const titleWrap = el("div", "source-card-title");
        titleWrap.append(
          el("span", "settings-label", "指定代理地址"),
          statusBadge(cfg.proxySet ? "已加密保存" : "未配置", cfg.proxySet ? "ok" : "neutral")
        );
        const acts = el("div", "source-card-actions");
        if (cfg.proxySet) {
          acts.append(hostAction("清除", () => savePatch({ clearProxy: true }, "已清除代理地址"), "is-danger"));
        }
        acts.append(hostAction(expandedOnlineCard === "proxy" ? "收起" : "配置…", () => {
          expandedOnlineCard = expandedOnlineCard === "proxy" ? "" : "proxy";
          void settings(dialog, id);
        }));
        head.append(titleWrap, acts);
        proxyCard.append(head, el("span", "settings-detail", "支持 http:// 或 socks5h:// 代理，仅用于在线图库请求"));
        if (expandedOnlineCard === "proxy") {
          const form = el("div", "ol-settings-form");
          const proxyInput = el("input", "ol-settings-input");
          proxyInput.type = "password";
          proxyInput.autocomplete = "off";
          proxyInput.placeholder = cfg.proxySet ? "输入新的代理地址以替换" : "例如 http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080";
          const foot = el("div", "ol-settings-actions");
          foot.append(
            hostAction("取消", () => { expandedOnlineCard = ""; void settings(dialog, id); }),
            hostAction("保存并启用", async () => {
              const val = proxyInput.value.trim();
              if (!val) { showSettingsFeedback(dialog, "请输入代理地址"); return; }
              expandedOnlineCard = "";
              await savePatch({ proxy: val, route: "custom" }, "代理地址已加密保存并启用");
            }, "is-primary")
          );
          form.append(proxyInput, foot);
          proxyCard.append(form);
        }
        netRows.push(proxyCard);
      }

      {
        const mirrorCard = el("div", "settings-row source-card");
        const head = el("div", "source-card-head");
        const titleWrap = el("div", "source-card-title");
        titleWrap.append(
          el("span", "settings-label", "自有图片镜像"),
          statusBadge(cfg.mirror ? "已启用" : "未配置", cfg.mirror ? "active" : "neutral")
        );
        const acts = el("div", "source-card-actions");
        if (cfg.mirror) {
          acts.append(hostAction("清除", () => savePatch({ mirror: "" }, "已清除图片镜像"), "is-danger"));
        }
        acts.append(hostAction(expandedOnlineCard === "mirror" ? "收起" : "配置…", () => {
          expandedOnlineCard = expandedOnlineCard === "mirror" ? "" : "mirror";
          void settings(dialog, id);
        }));
        head.append(titleWrap, acts);
        mirrorCard.append(
          head,
          el("span", "settings-detail" + (cfg.mirror ? " host-mono" : ""), cfg.mirror || "可选 HTTPS 镜像（/原站域名/资源路径）；带签名图片自动回退原站，列表与账号不经过镜像")
        );
        if (expandedOnlineCard === "mirror") {
          const form = el("div", "ol-settings-form");
          const mirrorInput = el("input", "ol-settings-input");
          mirrorInput.type = "url";
          mirrorInput.value = cfg.mirror || "";
          mirrorInput.placeholder = "https://your-mirror.example.com";
          const foot = el("div", "ol-settings-actions");
          foot.append(
            hostAction("取消", () => { expandedOnlineCard = ""; void settings(dialog, id); }),
            hostAction("保存镜像", async () => {
              expandedOnlineCard = "";
              await savePatch({ mirror: mirrorInput.value.trim() }, mirrorInput.value.trim() ? "图片镜像已保存" : "已清除图片镜像");
            }, "is-primary")
          );
          form.append(mirrorInput, foot);
          mirrorCard.append(form);
        }
        netRows.push(mirrorCard);
      }

      panel.replaceChildren(
        settingsGroup("站点账号", accountRows),
        settingsGroup("网络连接", netRows)
      );
    } catch (e) {
      const targetPanel = dialog.querySelector(
        id === "settings-downloads-tab" ? "#settings-downloads"
        : id === "settings-network-tab" ? "#settings-network"
        : id === "settings-online-tab" ? "#settings-online"
        : null
      );
      if (targetPanel) targetPanel.replaceChildren(settingsGroup("在线图库", [settingsRow("读取设置失败", e.message)]));
    }
  }

  document.addEventListener("keydown", e => {
    if (!state.active || document.querySelector("dialog[open]") || window.AlbumPopover?.isOpen?.() || e.isComposing) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "f") {
      e.preventDefault();
      setSearchOpen(true, true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k === "r") {
      e.preventDefault();
      if (state.tab === "tags") void loadOnlineTags(true);
      else reset();
      return;
    }
    if (e.key === "Escape") {
      if (!suggest.hidden) { showSuggest(false); return; }
      if (state.tab === "tags" && (state.tagsState.draft.include.length || state.tagsState.draft.exclude.length)) {
        state.tagsState.draft = { include: [], exclude: [] };
        renderTagsWorkspace();
        return;
      }
      if (state.selectMode || state.selected.size) { state.selectMode = false; state.selected.clear(); render(); return; }
      if (state.searchOpen || state.q || state.artistId) {
        const had = Boolean(state.q || state.artistId);
        const ret = state.tagsReturn;
        state.tagsReturn = null;
        state.q = input.value = "";
        state.artistId = 0;
        setSearchOpen(false);
        if (ret) {
          state.tab = "tags";
          reset();
          requestAnimationFrame(() => { screen.scrollTop = ret.scroll || 0; });
          return;
        }
        if (had) reset();
      }
    }
  });

  window.ImtageOnline = {
    settings,
    syncSettingsDot,
    switchMode,
    navigate,
    isActive: () => state.active,
    tab: () => state.tab,
  };
})();
