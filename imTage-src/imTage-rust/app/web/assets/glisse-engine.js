/* Glisse Optical & Physics Engine for imTage (Vanilla JS Port of 0kzh/glisse, MIT License)
 * Implements:
 *   1. Analytical damped harmonic oscillator springs (createSpring)
 *   2. Superellipse SDF & Snell's-law squircle bezel refraction (edgeOf, lensMap, SVG chromatic dispersion)
 *   3. Procedural Canvas specular rims (rimMap for standard glass, alongRimMap for macOS field/dock/toolbar glass, slicedRim for live resize)
 *   4. Interactive spring press-grow + pointer radial bloom + rubber stretch (attachPress)
 *   5. iOS 26 lifted magnifying TabBar selection lens (mountDockLens)
 *   6. iOS 26 lifted refractive glass Switch (enhanceSwitch)
 *   7. Automatic DOM lifecycle observer for all .lg-glass / .liquid-glass / [role="switch"] surfaces
 */
(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const REFRACTION_ATTR = "data-glisse-refraction";
  const VAST = 80000;
  const STILL_MS = 120;
  const RIM_WIDTH = 1.22;
  const EDGE_WIDTH = 0.5;
  const GLOW = 0.31;
  const GLOW_FALL = 2.1;
  const GLOW_REACH = 7;
  const PAST = 3;
  const BETWEEN = 2;

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const unit = v => clamp(v, 0, 1);
  const erf = x => Math.tanh(1.7724538509 * x);

  const reducedMotionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  const reducedTransQuery = matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more)");
  const isReducedMotion = () =>
    window.albumReducedMotion?.() || document.documentElement.dataset.reduce === "true" || reducedMotionQuery.matches;
  const isReducedTransparency = () => reducedTransQuery.matches;
  /* Chromium's SkiaRenderer disables analytical SkRRect anti-aliasing whenever backdrop-filter
   * contains an SVG url(#filter) REFERENCE primitive (producing 1-bit jagged stair-steps on all
   * rounded corners). Keep native SkRRect-antialiased CSS backdrop-filter by default; only use
   * SVG backdrop refraction when explicitly opted in via data-glisse-refraction="on". */
  const refractsBackdrop = el =>
    /Chrom(?:e|ium)\//.test(navigator.userAgent) &&
    el instanceof HTMLElement &&
    el.closest?.(`[${REFRACTION_ATTR}]`)?.getAttribute(REFRACTION_ATTR) === "on";
  const isFlat = el => isReducedTransparency() || el.closest?.(`[${REFRACTION_ATTR}]`)?.getAttribute(REFRACTION_ATTR) === "off";

  /* ── Shared SVG <defs> host ────────────────────────────────────── */
  let defsNode = null;
  function defsContainer() {
    if (defsNode?.isConnected) return defsNode;
    const host = document.createElementNS(SVG_NS, "svg");
    host.id = "glisse-defs";
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;overflow:hidden";
    defsNode = document.createElementNS(SVG_NS, "defs");
    host.append(defsNode);
    (document.body || document.documentElement).append(host);
    return defsNode;
  }

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function whenIdle(cb) {
    if ("requestIdleCallback" in window) {
      const h = requestIdleCallback(cb, { timeout: 400 });
      return () => cancelIdleCallback(h);
    }
    const h = setTimeout(cb, 32);
    return () => clearTimeout(h);
  }

  /* ── 1. Analytical Spring Solver & Harmonic Oscillator Physics ───── */
  const movingSprings = new Set();
  let springFrame = 0;
  let springLast = 0;

  function wz(omega = 20, zeta = 0.9) {
    const w = Math.max(1e-3, Number(omega) || 20);
    const z = Math.max(0, Number(zeta) >= 0 ? Number(zeta) : 0.9);
    return [w * w, 2 * z * w];
  }

  function resolveSpringConfig(config) {
    if (!config) return { stiffness: 300, damping: 30, omega: Math.sqrt(300), zeta: 30 / (2 * Math.sqrt(300)), mass: 1 };
    if (Array.isArray(config)) {
      const k = Number(config[0]) || 300;
      const c = Number(config[1]) || 30;
      return { stiffness: k, damping: c, omega: Math.sqrt(k), zeta: c / (2 * Math.sqrt(k)), mass: 1 };
    }
    const mass = Math.max(1e-4, Number(config.mass) || 1);
    let omega = config.omega ?? config.angularFrequency ?? config.frequency;
    let zeta = config.zeta ?? config.dampingRatio;
    let k = config.stiffness ?? config.k;
    let c = config.damping ?? config.c;

    if (omega !== undefined && zeta !== undefined) {
      omega = Math.max(1e-3, Number(omega));
      zeta = Math.max(0, Number(zeta));
      k = omega * omega * mass;
      c = 2 * zeta * omega * mass;
    } else if (omega !== undefined) {
      omega = Math.max(1e-3, Number(omega));
      zeta = 1;
      k = omega * omega * mass;
      c = 2 * omega * mass;
    } else if (k !== undefined) {
      k = Math.max(1e-3, Number(k));
      const om = Math.sqrt(k / mass);
      if (zeta !== undefined) {
        zeta = Math.max(0, Number(zeta));
        c = 2 * zeta * om * mass;
      } else if (c !== undefined) {
        c = Math.max(0, Number(c));
        zeta = c / (2 * om * mass);
      } else {
        zeta = 1;
        c = 2 * om * mass;
      }
    } else if (c !== undefined) {
      c = Math.max(0, Number(c));
      k = 300 * mass;
      const om = Math.sqrt(k / mass);
      zeta = c / (2 * om * mass);
    } else {
      k = 300;
      c = 30;
      omega = Math.sqrt(300);
      zeta = 30 / (2 * Math.sqrt(300));
    }

    return {
      stiffness: k / mass,
      damping: c / mass,
      omega: Math.sqrt(k / mass),
      zeta,
      mass,
    };
  }

  function stepSpringCore(current, velocity, target, stiffness, damping, dt, out) {
    if (dt <= 0) {
      if (out) { out.value = current; out.velocity = velocity; return out; }
      return { value: current, velocity };
    }
    const effDt = Math.min(0.064, dt);
    const x = current - target;
    const v = velocity;
    if (Math.abs(x) < 1e-7 && Math.abs(v) < 1e-7) {
      if (out) { out.value = target; out.velocity = 0; return out; }
      return { value: target, velocity: 0 };
    }
    const half = damping / 2;
    const disc = half * half - stiffness;
    let nv, nvel;
    if (Math.abs(disc) < 1e-4) {
      // Critically damped (zeta = 1)
      const decay = Math.exp(-half * effDt);
      const b = v + half * x;
      nv = target + decay * (x + b * effDt);
      nvel = decay * (v - half * b * effDt);
    } else if (disc > 0) {
      // Overdamped (zeta > 1)
      const root = Math.sqrt(disc);
      const r1 = -half + root;
      const r2 = -half - root;
      const a = (v - r2 * x) / (r1 - r2);
      const b = x - a;
      const e1 = Math.exp(r1 * effDt);
      const e2 = Math.exp(r2 * effDt);
      nv = target + a * e1 + b * e2;
      nvel = a * r1 * e1 + b * r2 * e2;
    } else {
      // Underdamped (zeta < 1)
      const omega = Math.sqrt(-disc);
      const decay = Math.exp(-half * effDt);
      const cos = Math.cos(omega * effDt);
      const sin = Math.sin(omega * effDt);
      nv = target + decay * (x * cos + ((v + half * x) / omega) * sin);
      nvel = decay * (v * cos - ((half * v + stiffness * x) / omega) * sin);
    }
    if (out) {
      out.value = nv;
      out.velocity = nvel;
      return out;
    }
    return { value: nv, velocity: nvel };
  }

  /**
   * Unified damped harmonic oscillator spring solver.
   * Supports:
   * 1. stepSpring(current, target, velocity, config, dt, out)
   * 2. stepSpring(value, velocity, target, stiffness, damping, dt, out) [legacy signature]
   * 3. stepSpring(state, config, dt, out)
   */
  function stepSpring(arg1, arg2, arg3, arg4, arg5, arg6, arg7) {
    if (typeof arg1 === "object" && arg1 !== null) {
      const cur = arg1.current ?? arg1.value ?? 0;
      const tgt = arg1.target ?? 0;
      const vel = arg1.velocity ?? 0;
      const cfg = resolveSpringConfig(arg2);
      const dt = typeof arg3 === "number" ? arg3 : 0.016;
      const out = arg4 || arg1;
      return stepSpringCore(cur, vel, tgt, cfg.stiffness, cfg.damping, dt, out);
    }
    if (typeof arg4 === "object" && arg4 !== null) {
      const cur = Number(arg1) || 0;
      const tgt = Number(arg2) || 0;
      const vel = Number(arg3) || 0;
      const cfg = resolveSpringConfig(arg4);
      const dt = Number(arg5) || 0.016;
      return stepSpringCore(cur, vel, tgt, cfg.stiffness, cfg.damping, dt, arg6);
    }
    // Standard / legacy: (value, velocity, target, stiffness, damping, dt, out)
    const cur = Number(arg1) || 0;
    const vel = Number(arg2) || 0;
    const tgt = Number(arg3) || 0;
    const stiffness = Number(arg4) || 300;
    const damping = Number(arg5) || 30;
    const dt = Number(arg6) || 0.016;
    return stepSpringCore(cur, vel, tgt, stiffness, damping, dt, arg7);
  }

  function advanceSpring(s, dt) {
    stepSpringCore(s.value, s.velocity, s.target, s.stiffness, s.damping, dt, s);
  }

  function tickSprings(time) {
    springFrame = 0;
    const dt = Math.min(0.05, Math.max(0, (time - springLast) / 1000));
    springLast = time;
    for (const s of [...movingSprings]) {
      advanceSpring(s, dt);
      const pe = s.posEps ?? 1e-4;
      const ve = s.velEps ?? 1e-3;
      const settled = Math.abs(s.value - s.target) < pe && Math.abs(s.velocity) < ve;
      if (settled) {
        s.value = s.target;
        s.velocity = 0;
        movingSprings.delete(s);
      }
      s.paint(s.value, s.velocity, settled);
    }
    if (movingSprings.size) springFrame = requestAnimationFrame(tickSprings);
  }

  function createSpring(value, stiffness, damping, paint, { posEps = 1e-4, velEps = 1e-3 } = {}) {
    const s = { value, target: value, velocity: 0, stiffness, damping, paint, posEps, velEps };
    return {
      get value() { return s.value; },
      get velocity() { return s.velocity; },
      get target() { return s.target; },
      isResting: () => !movingSprings.has(s) && Math.abs(s.value - s.target) < s.posEps && Math.abs(s.velocity) < s.velEps,
      paint: () => paint(s.value, s.velocity, !movingSprings.has(s)),
      set(target, instant = false, velocity) {
        s.target = target;
        if (velocity !== undefined) s.velocity = velocity;
        if (instant || document.hidden || isReducedMotion()) {
          s.value = target;
          s.velocity = 0;
          movingSprings.delete(s);
          paint(target, 0, true);
          return;
        }
        movingSprings.add(s);
        if (!springFrame) {
          springLast = performance.now();
          springFrame = requestAnimationFrame(tickSprings);
        }
      },
      tune(nextStiffness, nextDamping) {
        s.stiffness = nextStiffness;
        s.damping = nextDamping;
      },
      stop() {
        movingSprings.delete(s);
      },
    };
  }

  function createSpringSession(options = {}) {
    let isSingle = false;
    const channels = {};
    const posEps = options.posEps ?? 1e-4;
    const velEps = options.velEps ?? 1e-3;
    const onUpdate = options.onUpdate || (() => {});
    const onSettle = options.onSettle || (() => {});
    let currentConfig = resolveSpringConfig(options.config || { omega: options.omega ?? 22, zeta: options.zeta ?? 0.9 });

    if (typeof options.initial === "number" || typeof options.from === "number" || typeof options.value === "number") {
      isSingle = true;
      const init = options.initial ?? options.from ?? options.value ?? 0;
      const tgt = options.target ?? init;
      channels.value = { current: init, target: tgt, velocity: options.velocity ?? 0, config: currentConfig };
    } else if (options.channels && typeof options.channels === "object") {
      for (const [k, v] of Object.entries(options.channels)) {
        if (typeof v === "number") {
          channels[k] = { current: v, target: v, velocity: 0, config: currentConfig };
        } else {
          channels[k] = {
            current: v.current ?? v.initial ?? v.from ?? 0,
            target: v.target ?? v.current ?? 0,
            velocity: v.velocity ?? 0,
            config: v.config ? resolveSpringConfig(v.config) : currentConfig,
          };
        }
      }
    } else {
      isSingle = true;
      channels.value = { current: 0, target: 0, velocity: 0, config: currentConfig };
    }

    let rafId = 0;
    let lastTime = 0;
    let running = false;
    const outTmp = { value: 0, velocity: 0 };

    function isSettled() {
      for (const ch of Object.values(channels)) {
        if (Math.abs(ch.current - ch.target) >= posEps || Math.abs(ch.velocity) >= velEps) return false;
      }
      return true;
    }

    function getValues() {
      if (isSingle) return channels.value.current;
      const res = {};
      for (const [k, ch] of Object.entries(channels)) res[k] = ch.current;
      return res;
    }

    function getVelocities() {
      if (isSingle) return channels.value.velocity;
      const res = {};
      for (const [k, ch] of Object.entries(channels)) res[k] = ch.velocity;
      return res;
    }

    function step(dt) {
      let anyMoved = false;
      for (const ch of Object.values(channels)) {
        const settled = Math.abs(ch.current - ch.target) < posEps && Math.abs(ch.velocity) < velEps;
        if (!settled) {
          stepSpringCore(ch.current, ch.velocity, ch.target, ch.config.stiffness, ch.config.damping, dt, outTmp);
          ch.current = outTmp.value;
          ch.velocity = outTmp.velocity;
          if (Math.abs(ch.current - ch.target) < posEps && Math.abs(ch.velocity) < velEps) {
            ch.current = ch.target;
            ch.velocity = 0;
          } else {
            anyMoved = true;
          }
        }
      }
      const settled = !anyMoved;
      onUpdate(getValues(), getVelocities(), settled);
      if (settled) onSettle(getValues());
      return settled;
    }

    function tick(time) {
      rafId = 0;
      if (!running) return;
      const dt = Math.min(0.05, Math.max(0, (time - lastTime) / 1000));
      lastTime = time;
      const settled = step(dt);
      if (settled) {
        running = false;
      } else {
        rafId = requestAnimationFrame(tick);
      }
    }

    function start() {
      if (running || isSettled()) return;
      running = true;
      lastTime = performance.now();
      rafId = requestAnimationFrame(tick);
    }

    function stop() {
      running = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }

    function settle() {
      stop();
      for (const ch of Object.values(channels)) {
        ch.current = ch.target;
        ch.velocity = 0;
      }
      onUpdate(getValues(), getVelocities(), true);
      onSettle(getValues());
    }

    function set(targets, { instant = false, velocities } = {}) {
      if (isSingle && typeof targets === "number") {
        channels.value.target = targets;
        if (typeof velocities === "number") channels.value.velocity = velocities;
      } else if (typeof targets === "object" && targets !== null) {
        for (const [k, val] of Object.entries(targets)) {
          if (channels[k]) {
            channels[k].target = val;
            if (velocities?.[k] !== undefined) channels[k].velocity = velocities[k];
          }
        }
      }
      if (instant || isReducedMotion()) {
        settle();
        return;
      }
      start();
    }

    function tune(nextConfig) {
      currentConfig = resolveSpringConfig(nextConfig);
      for (const ch of Object.values(channels)) ch.config = currentConfig;
    }

    if (options.autoStart !== false && !isSettled()) start();

    return {
      get current() { return getValues(); },
      get velocity() { return getVelocities(); },
      get target() {
        if (isSingle) return channels.value.target;
        const res = {};
        for (const [k, ch] of Object.entries(channels)) res[k] = ch.target;
        return res;
      },
      isSettled,
      getValues,
      getVelocities,
      set,
      step,
      start,
      stop,
      settle,
      tune,
      destroy: stop,
    };
  }

  /* ── 1b. Momentum Coasting & Boundary Rubber Clamping ────────────── */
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

  function calculateCoastingTarget(position, velocity, { min = -Infinity, max = Infinity, friction = 3.6, rubberBand = true, viewport = 800, factor = 0.52 } = {}) {
    const f = Math.max(0.1, friction);
    const rawDelta = velocity / f;
    const rawTarget = position + rawDelta;
    let target = rawTarget;
    if (rubberBand) {
      target = rubberClamp(rawTarget, min, max, viewport, factor);
    } else {
      target = clamp(rawTarget, min, max);
    }
    const duration = Math.abs(velocity) > 1 ? Math.log(Math.abs(velocity)) / f : 0;
    return { target, rawTarget, duration };
  }

  function stepMomentumCoasting(current, velocity, bounds, options = {}, dt = 0.016, out = {}) {
    const min = bounds?.min ?? bounds?.[0] ?? -Infinity;
    const max = bounds?.max ?? bounds?.[1] ?? Infinity;
    const friction = options.friction ?? 3.6;
    const springCfg = resolveSpringConfig(options.springConfig || { omega: 24, zeta: 0.95 });

    if (current < min || current > max) {
      const boundaryTarget = current < min ? min : max;
      return stepSpringCore(current, velocity, boundaryTarget, springCfg.stiffness, springCfg.damping, dt, out);
    }

    const decay = Math.exp(-friction * dt);
    const nv = velocity * decay;
    const nx = current + nv * dt;

    if (nx < min || nx > max) {
      const boundaryTarget = nx < min ? min : max;
      return stepSpringCore(nx, nv, boundaryTarget, springCfg.stiffness, springCfg.damping, dt, out);
    }

    out.value = nx;
    out.velocity = Math.abs(nv) < 0.5 ? 0 : nv;
    return out;
  }

  function createMomentumCoaster(options = {}) {
    let current = options.initial ?? options.position ?? 0;
    let velocity = options.velocity ?? 0;
    const min = options.min ?? -Infinity;
    const max = options.max ?? Infinity;
    const friction = options.friction ?? 3.6;
    const springConfig = options.springConfig || { omega: 24, zeta: 0.95 };
    const onUpdate = options.onUpdate || (() => {});
    const onSettle = options.onSettle || (() => {});

    let rafId = 0;
    let lastTime = 0;
    let running = false;
    const tmp = { value: 0, velocity: 0 };

    function tick(time) {
      rafId = 0;
      if (!running) return;
      const dt = Math.min(0.05, Math.max(0, (time - lastTime) / 1000));
      lastTime = time;
      stepMomentumCoasting(current, velocity, { min, max }, { friction, springConfig }, dt, tmp);
      current = tmp.value;
      velocity = tmp.velocity;

      const inBounds = current >= min - 0.1 && current <= max + 0.1;
      const settled = inBounds && Math.abs(velocity) < 1;
      onUpdate(current, velocity, settled);
      if (settled) {
        running = false;
        current = clamp(current, min, max);
        velocity = 0;
        onSettle(current);
      } else {
        rafId = requestAnimationFrame(tick);
      }
    }

    function start(v) {
      if (v !== undefined) velocity = v;
      if (running) return;
      running = true;
      lastTime = performance.now();
      rafId = requestAnimationFrame(tick);
    }

    function stop() {
      running = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }

    if (options.autoStart !== false && Math.abs(velocity) > 0) start();

    return {
      get current() { return current; },
      get velocity() { return velocity; },
      start,
      stop,
      destroy: stop,
    };
  }

  /* ── 1c. Multi-Touch & Gesture Math Helpers ──────────────────────── */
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

  /* ── 2. Superellipse SDF & Snell's-Law Optical Lens (Glisse lens.ts) ─ */
  const SHAPES = new Map([
    ["round", 1],
    ["squircle", 2],
    ["square", Infinity],
    ["bevel", 0],
    ["scoop", -1],
    ["notch", -Infinity],
  ]);

  function squareness(style) {
    const raw = style.getPropertyValue("corner-top-left-shape")?.trim() || "";
    if (SHAPES.has(raw)) return SHAPES.get(raw);
    const m = /^superellipse\(\s*(.+?)\s*\)$/.exec(raw);
    if (!m) return 1;
    const k = m[1];
    if (k.endsWith("infinity")) return k.startsWith("-") ? -Infinity : Infinity;
    const v = parseFloat(k);
    return Number.isFinite(v) ? v : 1;
  }

  function shapeOf(el, style = getComputedStyle(el)) {
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (!width || !height) return null;
    const corner = style.borderTopLeftRadius || "0px";
    const k = squareness(style);
    const radius =
      k >= 10
        ? 0
        : Math.min(
            width / 2,
            height / 2,
            corner.endsWith("%") ? (Math.min(width, height) * parseFloat(corner)) / 100 : parseFloat(corner) || 0
          );
    return k > 1 && radius > 0 ? { width, height, radius, exponent: 2 ** k } : { width, height, radius, exponent: 2 };
  }

  function squarer(x, y, radius, exponent, edge) {
    const most = Math.max(x, y);
    const across = x / most;
    const down = y / most;
    const level = most * (across ** exponent + down ** exponent) ** (1 / exponent);
    const nx = across ** (exponent - 1);
    const ny = down ** (exponent - 1);
    const length = Math.hypot(nx, ny);
    const slope = length / (level / most) ** (exponent - 1);
    const depth = radius - level;
    const eased = depth > 0 ? slope + ((1 - slope) * depth) / radius : slope;
    edge.distance = -Math.min(radius, depth / eased);
    edge.x = nx / length;
    edge.y = ny / length;
  }

  function edgeOf(x, y, halfW, halfH, radius, exponent, edge) {
    const qx = Math.abs(x) - halfW + radius;
    const qy = Math.abs(y) - halfH + radius;
    if (qx > 0 && qy > 0) {
      if (exponent === 2 || radius <= 0) {
        const len = Math.hypot(qx, qy);
        edge.distance = len - radius;
        edge.x = qx / len;
        edge.y = qy / len;
      } else {
        squarer(qx, qy, radius, exponent, edge);
      }
    } else if (qx > qy) {
      edge.distance = qx - radius;
      edge.x = 1;
      edge.y = 0;
    } else {
      edge.distance = qy - radius;
      edge.x = 0;
      edge.y = 1;
    }
  }

  const tmpEdge = { distance: 0, x: 0, y: 0 };
  function distance(x, y, halfW, halfH, radius, exponent = 2) {
    if (exponent !== 2) {
      edgeOf(x, y, halfW, halfH, radius, exponent, tmpEdge);
      return tmpEdge.distance;
    }
    const qx = Math.abs(x) - halfW + radius;
    const qy = Math.abs(y) - halfH + radius;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
  }

  function arcCalc(sag, half) {
    const radius = (half * half + sag * sag) / (2 * sag);
    let sum = 0;
    for (let i = 0; i <= 200; i++) {
      const x = (i / 200) * half;
      const sl = x / Math.sqrt(radius * radius - x * x);
      sum += i === 0 || i === 200 ? sl / 2 : sl;
    }
    const mean = sum / 200;
    return { radius, scale: mean > 0 ? 0.5 / mean : 1 };
  }

  const arcSlope = (x, a) => {
    const inside = Math.min(x, 0.999 * a.radius);
    return (inside / Math.sqrt(a.radius * a.radius - inside * inside)) * a.scale;
  };

  // Snell's law bezel lookup over squircle surface (n = 1.5)
  const BEZEL = (() => {
    const samples = new Float32Array(256);
    let most = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = Math.max(0.004, i / (samples.length - 1));
      const surface = (1 - (1 - t) ** 4) ** 0.25;
      const incident = Math.atan((1 - t) ** 3 / surface ** 3);
      const refracted = Math.asin(Math.sin(incident) / 1.5);
      samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
      most = Math.max(most, samples[i]);
    }
    for (let i = 0; i < samples.length; i++) samples[i] /= most;
    return samples;
  })();

  function bezelSample(t) {
    const at = clamp(t, 0, 1) * (BEZEL.length - 1);
    const lo = Math.floor(at);
    const a = BEZEL[lo];
    return a + (BEZEL[Math.min(lo + 1, BEZEL.length - 1)] - a) * (at - lo);
  }

  function depthOf(shape, options) {
    const d = options.depth * (options.relative ? Math.min(shape.width, shape.height) : 1);
    return options.maxDepth === undefined ? d : Math.min(d, options.maxDepth);
  }

  function puller(shape, options) {
    const halfW = shape.width / 2;
    const halfH = shape.height / 2;
    const radius = clamp(shape.radius, 0, Math.min(halfW, halfH));
    const exponent = shape.exponent ?? 2;
    const depth = depthOf(shape, options);

    if (options.bezel) {
      const round = clamp(Math.max(radius, depth), 0, Math.min(halfW, halfH));
      return (x, y, pull) => {
        pull.edge = distance(x, y, halfW, halfH, radius, exponent);
        pull.x = pull.y = pull.amount = 0;
        if (pull.edge >= 0 || depth <= 0 || -pull.edge >= depth) return;
        const qx = Math.abs(x) - halfW + round;
        const qy = Math.abs(y) - halfH + round;
        if (qx > 0 && qy > 0) {
          const most = Math.max(qx, qy);
          const tx = exponent === 2 ? qx : (qx / most) ** (exponent - 1);
          const ty = exponent === 2 ? qy : (qy / most) ** (exponent - 1);
          const len = Math.hypot(tx, ty);
          pull.x = (Math.sign(x) * tx) / len;
          pull.y = (Math.sign(y) * ty) / len;
        } else if (qx > qy) {
          pull.x = Math.sign(x);
        } else {
          pull.y = Math.sign(y);
        }
        pull.amount = bezelSample(-pull.edge / depth);
      };
    }

    const dome = (options.dome || 0) * (options.relative ? Math.min(shape.width, shape.height) : 1);
    const splay = options.splay ?? 1;
    const innerW = Math.max(0, halfW - depth);
    const innerH = Math.max(0, halfH - depth);
    const innerR = clamp(radius, 0, Math.min(innerW, innerH));
    const ramp = depth > 0 ? 1 / (depth * Math.SQRT2) : 1e6;
    const sag = Math.max(0.01, Math.min(dome, Math.min(halfW, halfH) - 1));
    const across = dome > 0 ? arcCalc(sag, halfW) : null;
    const down = dome > 0 ? arcCalc(sag, halfH) : null;
    const reach = 0.5 * Math.min(halfW, halfH);

    return (x, y, pull) => {
      pull.edge = distance(x, y, halfW, halfH, radius, exponent);
      pull.x = pull.y = pull.amount = 0;
      if (pull.edge >= 0) return;
      const ax = Math.abs(x);
      const ay = Math.abs(y);
      let dx = across ? Math.sign(x) * arcSlope(ax, across) : clamp(x / halfW, -1, 1);
      let dy = down ? Math.sign(y) * arcSlope(ay, down) : clamp(y / halfH, -1, 1);
      if (splay < 1 && reach > 0) {
        const keepX = Math.max(0, 1 - (halfH - ay) / reach) * (1 - splay);
        const keepY = Math.max(0, 1 - (halfW - ax) / reach) * (1 - splay);
        if (keepX > 0.001 || keepY > 0.001) {
          const before = Math.hypot(dx, dy);
          dx *= 1 - keepX;
          dy *= 1 - keepY;
          const after = Math.hypot(dx, dy);
          if (after > 0.001) {
            dx *= before / after;
            dy *= before / after;
          }
        }
      }
      pull.x = dx;
      pull.y = dy;
      pull.amount = 0.5 * (1 + erf(distance(x, y, innerW, innerH, innerR, exponent) * ramp));
    };
  }

  const bendsAmount = pull => Math.min(1, pull.amount * 20, -pull.edge);
  const DARK_LIGHT = { angle: 45, glow: 0.4, spread: 0.5, glowPower: 1.5, edge: 0.5, edgeWidth: 2, edgePower: 1.5 };
  const LIGHT_LIGHT = { angle: 30, glow: 0.4, spread: 0.5, glowPower: 2, edge: 0.5, edgeWidth: 1.5, edgePower: 1 };

  const GLASS_OPTS = {
    strength: 2,
    strengthProperty: "--lg-glass-bend",
    dispersion: 0.6,
    dispersionProperty: "--lg-glass-dispersion",
    depth: 0.3,
    maxDepth: 36,
    dome: 0,
    splay: 1,
    relative: true,
    bezel: true,
    paintsLight: true,
  };

  const TAB_LENS_OPTS = {
    strength: 0.22,
    strengthProperty: "--lg-tab-bend",
    dispersion: 3.4,
    dispersionProperty: "--lg-tab-dispersion",
    depth: 5,
    dome: 0,
    splay: 1,
    blur: 1.6,
    paintsLight: true,
  };

  const SWITCH_LENS_OPTS = {
    strength: 0.45,
    strengthProperty: "--lg-switch-bend",
    dispersion: 1,
    depth: 2,
    dome: 6,
    splay: 0.4,
  };

  function lensMap(shape, options, light, density) {
    const { width, height } = shape;
    const halfW = width / 2;
    const halfH = height / 2;
    const cols = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const across = new Uint8ClampedArray(cols * rows * 4);
    const down = new Uint8ClampedArray(cols * rows * 4);
    const caught = new Uint8ClampedArray(cols * rows * 4);
    const shapeMask = new Uint8ClampedArray(cols * rows * 4);
    const grey = (arr, i, v, a = 255) => {
      arr[i] = arr[i + 1] = arr[i + 2] = v;
      arr[i + 3] = a;
    };
    const pullAt = puller(shape, options);
    const pull = { edge: 0, x: 0, y: 0, amount: 0 };
    const cos = Math.cos((light.angle * Math.PI) / 180);
    const sin = Math.sin((light.angle * Math.PI) / 180);
    const glowStart = (1 - light.spread) * Math.SQRT2;
    const glowRange = light.spread * Math.SQRT2;

    for (let r = 0; r < rows; r++) {
      const y = ((r + 0.5) / rows) * height - halfH;
      for (let c = 0; c < cols; c++) {
        const i = (r * cols + c) * 4;
        const x = ((c + 0.5) / cols) * width - halfW;
        pullAt(x, y, pull);
        const inside = Math.round(255 * clamp(-pull.edge, 0, 1));
        if (pull.edge >= 0) {
          grey(shapeMask, i, 0, inside);
          grey(across, i, 128);
          grey(down, i, 128);
          grey(caught, i, 128, 0);
          continue;
        }
        const f = pull.amount;
        grey(shapeMask, i, Math.round(255 * f), inside);
        grey(across, i, Math.round((0.5 - 0.5 * pull.x * f) * 255));
        grey(down, i, Math.round((0.5 - 0.5 * pull.y * f) * 255));
        const facing = Math.abs(clamp(x / halfW, -1, 1) * cos + clamp(y / halfH, -1, 1) * sin);
        const glow = glowRange > 0.001 ? light.glow * clamp((facing - glowStart) / glowRange, 0, 1) ** light.glowPower * f : 0;
        const rim = light.edge * Math.max(0, 1 + pull.edge / light.edgeWidth) * facing ** light.edgePower;
        const amt = Math.min(1, glow + rim);
        grey(caught, i, Math.round(127 * amt + 128), Math.round(255 * bendsAmount(pull)));
      }
    }
    return { cols, rows, across, down, light: caught, shape: shapeMask };
  }

  const encodedCache = new Map();
  function encodeLensMap(key, draw) {
    let hit = encodedCache.get(key);
    if (hit) return hit;
    const map = draw();
    const canvas = document.createElement("canvas");
    canvas.width = map.cols;
    canvas.height = map.rows;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    const img = ctx.createImageData(map.cols, map.rows);
    const png = data => {
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      return canvas.toDataURL();
    };
    hit = { across: png(map.across), down: png(map.down), light: png(map.light), shape: png(map.shape) };
    if (encodedCache.size > 64) encodedCache.delete(encodedCache.keys().next().value);
    encodedCache.set(key, hit);
    return hit;
  }

  const CHANNELS = [
    "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0",
    "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0",
    "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0",
  ];
  const feMatrix = (input, values, result) => svgEl("feColorMatrix", { in: input, type: "matrix", values, result });
  const feSum = (a, b, k2, k3, result) => svgEl("feComposite", { in: a, in2: b, operator: "arithmetic", k2, k3, result });

  function buildFilterGraph(bends, standIn = false) {
    const filter = svgEl("filter", {
      filterUnits: "userSpaceOnUse",
      primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    });
    const single = bends.length === 1;
    const parts = bends.map(({ maps, shine, blur }, k) => {
      const merged = name => (single ? name : `${name}-${k}`);
      const img = (href, result) => svgEl("feImage", { href, preserveAspectRatio: "none", result });
      const boxed = [
        img(maps.across, `across-${k}`),
        img(maps.down, `down-${k}`),
        img(maps.light, merged("raw")),
        svgEl("feFlood", { "flood-color": "rgb(128, 128, 128)", result: `neutral-${k}` }),
      ];
      if (standIn) boxed.push(img(maps.shape, merged("shape")));
      filter.append(...boxed);

      for (const pull of ["across", "down"]) {
        const half = svgEl("feComponentTransfer", { in: `${pull}-grey-${k}`, result: `${pull}-pull-${k}` });
        half.append(svgEl("feFuncA", { type: "linear", slope: 0, intercept: 0.5 }));
        filter.append(
          svgEl("feComposite", { in: `${pull}-${k}`, in2: `neutral-${k}`, operator: "over", result: `${pull}-grey-${k}` }),
          half
        );
      }

      const rays = CHANNELS.map((_, i) => {
        const across = svgEl("feDisplacementMap", {
          in: "SourceGraphic",
          in2: `across-pull-${k}`,
          xChannelSelector: "R",
          yChannelSelector: "A",
          result: `across-${k}-${i}`,
        });
        const down = svgEl("feDisplacementMap", {
          in: `across-${k}-${i}`,
          in2: `down-pull-${k}`,
          xChannelSelector: "A",
          yChannelSelector: "R",
          result: `ray-${k}-${i}`,
        });
        boxed.push(across);
        filter.append(across, down);
        return [across, down];
      });

      filter.append(
        ...CHANNELS.map((ch, i) => feMatrix(`ray-${k}-${i}`, `${ch}  0 0 0 0.3333 0`, `light-${k}-${i}`)),
        feSum(`light-${k}-0`, `light-${k}-1`, 1, 1, `light-${k}-01`),
        feSum(`light-${k}-01`, `light-${k}-2`, 1, 1, `spread-${k}`),
        feMatrix(`spread-${k}`, "3 0 0 0 0  0 3 0 0 0  0 0 3 0 0  0 0 0 1 0", `bent-${k}`)
      );

      let soften;
      if (blur) {
        soften = svgEl("feGaussianBlur", { in: `bent-${k}`, result: `soft-${k}` });
        const weight = img(maps.shape, `weight-${k}`);
        boxed.push(weight);
        filter.append(
          weight,
          feMatrix(`weight-${k}`, "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0", `bends-${k}`),
          soften,
          svgEl("feComposite", { in: `soft-${k}`, in2: `bends-${k}`, operator: "in", result: `soft-in-${k}` }),
          svgEl("feComposite", { in: `bent-${k}`, in2: `bends-${k}`, operator: "out", result: `sharp-${k}` }),
          feSum(`soft-in-${k}`, `sharp-${k}`, 1, 1, `softened-${k}`)
        );
      }
      const bent = blur ? `softened-${k}` : `bent-${k}`;
      let lit = bent;
      let lightFn;
      if (shine > 0) {
        const white = `0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 1 0 ${-128 / 255}`;
        const add = feSum(`glint-${k}`, bent, shine, 1, `lit-${k}`);
        filter.append(feMatrix(merged("raw"), white, `glint-${k}`), add);
        lightFn = share => add.setAttribute("k2", String(shine * share));
        lit = `lit-${k}`;
      } else if (shine < 0) {
        const vals = by => {
          const row = `0 0 ${by} 0 ${1 - (128 * by) / 255}`;
          return `${row}  ${row}  ${row}  0 0 0 0 1`;
        };
        const shade = feMatrix(merged("raw"), vals(shine), `shade-${k}`);
        filter.append(shade, svgEl("feComposite", { in: `shade-${k}`, in2: bent, operator: "arithmetic", k1: 1, result: `lit-${k}` }));
        lightFn = share => shade.setAttribute("values", vals(shine * share));
        lit = `lit-${k}`;
      }
      filter.append(svgEl("feComposite", { in: lit, in2: merged("raw"), operator: "in", result: merged("inside") }));
      return { boxed, rays, soften, light: lightFn };
    });

    if (!single) {
      for (const name of ["raw", "inside", ...(standIn ? ["shape"] : [])]) {
        const merge = svgEl("feMerge", { result: name });
        bends.forEach((_, k) => merge.append(svgEl("feMergeNode", { in: `${name}-${k}` })));
        filter.append(merge);
      }
    }
    filter.append(
      svgEl("feComposite", { in: "SourceGraphic", in2: "raw", operator: "out", result: "outside" }),
      feSum("inside", "outside", 1, 1, "seen")
    );
    if (standIn) filter.append(svgEl("feComposite", { in: "seen", in2: "shape", operator: "in" }));
    return { filter, parts };
  }

  function placeGraph(g, placed, across, down) {
    g.filter.setAttribute("x", "0");
    g.filter.setAttribute("y", "0");
    g.filter.setAttribute("width", String(across));
    g.filter.setAttribute("height", String(down));
    placed.forEach((lens, k) => {
      const part = g.parts[k];
      const spectrum = [1 + 0.2 * lens.dispersion, 1 + 0.1 * lens.dispersion, 1];
      part.rays.forEach(([px, py], i) => {
        px.setAttribute("scale", String(lens.reach * spectrum[i]));
        py.setAttribute("scale", String(lens.reach * spectrum[i]));
      });
      if (part.soften) part.soften.setAttribute("stdDeviation", String(Math.max(lens.blur || 0, 0.01)));
      part.light?.(lens.light ?? 1);
      const rect = { x: lens.x, y: lens.y, width: lens.width, height: lens.height };
      for (const node of part.boxed) {
        for (const [key, val] of Object.entries(rect)) node.setAttribute(key, String(val));
      }
    });
  }

  function fitLens(glass, options, sized = glass) {
    const style = getComputedStyle(glass);
    const shape = sized === glass ? shapeOf(glass, style) : shapeOf(sized);
    if (!shape) return null;
    const { width, height, radius, exponent } = shape;
    const page = parseFloat(style.getPropertyValue("--lg-lens-shine")) || 0;
    const tuned = options.strengthProperty ? parseFloat(style.getPropertyValue(options.strengthProperty)) : NaN;
    const strength = Number.isFinite(tuned) ? tuned : options.strength;
    const split = options.dispersionProperty ? parseFloat(style.getPropertyValue(options.dispersionProperty)) : NaN;
    const dispersion = Number.isFinite(split) ? Math.max(0, split) : options.dispersion;
    const bends = !isFlat(glass);
    const reach = bends ? strength * (options.bezel ? depthOf(shape, options) : Math.min(width, height)) : 0;
    const shine = options.paintsLight ? 0 : options.shine === undefined ? page : Math.sign(page) * options.shine;
    const density = Math.max(2, Math.min(devicePixelRatio || 1, 2));
    const light = page < 0 && !options.paintsLight ? LIGHT_LIGHT : DARK_LIGHT;
    const key = [width, height, Math.round(radius), exponent, density, options.bezel ? "b" : "d", options.depth, options.dome || 0, options.splay ?? 1, shine ? Math.sign(shine) : 0].join("|");
    const maps = encodeLensMap(key, () => lensMap(shape, options, light, density));
    const blur = bends ? (options.blur || 0) : 0;
    return maps ? { maps, key: `${key}|${shine}`, shine, blur, reach, dispersion, width, height } : null;
  }

  const backdropFilters = new Map();
  let filterSeq = 0;

  function fitBackdropLens(glass, options = GLASS_OPTS, sized = glass) {
    const fitted = fitLens(glass, options, sized);
    if (!fitted) return;
    const { maps, key, shine, reach, dispersion, width, height } = fitted;
    const id = `${key}|${reach.toFixed(2)}|${dispersion.toFixed(2)}`;
    let name = backdropFilters.get(id);
    if (!name) {
      const built = buildFilterGraph([{ maps, shine }], false);
      placeGraph(built, [{ x: 0, y: 0, width, height, reach, dispersion, blur: 0 }], width, height);
      name = `glisse-backdrop-${++filterSeq}`;
      built.filter.id = name;
      defsContainer().append(built.filter);
      backdropFilters.set(id, name);
    }
    glass.style.setProperty("--lg-filter", `url("#${name}") var(--lg-finish, saturate(1.5))`);
  }

  function createBackdropLens(glass, options) {
    const name = `glisse-bend-${++filterSeq}`;
    let fitted = null;
    let built = null;
    let key = "";
    let amount = 0;
    let version = 0;
    const draw = () => {
      if (!fitted || !built) return;
      const { width, height, dispersion, blur } = fitted;
      placeGraph(built, [{ x: 0, y: 0, width, height, reach: fitted.reach * amount, dispersion, blur: blur * amount }], width, height);
      built.filter.id = `${name}-${++version}`;
      glass.style.setProperty("--lg-filter", `url("#${built.filter.id}")`);
    };
    return {
      update(next) {
        next = Math.round(unit(next) * 20) / 20;
        if (next === amount) return;
        amount = next;
        draw();
      },
      refit() {
        fitted = fitLens(glass, options);
        if (!fitted) return;
        if (fitted.key !== key) {
          built?.filter.remove();
          built = buildFilterGraph([{ maps: fitted.maps, shine: 0, blur: fitted.blur }], false);
          defsContainer().append(built.filter);
          key = fitted.key;
        }
        draw();
      },
      destroy() {
        built?.filter.remove();
        built = null;
        glass.style.removeProperty("--lg-filter");
      },
    };
  }

  // Stand-in content lens (used for Switch lifted glass thumb over its track)
  const MASK_PROPS = ["image", "position", "size", "repeat", "composite"];
  function setExcludeMask(el, layers) {
    for (const part of MASK_PROPS) {
      el.style.removeProperty(`-webkit-mask-${part}`);
      el.style.removeProperty(`mask-${part}`);
    }
    if (!layers) return;
    const vals = { ...layers, repeat: "no-repeat", composite: "exclude" };
    for (const part of MASK_PROPS) {
      el.style.setProperty(`-webkit-mask-${part}`, part === "composite" ? "xor" : vals[part]);
      el.style.setProperty(`mask-${part}`, vals[part]);
    }
  }

  function createContentLens(glass, content, options, replaces) {
    const name = `glisse-lens-${++filterSeq}`;
    let active = false;
    let fitted = null;
    let built = null;
    let builtKey = "";
    let placedKey = "";
    let version = 0;

    const render = () => {
      if (!active || !fitted) {
        placedKey = "";
        content.style.removeProperty("filter");
        if (replaces) {
          content.style.removeProperty("visibility");
          setExcludeMask(replaces);
        }
        return;
      }
      const from = content.getBoundingClientRect();
      const across = content.offsetWidth || from.width;
      const down = content.offsetHeight || from.height;
      const at = glass.getBoundingClientRect();
      if (!across || !down || !at.width || !at.height) return;
      const unitScale = from.width / across || 1;
      const w = at.width / unitScale;
      const h = at.height / unitScale;
      const x = (at.left - from.left) / unitScale;
      const y = (at.top - from.top) / unitScale;
      const reach = fitted.reach * (Math.min(w, h) / Math.min(fitted.width, fitted.height));

      if (fitted.key !== builtKey || !built) {
        built?.filter.remove();
        built = buildFilterGraph([{ maps: fitted.maps, shine: fitted.shine, blur: fitted.blur }], Boolean(replaces));
        defsContainer().append(built.filter);
        builtKey = fitted.key;
        placedKey = "";
      }
      const sig = `${across.toFixed(1)} ${down.toFixed(1)} ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} ${reach.toFixed(2)}`;
      if (sig === placedKey) return;
      placedKey = sig;
      placeGraph(built, [{ x, y, width: w, height: h, reach, dispersion: fitted.dispersion, blur: fitted.blur }], across, down);
      built.filter.id = `${name}-${++version}`;
      content.style.filter = `url("#${built.filter.id}")`;
      if (replaces) {
        content.style.visibility = "visible";
        const behind = replaces.getBoundingClientRect();
        setExcludeMask(replaces, {
          image: `url("${fitted.maps.shape}"), linear-gradient(#000, #000)`,
          position: `${x + (from.left - behind.left) / unitScale}px ${y + (from.top - behind.top) / unitScale}px, 0 0`,
          size: `${w}px ${h}px, 100% 100%`,
        });
      }
    };

    return {
      setActive(next) {
        if (next === active) return;
        active = next;
        if (active) fitted = fitLens(glass, options);
        render();
      },
      update() {
        if (active) render();
      },
      destroy() {
        active = false;
        render();
        built?.filter.remove();
        built = null;
      },
    };
  }

  /* ── 3. Procedural Specular Rims (Glisse refraction.ts) ────────── */
  const rimCache = new Map();
  let paletteCtx = null;

  function parseColour(ctx, colour) {
    ctx.fillStyle = "#0000";
    ctx.fillStyle = colour;
    const val = String(ctx.fillStyle);
    if (val.startsWith("#")) {
      return [parseInt(val.slice(1, 3), 16), parseInt(val.slice(3, 5), 16), parseInt(val.slice(5, 7), 16), 1];
    }
    const nums = (val.match(/[\d.]+/g) || []).map(Number);
    return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
  }

  function smoothstep01(t) {
    const c = clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
  }

  function rimMap({ width, height, radius, exponent = 2 }, shine, density, edge) {
    const cols = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const data = new Uint8ClampedArray(cols * rows * 4);
    const halfW = width / 2;
    const halfH = height / 2;
    const corner = clamp(radius, 0, Math.min(halfW, halfH));
    const half = 0.5 / density;
    const at = { distance: 0, x: 0, y: 0 };
    const band = 2 * RIM_WIDTH + 2 / density;

    for (let r = 0; r < rows; r++) {
      const y = ((r + 0.5) / rows) * height - halfH;
      const down = halfH - Math.abs(y);
      const inner = down > band ? halfW - Math.max(band, down < corner ? corner : 0) : 0;
      const from = inner > 0 ? Math.ceil(((halfW - inner) / width) * cols) : cols;
      const to = cols - from;
      for (let c = 0; c < cols; c++) {
        if (c === from && to > from) c = to;
        const x = ((c + 0.5) / cols) * width - halfW;
        edgeOf(x, y, halfW, halfH, corner, exponent, at);
        const depth = -at.distance;
        if (depth < -half || depth > 2 * RIM_WIDTH) continue;
        const nx = Math.sign(x) * at.x;
        const ny = Math.sign(y) * at.y;
        const facing = Math.abs(nx + ny);
        const along = Math.max(0, depth) / (RIM_WIDTH * Math.sqrt(Math.max(1, facing)));
        const cover = smoothstep01((depth + half) * density);
        const lined = clamp((Math.min(EDGE_WIDTH, depth + half) - Math.max(0, depth - half)) * density, 0, 1) * cover;
        const light = along < 1 ? shine * Math.min(1, facing) ** 1.5 * (1 - along ** 1.5) * cover : 0;
        const line = edge[3] * lined * (1 - light);
        const alpha = light + line;
        if (alpha <= 0) continue;
        const i = (r * cols + c) * 4;
        data[i] = Math.round((255 * light + edge[0] * line) / alpha);
        data[i + 1] = Math.round((255 * light + edge[1] * line) / alpha);
        data[i + 2] = Math.round((255 * light + edge[2] * line) / alpha);
        data[i + 3] = Math.round(255 * alpha);
      }
    }
    return { cols, rows, data };
  }

  function alongRimMap({ width, height, radius, exponent = 2 }, shine, density) {
    const cols = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const data = new Uint8ClampedArray(cols * rows * 4);
    const halfW = width / 2;
    const halfH = height / 2;
    const corner = clamp(radius, 0, Math.min(halfW, halfH));
    const half = 0.5 / density;
    const at = { distance: 0, x: 0, y: 0 };
    const band = GLOW_REACH + 2 / density;

    for (let r = 0; r < rows; r++) {
      const y = ((r + 0.5) / rows) * height - halfH;
      if (halfH - Math.abs(y) > band) continue;
      for (let c = 0; c < cols; c++) {
        const x = ((c + 0.5) / cols) * width - halfW;
        edgeOf(x, y, halfW, halfH, corner, exponent, at);
        const depth = -at.distance;
        if (depth < -half || depth > GLOW_REACH) continue;
        const facing = at.y;
        if (facing <= 0) continue;
        const inside = Math.max(0, depth);
        const along = inside / RIM_WIDTH;
        const line = along < 1 ? 1 - along ** 1.5 : 0;
        const glow = GLOW * Math.exp(-inside / GLOW_FALL) * (1 - inside / GLOW_REACH);
        const alpha = shine * facing ** 3 * Math.max(line, glow) * smoothstep01((depth + half) * density);
        if (alpha <= 0) continue;
        const i = (r * cols + c) * 4;
        data[i] = data[i + 1] = data[i + 2] = 255;
        data[i + 3] = Math.round(255 * alpha);
      }
    }
    return { cols, rows, data };
  }

  function rimPicture(shape, shine, edge, density) {
    const key = [shape.width, shape.height, Number(shape.radius).toFixed(2), shape.exponent, shine.toFixed(3), edge ? edge.join(",") : "along", density].join("|");
    let url = rimCache.get(key);
    if (!url) {
      const { cols, rows, data } = edge ? rimMap(shape, shine, density, edge) : alongRimMap(shape, shine, density);
      const canvas = document.createElement("canvas");
      canvas.width = cols;
      canvas.height = rows;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      const img = ctx.createImageData(cols, rows);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      url = canvas.toDataURL();
      if (rimCache.size > 128) rimCache.delete(rimCache.keys().next().value);
      rimCache.set(key, url);
    }
    return url;
  }

  function slicedRim(shape, shine, edge, density) {
    const corner = clamp(shape.radius, 0, Math.min(shape.width, shape.height) / 2);
    const past = edge ? PAST : GLOW_REACH;
    const most = 2 * (corner + past) + BETWEEN;
    const wide = shape.width > most;
    const tall = shape.height > most;
    if (!wide && !tall) return rimPicture(shape, shine, edge, density);
    const tile = { ...shape, width: wide ? Math.ceil(most) : shape.width, height: tall ? Math.ceil(most) : shape.height, radius: corner };
    const pic = rimPicture(tile, shine, edge, density);
    if (!pic) return;
    const along = (size, tiled, stretched) => {
      const end = stretched ? (tiled - BETWEEN) / 2 : size / 2;
      const pieces = [[0, end, 0, end], [size - end, end, tiled - end, end]];
      if (stretched) pieces.push([end, size - 2 * end, end, BETWEEN]);
      return pieces;
    };
    let pieces = "";
    for (const [x, w, fx, ox] of along(shape.width, tile.width, wide)) {
      for (const [y, h, fy, oy] of along(shape.height, tile.height, tall)) {
        pieces += `<svg x='${x}' y='${y}' width='${w}' height='${h}' viewBox='${fx} ${fy} ${ox} ${oy}' preserveAspectRatio='none'><use href='#tile'/></svg>`;
      }
    }
    return (
      "data:image/svg+xml," +
      encodeURIComponent(
        `<svg xmlns='http://www.w3.org/2000/svg' width='${shape.width}' height='${shape.height}'><defs><image id='tile' width='${tile.width}' height='${tile.height}' preserveAspectRatio='none' href='${pic}'/></defs>${pieces}</svg>`
      )
    );
  }

  function paintRim(el, moving = false) {
    if (isReducedTransparency()) {
      el.style.removeProperty("--lg-rim");
      el.removeAttribute("data-rim");
      return;
    }
    const style = getComputedStyle(el);
    const shape = shapeOf(el, style);
    paletteCtx ??= document.createElement("canvas").getContext("2d");
    if (!shape || !paletteCtx) return;
    const tuned = parseFloat(style.getPropertyValue("--lg-rim-shine"));
    const shine = Number.isFinite(tuned) ? clamp(tuned, 0, 1) : 0.13;
    const isAlong = style.getPropertyValue("--lg-rim-lit").trim() === "along";
    const edge = isAlong ? null : parseColour(paletteCtx, style.getPropertyValue("--lg-edge").trim() || "transparent");
    const largeSurface = shape.width * shape.height > 120000;
    const density = Math.max(3, Math.min(Math.ceil((devicePixelRatio || 1) * 2), 4));
    const url = (moving || largeSurface ? slicedRim : rimPicture)(shape, shine, edge, density);
    if (!url) return;
    el.style.setProperty("--lg-rim", `url("${url}")`);
    el.setAttribute("data-rim", "");
  }

  function glassUnder(el) {
    for (let at = el.parentElement; at; at = at.parentElement) {
      if (at.classList.contains("lg-glass") || at.classList.contains("liquid-glass")) return at;
      if (at.hasAttribute("popover") || at.matches("dialog, .album-menu-list, .tag-qf-pop")) return null;
    }
    return null;
  }

  /* ── Selection Lens Bright Prismatic Rim (Glisse selectionMaps) ─── */
  const selectionRimCache = new Map();
  function selectionRimMaps({ width, height, radius, exponent = 2 }) {
    const key = [width, height, Math.round(radius), exponent].join("-");
    let cached = selectionRimCache.get(key);
    if (cached) return cached;
    const density = Math.max(3, Math.min(Math.ceil((devicePixelRatio || 1) * 2), 4));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(width * density));
    canvas.height = Math.max(1, Math.ceil(height * density));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return { rim: "none", brightRim: "none" };
    const shine = ctx.createImageData(canvas.width, canvas.height);
    const bright = ctx.createImageData(canvas.width, canvas.height);
    const at = { distance: 0, x: 0, y: 0 };

    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const px = ((x + 0.5) * width) / canvas.width - width / 2;
        const py = ((y + 0.5) * height) / canvas.height - height / 2;
        edgeOf(px, py, width / 2, height / 2, radius, exponent, at);
        const d = -at.distance;
        if (d < 0 || d > 2.2) continue;
        const aa = smoothstep01(d * density);
        const nx = at.x * Math.sign(px);
        const ny = at.y * Math.sign(py);
        const light = -(nx + ny) * Math.SQRT1_2;
        const glint = Math.max(light, 0) ** 3;
        const reflected = Math.max(-light, 0) ** 3;
        const i = (y * canvas.width + x) * 4;

        const bands = [0.18, 0.42, 0.66].map(c => Math.exp(-(((d - c) / 0.22) ** 2)));
        const peak = Math.max(...bands);
        const alpha = peak * (0.06 + 0.8 * glint + 0.35 * reflected) * 0.85 * aa;
        for (let ch = 0; ch < 3; ch++) shine.data[i + ch] = Math.round(255 * (0.65 + 0.35 * (peak ? bands[ch] / peak : 0)));
        shine.data[i + 3] = Math.round(unit(alpha) * 255);

        const wide = [0.4, 0.5, 0.6].map(c => Math.exp(-(((d - c) / 0.4) ** 2)));
        const top = Math.max(...wide);
        for (let ch = 0; ch < 3; ch++) bright.data[i + ch] = Math.round(255 * (0.85 + 0.15 * (top ? wide[ch] / top : 0)));
        bright.data[i + 3] = Math.round(unit(top * (0.55 + 0.3 * glint + 0.15 * reflected) * aa) * 255);
      }
    }
    ctx.putImageData(shine, 0, 0);
    const rim = `url("${canvas.toDataURL()}")`;
    ctx.putImageData(bright, 0, 0);
    const brightRim = `url("${canvas.toDataURL()}")`;
    cached = { rim, brightRim };
    selectionRimCache.set(key, cached);
    return cached;
  }

  /* ── GPU 9-Slice Border-Image Specular Rim (0ms per-frame cost during morphs) ── */
  function paintGpuRim(el) {
    if (isReducedTransparency()) {
      el.style.removeProperty("--lg-rim-tile");
      el.style.removeProperty("--lg-rim-slice-img");
      el.style.removeProperty("--lg-rim-slice-css");
      el.removeAttribute("data-rim");
      el.removeAttribute("data-gpu-rim");
      return;
    }
    const style = getComputedStyle(el);
    const shape = shapeOf(el, style);
    paletteCtx ??= document.createElement("canvas").getContext("2d");
    if (!shape || !paletteCtx) return;
    const tuned = parseFloat(style.getPropertyValue("--lg-rim-shine"));
    const shine = Number.isFinite(tuned) ? clamp(tuned, 0, 1) : 0.42;
    const isAlong = style.getPropertyValue("--lg-rim-lit").trim() === "along";
    const edge = isAlong ? null : parseColour(paletteCtx, style.getPropertyValue("--lg-edge").trim() || "transparent");
    const density = 4;
    const halfW = shape.width / 2;
    const halfH = shape.height / 2;
    const radius = Math.floor(clamp(shape.radius, 0, Math.min(halfW, halfH)) * 2) / 2;
    const pad = isAlong ? 0 : 4;
    const minSliceH = isAlong ? 8 : 6;
    const minSliceV = isAlong ? Math.ceil(GLOW_REACH + 1) : 6;
    const sliceH = Math.max(1, Math.floor(Math.min(Math.max(minSliceH, radius + pad), halfW) * 2) / 2);
    const sliceV = Math.max(1, Math.floor(Math.min(Math.max(minSliceV, radius + pad), halfH) * 2) / 2);
    const tileW = sliceH * 2 + 4;
    const tileH = sliceV * 2 + 4;
    const tileShape = { width: tileW, height: tileH, radius, exponent: shape.exponent };
    const url = rimPicture(tileShape, shine, edge, density);
    if (!url) return;
    el.style.setProperty("--lg-rim-tile", `url("${url}")`);
    el.style.setProperty("--lg-rim-slice-img", `${Math.round(sliceV * density)} ${Math.round(sliceH * density)}`);
    el.style.setProperty("--lg-rim-slice-css", `${sliceV}px ${sliceH}px`);
    el.style.removeProperty("--lg-rim");
    el.setAttribute("data-rim", "");
    el.setAttribute("data-gpu-rim", "");
  }

  /* ── 2b. Fast Area-Unlimited Single-Texture Async Bezel Refraction Engine ──
   * Eliminates the legacy VAST = 80000 cap and synchronous canvas.toDataURL() stalls:
   * - Single RGBA PNG encodes X disp (R), Y disp (G), bezel mask (B), opaque (A=255)
   * - 4-way quadrant symmetry + flat-center skip (< 0.3 ms CPU even for 620x432 panels)
   * - Off-main-thread PNG compression via canvas.toBlob + Image.decode() before binding
   * - Percentage-sized SVG filter (width="100%" height="100%") stays LIVE during morphs!
   * - Unified across top capsules, menus, tag filter, and bottom navigation Dock. */
  const fastMapPromises = new Map();
  const fastFilterIds = new Map();
  const fastFilterSync = new Map();

  function quantizeFastLens(width, height, radius, rimWidth) {
    const maxDim = Math.max(width, height);
    const step = maxDim > 200 ? 12 : maxDim > 90 ? 6 : 2;
    const qw = Math.max(24, Math.round(width / step) * step);
    const qh = Math.max(24, Math.round(height / step) * step);
    const qr = Math.round(clamp(radius, 4, Math.min(qw, qh) / 2) / 2) * 2;
    const qrim = Math.round(clamp(rimWidth, 8, Math.min(qw, qh) * 0.44) / 2) * 2;
    return { qw, qh, qr, qrim };
  }

  async function buildFastLensMap(qw, qh, qr, qrim) {
    const maxDim = Math.max(qw, qh);
    const lodScale = maxDim > 224 ? 224 / maxDim : 1;
    const mw = Math.max(24, Math.round(qw * lodScale));
    const mh = Math.max(24, Math.round(qh * lodScale));
    const mr = clamp(qr * lodScale, 2, Math.min(mw, mh) / 2);
    const mrim = clamp(qrim * lodScale, 4, Math.min(mw, mh) * 0.46);
    const cornerBand = Math.ceil(Math.max(mr, mrim)) + 2;

    const canvas = document.createElement("canvas");
    canvas.width = mw;
    canvas.height = mh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const img = ctx.createImageData(mw, mh);
    const data = img.data;
    // Neutral fill: R=128 (0 dx), G=128 (0 dy), B=0 (center mask=0 -> crisp untouched center), A=255
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 128;
      data[i + 1] = 128;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }

    const hw = mw / 2;
    const hh = mh / 2;
    const halfW = Math.ceil(hw);
    const halfH = Math.ceil(hh);
    const round = clamp(Math.max(mr, mrim), 0, Math.min(hw, hh));

    for (let y = 0; y < halfH; y++) {
      const py = y + 0.5 - hh;
      const inYBand = y <= cornerBand;
      const xLimit = inYBand ? halfW : Math.min(halfW, cornerBand + 1);
      for (let x = 0; x < xLimit; x++) {
        const px = x + 0.5 - hw;
        const qx = Math.abs(px) - hw + mr;
        const qy = Math.abs(py) - hh + mr;
        const ox = Math.max(qx, 0);
        const oy = Math.max(qy, 0);
        const cLen = Math.hypot(ox, oy);
        const sdf = cLen + Math.min(Math.max(qx, qy), 0) - mr;
        const d = -sdf;
        if (d <= 0 || d >= mrim) continue;

        const t = d / mrim;
        const innerFade = 1 - smoothstep01((t - 0.72) / 0.28);
        const mag = bezelSample(t) * innerFade;
        const mask = Math.round(255 * innerFade * smoothstep01(d * 1.15));

        const rqx = Math.abs(px) - hw + round;
        const rqy = Math.abs(py) - hh + round;
        let nx = 0, ny = 0;
        if (rqx > 0 && rqy > 0) {
          const rLen = Math.hypot(rqx, rqy);
          nx = (Math.sign(px) * rqx) / rLen;
          ny = (Math.sign(py) * rqy) / rLen;
        } else if (rqx > rqy) {
          nx = Math.sign(px);
        } else {
          ny = Math.sign(py);
        }

        const rx = clamp(Math.round(128 - 127 * nx * mag), 1, 255);
        const ry = clamp(Math.round(128 - 127 * ny * mag), 1, 255);
        const rxFlip = clamp(256 - rx, 1, 255);
        const ryFlip = clamp(256 - ry, 1, 255);

        const i0 = (y * mw + x) * 4;
        const i1 = (y * mw + (mw - 1 - x)) * 4;
        const i2 = ((mh - 1 - y) * mw + x) * 4;
        const i3 = ((mh - 1 - y) * mw + (mw - 1 - x)) * 4;

        data[i0] = rx; data[i0 + 1] = ry; data[i0 + 2] = mask;
        data[i1] = rxFlip; data[i1 + 1] = ry; data[i1 + 2] = mask;
        data[i2] = rx; data[i2 + 1] = ryFlip; data[i2 + 2] = mask;
        data[i3] = rxFlip; data[i3 + 1] = ryFlip; data[i3 + 2] = mask;
      }
    }

    ctx.putImageData(img, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    const probe = new Image();
    probe.src = url;
    try { await probe.decode(); } catch {}
    return { url };
  }

  function getFastLensMap(qw, qh, qr, qrim) {
    const key = `${qw}|${qh}|${qr}|${qrim}`;
    let prom = fastMapPromises.get(key);
    if (!prom) {
      if (fastMapPromises.size >= 64) {
        const oldestKey = fastMapPromises.keys().next().value;
        const oldProm = fastMapPromises.get(oldestKey);
        fastMapPromises.delete(oldestKey);
        oldProm?.then(m => { if (m?.url) URL.revokeObjectURL(m.url); });
      }
      prom = buildFastLensMap(qw, qh, qr, qrim);
      fastMapPromises.set(key, prom);
    }
    return prom;
  }

  function buildFastFilterSvg(id, mapUrl, reach, split) {
    const filter = svgEl("filter", {
      id,
      x: "0",
      y: "0",
      width: "100%",
      height: "100%",
      "color-interpolation-filters": "sRGB",
    });
    filter.append(
      svgEl("feImage", { href: mapUrl, x: "0", y: "0", width: "100%", height: "100%", preserveAspectRatio: "none", result: "map" }),
      svgEl("feColorMatrix", { in: "map", type: "matrix", values: "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0", result: "mask" })
    );
    if (split > 0.01) {
      const s = clamp(split, 0.01, 0.08);
      const scales = [reach * (1 + s), reach, reach * (1 - s)];
      const mats = [
        "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0.3333 0",
        "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0.3333 0",
        "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0.3333 0",
      ];
      for (let i = 0; i < 3; i++) {
        filter.append(
          svgEl("feDisplacementMap", {
            in: "SourceGraphic",
            in2: "map",
            scale: scales[i].toFixed(2),
            xChannelSelector: "R",
            yChannelSelector: "G",
            result: `d${i}`,
          }),
          feMatrix(`d${i}`, mats[i], `c${i}`)
        );
      }
      filter.append(
        feSum("c0", "c1", 1, 1, "c01"),
        feSum("c01", "c2", 1, 1, "c012"),
        feMatrix("c012", "3 0 0 0 0  0 3 0 0 0  0 0 3 0 0  0 0 0 1 0", "bent")
      );
    } else {
      filter.append(
        svgEl("feDisplacementMap", {
          in: "SourceGraphic",
          in2: "map",
          scale: reach.toFixed(2),
          xChannelSelector: "R",
          yChannelSelector: "G",
          result: "bent",
        })
      );
    }
    filter.append(
      svgEl("feComposite", { in: "bent", in2: "mask", operator: "in", result: "rim" }),
      svgEl("feComposite", { in: "rim", in2: "SourceGraphic", operator: "over" })
    );
    return filter;
  }

  function requestFastBackdropFilter(width, height, radius, rimWidth, bend, split) {
    const { qw, qh, qr, qrim } = quantizeFastLens(width, height, radius, rimWidth);
    const reach = Math.round(clamp(bend * qrim, 6, 42) * 2) / 2;
    const qSplit = split > 0.01 ? Math.round(clamp(split, 0.01, 0.08) * 100) / 100 : 0;
    const fKey = `${qw}|${qh}|${qr}|${qrim}|${reach}|${qSplit}`;
    if (fastFilterSync.has(fKey)) return { id: fastFilterSync.get(fKey), promise: null, fKey };
    let prom = fastFilterIds.get(fKey);
    if (!prom) {
      prom = getFastLensMap(qw, qh, qr, qrim).then(map => {
        if (!map) return null;
        const id = `glisse-fast-${++filterSeq}`;
        const filter = buildFastFilterSvg(id, map.url, reach, qSplit);
        defsContainer().append(filter);
        fastFilterSync.set(fKey, id);
        return id;
      });
      fastFilterIds.set(fKey, prom);
    }
    return { id: null, promise: prom, fKey };
  }

  function readFastGlassParams(el, style) {
    const bendRaw = parseFloat(style.getPropertyValue("--lg-glass-bend"));
    const bend = Number.isFinite(bendRaw) ? clamp(bendRaw, 0.4, 2.4) : 1.38;
    const rimRaw = parseFloat(style.getPropertyValue("--lg-glass-rim"));
    const rimWidth = Number.isFinite(rimRaw) ? rimRaw : 18;
    const dispRaw = parseFloat(style.getPropertyValue("--lg-glass-dispersion"));
    const split = Number.isFinite(dispRaw) ? (dispRaw > 0.12 ? 0.04 : Math.max(0, dispRaw)) : 0;
    return { bend, rimWidth, split };
  }

  function fitFastBackdropLens(el, explicitShape = null) {
    if (!(el instanceof HTMLElement) || !el.isConnected || isFlat(el) || !refractsBackdrop(el)) return;
    const style = getComputedStyle(el);
    const shape = explicitShape || shapeOf(el, style);
    if (!shape || shape.width < 16 || shape.height < 16) return;
    const { bend, rimWidth, split } = readFastGlassParams(el, style);
    const { id, promise, fKey } = requestFastBackdropFilter(shape.width, shape.height, shape.radius, rimWidth, bend, split);
    el._lgFastKey = fKey;
    if (id) {
      el.style.setProperty("--lg-filter", `url("#${id}") var(--lg-finish, brightness(1.05) saturate(1.8))`);
      return;
    }
    promise?.then(resolvedId => {
      if (!resolvedId || !el.isConnected || el._lgFastKey !== fKey || isFlat(el)) return;
      el.style.setProperty("--lg-filter", `url("#${resolvedId}") var(--lg-finish, brightness(1.05) saturate(1.8))`);
    });
  }

  function prewarmBackdropLens(el, width, height, radius, opts = null) {
    if (!refractsBackdrop(el)) return;
    if (el instanceof HTMLElement && (!el.isConnected || isFlat(el))) return;
    const w = Math.round(width), h = Math.round(height);
    if (w < 16 || h < 16) return;
    whenIdle(() => {
      let bend = opts?.bend ?? 1.42;
      let rimWidth = opts?.rimWidth ?? 18;
      let split = opts?.split ?? 0;
      if (el instanceof HTMLElement && el.isConnected) {
        const p = readFastGlassParams(el, getComputedStyle(el));
        bend = opts?.bend ?? p.bend;
        rimWidth = opts?.rimWidth ?? p.rimWidth;
        split = opts?.split ?? p.split;
      }
      const r = radius !== undefined ? Math.min(w / 2, h / 2, radius) : Math.min(w / 2, h / 2);
      requestFastBackdropFilter(w, h, r, rimWidth, bend, split);
    });
  }

  function prewarmStandardLenses() {
    if (!refractsBackdrop(document.documentElement) || isReducedTransparency()) return;
    const presets = [
      [42, 42, 21, 16, 1.48, 0.045],    // top circular orbs
      [84, 42, 21, 16, 1.48, 0.045],    // play pill
      [156, 42, 21, 16, 1.48, 0.045],   // title capsule
      [340, 42, 21, 16, 1.48, 0.045],   // expanded search pill
      [400, 64, 32, 20, 1.50, 0.045],   // bottom dock navigation pill
      [64, 64, 32, 20, 1.50, 0.045],    // bottom dock settings orb
      [192, 96, 20, 22, 1.44, 0],       // sort / compact menu
      [192, 244, 20, 22, 1.44, 0],      // more menu
      [620, 432, 22, 26, 1.38, 0],      // tag filter panel
      [312, 38, 19, 16, 1.38, 0.04],    // viewer top-right capsule
      [44, 240, 22, 16, 1.35, 0.04],    // viewer left spine
      [312, 730, 20, 22, 1.18, 0],      // viewer right tag panel
      [520, 62, 18, 16, 1.35, 0],       // viewer bottom filmstrip
    ];
    let idx = 0;
    const next = () => {
      if (idx >= presets.length) return;
      const [w, h, r, rim, bend, split] = presets[idx++];
      requestFastBackdropFilter(w, h, r, rim, bend, split);
      if (idx < presets.length) whenIdle(next);
    };
    whenIdle(next);
  }

  /* ── 4. Glass Lifecycle Manager (attachGlass) ──────────────────── */
  const GPU_RIM_SEL = [
    ".dock-nav-surface",
    ".dock-settings-surface",
    ".gh-title-pill",
    ".ol-title-pill",
    "#nav-back",
    "#commands [data-morph-field]",
    "#play-btn",
    "#more",
    "#ol-back",
    "#ol-more",
    "#ol-search-wrap",
    "#batch > button",
    "#ol-batch > button",
    ".album-menu-list",
    ".tag-qf-pop",
    "#ol-suggest",
    ".av-top-cap-glass",
    ".av-spine-glass",
    ".av-film-glass",
    ".av-panel-glass",
  ].join(", ");
  const mountedGlass = new Map();

  function attachGlass(el) {
    if (!(el instanceof HTMLElement) || mountedGlass.has(el)) return;
    if (el.classList.contains("lg-dock-lens") || el.classList.contains("lg-morph-shell")) return;
    const usesGpuRim = () => el.hasAttribute("data-lg-gpu-rim") || el.matches(GPU_RIM_SEL);
    let cancelIdle = null;
    let stillTimer = 0;
    let fitted = false;
    let lastW = 0;
    let lastH = 0;

    const paintSurfaceRim = (moving = false) => {
      if (el.classList.contains("lg-shell-host")) return;
      if (usesGpuRim()) paintGpuRim(el);
      else paintRim(el, moving);
    };

    const fit = () => {
      cancelIdle = null;
      if (!el.isConnected || el.hasAttribute("data-lg-morphing")) return;
      const within = Boolean(glassUnder(el));
      el.toggleAttribute("data-within", within);
      paintSurfaceRim(false);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (!within && !isFlat(el) && refractsBackdrop(el) && w > 0 && h > 0) {
        fitFastBackdropLens(el);
        lastW = w;
        lastH = h;
      } else {
        el.style.removeProperty("--lg-filter");
        lastW = lastH = 0;
      }
      fitted = true;
    };

    el.toggleAttribute("data-within", Boolean(glassUnder(el)));
    const inViewer = Boolean(el.closest?.("#viewer"));
    if (!inViewer && !el.classList.contains("lg-shell-host") && el.offsetWidth && el.offsetHeight) {
      paintSurfaceRim(false);
    }

    const ro = new ResizeObserver(() => {
      if (!el.isConnected) return;
      if (el.hasAttribute("data-lg-morphing")) {
        clearTimeout(stillTimer);
        cancelIdle?.();
        cancelIdle = null;
        return;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (!w || !h) return;
      if (el.classList.contains("lg-shell-host") && !activeMorphs.has(el)) syncMorphShell(el);
      if (!inViewer && !el.classList.contains("lg-shell-host") && !el.hasAttribute("data-rim")) paintSurfaceRim(false);
      clearTimeout(stillTimer);
      cancelIdle?.();
      cancelIdle = null;
      if (fitted) {
        if (Math.abs(w - lastW) <= 1 && Math.abs(h - lastH) <= 1) return;
        // Keep existing percentage-based refraction live while resizing; refine asynchronously on settle
        stillTimer = setTimeout(() => { cancelIdle = whenIdle(fit); }, 64);
      } else {
        const arriving = Boolean(el.closest("dialog, [popover], .album-menu-list, .tag-qf-pop"));
        if (!inViewer) {
          // Non-blocking async refraction attach immediately so first frame has refraction
          fit();
        } else if (arriving) {
          stillTimer = setTimeout(() => { cancelIdle = whenIdle(fit); }, 280);
        } else {
          cancelIdle = whenIdle(fit);
        }
      }
    });
    ro.observe(el);

    const record = {
      refit: () => {
        if (!el.isConnected) return;
        paintSurfaceRim(false);
        if (fitted && !el.hasAttribute("data-lg-morphing")) fit();
      },
      onMorphStart: () => {
        clearTimeout(stillTimer);
        cancelIdle?.();
        cancelIdle = null;
        if (!el.classList.contains("lg-shell-host") && usesGpuRim() && !el.hasAttribute("data-gpu-rim") && el.offsetWidth && el.offsetHeight) {
          paintGpuRim(el);
        }
        el.setAttribute("data-lg-morphing", "");
        // Keep percentage-based live refraction active throughout morph! Never strip --lg-filter.
        if (!glassUnder(el) && !isFlat(el) && refractsBackdrop(el) && !el.style.getPropertyValue("--lg-filter")) {
          if (el.offsetWidth && el.offsetHeight) fitFastBackdropLens(el);
        }
      },
      onMorphEnd: () => {
        el.removeAttribute("data-lg-morphing");
        clearTimeout(stillTimer);
        cancelIdle?.();
        cancelIdle = null;
        if (!el.isConnected) return;
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        if (!glassUnder(el) && !isFlat(el) && refractsBackdrop(el) && w > 0 && h > 0) {
          fitFastBackdropLens(el);
          lastW = w;
          lastH = h;
          fitted = true;
        }
      },
      destroy: () => {
        clearTimeout(stillTimer);
        cancelIdle?.();
        ro.disconnect();
        mountedGlass.delete(el);
      },
    };
    mountedGlass.set(el, record);
  }

  /* ── 5. Interactive Spring Press Physics (Glisse press.ts) ─────── */
  const PRESS_POINTER = { grow: 4.0, press: [520, 32], release: [310, 26] };
  const PRESS_TOUCH = { grow: 10, press: [540, 29], release: [270, 18] };
  const mountedPress = new WeakMap();

  function attachPress(trigger, companion) {
    if (!(trigger instanceof HTMLElement) || mountedPress.has(trigger)) return;
    const targets = companion ? [trigger, ...(Array.isArray(companion) ? companion : [companion])].filter(Boolean) : [trigger];
    const value = [1, 1, 0, 0];
    let stretchesCached = null;
    const paint = () => {
      const rest =
        Math.abs(value[0] - 1) < 5e-4 &&
        Math.abs(value[1] - 1) < 5e-4 &&
        Math.abs(value[2]) < 0.05 &&
        Math.abs(value[3]) < 0.05;
      for (const node of targets) {
        if (rest) {
          node.style.removeProperty("scale");
          node.style.removeProperty("translate");
        } else {
          node.style.scale = `${value[0].toFixed(4)} ${value[1].toFixed(4)}`;
          node.style.translate = `${value[2].toFixed(2)}px ${value[3].toFixed(2)}px`;
        }
      }
    };
    const springs = value.map((init, i) =>
      createSpring(init, PRESS_POINTER.release[0], PRESS_POINTER.release[1], next => {
        value[i] = next;
        paint();
      })
    );
    const setTarget = (next, [stiff, damp], instant = false) => {
      for (let i = 0; i < 4; i++) {
        springs[i].tune(stiff, damp);
        springs[i].set(next[i], instant);
      }
    };

    let ptr = null;
    const track = e => {
      if (!ptr) return;
      const { box, feel } = ptr;
      const px = `${clamp(((e.clientX - box.left) / Math.max(1, box.width)) * 100, 0, 100).toFixed(1)}%`;
      const py = `${clamp(((e.clientY - box.top) / Math.max(1, box.height)) * 100, 0, 100).toFixed(1)}%`;
      for (const node of targets) {
        node.style.setProperty("--lg-x", px);
        node.style.setProperty("--lg-y", py);
      }
      if (isReducedMotion()) return;
      const { width, height } = box;
      const grow = Math.min(feel.grow, Math.max(width, height) * 0.105);
      const base = 1 + grow / Math.max(width, height, 1);
      const aspect = width / Math.max(1, height);
      const dx = (e.clientX - ptr.x) / Math.max(0.25, aspect);
      const dy = e.clientY - ptr.y;
      const len = Math.hypot(dx, dy);
      if (!len || !ptr.stretches) {
        setTarget([base, base, 0, 0], feel.press);
        return;
      }
      const nx = dx / len;
      const ny = dy / len;
      const rubber = 1 - 1 / (1 + len / Math.max(1, height) / (5 * Math.max(0.5, aspect)));
      const stretch = 1 + (4.0 / Math.max(16, height)) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny));
      const horiz = Math.abs(nx) > Math.abs(ny);
      setTarget(
        [base * (horiz ? stretch : 1 / stretch), base * (horiz ? 1 / stretch : stretch), nx * 5.5 * rubber, ny * 5.5 * rubber],
        feel.press
      );
    };

    const onMove = e => { if (e.pointerId === ptr?.id) track(e); };
    const onEnd = e => {
      if (e && e.pointerId !== ptr?.id) return;
      const feel = ptr?.feel || PRESS_POINTER;
      ptr = null;
      for (const node of targets) delete node.dataset.pressed;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      setTarget([1, 1, 0, 0], feel.release);
    };
    const onDown = e => {
      if (!e.isPrimary || e.button !== 0 || ptr || trigger.matches(":disabled, [aria-disabled='true']")) return;
      if (trigger.hasAttribute("data-lg-morphing") || trigger.dataset.open === "true" || trigger.closest?.('[data-search-open="true"]')) return;
      if (stretchesCached === null) {
        stretchesCached = getComputedStyle(trigger).getPropertyValue("--lg-press-stretch").trim() !== "none";
      }
      ptr = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        box: trigger.getBoundingClientRect(),
        feel: e.pointerType === "mouse" ? PRESS_POINTER : PRESS_TOUCH,
        stretches: stretchesCached,
      };
      for (const node of targets) node.dataset.pressed = "";
      window.addEventListener("pointermove", onMove, { passive: true });
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      track(e);
    };

    trigger.addEventListener("pointerdown", onDown);
    window.addEventListener("blur", () => onEnd());
    const reset = () => {
      ptr = null;
      for (const node of targets) delete node.dataset.pressed;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      setTarget([1, 1, 0, 0], PRESS_POINTER.release, true);
    };
    const destroy = () => {
      reset();
      springs.forEach(s => s.stop());
      trigger.removeEventListener("pointerdown", onDown);
    };
    destroy.reset = reset;
    mountedPress.set(trigger, destroy);
  }

  /* ── 6. iOS 26 Lifted Magnifying Dock TabBar Lens (Glisse segments.tsx) ── */
  const DOCK_REST = [1024, 58.9, 676, 47.8];
  const DOCK_DRAG = [2500, 94, 576, 44.2];
  const DOCK_UNDER = 0.48;
  const mountedDocks = new WeakMap();

  function mountDockLens(navEl, { surfaceEl } = {}) {
    if (!(navEl instanceof HTMLElement) || mountedDocks.has(navEl)) return mountedDocks.get(navEl);
    navEl.classList.add("lg-dock-bar");
    const dockRoot = navEl.closest("#dock");
    const dockSurface = surfaceEl || dockRoot?.querySelector(".dock-nav-surface");

    // Clean out legacy hover/drop spans if present so Glisse owns the indicator completely
    navEl.querySelectorAll(".dock-hover-lens, .dock-travel-drop").forEach(n => { n.style.display = "none"; });

    const lens = document.createElement("span");
    lens.className = "lg-dock-lens";
    lens.setAttribute("aria-hidden", "true");
    const rim = document.createElement("span");
    rim.className = "lg-dock-rim";
    lens.append(rim);
    navEl.prepend(lens);

    const backdrop = refractsBackdrop(navEl) ? createBackdropLens(lens, TAB_LENS_OPTS) : null;
    const state = { x: 0, lift: 0 };
    let tabs = [];
    let slot = 64;
    let lensW = 64;
    let lensH = 50;
    let growX = 18;
    let growY = 12;
    let active = -1;
    let shown = false;
    let gesture = null;
    let suppressClick = false;
    let settleFrame = 0;

    const readTabs = () => {
      tabs = [...navEl.querySelectorAll(":scope > button")];
      const idx = tabs.findIndex(b => b.getAttribute("aria-current") === "page");
      return idx;
    };

    const measure = () => {
      readTabs();
      if (!tabs.length) return;
      const first = tabs[0];
      const rectW = first.offsetWidth || 64;
      const rectH = first.offsetHeight || 50;
      slot = tabs.length > 1 ? (tabs[1].offsetLeft - first.offsetLeft) || rectW : rectW;
      lensW = rectW;
      lensH = rectH;
      lens.style.width = lensW + "px";
      lens.style.height = lensH + "px";
      lens.style.top = first.offsetTop + "px";
      const st = getComputedStyle(navEl);
      growX = parseFloat(st.getPropertyValue("--lg-lens-grow-x")) || 18;
      growY = parseFloat(st.getPropertyValue("--lg-lens-grow-y")) || 12;
      const shape = shapeOf(lens);
      if (shape) {
        const maps = selectionRimMaps(shape);
        lens.style.setProperty("--lg-rim", maps.rim);
        lens.style.setProperty("--lg-rim-bright", maps.brightRim);
      }
    };

    const paint = () => {
      const { x, lift } = state;
      const sx = 1 + (growX / Math.max(1, lensW)) * lift;
      const sy = 1 + (growY / Math.max(1, lensH)) * lift;
      lens.style.transform = `translateX(${x.toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      const clampedLift = unit(lift);
      lens.style.setProperty("--lg-lift", String(clampedLift));
      lens.style.setProperty("--lg-lift-y", String(sy));
      const under = unit((lift - DOCK_UNDER) / (1 - DOCK_UNDER));
      lens.style.setProperty("--lg-rest", String(unit(1 - lift / DOCK_UNDER)));
      lens.style.setProperty("--lg-under", String(under));
      navEl.toggleAttribute("data-under", lift > DOCK_UNDER);
      if (!gesture && lift < 0.01) {
        delete navEl.dataset.refracting;
        dockRoot?.removeAttribute("data-dock-lifted");
      }
      backdrop?.update(under);
    };

    const xSpring = createSpring(0, DOCK_REST[0], DOCK_REST[1], v => { state.x = v; paint(); });
    const liftSpring = createSpring(0, DOCK_REST[2], DOCK_REST[3], v => { state.lift = v; paint(); });

    const move = (targetX, lifted, instant = false) => {
      const [xs, xd, ls, ld] = gesture ? DOCK_DRAG : DOCK_REST;
      xSpring.tune(xs, xd);
      liftSpring.tune(ls, ld);
      xSpring.set(targetX, instant);
      liftSpring.set(lifted ? 1 : 0, instant);
    };

    const syncActive = (instant = false) => {
      const idx = readTabs();
      active = idx;
      if (gesture) return;
      const show = active >= 0 && tabs.length > 0;
      navEl.toggleAttribute("data-hidden", !show);
      if (show) {
        const targetX = tabs[active].offsetLeft;
        move(targetX, false, instant || !shown);
        shown = true;
      }
    };

    const fitTheme = () => {
      measure();
      const isLight = (parseFloat(getComputedStyle(lens).getPropertyValue("--lg-lens-shine")) || -1) < 0;
      navEl.toggleAttribute("data-light", isLight);
      backdrop?.refit();
    };

    const lightTrack = (e, box, scale) => {
      if (dockSurface) {
        const sBox = dockSurface.getBoundingClientRect();
        if (sBox.width) dockSurface.style.setProperty("--lg-x", `${clamp(((e.clientX - sBox.left) / sBox.width) * 100, 0, 100)}%`);
      }
      const localX = (e.clientX - box.left) / scale;
      lens.style.setProperty("--lg-x", `${clamp(((localX - state.x) / Math.max(1, lensW)) * 100, 0, 100)}%`);
    };

    const minX = () => (tabs.length ? tabs[0].offsetLeft : 0);
    const maxX = () => (tabs.length ? tabs[tabs.length - 1].offsetLeft : 0);
    const pointerTargetX = e => clamp(gesture.anchor + (e.clientX - gesture.x) / gesture.scale, minX(), maxX());

    const release = () => {
      const old = gesture;
      gesture = null;
      delete navEl.dataset.lifted;
      delete lens.dataset.pressed;
      if (old && navEl.hasPointerCapture(old.id)) navEl.releasePointerCapture(old.id);
      return old;
    };

    const onPointerDown = e => {
      const tab = e.target.closest?.("button");
      if (!e.isPrimary || e.button !== 0 || gesture || !tab || tab.parentElement !== navEl) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      cancelAnimationFrame(settleFrame);
      fitTheme();
      const box = navEl.getBoundingClientRect();
      gesture = {
        id: e.pointerId,
        x: e.clientX,
        anchor: tab.offsetLeft,
        moved: false,
        box,
        scale: navEl.offsetWidth && box.width ? box.width / navEl.offsetWidth : 1,
      };
      suppressClick = false;
      navEl.dataset.lifted = "";
      navEl.dataset.refracting = "";
      delete navEl.dataset.hidden;
      lens.dataset.pressed = "";
      dockRoot?.setAttribute("data-dock-lifted", "");
      lightTrack(e, box, gesture.scale);
      move(gesture.anchor, true, !shown);
      shown = true;
    };

    const onPointerMove = e => {
      if (e.pointerId !== gesture?.id) return;
      if (!gesture.moved && Math.abs(e.clientX - gesture.x) > 5) {
        gesture.moved = true;
        try { navEl.setPointerCapture(e.pointerId); } catch {}
      }
      if (gesture.moved) move(pointerTargetX(e), true);
      lightTrack(e, gesture.box, gesture.scale);
    };

    const onPointerEnd = e => {
      if (e.pointerId !== gesture?.id) return;
      if (e.type === "lostpointercapture" && e.target !== navEl) return;
      const targetPos = pointerTargetX(e);
      let nearest = 0;
      let bestDist = Infinity;
      tabs.forEach((t, i) => {
        const d = Math.abs(t.offsetLeft - targetPos);
        if (d < bestDist) { bestDist = d; nearest = i; }
      });
      const { moved, box } = release();
      const near = e.clientY >= box.top - 26 && e.clientY <= box.bottom + 26;
      if (e.type === "pointerup" && (moved || near)) {
        suppressClick = true;
        settleFrame = requestAnimationFrame(() => {
          settleFrame = 0;
          suppressClick = false;
          syncActive(false);
        });
        tabs[nearest]?.click();
      } else {
        suppressClick = moved;
        if (moved) requestAnimationFrame(() => { suppressClick = false; });
        syncActive(false);
      }
    };

    const onClickCapture = e => {
      if (e.isTrusted && suppressClick && e.detail !== 0) {
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
      }
    };

    navEl.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    navEl.addEventListener("lostpointercapture", onPointerEnd);
    navEl.addEventListener("click", onClickCapture, true);

    const mo = new MutationObserver(() => {
      measure();
      syncActive(false);
    });
    mo.observe(navEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-current"] });

    const ro = new ResizeObserver(() => {
      measure();
      if (!gesture) syncActive(true);
    });
    ro.observe(navEl);

    measure();
    syncActive(true);

    const ctrl = {
      sync: (instant = false) => { measure(); syncActive(instant); },
      destroy: () => {
        xSpring.stop();
        liftSpring.stop();
        backdrop?.destroy();
        mo.disconnect();
        ro.disconnect();
        lens.remove();
        mountedDocks.delete(navEl);
      },
    };
    mountedDocks.set(navEl, ctrl);
    return ctrl;
  }

  /* ── 7. iOS 26 Lifted Refractive Switch (Glisse switch.tsx) ────── */
  const SWITCH_TRAVEL = 20; // 46px track minus 22px thumb and two 2px insets
  const mountedSwitches = new WeakMap();

  function enhanceSwitch(rowEl) {
    if (!(rowEl instanceof HTMLElement) || mountedSwitches.has(rowEl)) return;
    const sw = rowEl.classList.contains("settings-switch") ? rowEl : rowEl.querySelector(".settings-switch");
    if (!sw || sw.classList.contains("lg-switch-mounted")) return;
    sw.classList.add("lg-switch-mounted");
    sw.innerHTML =
      `<span class="lg-switch-bed" aria-hidden="true"><span class="lg-switch-track"><span class="lg-switch-fill"></span></span></span>` +
      `<span class="lg-switch-bed lg-switch-inset" aria-hidden="true"><span class="lg-switch-track"><span class="lg-switch-fill"></span></span></span>` +
      `<span class="lg-switch-thumb" aria-hidden="true"><span class="lg-thumb-face"></span></span>`;

    const bed = sw.querySelector(".lg-switch-bed:not(.lg-switch-inset)");
    const inset = sw.querySelector(".lg-switch-inset");
    const fills = [...sw.querySelectorAll(".lg-switch-fill")];
    const thumb = sw.querySelector(".lg-switch-thumb");
    const face = sw.querySelector(".lg-thumb-face");
    const lens = createContentLens(thumb, inset, SWITCH_LENS_OPTS, bed);

    const isChecked = () => rowEl.getAttribute("aria-checked") === "true";
    let x = isChecked() ? SWITCH_TRAVEL : 0;
    let scale = 1;

    const paint = () => {
      thumb.style.transform = `translate(${x.toFixed(2)}px, -50%) scale(${scale.toFixed(4)})`;
      lens.update();
    };

    const init = isChecked() ? 1 : 0;
    const posSpring = createSpring(init, 680, 43, v => { x = v * SWITCH_TRAVEL; paint(); });
    const colSpring = createSpring(init, 740, 54, v => {
      const o = String(unit(v));
      for (const f of fills) f.style.opacity = o;
    });
    const liftSpring = createSpring(0, 2000, 80, v => {
      scale = 1 + .1 * v;
      face.style.opacity = String(1 - .18 * unit(v));
      sw.style.setProperty("--lg-lift", String(unit(v)));
      lens.setActive(v > 0.01 && !isReducedTransparency());
      paint();
    });

    posSpring.paint();
    colSpring.paint();
    liftSpring.paint();

    const syncFromAria = () => {
      const checked = isChecked() ? 1 : 0;
      posSpring.set(checked);
      colSpring.set(checked);
    };

    const mo = new MutationObserver(syncFromAria);
    mo.observe(rowEl, { attributes: true, attributeFilter: ["aria-checked"] });

    let gesture = null;
    let suppressRowClick = false;

    const onDown = e => {
      if (!e.isPrimary || e.button !== 0 || rowEl.disabled) return;
      const box = sw.getBoundingClientRect();
      gesture = {
        id: e.pointerId,
        x: e.clientX,
        from: isChecked() ? 1 : 0,
        moved: false,
        onThumb: sw.contains(e.target),
        scale: sw.offsetWidth && box.width ? box.width / sw.offsetWidth : 1,
      };
      suppressRowClick = false;
      liftSpring.set(1);
      window.addEventListener("pointermove", onMove, { passive: true });
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    };

    const onMove = e => {
      if (e.pointerId !== gesture?.id || !gesture.onThumb) return;
      const dx = (e.clientX - gesture.x) / gesture.scale;
      if (!gesture.moved && Math.abs(dx) < 4) return;
      gesture.moved = true;
      const v = gesture.from + dx / SWITCH_TRAVEL;
      const over = v < 0 ? v : v > 1 ? v - 1 : 0;
      posSpring.set(unit(v) + over / 22);
      colSpring.set(v > 0.5 ? 1 : 0);
    };

    const onEnd = e => {
      if (e && e.pointerId !== gesture?.id) return;
      const g = gesture;
      gesture = null;
      liftSpring.set(0);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      if (g?.moved && e?.type === "pointerup") {
        const v = g.from + (e.clientX - g.x) / g.scale / SWITCH_TRAVEL;
        const nextChecked = v > 0.5;
        if (nextChecked !== isChecked()) {
          rowEl.click();
        } else {
          syncFromAria();
        }
        suppressRowClick = true;
        requestAnimationFrame(() => { suppressRowClick = false; });
      } else {
        syncFromAria();
      }
    };

    rowEl.addEventListener("pointerdown", onDown);
    rowEl.addEventListener("click", e => {
      if (suppressRowClick && e.isTrusted) {
        suppressRowClick = false;
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    mountedSwitches.set(rowEl, {
      destroy: () => {
        mo.disconnect();
        posSpring.stop();
        colSpring.stop();
        liftSpring.stop();
        lens.destroy();
        mountedSwitches.delete(rowEl);
      },
    });
  }

  /* ── 7b. Glisse Progressive Scroll Edge Softening (Glisse scroll.tsx) ── */
  const SCROLL_STAGES = [
    [0.15, 1],
    [0.34, 0.8],
    [0.6, 0.6],
    [1, 0.4],
  ];
  const SCROLL_PER = 0.22;
  const SCROLL_MOST = 10;
  const scrollRamps = new Map();
  let scrollFilterSeq = 0;

  function scrollRamp(end, up = false) {
    const key = up ? -end : end;
    let url = scrollRamps.get(key);
    if (url === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return "";
      const fade = up ? ctx.createLinearGradient(0, canvas.height, 0, 0) : ctx.createLinearGradient(0, 0, 0, canvas.height);
      fade.addColorStop(Math.max(0, end - 0.4), "#000");
      fade.addColorStop(end, "transparent");
      ctx.fillStyle = fade;
      ctx.fillRect(0, 0, 1, canvas.height);
      url = canvas.toDataURL();
      scrollRamps.set(key, url);
    }
    return url;
  }

  function createScrollSoftenFilter(id, foot = false) {
    const filter = svgEl("filter", {
      id,
      x: 0,
      y: 0,
      width: "100%",
      height: "100%",
      "color-interpolation-filters": "sRGB",
    });
    const makeBand = (from, up) => {
      const name = up ? "foot" : "";
      const parts = [];
      const blurs = [];
      const boxed = (kind, attrs) => {
        const part = svgEl(kind, { x: 0, y: 0, ...attrs });
        parts.push(part);
        return part;
      };
      let last = "SourceGraphic";
      SCROLL_STAGES.forEach(([, end], at) => {
        const blur = boxed("feGaussianBlur", { in: "SourceGraphic", stdDeviation: 0, result: `${name}blurred${at}` });
        blurs.push(blur);
        filter.append(
          boxed("feImage", { href: scrollRamp(end, up), preserveAspectRatio: "none", result: `${name}ramp${at}` }),
          blur,
          boxed("feComposite", { in: `${name}blurred${at}`, in2: `${name}ramp${at}`, operator: "in", result: `${name}more${at}` }),
          boxed("feComposite", { in: last, in2: `${name}ramp${at}`, operator: "out", result: `${name}less${at}` }),
          boxed("feComposite", { in: `${name}more${at}`, in2: `${name}less${at}`, operator: "arithmetic", k1: 0, k2: 1, k3: 1, k4: 0, result: `${name}soft${at}` })
        );
        last = `${name}soft${at}`;
      });
      filter.append(
        boxed("feFlood", { "flood-color": "#000", result: `${name}band` }),
        svgEl("feComposite", { in: from, in2: `${name}band`, operator: "out", result: `${name}sharp` }),
        svgEl("feComposite", { in: last, in2: `${name}sharp`, operator: "arithmetic", k1: 0, k2: 1, k3: 1, k4: 0, result: `${name}done` })
      );
      return (depth, width, y) => {
        const safeDepth = Math.max(0, Math.round(depth));
        const safeWidth = Math.max(1, Math.round(width));
        const off = safeDepth < 1;
        for (const part of parts) {
          part.setAttribute("y", String(off ? -9999 : Math.round(y)));
          part.setAttribute("width", String(safeWidth));
          part.setAttribute("height", String(off ? 1 : safeDepth));
        }
        const most = off ? 0 : Math.min(SCROLL_MOST, safeDepth * SCROLL_PER);
        blurs.forEach((blur, at) => {
          blur.setAttribute("stdDeviation", String(Math.round(most * SCROLL_STAGES[at][0] * 100) / 100));
        });
      };
    };
    const top = makeBand("SourceGraphic", false);
    const bottom = foot ? makeBand("done", true) : null;
    return {
      filter,
      fit(topDepth, width, bottomDepth = 0, height = 0) {
        top(topDepth, width, 0);
        bottom?.(bottomDepth, width, Math.max(0, height - bottomDepth));
      },
    };
  }

  function attachScrollSoften(around, view, { bar = 0, foot = 0 } = {}) {
    if (!(around instanceof HTMLElement) || !(view instanceof HTMLElement)) return { sync() {}, destroy() {} };
    const id = `glisse-scroll-${++scrollFilterSeq}`;
    const soft = createScrollSoftenFilter(id, true);
    defsContainer().append(soft.filter);
    let topBand = Number(bar) || 0;
    let botBand = Number(foot) || 0;
    let lastState = "";

    const updateEdges = () => {
      const top = view.scrollTop;
      const maxScroll = Math.max(0, view.scrollHeight - view.clientHeight);
      const under = top > 1;
      const over = maxScroll - top > 1;
      around.toggleAttribute("data-under", under);
      around.toggleAttribute("data-over", over);
    };

    const sync = (nextBar, nextFoot) => {
      if (typeof nextBar === "number") topBand = Math.max(0, nextBar);
      if (typeof nextFoot === "number") botBand = Math.max(0, nextFoot);
      around.style.setProperty("--lg-edge-top-size", `${Math.round(topBand)}px`);
      around.style.setProperty("--lg-edge-bottom-size", `${Math.round(botBand)}px`);
      const scrolls = view.scrollHeight > view.clientHeight + 1;
      const width = around.clientWidth;
      const height = around.clientHeight;
      const state = scrolls ? `${Math.round(topBand)}|${Math.round(botBand)}|${width}|${height}|${view.scrollHeight}|${view.clientHeight}` : "flat";
      updateEdges();
      if (state === lastState) return;
      lastState = state;
      if (scrolls && width > 0 && height > 0 && (topBand > 0 || botBand > 0) && !isReducedTransparency()) {
        around.dataset.soften = "filter";
        soft.fit(topBand, width, botBand, height);
        around.style.filter = `url("#${id}")`;
      } else {
        delete around.dataset.soften;
        around.style.removeProperty("filter");
      }
    };

    const onScroll = () => updateEdges();
    view.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => sync()) : null;
    ro?.observe(around);
    ro?.observe(view);
    if (view.firstElementChild) ro?.observe(view.firstElementChild);

    sync(topBand, botBand);
    return {
      sync,
      destroy() {
        view.removeEventListener("scroll", onScroll);
        ro?.disconnect();
        soft.filter.remove();
        around.style.removeProperty("filter");
        around.style.removeProperty("--lg-edge-top-size");
        around.style.removeProperty("--lg-edge-bottom-size");
        delete around.dataset.soften;
        delete around.dataset.under;
        delete around.dataset.over;
      },
    };
  }

  /* Shared 4-stage Glisse progressive bottom-blur SVG filter for visual tag cards
   * (zero backdrop-filter seam, single shared filter node in objectBoundingBox units). */
  function ensureCardSoftenFilter() {
    const id = "glisse-card-soften";
    if (document.getElementById(id)) return id;
    const filter = svgEl("filter", {
      id,
      filterUnits: "objectBoundingBox",
      primitiveUnits: "objectBoundingBox",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      "color-interpolation-filters": "sRGB",
    });
    const bandY = 0.40;
    const bandH = 0.60;
    const stages = [
      [0.010, 1.0],
      [0.024, 0.8],
      [0.044, 0.6],
      [0.072, 0.4],
    ];
    let last = "SourceGraphic";
    stages.forEach(([std, end], at) => {
      const sx = (std / 1.15).toFixed(4);
      const sy = std.toFixed(4);
      filter.append(
        svgEl("feImage", {
          x: 0, y: bandY, width: 1, height: bandH,
          href: scrollRamp(end, true),
          preserveAspectRatio: "none",
          result: `cramp${at}`,
        }),
        svgEl("feGaussianBlur", {
          x: 0, y: bandY, width: 1, height: bandH,
          in: "SourceGraphic",
          stdDeviation: `${sx} ${sy}`,
          edgeMode: "duplicate",
          result: `cblur${at}`,
        }),
        svgEl("feComposite", { x: 0, y: bandY, width: 1, height: bandH, in: `cblur${at}`, in2: `cramp${at}`, operator: "in", result: `cmore${at}` }),
        svgEl("feComposite", { x: 0, y: bandY, width: 1, height: bandH, in: last, in2: `cramp${at}`, operator: "out", result: `cless${at}` }),
        svgEl("feComposite", { x: 0, y: bandY, width: 1, height: bandH, in: `cmore${at}`, in2: `cless${at}`, operator: "arithmetic", k1: 0, k2: 1, k3: 1, k4: 0, result: `csoft${at}` })
      );
      last = `csoft${at}`;
    });
    filter.append(
      svgEl("feFlood", { x: 0, y: bandY, width: 1, height: bandH, "flood-color": "#000", result: "cband" }),
      svgEl("feComposite", { in: "SourceGraphic", in2: "cband", operator: "out", result: "csharp" }),
      svgEl("feComposite", { in: last, in2: "csharp", operator: "arithmetic", k1: 0, k2: 1, k3: 1, k4: 0, result: "cdone" })
    );
    defsContainer().append(filter);
    return id;
  }

  /* ── 7c. Apple iOS 26 Liquid Glass Motion & Morph Primitives ───── */
  const mountedSheen = new WeakSet();
  function attachHoverSheen(el) {
    if (!(el instanceof HTMLElement) || mountedSheen.has(el)) return;
    mountedSheen.add(el);
    let raf = 0, lastE = null, cachedBox = null, boxAt = 0;
    const paint = () => {
      raf = 0;
      if (!lastE || !el.isConnected) return;
      const now = performance.now();
      if (!cachedBox || now - boxAt > 450) {
        cachedBox = el.getBoundingClientRect();
        boxAt = now;
      }
      if (!cachedBox.width || !cachedBox.height) return;
      const px = `${clamp(((lastE.clientX - cachedBox.left) / cachedBox.width) * 100, 0, 100).toFixed(1)}%`;
      const py = `${clamp(((lastE.clientY - cachedBox.top) / cachedBox.height) * 100, 0, 100).toFixed(1)}%`;
      el.style.setProperty("--lg-x", px);
      el.style.setProperty("--lg-y", py);
    };
    el.addEventListener("pointerenter", e => {
      if (e.pointerType !== "mouse") return;
      el.dataset.hovered = "";
      cachedBox = el.getBoundingClientRect();
      boxAt = performance.now();
      lastE = e;
      if (!raf) raf = requestAnimationFrame(paint);
    }, { passive: true });
    el.addEventListener("pointermove", e => {
      if (e.pointerType !== "mouse") return;
      lastE = e;
      if (!raf) raf = requestAnimationFrame(paint);
    }, { passive: true });
    el.addEventListener("pointerleave", () => {
      delete el.dataset.hovered;
      lastE = null;
      cachedBox = null;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }, { passive: true });
  }

  const activePulses = new WeakMap();
  function liquidPulse(el, amount = 0.048) {
    if (!(el instanceof HTMLElement) || !el.isConnected || isReducedMotion() || el.hasAttribute("data-pressed")) return;
    activePulses.get(el)?.stop();
    const sp = createSpring(1 + amount, 500, 27, (v, _vel, settled) => {
      if (!el.isConnected || el.hasAttribute("data-pressed")) { sp.stop(); return; }
      if (settled) {
        el.style.removeProperty("scale");
        activePulses.delete(el);
        return;
      }
      el.style.scale = `${v.toFixed(4)} ${(1 / Math.sqrt(Math.max(0.88, v))).toFixed(4)}`;
    });
    activePulses.set(el, sp);
    sp.set(1, false, amount * 3.8);
  }

  /* ── Zero-Reflow Morph Shell + Dynamic Velocity-Reactive SVG Specular Rim ── */
  let rimGradSeq = 0;
  const morphShells = new WeakMap();

  function roundedRectPath(x, y, w, h, tl, tr, br, bl) {
    const f = Math.min(
      1,
      w / Math.max(1e-4, tl + tr),
      w / Math.max(1e-4, bl + br),
      h / Math.max(1e-4, tl + bl),
      h / Math.max(1e-4, tr + br)
    );
    const rTL = Math.max(0, tl * f);
    const rTR = Math.max(0, tr * f);
    const rBR = Math.max(0, br * f);
    const rBL = Math.max(0, bl * f);
    const n = v => (Math.round(v * 20) / 20);
    return (
      `M${n(x + rTL)} ${n(y)}` +
      `H${n(x + w - rTR)}` +
      `A${n(rTR)} ${n(rTR)} 0 0 1 ${n(x + w)} ${n(y + rTR)}` +
      `V${n(y + h - rBR)}` +
      `A${n(rBR)} ${n(rBR)} 0 0 1 ${n(x + w - rBR)} ${n(y + h)}` +
      `H${n(x + rBL)}` +
      `A${n(rBL)} ${n(rBL)} 0 0 1 ${n(x)} ${n(y + h - rBL)}` +
      `V${n(y + rTL)}` +
      `A${n(rTL)} ${n(rTL)} 0 0 1 ${n(x + rTL)} ${n(y)}Z`
    );
  }

  function ensureMorphShell(host, targetW, targetH, targetR) {
    let rec = morphShells.get(host);
    if (rec && rec.shell.isConnected && rec.rimSvg.isConnected) return rec;
    host.classList.add("lg-shell-host");
    host.removeAttribute("data-gpu-rim");
    host.removeAttribute("data-rim");

    const shell = document.createElement("span");
    shell.className = "lg-morph-shell";
    shell.setAttribute("aria-hidden", "true");

    const gradId = `lg-rim-grad-${++rimGradSeq}`;
    const isDark = Boolean(host.closest?.('[data-theme="dark"]'));
    const rimSvg = svgEl("svg", {
      class: "lg-morph-rim",
      "aria-hidden": "true",
      focusable: "false",
      "shape-rendering": "geometricPrecision",
    });
    const defs = svgEl("defs");
    const grad = svgEl("linearGradient", { id: gradId, x1: "0%", y1: "0%", x2: "100%", y2: "100%" });
    const s0 = svgEl("stop", { offset: "0%", "stop-color": "#fff", "stop-opacity": isDark ? "0.34" : "0.78" });
    const s1 = svgEl("stop", { offset: "26%", "stop-color": "#fff", "stop-opacity": isDark ? "0.08" : "0.20" });
    const s2 = svgEl("stop", { offset: "54%", "stop-color": "#fff", "stop-opacity": isDark ? "0.03" : "0.06" });
    const s3 = svgEl("stop", { offset: "78%", "stop-color": "#fff", "stop-opacity": isDark ? "0.10" : "0.24" });
    const s4 = svgEl("stop", { offset: "100%", "stop-color": "#fff", "stop-opacity": isDark ? "0.24" : "0.52" });
    grad.append(s0, s1, s2, s3, s4);
    defs.append(grad);

    const outerPath = svgEl("path", {
      fill: "none",
      stroke: isDark ? "rgba(255,255,255,0.10)" : "rgba(18,22,34,0.085)",
      "stroke-width": "0.75",
    });
    const specPath = svgEl("path", {
      fill: "none",
      stroke: `url(#${gradId})`,
      "stroke-width": "1.25",
    });
    rimSvg.append(defs, outerPath, specPath);
    host.prepend(shell, rimSvg);

    // Bind fast live bezel refraction directly onto host when explicitly opted in
    if (!isFlat(host) && refractsBackdrop(host) && targetW > 16 && targetH > 16) {
      fitFastBackdropLens(host, { width: targetW, height: targetH, radius: targetR, exponent: 2 });
    }

    rec = {
      shell, rimSvg, grad, s0, s4, outerPath, specPath, isDark,
      lastBr: "", lastAlpha: "", lastDOuter: "", lastDSpec: "", lastGradKey: "",
    };
    morphShells.set(host, rec);
    return rec;
  }

  function paintMorphShell(rec, hostW, hostH, lx, ly, w, h, rTL, rTR, rBR, rBL, alpha, vx, vy, atRest) {
    const safeW = Math.max(12, w);
    const safeH = Math.max(12, h);
    const sx = safeW / Math.max(1, hostW);
    const sy = safeH / Math.max(1, hostH);
    const sh = rec.shell;
    const alphaStr = atRest ? "1" : alpha.toFixed(3);

    if (atRest) {
      sh.style.removeProperty("transform");
      if (rec.lastBr) {
        sh.style.removeProperty("border-radius");
        rec.lastBr = "";
      }
      if (rec.lastAlpha !== "1") {
        sh.style.opacity = "1";
        rec.rimSvg.style.opacity = "1";
        rec.lastAlpha = "1";
      }
    } else {
      sh.style.transform = `translate3d(${lx.toFixed(2)}px, ${ly.toFixed(2)}px, 0) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`;
      const rxTL = (rTL / sx).toFixed(1), rxTR = (rTR / sx).toFixed(1), rxBR = (rBR / sx).toFixed(1), rxBL = (rBL / sx).toFixed(1);
      const ryTL = (rTL / sy).toFixed(1), ryTR = (rTR / sy).toFixed(1), ryBR = (rBR / sy).toFixed(1), ryBL = (rBL / sy).toFixed(1);
      const br = `${rxTL}px ${rxTR}px ${rxBR}px ${rxBL}px / ${ryTL}px ${ryTR}px ${ryBR}px ${ryBL}px`;
      if (br !== rec.lastBr) {
        sh.style.borderRadius = br;
        rec.lastBr = br;
      }
      if (alphaStr !== rec.lastAlpha) {
        sh.style.opacity = alphaStr;
        rec.rimSvg.style.opacity = alphaStr;
        rec.lastAlpha = alphaStr;
      }
    }

    // Crisp concentric scale-invariant SVG specular rim + velocity-driven directional light flow (write-skipped when unchanged)
    const dOuter = roundedRectPath(
      lx + 0.35,
      ly + 0.35,
      Math.max(4, safeW - 0.7),
      Math.max(4, safeH - 0.7),
      Math.max(0, rTL - 0.35),
      Math.max(0, rTR - 0.35),
      Math.max(0, rBR - 0.35),
      Math.max(0, rBL - 0.35)
    );
    if (dOuter !== rec.lastDOuter) {
      rec.outerPath.setAttribute("d", dOuter);
      rec.lastDOuter = dOuter;
    }
    const dSpec = roundedRectPath(
      lx + 0.85,
      ly + 0.85,
      Math.max(4, safeW - 1.7),
      Math.max(4, safeH - 1.7),
      Math.max(0, rTL - 0.85),
      Math.max(0, rTR - 0.85),
      Math.max(0, rBR - 0.85),
      Math.max(0, rBL - 0.85)
    );
    if (dSpec !== rec.lastDSpec) {
      rec.specPath.setAttribute("d", dSpec);
      rec.lastDSpec = dSpec;
    }

    // Subtle directional light flow across the glass edge during motion
    const speed = atRest ? 0 : Math.hypot(vx, vy);
    const shift = atRest ? 0 : Math.round(clamp((vx * 0.45 - vy * 0.35) / 1400, -0.34, 0.34) * 25) / 25;
    const boost = atRest ? 0 : Math.round(clamp(speed / 2400, 0, 0.16) * 50) / 50;
    const gradKey = `${shift}|${boost}`;
    if (gradKey !== rec.lastGradKey) {
      rec.lastGradKey = gradKey;
      const angle = Math.PI * 0.25 + shift * 1.1;
      const dx = Math.cos(angle) * 50;
      const dy = Math.sin(angle) * 50;
      rec.grad.setAttribute("x1", `${(50 - dx).toFixed(1)}%`);
      rec.grad.setAttribute("y1", `${(50 - dy).toFixed(1)}%`);
      rec.grad.setAttribute("x2", `${(50 + dx).toFixed(1)}%`);
      rec.grad.setAttribute("y2", `${(50 + dy).toFixed(1)}%`);
      rec.s0.setAttribute("stop-opacity", ((rec.isDark ? 0.34 : 0.78) + boost).toFixed(3));
      rec.s4.setAttribute("stop-opacity", ((rec.isDark ? 0.24 : 0.52) + boost * 0.8).toFixed(3));
    }
  }

  /* ── Unified 4-Edge Independent Liquid Shell Morph Engine ─────────
   * Combines:
   * - FluidUI MorphDialog: 4 independent edge springs (l, t, r, b) + velocity-driven corner bulge + full velocity inheritance
   * - ReactDrops SoapBubbleMenu: pre-determined panel layout + GPU-scaled glass shell + decoupled crisp content
   * - Libraries.dev liquid-gooey: smooth contour separation & zero-reflow silhouette tracking
   * - Zero layout mutations per frame, live SVG bezel refraction on every frame, identical timing at 60Hz–240Hz! */
  const activeMorphs = new WeakMap();
  const runningMorphLoops = new Set();
  let morphRaf = 0;
  let morphLast = 0;

  function tickMorphLoops(now) {
    morphRaf = 0;
    const dt = Math.min(0.05, Math.max(1 / 480, (now - morphLast) / 1000));
    morphLast = now;
    for (const ctrl of [...runningMorphLoops]) {
      if (!ctrl.step(dt)) runningMorphLoops.delete(ctrl);
    }
    if (runningMorphLoops.size) morphRaf = requestAnimationFrame(tickMorphLoops);
  }

  function wakeMorphLoop(ctrl) {
    runningMorphLoops.add(ctrl);
    if (!morphRaf) {
      morphLast = performance.now();
      morphRaf = requestAnimationFrame(tickMorphLoops);
    }
  }

  function beginMorph(el) {
    if (!(el instanceof HTMLElement)) return;
    mountedPress.get(el)?.reset?.();
    mountedGlass.get(el)?.onMorphStart?.();
  }

  function endMorph(el) {
    if (!(el instanceof HTMLElement)) return;
    mountedGlass.get(el)?.onMorphEnd?.();
  }

  function resolveTriggerBox(targetRect, anchor, point, hostRect) {
    const tw = targetRect.width, th = targetRect.height;
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      const sz = Math.min(34, tw, th);
      const x = clamp(point.x - sz / 2, targetRect.left, targetRect.left + tw - sz);
      const y = clamp(point.y - sz / 2, targetRect.top, targetRect.top + th - sz);
      return { l: x, t: y, r: x + sz, b: y + sz, rad: sz / 2 };
    }
    const base = hostRect || (anchor instanceof HTMLElement && anchor.isConnected ? anchor.getBoundingClientRect() : null);
    if (base && base.width > 0 && base.height > 0) {
      const w = Math.min(Math.max(34, base.width), tw);
      const h = Math.min(Math.max(34, base.height), th);
      const x = base.left + (base.width - w) / 2;
      const y = base.top + (base.height - h) / 2;
      const rad = Math.min(w / 2, h / 2, 22);
      return { l: x, t: y, r: x + w, b: y + h, rad };
    }
    const w = Math.min(44, tw), h = Math.min(42, th);
    return { l: targetRect.left, t: targetRect.top - 8, r: targetRect.left + w, b: targetRect.top - 8 + h, rad: 21 };
  }



  function createOrRetargetShellMorph(panel, inner, {
    mode = "in", // "in" | "out" | "handoff"
    anchor = null,
    point = null,
    hostRect = null,
    fromState = null,
    align = "start",
    alignAbove = false,
    omega = 19.2,
    zeta = 0.80,
    hydrateOnSettle = false,
    onContentReady = null,
    onDone = null,
  } = {}) {
    if (!(panel instanceof HTMLElement)) {
      onContentReady?.();
      onDone?.();
      return { cancel() {}, snapshot: () => null, progress: () => 1 };
    }

    const existing = activeMorphs.get(panel);
    if (isReducedMotion()) {
      existing?.cancel();
      const pr = panel.getBoundingClientRect();
      const cs = getComputedStyle(panel);
      const tR = parseFloat(cs.borderTopLeftRadius) || 20;
      const rec = ensureMorphShell(panel, pr.width || 1, pr.height || 1, tR);
      paintMorphShell(rec, pr.width || 1, pr.height || 1, 0, 0, pr.width || 1, pr.height || 1, tR, tR, tR, tR, 1, 0, 0, true);
      panel.style.setProperty("--ap-a", "1");
      if (inner instanceof HTMLElement) {
        inner.style.removeProperty("opacity");
        inner.style.removeProperty("transform");
        inner.style.removeProperty("clip-path");
      }
      onContentReady?.();
      onDone?.();
      return { cancel() {}, snapshot: () => null, progress: () => (mode === "out" ? 0 : 1) };
    }

    // Measure settled final panel box (NEVER mutated during morph!)
    const prevTarget = existing?.target || null;
    const pr = panel.getBoundingClientRect();
    const cs = getComputedStyle(panel);
    const tx = prevTarget ? prevTarget.l : (Number.isFinite(parseFloat(panel.style.left)) ? parseFloat(panel.style.left) : pr.left);
    const ty = prevTarget ? prevTarget.t : (Number.isFinite(parseFloat(panel.style.top)) ? parseFloat(panel.style.top) : pr.top);
    const tw = prevTarget ? prevTarget.w : Math.max(1, pr.width);
    const th = prevTarget ? prevTarget.h : Math.max(1, pr.height);
    const tR = prevTarget ? prevTarget.rad : (parseFloat(cs.borderTopLeftRadius) || 20);
    const padL = prevTarget ? prevTarget.padL : (parseFloat(cs.paddingLeft) || 0);
    const padT = prevTarget ? prevTarget.padT : (parseFloat(cs.paddingTop) || 0);
    const padR = prevTarget ? prevTarget.padR : (parseFloat(cs.paddingRight) || 0);
    const padB = prevTarget ? prevTarget.padB : (parseFloat(cs.paddingBottom) || 0);
    const targetBox = { l: tx, t: ty, r: tx + tw, b: ty + th, w: tw, h: th, rad: tR, padL, padT, padR, padB };

    const trig = resolveTriggerBox({ left: tx, top: ty, width: tw, height: th }, anchor, point, hostRect);
    const rec = ensureMorphShell(panel, tw, th, tR);
    if (!mountedGlass.has(panel)) attachGlass(panel);
    mountedGlass.get(panel)?.onMorphStart?.();

    // Determine initial state: inherit live state from existing morph, handoff fromState, or trigger/settled rect
    let s;
    const wasHandoff = mode === "handoff";
    if (existing) {
      s = { ...existing.state };
      existing.stopLoop();
    } else if (fromState) {
      const velCarry = wasHandoff ? 0.65 : 0.92;
      s = {
        l: fromState.l, t: fromState.t, r: fromState.r, b: fromState.b,
        vl: (fromState.vl || 0) * velCarry, vt: (fromState.vt || 0) * velCarry,
        vr: (fromState.vr || 0) * velCarry, vb: (fromState.vb || 0) * velCarry,
        rad: fromState.rad ?? tR, vrad: (fromState.vrad || 0) * 0.6,
        sa: wasHandoff ? clamp(fromState.sa ?? 1, 0.85, 1) : clamp(fromState.sa ?? 0.5, 0.12, 1),
        vsa: wasHandoff ? 0 : (fromState.vsa || 0) * 0.5,
      };
    } else if (mode === "out") {
      s = {
        l: targetBox.l, t: targetBox.t, r: targetBox.r, b: targetBox.b,
        vl: 0, vt: 0, vr: 0, vb: 0,
        rad: tR, vrad: 0,
        sa: 1, vsa: 0,
      };
    } else {
      s = {
        l: trig.l, t: trig.t, r: trig.r, b: trig.b,
        vl: 0, vt: 0, vr: 0, vb: 0,
        rad: trig.rad, vrad: 0,
        sa: 0.12, vsa: 0,
      };
    }

    const goal = mode === "out" ? trig : targetBox;
    const isOut = mode === "out";
    const rightAnchored = align === "end";
    const bottomAnchored = Boolean(alignAbove);

    // Direction-aware 4-edge coupled spring parameters:
    // - Expanding: far edges lead smoothly (farX slightly leads farY), near/anchor edges hold subtle liquid tension!
    // - Collapsing: far edges retract first while anchor edges linger briefly, condensing cleanly into trigger!
    // - Handoff: balanced cohesive liquid reshaping across all 4 edges!
    const wBase = isOut ? Math.max(omega, 23.0) : (wasHandoff ? Math.max(17.4, omega * 0.96) : omega);
    const zBase = isOut ? 0.90 : (wasHandoff ? 0.83 : zeta);

    const nearX = wz(wBase * (isOut ? 0.88 : 0.83), Math.min(0.95, zBase + 0.08));
    const farX = wz(wBase * (isOut ? 1.16 : 1.16), Math.max(0.75, zBase - 0.04));
    const nearY = wz(wBase * (isOut ? 0.86 : 0.81), Math.min(0.95, zBase + 0.08));
    const farY = wz(wBase * (isOut ? 1.08 : 1.01), Math.max(0.76, zBase - 0.03));

    const cfgL = rightAnchored ? farX : nearX;
    const cfgR = rightAnchored ? nearX : farX;
    const cfgT = bottomAnchored ? farY : nearY;
    const cfgB = bottomAnchored ? nearY : farY;
    const cfgRad = wz(wBase * 0.96, Math.min(0.94, zBase + 0.06));
    const cfgAlpha = wz(isOut ? 28 : 34, 0.98);

    // Subtle initial liquid launch impulse when starting from rest (never fights an interrupted velocity!)
    if (!existing && !fromState && !isOut) {
      const dxL = goal.l - s.l, dxR = goal.r - s.r, dyT = goal.t - s.t, dyB = goal.b - s.b;
      // Gentle forward kick on leading edges + subtle transient anchor retention
      s.vl += dxL * (rightAnchored ? 2.8 : 0.5);
      s.vr += dxR * (rightAnchored ? 0.5 : 2.8);
      s.vt += dyT * (bottomAnchored ? 2.3 : 0.35);
      s.vb += dyB * (bottomAnchored ? 0.35 : 2.3);
    }

    let stopped = false;
    let contentReadyFired = false;
    let lastInnerVis = "";
    const tmp = { value: 0, velocity: 0 };

    const finish = () => {
      if (stopped) return;
      stopped = true;
      runningMorphLoops.delete(ctrl);
      if (activeMorphs.get(panel) === ctrl) activeMorphs.delete(panel);
      if (!isOut) {
        s.l = targetBox.l; s.t = targetBox.t; s.r = targetBox.r; s.b = targetBox.b;
        s.vl = s.vt = s.vr = s.vb = 0; s.rad = tR; s.vrad = 0; s.sa = 1;
        paintMorphShell(rec, tw, th, 0, 0, tw, th, tR, tR, tR, tR, 1, 0, 0, true);
        panel.style.setProperty("--ap-a", "1");
        if (inner instanceof HTMLElement) {
          inner.style.removeProperty("visibility");
          inner.style.removeProperty("opacity");
          inner.style.removeProperty("transform");
          inner.style.removeProperty("clip-path");
        }
        mountedGlass.get(panel)?.onMorphEnd?.();
      }
      if (!contentReadyFired && !isOut) {
        contentReadyFired = true;
        onContentReady?.();
      }
      onDone?.();
    };

    const paintFrame = () => {
      if (!panel.isConnected) { finish(); return; }
      const w = Math.max(14, s.r - s.l);
      const h = Math.max(14, s.b - s.t);
      const lx = s.l - tx;
      const ly = s.t - ty;
      const maxCorner = Math.min(w, h) / 2;

      // FluidUI-inspired velocity-driven per-corner dynamic bulge (restrained liquid curvature)
      const bulgeK = 0.013;
      const maxBulge = 18;
      const rTL = clamp(s.rad + Math.min(Math.hypot(s.vl, s.vt) * bulgeK, maxBulge), 8, maxCorner);
      const rTR = clamp(s.rad + Math.min(Math.hypot(s.vr, s.vt) * bulgeK, maxBulge), 8, maxCorner);
      const rBR = clamp(s.rad + Math.min(Math.hypot(s.vr, s.vb) * bulgeK, maxBulge), 8, maxCorner);
      const rBL = clamp(s.rad + Math.min(Math.hypot(s.vl, s.vb) * bulgeK, maxBulge), 8, maxCorner);

      const covW = w / tw;
      const covH = h / th;
      const covMin = Math.min(covW, covH);
      const covArea = (w * h) / Math.max(1, tw * th);

      // Keep glass visible as it condenses into trigger, only fading cleanly right at trigger size
      const shellOpacity = isOut
        ? clamp(s.sa * smoothstep01((covArea - 0.025) / 0.16), 0, 1)
        : clamp(s.sa, 0, 1);

      const meanVx = (s.vl + s.vr) * 0.5;
      const meanVy = (s.vt + s.vb) * 0.5;
      paintMorphShell(rec, tw, th, lx, ly, w, h, rTL, rTR, rBR, rBL, shellOpacity, meanVx, meanVy, false);
      panel.style.setProperty("--ap-a", "1");

      // Independent content control: pixel-clearance gated so moving borders NEVER slice visible text or icons!
      if (inner instanceof HTMLElement) {
        const clipT = Math.max(0, ly - padT);
        const clipL = Math.max(0, lx - padL);
        const clipR = Math.max(0, (tw - padR) - (lx + w));
        const clipB = Math.max(0, (th - padB) - (ly + h));
        const maxClip = Math.max(clipL, clipR, clipT, clipB);

        let ca;
        if (isOut) {
          // Dissolve content cleanly BEFORE the contracting border reaches text/icons
          ca = smoothstep01(1 - maxClip / 10) * smoothstep01((covMin - 0.88) / 0.10);
        } else {
          // Opening / handoff: keep content hidden until glass envelope clears the content perimeter
          const clearWin = Math.min(20, Math.max(10, Math.min(tw, th) * 0.12));
          const clearFactor = smoothstep01(1 - maxClip / clearWin);
          const covFactor = smoothstep01((covMin - 0.78) / 0.18);
          ca = clearFactor * covFactor;
        }

        if (ca < 0.002) {
          if (lastInnerVis !== "hidden") {
            inner.style.visibility = "hidden";
            inner.style.opacity = "0";
            inner.style.removeProperty("clip-path");
            lastInnerVis = "hidden";
          }
        } else {
          if (lastInnerVis !== "visible") {
            inner.style.visibility = "visible";
            lastInnerVis = "visible";
          }
          const dx = (rightAnchored ? 3.5 : -3.5) * (1 - ca);
          const dy = (bottomAnchored ? 4.0 : -4.0) * (1 - ca);
          inner.style.opacity = ca.toFixed(3);
          inner.style.transform = ca < 0.995 ? `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` : "none";
          if (maxClip > 0.5) {
            const cr = Math.max(0, Math.min(rTL, rTR, rBR, rBL) - Math.max(padL, padT));
            inner.style.clipPath = `inset(${clipT.toFixed(1)}px ${clipR.toFixed(1)}px ${clipB.toFixed(1)}px ${clipL.toFixed(1)}px round ${cr.toFixed(1)}px)`;
          } else {
            inner.style.removeProperty("clip-path");
          }
        }
      }

      // Notify heavy panels (like Tag Filter) only after glass envelope has cleanly arrived (zero mid-stretch stall)
      const readyClip = Math.max(Math.max(0, ly - padT), Math.max(0, lx - padL), Math.max(0, (tw - padR) - (lx + w)), Math.max(0, (th - padB) - (ly + h)));
      if (!hydrateOnSettle && !contentReadyFired && !isOut && covW >= 0.95 && covH >= 0.93 && readyClip <= 6) {
        contentReadyFired = true;
        onContentReady?.();
      }
    };

    const ctrl = {
      state: s,
      target: targetBox,
      align,
      alignAbove,
      isOut,
      progress: () => {
        const curA = Math.max(0, (s.r - s.l) * (s.b - s.t));
        const trigA = Math.max(1, (trig.r - trig.l) * (trig.b - trig.t));
        const fullA = Math.max(trigA + 1, tw * th);
        return clamp((curA - trigA) / (fullA - trigA), 0, 1);
      },
      snapshot: () => ({ ...s }),
      stopLoop() {
        stopped = true;
        runningMorphLoops.delete(ctrl);
      },
      cancel() {
        stopped = true;
        runningMorphLoops.delete(ctrl);
        if (activeMorphs.get(panel) === ctrl) activeMorphs.delete(panel);
        panel.removeAttribute("data-lg-morphing");
      },
      step(dt) {
        if (stopped || !panel.isConnected) return false;
        stepSpring(s.l, s.vl, goal.l, cfgL[0], cfgL[1], dt, tmp); s.l = tmp.value; s.vl = tmp.velocity;
        stepSpring(s.r, s.vr, goal.r, cfgR[0], cfgR[1], dt, tmp); s.r = tmp.value; s.vr = tmp.velocity;
        stepSpring(s.t, s.vt, goal.t, cfgT[0], cfgT[1], dt, tmp); s.t = tmp.value; s.vt = tmp.velocity;
        stepSpring(s.b, s.vb, goal.b, cfgB[0], cfgB[1], dt, tmp); s.b = tmp.value; s.vb = tmp.velocity;
        stepSpring(s.rad, s.vrad, goal.rad, cfgRad[0], cfgRad[1], dt, tmp); s.rad = tmp.value; s.vrad = tmp.velocity;
        stepSpring(s.sa, s.vsa, isOut ? 0 : 1, cfgAlpha[0], cfgAlpha[1], dt, tmp); s.sa = clamp(tmp.value, 0, 1); s.vsa = tmp.velocity;

        paintFrame();

        // Refresh-rate-invariant rest check (checks BOTH position error AND velocity!)
        const posErr = Math.max(Math.abs(s.l - goal.l), Math.abs(s.r - goal.r), Math.abs(s.t - goal.t), Math.abs(s.b - goal.b));
        const velMag = Math.max(Math.abs(s.vl), Math.abs(s.vr), Math.abs(s.vt), Math.abs(s.vb));
        if (isOut) {
          const w = Math.max(0, s.r - s.l), h = Math.max(0, s.b - s.t);
          const covArea = (w * h) / Math.max(1, tw * th);
          if ((posErr < 1.4 && velMag < 18) || (covArea < 0.03 && posErr < 6)) {
            finish();
            return false;
          }
        } else if (posErr < 0.24 && velMag < 2.4 && Math.abs(s.rad - goal.rad) < 0.25) {
          finish();
          return false;
        }
        return true;
      },
    };

    activeMorphs.set(panel, ctrl);
    paintFrame();
    wakeMorphLoop(ctrl);
    return ctrl;
  }

  function syncMorphShell(host) {
    if (!(host instanceof HTMLElement) || !host.isConnected || activeMorphs.has(host) || host.dataset.lgCapsule === "1") return;
    const rec = morphShells.get(host);
    if (!rec) return;
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const rad = parseFloat(getComputedStyle(host).borderTopLeftRadius) || 20;
    paintMorphShell(rec, r.width, r.height, 0, 0, r.width, r.height, rad, rad, rad, rad, 1, 0, 0, true);
  }

  function captureMorphState(panel) {
    if (!(panel instanceof HTMLElement)) return null;
    const ctrl = activeMorphs.get(panel);
    if (ctrl) return ctrl.snapshot();
    if (!panel.isConnected) return null;
    const r = panel.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const rad = parseFloat(getComputedStyle(panel).borderTopLeftRadius) || 20;
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, vl: 0, vt: 0, vr: 0, vb: 0, rad, vrad: 0, sa: 1, vsa: 0 };
  }

  function liquidShellIn(panel, inner, anchor, opts = {}) {
    const mode = opts.handoff ? "handoff" : "in";
    const omega = opts.omega ?? (opts.stiffness ? Math.sqrt(opts.stiffness) * 0.98 : 19.2);
    const zeta = opts.zeta ?? 0.80;
    return createOrRetargetShellMorph(panel, inner, { ...opts, anchor, mode, omega, zeta });
  }

  function liquidShellOut(panel, inner, anchor, opts = {}) {
    const omega = opts.omega ?? (opts.stiffness ? Math.sqrt(opts.stiffness) * 1.04 : 23.0);
    const zeta = opts.zeta ?? 0.90;
    return createOrRetargetShellMorph(panel, inner, { ...opts, anchor, mode: "out", omega, zeta });
  }

  /* Zero-Reflow dropdown morph for #ol-suggest attached directly below search input */
  function liquidDropIn(panel, inner, { omega = 18.5, zeta = 0.83, onDone = null } = {}) {
    if (!(panel instanceof HTMLElement)) return { cancel() {} };
    const r = panel.getBoundingClientRect();
    const hostRect = { left: r.left, top: r.top, width: r.width, height: Math.min(28, r.height || 28) };
    return createOrRetargetShellMorph(panel, inner, { mode: "in", hostRect, align: "start", alignAbove: false, omega, zeta, onDone });
  }

  function liquidDropOut(panel, inner, { omega = 22.5, zeta = 0.92, onDone = null } = {}) {
    if (!(panel instanceof HTMLElement) || !panel.isConnected) { onDone?.(); return { cancel() {} }; }
    const r = panel.getBoundingClientRect();
    const hostRect = { left: r.left, top: r.top, width: r.width, height: Math.min(24, r.height || 24) };
    return createOrRetargetShellMorph(panel, inner, { mode: "out", hostRect, align: "start", alignAbove: false, omega, zeta, onDone });
  }

  /* ── Zero-Reflow Dual-Edge Liquid Glass Capsule (Search Pill Choreography) ──
   * Animates a horizontal glass pill between any [left, right] span inside its fixed full-width host
   * using independent analytical springs for leftEdge and rightEdge + subtle vertical surface tension,
   * live SVG bezel refraction, and velocity-reactive specular rim (0 layout events per frame!). */
  function createLiquidCapsule(host, { onFrame = null, onRest = null } = {}) {
    if (host instanceof HTMLElement) host.dataset.lgCapsule = "1";
    let hostW = 1, hostH = 42, rec = null;
    let l = 0, r = 42, vl = 0, vr = 0;
    let targetL = 0, targetR = 42;
    let cfgL = wz(18.5, 0.81), cfgR = wz(20.5, 0.81);
    let pressScale = 1, pressV = 0, pressTarget = 1;
    let running = false;
    const tmp = { value: 0, velocity: 0 };

    const syncRec = () => {
      if (!host.isConnected) return null;
      rec = ensureMorphShell(host, hostW, hostH, hostH / 2);
      return rec;
    };

    const paint = atRest => {
      const shellRec = syncRec();
      if (!shellRec || hostW <= 0 || hostH <= 0) return;
      const curW = Math.max(hostH * 0.72, r - l);
      const speed = Math.abs(vr - vl);
      // Subtle liquid surface-tension micro-bulge during rapid horizontal stretch
      const tensionY = atRest ? 1 : (1 - clamp(speed / 9500, 0, 0.045)) * pressScale;
      const tensionX = atRest ? 1 : pressScale;
      const drawH = hostH * tensionY;
      const drawW = curW * tensionX;
      const drawX = l - (drawW - curW) * 0.5;
      const drawY = (hostH - drawH) * 0.5;
      const rad = Math.min(drawW, drawH) / 2;
      // A collapsed search field can be less than 1/8 of its host. Settle
      // the glass at its actual size so neither the blur nor the corners
      // stay horizontally compressed. Keep the fixed host during motion.
      const shell = shellRec.shell;
      if (atRest) {
        shell.style.left = drawX + "px";
        shell.style.width = drawW + "px";
      } else if (shell.style.width) {
        shell.style.removeProperty("left");
        shell.style.removeProperty("width");
      }
      paintMorphShell(shellRec, hostW, hostH, drawX, drawY, drawW, drawH, rad, rad, rad, rad, 1, (vl + vr) * 0.5, 0, atRest);
      onFrame?.({ l: drawX, r: drawX + drawW, w: drawW, vl, vr, settled: atRest });
    };

    const ctrl = {
      step(dt) {
        if (!running || !host.isConnected) { running = false; return false; }
        stepSpring(l, vl, targetL, cfgL[0], cfgL[1], dt, tmp); l = tmp.value; vl = tmp.velocity;
        stepSpring(r, vr, targetR, cfgR[0], cfgR[1], dt, tmp); r = tmp.value; vr = tmp.velocity;
        stepSpring(pressScale, pressV, pressTarget, 520, 31, dt, tmp); pressScale = tmp.value; pressV = tmp.velocity;

        const err = Math.max(Math.abs(l - targetL), Math.abs(r - targetR));
        const vel = Math.max(Math.abs(vl), Math.abs(vr));
        const pErr = Math.abs(pressScale - pressTarget);
        const pVel = Math.abs(pressV);
        const settled = err < 0.22 && vel < 2.2 && pErr < 0.001 && pVel < 0.012;
        if (settled) {
          l = targetL; r = targetR; vl = vr = 0;
          pressScale = pressTarget; pressV = 0;
          running = false;
          paint(true);
          onRest?.();
          return false;
        }
        paint(false);
        return true;
      },
    };

    return {
      setHostSize(w, h) {
        hostW = Math.max(1, w);
        hostH = Math.max(1, h);
        syncRec();
      },
      jump(nextL, nextR) {
        l = targetL = nextL;
        r = targetR = nextR;
        vl = vr = 0;
        running = false;
        runningMorphLoops.delete(ctrl);
        paint(true);
      },
      animateTo(nextL, nextR, { leftOmega = 18.2, leftZeta = 0.81, rightOmega = 20.8, rightZeta = 0.81, kickL = 0, kickR = 0, instant = false } = {}) {
        targetL = nextL;
        targetR = nextR;
        if (instant || isReducedMotion() || document.hidden) {
          this.jump(nextL, nextR);
          onRest?.();
          return;
        }
        cfgL = wz(leftOmega, leftZeta);
        cfgR = wz(rightOmega, rightZeta);
        vl += kickL;
        vr += kickR;
        running = true;
        wakeMorphLoop(ctrl);
      },
      setPressed(pressed) {
        pressTarget = pressed && !isReducedMotion() ? 1.075 : 1;
        if (isReducedMotion()) { pressScale = 1; pressV = 0; return; }
        running = true;
        wakeMorphLoop(ctrl);
      },
      state: () => ({ l, r, vl, vr, targetL, targetR }),
      stop() {
        running = false;
        runningMorphLoops.delete(ctrl);
      },
    };
  }

  function attachSpringHoverPill(container, pillEl, itemSelector) {
    if (!(container instanceof HTMLElement) || !(pillEl instanceof HTMLElement)) return { move() {}, hide() {}, destroy() {} };
    pillEl.style.transition = "opacity 110ms ease-out";
    let shown = false;
    let curY = 0, curH = 34, baseH = 34, prevY = 0;
    const paint = () => {
      const dy = Math.abs(curY - prevY);
      prevY = curY;
      const stretch = isReducedMotion() ? 1 : 1 + clamp(dy * 0.01, 0, 0.12);
      const sy = (curH / Math.max(1, baseH)) * stretch;
      pillEl.style.transform = `translate3d(0, ${curY.toFixed(2)}px, 0) scaleY(${sy.toFixed(4)})`;
    };
    const ySp = createSpring(0, 560, 34, v => { curY = v; paint(); }, { posEps: 0.08, velEps: 0.8 });
    const hSp = createSpring(34, 560, 34, v => { curH = v; paint(); }, { posEps: 0.08, velEps: 0.8 });

    const move = row => {
      if (!row || !row.isConnected) { hide(); return; }
      const top = row.offsetTop;
      const h = row.offsetHeight;
      if (!h) return;
      const instant = !shown || isReducedMotion();
      if (!shown) {
        baseH = h;
        pillEl.style.height = baseH + "px";
      }
      shown = true;
      prevY = instant ? top : curY;
      ySp.set(top, instant);
      hSp.set(h, instant);
      pillEl.style.opacity = "1";
    };
    const hide = () => {
      shown = false;
      pillEl.style.opacity = "0";
    };
    const onOver = e => {
      const r = e.target.closest?.(itemSelector);
      if (r && container.contains(r)) move(r);
    };
    const onFocus = e => {
      const r = e.target.closest?.(itemSelector);
      if (r && container.contains(r)) move(r);
    };
    container.addEventListener("pointerover", onOver);
    container.addEventListener("focusin", onFocus);
    container.addEventListener("pointerleave", hide);
    return {
      move,
      hide,
      destroy() {
        ySp.stop();
        hSp.stop();
        container.removeEventListener("pointerover", onOver);
        container.removeEventListener("focusin", onFocus);
        container.removeEventListener("pointerleave", hide);
      },
    };
  }

  /* ── 8. Automatic DOM Discovery & Lifecycle ────────────────────── */
  const GLASS_SEL = ".lg-glass, .liquid-glass";
  const SHEEN_SEL = [
    ".gh-title-pill",
    ".ol-title-pill",
    "#nav-back",
    "#play-btn",
    "#more",
    "#ol-back",
    "#ol-more",
    "#batch > button",
    "#ol-batch > button",
    ".album-menu-list",
    ".tag-qf-pop",
    "#ol-suggest",
  ].join(", ");
  const PRESS_SEL = [
    "[data-lg-interactive]",
    ".lg-button",
    "#mode-switch-button",
    "#nav-back",
    "#play-btn",
    "#more",
    "#ol-back",
    "#ol-more",
    "#batch > button",
    "#ol-batch > button",
    ".filter-chip",
    ".settings-import",
    ".settings-back",
    ".ol-card-tools .ol-button",
    "#viewer .av-edge-chevron",
  ].join(", ");

  const SKIP_SCAN_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "PATH", "CIRCLE", "RECT", "LINE", "POLYLINE", "POLYGON", "SVG", "DEFS", "FILTER", "OPTION", "BR", "HR"]);

  function scanSubtree(root) {
    if (!(root instanceof Element || root instanceof Document)) return;
    if (root instanceof Element) {
      if (SKIP_SCAN_TAGS.has(root.tagName)) return;
      if (root.classList.contains("tile") || root.classList.contains("tag-qf-card") || root.classList.contains("tag-qf-grid") || root.classList.contains("album-menu-option") || root.classList.contains("lg-morph-shell") || root.classList.contains("stack-halo") || root.classList.contains("stack-sheet") || root.classList.contains("stack-badge") || root.classList.contains("ol-stack-ghost") || root.classList.contains("ol-stack-sweep") || root.classList.contains("ol-bl-badges") || root.classList.contains("ol-badge") || root.classList.contains("ol-l1-shell") || root.classList.contains("ol-liq-lens") || root.classList.contains("ol-liq-btn") || root.classList.contains("ol-saved-dot") || root.classList.contains("ol-motion-dot")) return;
    }
    if (root instanceof HTMLElement) {
      if (root.matches(GLASS_SEL)) attachGlass(root);
      if (root.matches(SHEEN_SEL)) attachHoverSheen(root);
      if (root.matches(PRESS_SEL)) attachPress(root);
      if (root.matches('[role="switch"]')) enhanceSwitch(root);
    }
    if (root === document || root.childElementCount > 0) {
      root.querySelectorAll(GLASS_SEL).forEach(attachGlass);
      root.querySelectorAll(SHEEN_SEL).forEach(attachHoverSheen);
      root.querySelectorAll(PRESS_SEL).forEach(el => attachPress(el));
      root.querySelectorAll('[role="switch"]').forEach(enhanceSwitch);
    }
  }

  function cleanupSubtree(node) {
    if (!(node instanceof Element) || SKIP_SCAN_TAGS.has(node.tagName)) return;
    if (mountedGlass.has(node)) mountedGlass.get(node).destroy();
    if (mountedSwitches.has(node)) mountedSwitches.get(node).destroy();
    if (node.childElementCount > 0) {
      node.querySelectorAll(GLASS_SEL).forEach(el => mountedGlass.get(el)?.destroy());
      node.querySelectorAll('[role="switch"]').forEach(el => mountedSwitches.get(el)?.destroy());
    }
  }

  function repaintAll() {
    for (const rec of mountedGlass.values()) rec.refit();
  }

  function boot() {
    ensureCardSoftenFilter();
    scanSubtree(document);
    prewarmStandardLenses();

    // Sync press-grow of #settings-button together with its sibling .dock-settings-surface glass orb
    const settingsBtn = document.getElementById("settings-button");
    const settingsSurface = document.querySelector(".dock-settings-surface");
    if (settingsBtn && settingsSurface) attachPress(settingsBtn, settingsSurface);

    // Mount Glisse iOS 26 lifted magnifying TabBar lens on both local & online dock navs
    const tryMountDocks = () => {
      const localNav = document.getElementById("navigation");
      if (localNav && localNav.querySelector("button")) mountDockLens(localNav);
      const onlineNav = document.getElementById("ol-nav");
      if (onlineNav && onlineNav.querySelector("button")) mountDockLens(onlineNav);
    };
    tryMountDocks();

    const observer = new MutationObserver(records => {
      let checkDocks = false;
      for (const rec of records) {
        if (rec.type === "attributes") {
          if (rec.attributeName === "data-theme") {
            // Only global root theme switch should repaint all glass; #viewer setting dark theme must NOT thrash the page!
            if (rec.target === document.documentElement || rec.target === document.body) repaintAll();
          } else if (rec.attributeName === REFRACTION_ATTR) {
            if (rec.target === document.documentElement || rec.target === document.body) repaintAll();
            else if (rec.target instanceof Element) {
              if (mountedGlass.has(rec.target)) mountedGlass.get(rec.target).refit();
              rec.target.querySelectorAll(GLASS_SEL).forEach(el => mountedGlass.get(el)?.refit());
            }
          }
          continue;
        }
        const target = rec.target;
        if (target instanceof Element && (
          target.id === "wall" || target.id === "ol-wall" ||
          target.classList.contains("tag-qf-grid") || target.classList.contains("album-menu-options") ||
          target.classList.contains("av-stage") || target.classList.contains("av-groups") ||
          target.classList.contains("av-film") || target.classList.contains("av-dock") ||
          target.classList.contains("av-meta") || target.classList.contains("av-filter-bar-chips") ||
          target.classList.contains("av-chip-bar")
        )) {
          continue;
        }
        if (target instanceof Element && target.id === "viewer" && rec.addedNodes.length) {
          // An idle callback can run between the first two frames of a
          // compositor animation. Fit the glass only once the photo lands.
          const root = target.firstElementChild;
          const scan = () => whenIdle(() => {
            if (target.open && root === target.firstElementChild) scanSubtree(target);
          });
          const intro = target.querySelector(".av-frame")?.getAnimations()[0];
          if (target.classList.contains("av-opening") && intro) intro.finished.then(scan, scan);
          else scan();
          continue;
        }
        for (const n of rec.addedNodes) {
          if (n instanceof Element) {
            scanSubtree(n);
            if (n.id === "ol-nav" || n.parentElement?.id === "navigation" || n.parentElement?.id === "ol-nav") checkDocks = true;
          }
        }
        for (const n of rec.removedNodes) {
          if (n instanceof Element) cleanupSubtree(n);
        }
      }
      if (checkDocks) tryMountDocks();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-theme", REFRACTION_ATTR],
    });
    reducedTransQuery.addEventListener?.("change", repaintAll);
  }

  // Wait for DOMContentLoaded so all subsequent defer scripts (icons, header, search, album, online)
  // finish building the initial DOM before Glisse performs its single-pass glass & Dock lens mount.
  if (document.readyState !== "complete") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();

  window.Glisse = {
    stepSpring,
    createSpring,
    createSpringSession,
    wz,
    resolveSpringConfig,
    rubberClamp,
    inverseRubberClamp,
    calculateCoastingTarget,
    stepMomentumCoasting,
    createMomentumCoaster,
    touchDistance,
    touchMidpoint,
    touchPinchDelta,
    anchorScale,
    trackpadZoomRatio,
    createDoubleTapDetector,
    createVelocityTracker,
    attachGlass,
    attachPress,
    attachHoverSheen,
    attachScrollSoften,
    attachSpringHoverPill,
    prewarmBackdropLens,
    beginMorph,
    endMorph,
    ensureMorphShell,
    syncMorphShell,
    captureMorphState,
    liquidShellIn,
    liquidShellOut,
    liquidDropIn,
    liquidDropOut,
    createLiquidCapsule,
    liquidPulse,
    mountDockLens,
    enhanceSwitch,
    paintRim,
    repaintAll,
  };
})();
