import { clamp } from '@/lib/utils'
import { computeViewerStageFrame, type StageFrameResult } from './viewer-motion'
import type { ZoomPreset } from './ViewerSpine'

export interface CameraUiSnapshot {
  zoomScale: number
  fitScale: number
  zoomPreset: ZoomPreset | 'custom'
  zoomPct: number
  pan: { x: number; y: number }
}

export interface RenderedImageRect {
  left: number
  top: number
  width: number
  height: number
  borderRadius: number
  zoomScale: number
  fitScale: number
  natW: number
  natH: number
  stageLeft: number
  stageTop: number
  stageWidth: number
  stageHeight: number
}

interface LayoutState {
  viewportWidth: number
  viewportHeight: number
  inspectorOpen: boolean
  filmstripOpen: boolean
  natW: number
  natH: number
}

interface AnimScalar {
  from: number
  to: number
  start: number
  duration: number
}

function easeOutCubic(t: number): number {
  const inv = 1 - clamp(t, 0, 1)
  return 1 - inv * inv * inv
}

function easeOutExpoish(t: number): number {
  // Approximates cubic-bezier(0.22, 1, 0.36, 1)
  const u = clamp(t, 0, 1)
  return 1 - Math.pow(1 - u, 3.4)
}

export function computePanBounds(
  frame: StageFrameResult,
  zoomScale: number
): { maxX: number; maxY: number } {
  const dispW = frame.width * zoomScale
  const dispH = frame.height * zoomScale
  const overX = (dispW - frame.stageWidth) / 2
  const overY = (dispH - frame.stageHeight) / 2
  const maxX =
    overX > 0
      ? overX + 36
      : Math.max(
          (frame.stageWidth - dispW) / 2,
          Math.min(dispW * 0.32, frame.stageWidth * 0.26)
        )
  const maxY =
    overY > 0
      ? overY + 36
      : Math.max(
          (frame.stageHeight - dispH) / 2,
          Math.min(dispH * 0.32, frame.stageHeight * 0.26)
        )
  return {
    maxX: Math.max(0, Math.round(maxX)),
    maxY: Math.max(0, Math.round(maxY)),
  }
}

export function clampPanToStage(
  nextPan: { x: number; y: number },
  frame: StageFrameResult,
  zoomScale: number
): { x: number; y: number } {
  const { maxX, maxY } = computePanBounds(frame, zoomScale)
  return {
    x: clamp(nextPan.x, -maxX, maxX),
    y: clamp(nextPan.y, -maxY, maxY),
  }
}

/**
 * Imperative high-frequency camera engine running outside React state.
 * Drives both WebGL2 static/tiled rendering and animated media transforms at 60-240Hz
 * with zero React re-renders during wheel zoom or pointer drag.
 */
export class ViewerCamera {
  private layout: LayoutState
  private frame: StageFrameResult
  private zoom = 1
  private panX = 0
  private panY = 0
  private preset: ZoomPreset | 'custom' = 'fit'
  private dragging = false
  private reducedMotion = false

  // Smooth zoom/pan tween (double-click, presets, +/- keys, chrome clamp)
  private zoomAnim: AnimScalar | null = null
  private panXAnim: AnimScalar | null = null
  private panYAnim: AnimScalar | null = null

  // Smooth stage frame tween (inspectorOpen / filmstripOpen toggle 240ms)
  private frameFrom: StageFrameResult | null = null
  private frameTo: StageFrameResult | null = null
  private frameStart = 0
  private frameDuration = 0

  private lastUiPct = -1
  private lastUiPreset: ZoomPreset | 'custom' = 'fit'
  private listeners = new Set<() => void>()
  private uiListener: ((snap: CameraUiSnapshot) => void) | null = null
  private frameListener: ((frame: StageFrameResult) => void) | null = null

