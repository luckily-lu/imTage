/* Lightweight pointer-tracking specular sheen for frosted glass surfaces. */
(() => {
  "use strict";
  const reduced = () => document.documentElement.dataset.reduce === "true"
    || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const selector = ".liquid-glass, #dock, #commands.search-morph";
  // Ensure pointer tracking covers search-morph even when cursor is over morph field or buttons.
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
})();
