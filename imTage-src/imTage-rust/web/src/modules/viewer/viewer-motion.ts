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

export interface ViewerFlipTransition {
  variant: 'entry' | 'exit'
  itemKey: string
  imageSrc: string
  sourceImage?: HTMLImageElement | null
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
  if (fallback && fallback.isConnected) return fallback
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

/**
 * Computes exit starting outer clipping box + inner image box from the current ViewerStage state.
 * Clamps zoomed-in photos cleanly to the stage area so exit FLIP never explodes full-screen over UI chrome.
 */
export function computeExitStageFlipGeometry(opts: {
  stageFrame: StageFrameResult
  zoomScale: number
  pan: { x: number; y: number }
  viewportWidth: number
  viewportHeight: number
}): { outer: FrameRect; inner: InnerMediaBox } {
  const { stageFrame, zoomScale, pan, viewportWidth, viewportHeight } = opts
  const fullW = stageFrame.width * zoomScale
  const fullH = stageFrame.height * zoomScale
  const fullLeft = stageFrame.left + (stageFrame.width - fullW) / 2 + pan.x
  const fullTop = stageFrame.top + (stageFrame.height - fullH) / 2 + pan.y

  if (zoomScale <= 1.03) {
    return {
      outer: {
        left: fullLeft,
        top: fullTop,
        width: fullW,
        height: fullH,
        borderRadius: 8,
      },
      inner: {
        x: 0,
        y: 0,
        width: fullW,
        height: fullH,
      },
    }
  }

  const clipL = Math.max(8, stageFrame.stageLeft - 12)
  const clipT = Math.max(8, stageFrame.stageTop - 12)
  const clipR = Math.min(viewportWidth - 8, stageFrame.stageLeft + stageFrame.stageWidth + 12)
  const clipB = Math.min(viewportHeight - 8, stageFrame.stageTop + stageFrame.stageHeight + 12)

  const visL = clamp(fullLeft, clipL, Math.max(clipL, clipR - 48))
  const visT = clamp(fullTop, clipT, Math.max(clipT, clipB - 48))
  const visR = clamp(fullLeft + fullW, Math.min(clipR, visL + 48), clipR)
  const visB = clamp(fullTop + fullH, Math.min(clipB, visT + 48), clipB)
  const visW = Math.max(40, visR - visL)
  const visH = Math.max(40, visB - visT)

  return {
    outer: {
      left: visL,
      top: visT,
      width: visW,
      height: visH,
      borderRadius: 8,
    },
    inner: {
      x: fullLeft - visL,
      y: fullTop - visT,
      width: fullW,
      height: fullH,
    },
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
