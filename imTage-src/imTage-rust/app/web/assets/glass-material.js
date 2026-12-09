/* Shared UI primitives, reduced-motion cache, and pointer-tracking specular sheen for frosted glass. */
(() => {
  "use strict";

  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  let sysReduced = motionQuery.matches;
  motionQuery.addEventListener("change", e => { sysReduced = e.matches; });
  const reduced = () => document.documentElement.dataset.reduce === "true" || sysReduced;

  const numFmt = new Intl.NumberFormat("zh-CN");
  const loadedSrcs = new Set();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const snap = value => Math.round(value * (window.devicePixelRatio || 1)) / (window.devicePixelRatio || 1);
  const fmtNum = n => numFmt.format(Number(n) || 0);

  function fmtBytes(bytes, { giB = false, emptyZero = false } = {}) {
    const b = Number(bytes);
    if (!Number.isFinite(b) || b <= 0) return emptyZero ? "" : "0 B";
    if (giB && b >= 1073741824) return (b / 1073741824).toFixed(2) + " GiB";
    if (b >= 1048576) return (b / 1048576).toFixed(1) + " MiB";
    if (b >= 1024) return (b / 1024).toFixed(1) + " KiB";
    return (giB ? fmtNum(Math.round(b)) : String(Math.round(b))) + " B";
  }

  function rememberSrc(src) {
    if (!src || loadedSrcs.has(src)) return;
    if (loadedSrcs.size >= 2000) loadedSrcs.delete(loadedSrcs.values().next().value);
    loadedSrcs.add(src);
  }
  const isSrcLoaded = src => Boolean(src && loadedSrcs.has(src));

  function makeVarSetter() {
    const written = new WeakMap();
    return (node, name, value) => {
      let cache = written.get(node);
      if (!cache) { cache = new Map(); written.set(node, cache); }
      if (cache.get(name) === value) return;
      cache.set(name, value);
      node.style.setProperty(name, value);
    };
  }

  function closeDialog(dialog) {
    if (!dialog.open || dialog.classList.contains("dialog-closing")) return;
    dialog.inert = true;
    if (reduced()) { dialog.close(); return; }
    dialog.classList.add("dialog-closing");
    setTimeout(() => { if (dialog.open) dialog.close(); }, 155);
  }

  function confirmDialog({
    title,
    message,
    confirmLabel,
    cancelLabel = "取消",
    container = document.body,
    dark = false,
    ariaLabel,
  }) {
    return new Promise(resolve => {
      let settled = false;
      const dialog = el("dialog", dark ? "av-confirm-dialog" : "album-filter-dialog");
      if (ariaLabel) dialog.setAttribute("aria-label", ariaLabel);
      const panel = el("div", dark ? "av-confirm-panel" : "album-filter-panel");
      const heading = el(dark ? "h3" : "h2", "", title);
      const desc = el("p", "", message);
      const actions = el("div", dark ? "av-confirm-actions" : "album-filter-footer album-dialog-actions");
      const cancelBtn = el("button", dark ? "av-confirm-btn" : "album-dialog-btn", cancelLabel);
      cancelBtn.type = "button";
      const okBtn = el("button", dark ? "av-confirm-btn av-confirm-danger" : "album-dialog-btn album-dialog-danger", confirmLabel);
      okBtn.type = "button";

      const finish = ok => {
        if (settled) return;
        settled = true;
        if (dark) { if (dialog.open) dialog.close(); }
        else closeDialog(dialog);
        resolve(ok);
      };
      cancelBtn.onclick = () => finish(false);
      okBtn.onclick = () => finish(true);
      let backdropDown = false;
      dialog.addEventListener("pointerdown", e => { backdropDown = e.target === dialog; });
      dialog.addEventListener("click", e => {
        if (backdropDown && e.target === dialog) finish(false);
        backdropDown = false;
      });
      dialog.addEventListener("cancel", e => {
        e.preventDefault();
        if (dark) e.stopPropagation();
        finish(false);
      });
      dialog.addEventListener("close", () => {
        dialog.remove();
        if (!settled) { settled = true; resolve(false); }
      }, { once: true });

      actions.append(cancelBtn, okBtn);
      panel.append(heading, desc, actions);
      dialog.append(panel);
      container.append(dialog);
      dialog.showModal();
      cancelBtn.focus({ preventScroll: true });
    });
  }

  // Pointer-tracking specular sheen for frosted glass surfaces.
  const selector = ".liquid-glass, #dock, #commands.search-morph";
  let current = null, lastX = 0, lastY = 0, raf = 0;

  function resolveTarget(node) {
    if (!node?.closest) return null;
    const hit = node.closest(selector);
    if (!hit) return null;
    if (hit.id === "dock") {
      return node.closest("#settings-button")
        ? hit.querySelector(".dock-settings-surface")
        : hit.querySelector(".dock-nav-surface");
    }
    return hit;
  }

  function flush() {
    raf = 0;
    if (!current || !current.isConnected || reduced()) {
      if (current) { current.style.setProperty("--glint-o", "0"); current = null; }
      return;
    }
    const r = current.getBoundingClientRect();
    if (!r.width || !r.height) return;
    current.style.setProperty("--gx", Math.round(lastX - r.left) + "px");
    current.style.setProperty("--gy", Math.round(lastY - r.top) + "px");
  }

  document.addEventListener("pointermove", e => {
    if (reduced()) return;
    const next = resolveTarget(e.target);
    if (next !== current) {
      if (current) current.style.setProperty("--glint-o", "0");
      current = next;
      if (current) current.style.setProperty("--glint-o", "1");
    }
    if (!current) return;
    lastX = e.clientX;
    lastY = e.clientY;
    if (!raf) raf = requestAnimationFrame(flush);
  }, { passive: true });

  document.addEventListener("pointerleave", () => {
    if (current) { current.style.setProperty("--glint-o", "0"); current = null; }
  });

  window.albumReducedMotion = reduced;
  window.AlbumUI = { el, clamp, snap, fmtNum, fmtBytes, isSrcLoaded, rememberSrc, makeVarSetter, closeDialog, confirmDialog };
})();
