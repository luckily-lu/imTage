/**
 * Regression Test Suite: Glisse Physics & Image Viewer Gestures
 * Verifies numerical stability, boundary clamps, multi-touch math, and cache bounds.
 *
 * Usage: node tests/glisse_gestures_empirical.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const enginePath = path.resolve(__dirname, "../app/web/assets/glisse-engine.js");

const mockWindow = {
  Math,
  Number,
  Set,
  Map,
  WeakMap,
  Array,
  performance: { now: () => Date.now() },
  requestAnimationFrame: (cb) => setTimeout(cb, 16),
  cancelAnimationFrame: (id) => clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0" },
  document: {
    readyState: "loading",
    addEventListener: () => {},
    documentElement: { dataset: {} },
    createElementNS: () => ({ setAttribute: () => {}, style: {}, append: () => {} }),
    body: { append: () => {} },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  },
};
mockWindow.window = mockWindow;

const code = fs.readFileSync(enginePath, "utf8");
vm.runInNewContext(code, mockWindow);
const Glisse = mockWindow.Glisse;

if (!Glisse) {
  console.error("FATAL: Glisse export not found on window object");
  process.exit(1);
}

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (!condition) {
    failed++;
    console.error(`  FAIL: ${message}`);
  } else {
    passed++;
  }
}

console.log("[RUN] Starting Glisse & Viewer Gesture Invariant Checks...");

// 1. Analytical Spring Stability
{
  // Zero dt with object signature preserves values
  const r0 = Glisse.stepSpring({ value: 10, velocity: 5, target: 100 }, null, 0);
  assert(r0.value === 10 && r0.velocity === 5, "dt=0 preserves state in object signature");

  // Extreme dt clamped by effDt to <= 0.064
  for (const dt of [1.0, 10.0, 1000.0]) {
    const r = Glisse.stepSpring(0, 0, 100, 300, 30, dt);
    assert(Number.isFinite(r.value) && !isNaN(r.value), `Finite value for dt=${dt}`);
    assert(Number.isFinite(r.velocity) && !isNaN(r.velocity), `Finite velocity for dt=${dt}`);
  }

  // Monotonic convergence for critically damped spring
  const k = 300, c = 2 * Math.sqrt(k);
  let v = 0, vel = 0, maxVal = 0;
  for (let i = 0; i < 200; i++) {
    const res = Glisse.stepSpring(v, vel, 100, k, c, 0.016);
    v = res.value; vel = res.velocity;
    if (v > maxVal) maxVal = v;
  }
  assert(maxVal <= 100.001, "Critically damped spring does not overshoot");
  assert(Math.abs(v - 100) < 0.01, "Critically damped spring reaches target");
}

// 2. Rubber Clamp Asymptotes
{
  const min = 0, max = 1000, W = 800, f = 0.52;
  const hugePos = Glisse.rubberClamp(1e12, min, max, W, f);
  const hugeNeg = Glisse.rubberClamp(-1e12, min, max, W, f);
  assert(hugePos < max + W && hugePos > max + W - 0.01, "Upper rubber asymptote = max + W");
  assert(hugeNeg > min - W && hugeNeg < min - W + 0.01, "Lower rubber asymptote = min - W");

  // Invertibility roundtrip
  for (let x = -200; x <= 1200; x += 100) {
    const cl = Glisse.rubberClamp(x, min, max, W, f);
    const rec = Glisse.inverseRubberClamp(cl, min, max, W, f);
    assert(Math.abs(rec - x) < 1e-4, `Inverse rubber clamp roundtrip for x=${x}`);
  }
}

// 3. Multi-Touch Distance & Invariants
{
  const p0 = { x: 50, y: 50 };
  const pinch = Glisse.touchPinchDelta(p0, p0, { x: 50, y: 50 }, { x: 100, y: 100 });
  assert(pinch.scaleRatio === 1, "Zero initial distance safely yields scaleRatio=1");

  // Anchor focal invariant
  const origImgX = (500 - 400) / 1.0;
  const anchored = Glisse.anchorScale({
    currentScale: 1.0,
    targetScale: 2.5,
    cameraX: 400,
    cameraY: 300,
    focalX: 500,
    focalY: 400,
  });
  const newImgX = (500 - anchored.x) / anchored.scale;
  assert(Math.abs(newImgX - origImgX) < 1e-9, "anchorScale preserves focal point coordinate");
}

// 4. Trackpad Exponent Clamping
{
  assert(Glisse.trackpadZoomRatio(0) === 1.0, "Zero delta ratio = 1.0");
  assert(Glisse.trackpadZoomRatio(1e9) === 0.70, "Huge positive delta clamped to 0.70");
  assert(Glisse.trackpadZoomRatio(-1e9) === 1.45, "Huge negative delta clamped to 1.45");
  assert(Glisse.trackpadZoomRatio(NaN) === 1.0, "NaN delta safely defaults to 1.0");
}

// 5. Double Tap Detector
{
  const detector = Glisse.createDoubleTapDetector({ maxDelay: 300, maxDistance: 18 });
  mockWindow.performance.now = () => 1000;
  detector.record({ clientX: 100, clientY: 100 });
  mockWindow.performance.now = () => 1150;
  const dbl = detector.record({ clientX: 105, clientY: 105 });
  assert(dbl.isDoubleTap === true, "Tap within 150ms and 7px triggers double-tap");

  // Triple tap prevention
  mockWindow.performance.now = () => 1200;
  const triple = detector.record({ clientX: 105, clientY: 105 });
  assert(triple.isDoubleTap === false, "Triple tap immediately after double tap is rejected");
}

console.log(`[DONE] Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