  constructor(initial: LayoutState) {
    this.layout = { ...initial }
    this.frame = computeViewerStageFrame({
      itemWidth: initial.natW,
      itemHeight: initial.natH,
      viewportWidth: initial.viewportWidth,
      viewportHeight: initial.viewportHeight,
      inspectorOpen: initial.inspectorOpen,
      filmstripOpen: initial.filmstripOpen,
    })
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  setUiListener(fn: ((snap: CameraUiSnapshot) => void) | null) {
    this.uiListener = fn
  }

  setFrameListener(fn: ((frame: StageFrameResult) => void) | null) {
    this.frameListener = fn
  }

  setReducedMotion(reduced: boolean) {
    this.reducedMotion = reduced
  }

  setDragging(dragging: boolean) {
    this.dragging = dragging
    if (dragging) {
      this.cancelZoomPanAnim()
      this.frameFrom = null
      this.frameTo = null
    }
  }

  isDragging(): boolean {
    return this.dragging
  }

  isAnimating(): boolean {
    return Boolean(this.zoomAnim || this.panXAnim || this.panYAnim || this.frameTo)
  }

  getZoom(): number {
    return this.zoom
  }

  getPan(): { x: number; y: number } {
    return { x: this.panX, y: this.panY }
  }

  getFrame(): StageFrameResult {
    return this.frame
  }

  getPreset(): ZoomPreset | 'custom' {
    return this.preset
  }

  private cancelZoomPanAnim() {
    this.zoomAnim = null
    this.panXAnim = null
    this.panYAnim = null
  }

  private notifyRender() {
    for (const fn of this.listeners) fn()
  }

  private emitUiIfChanged(force = false) {
    const zoomPct = Math.round(this.frame.fitScale * this.zoom * 100)
    if (!force && zoomPct === this.lastUiPct && this.preset === this.lastUiPreset) {
      return
    }
    this.lastUiPct = zoomPct
    this.lastUiPreset = this.preset
    this.uiListener?.({
      zoomScale: this.zoom,
      fitScale: this.frame.fitScale,
      zoomPreset: this.preset,
      zoomPct,
      pan: { x: this.panX, y: this.panY },
    })
  }

  updateLayout(next: Partial<LayoutState>, animateChrome = false) {
    const prev = this.layout
    const merged: LayoutState = {
      viewportWidth: next.viewportWidth ?? prev.viewportWidth,
      viewportHeight: next.viewportHeight ?? prev.viewportHeight,
      inspectorOpen: next.inspectorOpen ?? prev.inspectorOpen,
      filmstripOpen: next.filmstripOpen ?? prev.filmstripOpen,
      natW: Math.max(1, next.natW ?? prev.natW),
      natH: Math.max(1, next.natH ?? prev.natH),
    }

    const chromeChanged =
      merged.inspectorOpen !== prev.inspectorOpen || merged.filmstripOpen !== prev.filmstripOpen
    const viewportChanged =
      merged.viewportWidth !== prev.viewportWidth || merged.viewportHeight !== prev.viewportHeight
    const dimsChanged = merged.natW !== prev.natW || merged.natH !== prev.natH

    if (!chromeChanged && !viewportChanged && !dimsChanged) return

    this.layout = merged
    const targetFrame = computeViewerStageFrame({
      itemWidth: merged.natW,
      itemHeight: merged.natH,
      viewportWidth: merged.viewportWidth,
      viewportHeight: merged.viewportHeight,
      inspectorOpen: merged.inspectorOpen,
      filmstripOpen: merged.filmstripOpen,
    })

    if (animateChrome && chromeChanged && !viewportChanged && !dimsChanged && !this.reducedMotion) {
      this.frameFrom = { ...this.frame }
      this.frameTo = targetFrame
      this.frameStart = performance.now()
      this.frameDuration = 240
    } else {
      this.frameFrom = null
      this.frameTo = null
      this.frame = targetFrame
    }

    const clamped = clampPanToStage({ x: this.panX, y: this.panY }, targetFrame, this.zoom)
    if (Math.abs(clamped.x - this.panX) > 0.5 || Math.abs(clamped.y - this.panY) > 0.5) {
      if (animateChrome && !this.reducedMotion) {
        const now = performance.now()
        this.panXAnim = { from: this.panX, to: clamped.x, start: now, duration: 220 }
        this.panYAnim = { from: this.panY, to: clamped.y, start: now, duration: 220 }
      } else {
        this.panX = clamped.x
        this.panY = clamped.y
      }
    }

    this.frameListener?.(targetFrame)
    this.emitUiIfChanged(true)
    this.notifyRender()
  }

  resetZoomPan(immediate = true) {
    this.cancelZoomPanAnim()
    this.preset = 'fit'
    if (immediate || this.reducedMotion) {
      this.zoom = 1
      this.panX = 0
      this.panY = 0
    } else {
      const now = performance.now()
      this.zoomAnim = { from: this.zoom, to: 1, start: now, duration: 200 }
      this.panXAnim = { from: this.panX, to: 0, start: now, duration: 200 }
      this.panYAnim = { from: this.panY, to: 0, start: now, duration: 200 }
    }
    this.emitUiIfChanged(true)
    this.notifyRender()
  }

  getMaxZoom(): number {
    const f = this.frameTo ?? this.frame
    return Math.max(16, 4 / Math.max(0.01, f.fitScale))
  }

  setZoomPan(
    nextScale: number,
    nextPan: { x: number; y: number },
    smooth = false,
    presetOverride?: ZoomPreset | 'custom'
  ) {
    const clampedScale = clamp(nextScale, 0.5, this.getMaxZoom())
    const targetFrame = this.frameTo ?? this.frame
    const clampedPan =
      clampedScale <= 1.0
        ? { x: 0, y: 0 }
        : clampPanToStage(nextPan, targetFrame, clampedScale)
    this.preset = presetOverride ?? (Math.abs(clampedScale - 1) < 0.02 ? 'fit' : 'custom')

    if (!smooth || this.reducedMotion) {
      this.cancelZoomPanAnim()
      this.zoom = clampedScale
      this.panX = clampedPan.x
      this.panY = clampedPan.y
    } else {
      const now = performance.now()
      this.zoomAnim = { from: this.zoom, to: clampedScale, start: now, duration: 200 }
      this.panXAnim = { from: this.panX, to: clampedPan.x, start: now, duration: 200 }
      this.panYAnim = { from: this.panY, to: clampedPan.y, start: now, duration: 200 }
    }
    this.emitUiIfChanged()
    this.notifyRender()
  }

  selectPreset(preset: ZoomPreset) {
    const f = this.frameTo ?? this.frame
    const fitScale = Math.max(0.001, f.fitScale)
    const maxZ = this.getMaxZoom()
    let nextScale = 1
    if (preset === 'fit') nextScale = 1
    else if (preset === 'width') nextScale = clamp(f.widthScale / fitScale, 0.5, maxZ)
    else if (preset === 'raw') nextScale = clamp(1 / fitScale, 0.5, maxZ)
    else if (preset === '125') nextScale = clamp(1.25 / fitScale, 0.5, maxZ)
    else if (preset === '150') nextScale = clamp(1.5 / fitScale, 0.5, maxZ)
    else if (preset === '200') nextScale = clamp(2.0 / fitScale, 0.5, maxZ)

    this.setZoomPan(nextScale, { x: 0, y: 0 }, true, preset)
  }

  zoomStep(factor: number) {
    const next = clamp(this.zoom * factor, 0.5, this.getMaxZoom())
    const nextPan = next <= 1.02 ? { x: 0, y: 0 } : { x: this.panX, y: this.panY }
    this.setZoomPan(next, nextPan, true)
  }

  zoomAtClientPoint(clientX: number, clientY: number, stepFactor: number, isZoomOut: boolean) {
    this.frameFrom = null
    if (this.frameTo) {
      this.frame = this.frameTo
      this.frameTo = null
    }
    this.cancelZoomPanAnim()
    const curScale = this.zoom
    const curPanX = this.panX
    const curPanY = this.panY
    const nextScale = clamp(curScale * stepFactor, 0.5, this.getMaxZoom())

    if (nextScale <= 1.03 && curScale > 1.03 && isZoomOut) {
      this.setZoomPan(1, { x: 0, y: 0 }, false, 'fit')
      return
    }
    if (nextScale <= 1.0) {
      this.setZoomPan(nextScale, { x: 0, y: 0 }, false)
      return
    }

    const f = this.frame
    const originX = f.left + f.width / 2
    const originY = f.top + f.height / 2
    const cx = clientX - originX
    const cy = clientY - originY
    const ratio = nextScale / curScale
    this.setZoomPan(
      nextScale,
      {
        x: cx - (cx - curPanX) * ratio,
        y: cy - (cy - curPanY) * ratio,
      },
      false
    )
  }

  toggleDoubleClick(clientX: number, clientY: number) {
    if (this.zoom > 1.05 || Math.hypot(this.panX, this.panY) > 4) {
      this.setZoomPan(1, { x: 0, y: 0 }, true, 'fit')
      return
    }
    const f = this.frameTo ?? this.frame
    const targetScale = clamp(1 / Math.max(0.12, f.fitScale), 1.85, 4)
    const cx = clientX - (f.left + f.width / 2)
    const cy = clientY - (f.top + f.height / 2)
    this.setZoomPan(
      targetScale,
      { x: cx * (1 - targetScale), y: cy * (1 - targetScale) },
      true,
      Math.abs(targetScale * f.fitScale - 1) < 0.02 ? 'raw' : 'custom'
    )
  }

  /** Advance active tweens to `now` (called inside rAF). Returns true if still animating. */
  step(now: number): boolean {
    let active = false
    if (this.frameFrom && this.frameTo) {
      const t = this.frameDuration > 0 ? (now - this.frameStart) / this.frameDuration : 1
      if (t >= 1) {
        this.frame = this.frameTo
        this.frameFrom = null
        this.frameTo = null
      } else {
        const e = easeOutExpoish(t)
        const a = this.frameFrom
        const b = this.frameTo
        const lerp = (u: number, v: number) => u + (v - u) * e
        this.frame = {
          left: lerp(a.left, b.left),
          top: lerp(a.top, b.top),
          width: lerp(a.width, b.width),
          height: lerp(a.height, b.height),
          borderRadius: lerp(a.borderRadius, b.borderRadius),
          stageLeft: lerp(a.stageLeft, b.stageLeft),
          stageTop: lerp(a.stageTop, b.stageTop),
          stageWidth: lerp(a.stageWidth, b.stageWidth),
          stageHeight: lerp(a.stageHeight, b.stageHeight),
          fitScale: lerp(a.fitScale, b.fitScale),
          widthScale: lerp(a.widthScale, b.widthScale),
          natW: b.natW,
          natH: b.natH,
        }
        active = true
      }
    }

    if (this.zoomAnim) {
      const t = this.zoomAnim.duration > 0 ? (now - this.zoomAnim.start) / this.zoomAnim.duration : 1
      if (t >= 1) {
        this.zoom = this.zoomAnim.to
        this.zoomAnim = null
      } else {
        this.zoom = this.zoomAnim.from + (this.zoomAnim.to - this.zoomAnim.from) * easeOutCubic(t)
        active = true
      }
    }
    if (this.panXAnim) {
      const t = this.panXAnim.duration > 0 ? (now - this.panXAnim.start) / this.panXAnim.duration : 1
      if (t >= 1) {
        this.panX = this.panXAnim.to
        this.panXAnim = null
      } else {
        this.panX = this.panXAnim.from + (this.panXAnim.to - this.panXAnim.from) * easeOutCubic(t)
        active = true
      }
    }
    if (this.panYAnim) {
      const t = this.panYAnim.duration > 0 ? (now - this.panYAnim.start) / this.panYAnim.duration : 1
      if (t >= 1) {
        this.panY = this.panYAnim.to
        this.panYAnim = null
      } else {
        this.panY = this.panYAnim.from + (this.panYAnim.to - this.panYAnim.from) * easeOutCubic(t)
        active = true
      }
    }

    this.emitUiIfChanged()
    return active
  }

  getImageRect(): RenderedImageRect {
    const f = this.frame
    const dispW = f.width * this.zoom
    const dispH = f.height * this.zoom
    const cx = f.left + f.width / 2 + this.panX
    const cy = f.top + f.height / 2 + this.panY
    // Smoothly drop 8px rounded corners when zoomed beyond fit (exact match with legacy rounded-[8px])
    const borderRadius =
      this.zoom <= 1.03 ? 8 : this.zoom >= 1.12 ? 0 : 8 * (1 - (this.zoom - 1.03) / 0.09)
    return {
      left: cx - dispW / 2,
      top: cy - dispH / 2,
      width: dispW,
      height: dispH,
      borderRadius,
      zoomScale: this.zoom,
      fitScale: f.fitScale,
      natW: f.natW,
      natH: f.natH,
      stageLeft: f.stageLeft,
      stageTop: f.stageTop,
      stageWidth: f.stageWidth,
      stageHeight: f.stageHeight,
    }
  }
}
