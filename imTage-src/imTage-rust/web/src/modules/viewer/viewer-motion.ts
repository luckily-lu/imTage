// Single-source-of-truth viewer stage geometry & FLIP transition types.
// Shared identically by SharedElementOverlay and ViewerStage so entry/exit handoff has 0px displacement.

export interface FrameRect {
  left: number
  top: number
  width: number
  height: number
  borderRadius: number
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
  from: FrameRect
  to: FrameRect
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
  const img = el.querySelector<HTMLImageElement>('img')
  const target = img || el
  const rect = target.getBoundingClientRect()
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
