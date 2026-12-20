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
      const dialog = el("dialog", dark ? "av-confirm-dialog liquid-glass" : "album-filter-dialog liquid-glass");
      if (dark) dialog.setAttribute("data-theme", "dark");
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

  /* ── Multi-Touch & Gesture Physics Primitives for Optical Materials ── */
  function touchDistance(p1, p2) {
    const x1 = p1.clientX ?? p1.x ?? 0;
    const y1 = p1.clientY ?? p1.y ?? 0;
    const x2 = p2.clientX ?? p2.x ?? 0;
    const y2 = p2.clientY ?? p2.y ?? 0;
    return Math.hypot(x2 - x1, y2 - y1);
  }

  function touchMidpoint(p1, p2, out = { x: 0, y: 0 }) {
    const x1 = p1.clientX ?? p1.x ?? 0;
    const y1 = p1.clientY ?? p1.y ?? 0;
    const x2 = p2.clientX ?? p2.x ?? 0;
    const y2 = p2.clientY ?? p2.y ?? 0;
    out.x = (x1 + x2) / 2;
    out.y = (y1 + y2) / 2;
    return out;
  }

  function touchPinchDelta(startP1, startP2, curP1, curP2) {
    const d0 = touchDistance(startP1, startP2);
    const d1 = touchDistance(curP1, curP2);
    const m0 = touchMidpoint(startP1, startP2);
    const m1 = touchMidpoint(curP1, curP2);
    return {
      distanceStart: d0,
      distanceCur: d1,
      scaleRatio: d0 > 0.001 ? d1 / d0 : 1,
      midpointStart: m0,
      midpointCur: m1,
      panDelta: { x: m1.x - m0.x, y: m1.y - m0.y },
    };
  }

  function anchorScale({ currentScale, targetScale, cameraX, cameraY, focalX, focalY }) {
    const curS = Math.max(1e-4, Number(currentScale) || 1);
    const tgtS = Math.max(1e-4, Number(targetScale) || 1);
    const r = tgtS / curS;
    const newX = focalX - (focalX - cameraX) * r;
    const newY = focalY - (focalY - cameraY) * r;
    return { scale: tgtS, x: newX, y: newY, ratio: r };
  }

  function trackpadZoomRatio(deltaY, factor = 0.008) {
    const dy = Number(deltaY) || 0;
    return clamp(Math.exp(-dy * factor), 0.70, 1.45);
  }

  function rubberClamp(val, min, max, viewport = 800, factor = 0.52) {
    const W = Math.max(1, viewport);
    const f = Math.max(0.01, factor);
    if (val < min) {
      const delta = min - val;
      return min - (delta * f * W) / (W + f * delta);
    }
    if (val > max) {
      const delta = val - max;
      return max + (delta * f * W) / (W + f * delta);
    }
    return val;
  }

  function inverseRubberClamp(rubberVal, min, max, viewport = 800, factor = 0.52) {
    const W = Math.max(1, viewport);
    const f = Math.max(0.01, factor);
    if (rubberVal < min) {
      const R = min - rubberVal;
      if (R >= W) return min - Infinity;
      const delta = (R * W) / (f * (W - R));
      return min - delta;
    }
    if (rubberVal > max) {
      const R = rubberVal - max;
      if (R >= W) return max + Infinity;
      const delta = (R * W) / (f * (W - R));
      return max + delta;
    }
    return rubberVal;
  }

  function createDoubleTapDetector({ maxDelay = 300, maxDistance = 18 } = {}) {
    let lastTime = 0;
    let lastX = 0;
    let lastY = 0;
    return {
      record(e) {
        const now = performance.now();
        const x = e.clientX ?? e.x ?? 0;
        const y = e.clientY ?? e.y ?? 0;
        const dt = now - lastTime;
        const dist = Math.hypot(x - lastX, y - lastY);
        const isDouble = dt > 0 && dt <= maxDelay && dist <= maxDistance;
        if (isDouble) {
          lastTime = 0;
        } else {
          lastTime = now;
          lastX = x;
          lastY = y;
        }
        return { isDoubleTap: isDouble, x, y, deltaMs: dt, deltaDistance: dist };
      },
      reset() {
        lastTime = 0;
      },
    };
  }

  function createVelocityTracker({ sampleWindowMs = 120, maxSamples = 12 } = {}) {
    const samples = [];
    return {
      add(x, y, time = performance.now()) {
        samples.push({ x: Number(x) || 0, y: Number(y) || 0, time });
        while (samples.length > maxSamples || (samples.length > 2 && time - samples[0].time > sampleWindowMs)) {
          samples.shift();
        }
      },
      getVelocity(now = performance.now()) {
        if (samples.length < 2) return { vx: 0, vy: 0, speed: 0 };
        const valid = samples.filter(s => now - s.time <= sampleWindowMs);
        if (valid.length < 2) return { vx: 0, vy: 0, speed: 0 };
        const first = valid[0];
        const last = valid[valid.length - 1];
        const dt = (last.time - first.time) / 1000;
        if (dt <= 0.001) return { vx: 0, vy: 0, speed: 0 };
        const vx = (last.x - first.x) / dt;
        const vy = (last.y - first.y) / dt;
        return { vx, vy, speed: Math.hypot(vx, vy) };
      },
      reset() {
        samples.length = 0;
      },
    };
  }

  const springBezier = "cubic-bezier(0.2, 0.9, 0.28, 1)";
  const fluidBezier = "cubic-bezier(0.22, 1, 0.36, 1)";
  const bounceBezier = "cubic-bezier(0.18, 0.89, 0.32, 1.28)";

  window.albumReducedMotion = reduced;
  window.AlbumUI = {
    el,
    clamp,
    snap,
    fmtNum,
    fmtBytes,
    isSrcLoaded,
    rememberSrc,
    makeVarSetter,
    closeDialog,
    confirmDialog,
    touchDistance,
    touchMidpoint,
    touchPinchDelta,
    anchorScale,
    trackpadZoomRatio,
    rubberClamp,
    inverseRubberClamp,
    createDoubleTapDetector,
    createVelocityTracker,
    springBezier,
    fluidBezier,
    bounceBezier,
  };
})();
