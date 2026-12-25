// Single-source-of-truth viewer stage geometry & crop-morphing FLIP transition types.
// Shared identically by SharedElementOverlay and ViewerStage so entry/exit handoff has 0px displacement & 0 crop jump.

import { clamp } from '@/lib/utils'

export interface FrameRect {
  left: number
  top: number
  width: number
  height: number
  borderRadius: number
}

export interface InnerMediaBox {
  x: number
  y: number
  width: number
  height: number
}

export interface StageFrameResult extends FrameRect {
  stageLeft: number
  stageTop: number
  stageWidth: number
  stageHeight: number
  fitScale: number
  widthScale: number
  natW: number
  natH: number
}

export type FlipSourceDrawable =
  | HTMLImageElement
  | ImageBitmap
  | HTMLCanvasElement
  | HTMLVideoElement

export interface ViewerFlipTransition {
  variant: 'entry' | 'exit'
  itemKey: string
  imageSrc: string
  sourceImage?: FlipSourceDrawable | null
  targetElement?: HTMLElement | null
  from: FrameRect
  to: FrameRect
  fromInner: InnerMediaBox
  toInner: InnerMediaBox
}

export const INSPECTOR_WIDTH = 312
export const VIEWER_GAP = 16

export function findViewerTrigger(itemKey: string, fallback?: HTMLElement | null): HTMLElement | null {
  const escaped = CSS.escape(itemKey)
  const found = document.querySelector<HTMLElement>(`[data-viewer-trigger-id="${escaped}"]`)
  if (found && found.isConnected) return found
  if (fallback?.isConnected && fallback.dataset.viewerTriggerId === itemKey) return fallback
  return null
}

export function readElementFrame(el: HTMLElement): FrameRect | null {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const radius = parseFloat(getComputedStyle(el).borderRadius) || 6
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    borderRadius: radius,
  }
}

/**
 * Computes exact outer card clipping box + inner `object-cover` media box
 * (accounting for active hover scale on entry vs resting 1.0x scale on exit).
 */
export function readCardFlipGeometry(
  el: HTMLElement,
  fallbackNatW: number,
  fallbackNatH: number,
  includeHoverScale = true
): {
  outer: FrameRect
  inner: InnerMediaBox
  imgEl: HTMLImageElement | null
} | null {
  const cardRect = el.getBoundingClientRect()
  if (cardRect.width <= 0 || cardRect.height <= 0) return null
  const radius = parseFloat(getComputedStyle(el).borderRadius) || 6
  const imgEl = el.querySelector<HTMLImageElement>('img')

  const natW =
    (imgEl && imgEl.naturalWidth > 1 ? imgEl.naturalWidth : fallbackNatW) || cardRect.width
  const natH =
    (imgEl && imgEl.naturalHeight > 1 ? imgEl.naturalHeight : fallbackNatH) || cardRect.height

  let hoverScale = 1
  if (includeHoverScale && imgEl) {
    const imgRect = imgEl.getBoundingClientRect()
    if (imgRect.width > 1 && cardRect.width > 1) {
      hoverScale = clamp(imgRect.width / cardRect.width, 1, 1.12)
    }
  }

  const coverScale = Math.max(cardRect.width / natW, cardRect.height / natH) * hoverScale
  const innerW = natW * coverScale
  const innerH = natH * coverScale
  const innerX = (cardRect.width - innerW) / 2
  const innerY = (cardRect.height - innerH) / 2

  return {
    outer: {
      left: cardRect.left,
      top: cardRect.top,
      width: cardRect.width,
      height: cardRect.height,
      borderRadius: radius,
    },
    inner: {
      x: innerX,
      y: innerY,
      width: innerW,
      height: innerH,
    },
    imgEl,
  }
}

/** Start at the rendered viewport crop, including in-flight zoom and pan. */
export function computeExitStageFlipGeometry(
  clip: Element | null,
  media: Element | null
): { outer: FrameRect; inner: InnerMediaBox } | null {
  if (!clip || !media) return null
  const bounds = clip.getBoundingClientRect()
  const image = media.getBoundingClientRect()
  const left = Math.max(0, bounds.left)
  const top = Math.max(0, bounds.top)
  const width = Math.min(window.innerWidth, bounds.right) - left
  const height = Math.min(window.innerHeight, bounds.bottom) - top
  if (width <= 0 || height <= 0 || !image.width || !image.height) return null
  const borderRadius = parseFloat(getComputedStyle(clip.parentElement || clip).borderRadius) || 0
  return {
    outer: { left, top, width, height, borderRadius },
    inner: { x: image.left - left, y: image.top - top, width: image.width, height: image.height },
  }
}

export function computeViewerStageFrame(opts: {
  itemWidth: number
  itemHeight: number
  viewportWidth: number
  viewportHeight: number
  inspectorOpen: boolean
  filmstripOpen: boolean
}): StageFrameResult {
  const { itemWidth, itemHeight, viewportWidth, viewportHeight, inspectorOpen, filmstripOpen } = opts
  const compact = viewportWidth <= 520

  let stageLeft: number
  let stageRight: number
  let stageTop: number
  let stageBottom: number

  if (compact) {
    stageLeft = 64
    stageRight = viewportWidth - 16
    stageTop = 62
    stageBottom = viewportHeight - (filmstripOpen ? 96 : 16)
  } else {
    stageLeft = 74
    stageRight = inspectorOpen
      ? Math.max(stageLeft + 160, viewportWidth - (INSPECTOR_WIDTH + VIEWER_GAP + 18))
      : viewportWidth - 74
    stageTop = inspectorOpen ? 24 : 58
    stageBottom = viewportHeight - (filmstripOpen ? 96 : 24)
  }

  const stageWidth = Math.max(140, stageRight - stageLeft)
  const stageHeight = Math.max(140, stageBottom - stageTop)
  const natW = itemWidth > 0 ? itemWidth : 1200
  const natH = itemHeight > 0 ? itemHeight : 900

  const fitScale = Math.min(stageWidth / natW, stageHeight / natH, 1)
  const widthScale = stageWidth / natW
  const width = Math.max(40, Math.round(natW * fitScale))
  const height = Math.max(40, Math.round(natH * fitScale))

  return {
    left: Math.round(stageLeft + (stageWidth - width) / 2),
    top: Math.round(stageTop + (stageHeight - height) / 2),
    width,
    height,
    borderRadius: 0,
    stageLeft,
    stageTop,
    stageWidth,
    stageHeight,
    fitScale,
    widthScale,
    natW,
    natH,
  }
}
