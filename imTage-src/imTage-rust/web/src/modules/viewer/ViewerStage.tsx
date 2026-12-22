import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { regionUrl } from '@/lib/api/local'
import type { ViewerItem } from '@/lib/api/types'
import { hasDesktopIpc } from '@/lib/ipc'
import { normalizeMotionKind } from '@/lib/onlineMotion'
import { clamp, cn } from '@/lib/utils'
import { OnlineMotionLayer } from '@/modules/gallery/OnlineMotionLayer'
import { computeViewerStageFrame, findViewerTrigger, type StageFrameResult } from './viewer-motion'

const IMAGE_CACHE_MAX = 16
const INTERACTIVE_EXCLUDE = 'button, a, input, textarea, [role="button"], .av-film-wrap, .av-edge-zone'

interface CachedImageEntry {
  src: string
  blobUrl: string | null
  w: number
  h: number
  large: boolean
}

interface ScopedOriginalState {
  pageKey: string
  src: string
  w: number
  h: number
}

async function decodeImage(src: string) {
  const image = new Image()
  image.src = src
  try {
    await image.decode()
  } catch {
    throw new Error('原图解码失败')
  }
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('原图解码失败')
  return image
}

function isLargePhoto(item: ViewerItem): boolean {
  return (item.bytes || 0) > 32 * 1024 * 1024 || item.width * item.height > 40_000_000
}

function usesRegionTiles(item: ViewerItem): boolean {
  return (
    hasDesktopIpc() &&
    item.mode === 'local' &&
    isLargePhoto(item) &&
    item.format?.toLowerCase() === 'jpeg' &&
    item.width > 0 &&
    item.height > 0 &&
    Boolean(item.previewSrc) &&
    item.originalSrc.startsWith('/v1/photos/')
  )
}

function computePanBounds(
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

function clampPanToStage(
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

// A new <img> can miss a paint even when its URL is already in the wall.
// Bridge that gap with the matching decoded thumbnail, never the preceding slide.
function StagePhoto({ src, thumb, item }: { src: string; thumb: string; item: ViewerItem }) {
  const img = useRef<HTMLImageElement>(null)
  const preview = useRef<HTMLCanvasElement>(null)

  useLayoutEffect(() => {
    const canvas = preview.current
    const primary = img.current
    if (!canvas || !primary || (primary.complete && primary.naturalWidth)) return
    canvas.hidden = true
    const tile = findViewerTrigger(item.key)?.querySelector('img')
    const source = tile?.getAttribute('src') === thumb
      ? tile
      : document.querySelector<HTMLImageElement>(
          '[data-multipage-strip] img[src="' + CSS.escape(thumb) + '"]'
        )
    if (!source?.complete || !source.naturalWidth) return
    const scale = Math.min(1, 1024 / Math.max(source.naturalWidth, source.naturalHeight))
    canvas.width = Math.max(1, Math.round(source.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(source.naturalHeight * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    try {
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
      canvas.hidden = false
    } catch {
      // The source may have been discarded between the layout read and the blit.
    }
  }, [item.key, thumb])

  return (
    <>
      <img
        ref={img}
        data-viewer-primary-img="true"
        decoding="sync"
        src={src}
        alt={item.title}
        draggable={false}
        onLoad={() => { if (preview.current) preview.current.hidden = true }}
        className="size-full object-contain"
      />
      <canvas
        ref={preview}
        hidden
        data-viewer-preview="true"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full object-contain"
      />
    </>
  )
}

export interface ViewerStageProps {
  item: ViewerItem
  pageKey: string
  displayWidth: number
  displayHeight: number
  displayOriginalSrc: string
  displayPreviewSrc: string
  displayThumbSrc: string
  slideDirection: number
  hasMultiPages?: boolean
  canPrev: boolean
  canNext: boolean
  chromeVisible: boolean
  inspectorOpen: boolean
  filmstripOpen: boolean
  zoomScale: number
  pan: { x: number; y: number }
  smoothZoom: boolean
  onZoomChange: (nextScale: number, nextPan: { x: number; y: number }, smooth?: boolean) => void
  onPrev: () => void
  onNext: () => void
  onPrevPage?: () => void
  onNextPage?: () => void
  onToggleChrome: () => void
  onFrameChange: (frame: StageFrameResult) => void
  contentVisible: boolean
  neighborUrls: Array<{ url: string; width: number; height: number; large?: boolean }>
}

export function ViewerStage({
  item,
  pageKey,
  displayWidth,
  displayHeight,
  displayOriginalSrc,
  displayPreviewSrc,
  displayThumbSrc,
  slideDirection,
  hasMultiPages = false,
  canPrev,
  canNext,
  chromeVisible,
  inspectorOpen,
  filmstripOpen,
  zoomScale,
  pan,
  smoothZoom,
  onZoomChange,
  onPrev,
  onNext,
  onPrevPage,
  onNextPage,
  onToggleChrome,
  onFrameChange,
  contentVisible,
  neighborUrls,
}: ViewerStageProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const cacheRef = useRef<Map<string, CachedImageEntry>>(new Map())

  // Scoped strictly to `pageKey` so Render 1 of a photo switch NEVER shows the previous photo's src or dimensions!
  const [loadedOriginal, setLoadedOriginal] = useState<ScopedOriginalState | null>(null)
  const [loadingPage, setLoadingPage] = useState('')
  const [retry, setRetry] = useState(0)
  const [errorState, setErrorState] = useState<{ pageKey: string; msg: string } | null>(null)
  const [regionTileSrc, setRegionTileSrc] = useState<string | null>(null)
  const [, bumpViewportTick] = useState(0)
  const [dragging, setDragging] = useState(false)

  // Render-time synchronous chrome-layout transition & rapid-switch burst detection
  const layoutTrackRef = useRef({
    inspectorOpen,
    filmstripOpen,
    pageKey,
    animUntil: 0,
  })
  const switchTrackRef = useRef({
    pageKey,
    lastSwitchAt: 0,
    burstEpoch: 0,
    isBurst: false,
  })
  const layoutClearTimerRef = useRef<number>(0)

  const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const lt = layoutTrackRef.current
  if (lt.pageKey !== pageKey) {
    lt.pageKey = pageKey
    lt.inspectorOpen = inspectorOpen
    lt.filmstripOpen = filmstripOpen
    lt.animUntil = 0
  } else if (lt.inspectorOpen !== inspectorOpen || lt.filmstripOpen !== filmstripOpen) {
    lt.inspectorOpen = inspectorOpen
    lt.filmstripOpen = filmstripOpen
    lt.animUntil = nowMs + 280
  }
  const chromeLayoutAnim = nowMs < lt.animUntil

  const st = switchTrackRef.current
  if (st.pageKey !== pageKey) {
    const delta = nowMs - st.lastSwitchAt
    st.isBurst = st.lastSwitchAt > 0 && delta < 210
    if (st.isBurst) {
      st.burstEpoch += 1
    }
    st.lastSwitchAt = nowMs
    st.pageKey = pageKey
  }

  // Schedule a clean re-render after chrome layout transition completes to drop transition class
  useEffect(() => {
    if (!chromeLayoutAnim) return
    window.clearTimeout(layoutClearTimerRef.current)
    layoutClearTimerRef.current = window.setTimeout(() => {
      layoutTrackRef.current.animUntil = 0
      bumpViewportTick((n) => n + 1)
    }, 285)
    return () => window.clearTimeout(layoutClearTimerRef.current)
  }, [chromeLayoutAnim, inspectorOpen, filmstripOpen])

  const clickTimerRef = useRef<number>(0)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    panX: number
    panY: number
    moved: boolean
  } | null>(null)

  const zoomRef = useRef(zoomScale)
  const panRef = useRef(pan)
  const itemRef = useRef(item)
  zoomRef.current = zoomScale
  panRef.current = pan
  itemRef.current = item

  // Track window viewport & fullscreen changes synchronously (live window.innerWidth/innerHeight read on render!)
  useLayoutEffect(() => {
    const onResize = () => {
      bumpViewportTick((n) => n + 1)
    }
    window.addEventListener('resize', onResize)
    document.addEventListener('fullscreenchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      document.removeEventListener('fullscreenchange', onResize)
      window.clearTimeout(clickTimerRef.current)
    }
  }, [])

  const liveVw = typeof window !== 'undefined' ? window.innerWidth || 1160 : 1160
  const liveVh = typeof window !== 'undefined' ? window.innerHeight || 811 : 811

  const regionMode = usesRegionTiles(item)
  const largePhoto = isLargePhoto(item)
  const motionKind = item.mode === 'online' && item.animated ? normalizeMotionKind(item.motionKind) : ''
  const hasMotionPlayback =
    Boolean(motionKind) && (motionKind === 'ugoira' ? Boolean(item.remote) : Boolean(item.motionKey))

  const targetUrl = regionMode
    ? `${displayPreviewSrc}&detail=1`
    : displayOriginalSrc || displayPreviewSrc || displayThumbSrc

  const cachedHit = targetUrl ? cacheRef.current.get(targetUrl) : undefined
  const activeOriginal: ScopedOriginalState | null =
    loadedOriginal && loadedOriginal.pageKey === pageKey
      ? loadedOriginal
      : cachedHit
        ? { pageKey, src: cachedHit.src, w: cachedHit.w, h: cachedHit.h }
        : null

  // Immediate synchronous render-time image URL for `pageKey` (NEVER stale from previous photo!)
  const effectiveSrc = activeOriginal?.src || displayThumbSrc || displayPreviewSrc || targetUrl

  // Compute stage geometry: NEVER shrink a high-res artwork's stage box down to a low-res thumbnail's pixel size!
  const metaW = displayWidth || item.width
  const metaH = displayHeight || item.height
  let stageItemW = metaW
  let stageItemH = metaH
  if (!regionMode && activeOriginal && activeOriginal.w > 1 && activeOriginal.h > 1) {
    if (metaW <= 1 || metaH <= 1 || activeOriginal.w >= metaW * 0.85) {
      stageItemW = activeOriginal.w
      stageItemH = activeOriginal.h
    } else {
      // Preserve metadata scale while adopting exact decoded aspect ratio
      stageItemW = metaW
      stageItemH = Math.max(1, Math.round(metaW * (activeOriginal.h / activeOriginal.w)))
    }
  }

  const frame = computeViewerStageFrame({
    itemWidth: stageItemW,
    itemHeight: stageItemH,
    viewportWidth: liveVw,
    viewportHeight: liveVh,
    inspectorOpen,
    filmstripOpen,
  })

  const frameRef = useRef(frame)
  frameRef.current = frame

  useEffect(() => {
    onFrameChange(frame)
  }, [
    frame.left,
    frame.top,
    frame.width,
    frame.height,
    frame.fitScale,
    frame.widthScale,
    onFrameChange,
  ])

  useEffect(() => {
    const clamped = clampPanToStage(panRef.current, frameRef.current, zoomScale)
    if (
      Math.abs(clamped.x - panRef.current.x) > 0.5 ||
      Math.abs(clamped.y - panRef.current.y) > 0.5
    ) {
      onZoomChange(zoomScale, clamped, false)
    }
  }, [
    frame.width,
    frame.height,
    frame.stageWidth,
    frame.stageHeight,
    zoomScale,
    onZoomChange,
  ])

  useEffect(() => {
    const cache = cacheRef.current
    return () => {
      for (const entry of cache.values()) {
        if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl)
      }
      cache.clear()
    }
  }, [])

  const storeCache = useCallback((key: string, entry: CachedImageEntry) => {
    const cache = cacheRef.current
    const previous = cache.get(key)
    if (previous?.blobUrl && previous.blobUrl !== entry.blobUrl) URL.revokeObjectURL(previous.blobUrl)
    cache.delete(key)
    cache.set(key, entry)
    const limit = entry.large ? 1 : IMAGE_CACHE_MAX
    while (cache.size > limit) {
      const oldestKey = cache.keys().next().value
      if (!oldestKey || oldestKey === key) break
      const old = cache.get(oldestKey)
      cache.delete(oldestKey)
      if (old?.blobUrl) URL.revokeObjectURL(old.blobUrl)
    }
  }, [])

  // Progressive full-res loader with 240ms delayed loading pill (zero strobe on fast local photo switching!)
  useEffect(() => {
    setErrorState(null)
    setRegionTileSrc(null)
    setLoadingPage('')

    const cached = targetUrl ? cacheRef.current.get(targetUrl) : undefined
    if (cached) {
      setLoadedOriginal({
        pageKey,
        src: cached.src,
        w: cached.w,
        h: cached.h,
      })
      return
    }

    if (!targetUrl || targetUrl === displayThumbSrc || hasMotionPlayback) {
      return
    }

    const ac = new AbortController()
    const pillTimer = window.setTimeout(() => {
      if (!ac.signal.aborted) setLoadingPage(pageKey)
    }, 240)
    const large = largePhoto

    ;(async () => {
      let blobUrl: string | null = null
      try {
        const res = await fetch(targetUrl, { signal: ac.signal })
        if (!res.ok) {
          throw new Error(res.status === 404 ? '原图丢失' : '暂时无法读取原图')
        }
        const blob = await res.blob()
        if (ac.signal.aborted) return
        blobUrl = URL.createObjectURL(blob)
        const probe = await decodeImage(blobUrl)
        if (ac.signal.aborted) {
          URL.revokeObjectURL(blobUrl)
          return
        }
        const curItem = itemRef.current
        const realW = large
          ? displayWidth || curItem.width
          : probe.naturalWidth || displayWidth || curItem.width
        const realH = large
          ? displayHeight || curItem.height
          : probe.naturalHeight || displayHeight || curItem.height
        storeCache(targetUrl, {
          src: blobUrl,
          blobUrl,
          w: realW,
          h: realH,
          large,
        })
        window.clearTimeout(pillTimer)
        setLoadingPage('')
        setLoadedOriginal({
          pageKey,
          src: blobUrl,
          w: realW,
          h: realH,
        })
      } catch (err) {
        if (blobUrl) URL.revokeObjectURL(blobUrl)
        if (ac.signal.aborted) return
        window.clearTimeout(pillTimer)
        setLoadingPage('')
        setErrorState({ pageKey, msg: (err as Error).message || '加载原图失败' })
      }
    })()

    return () => {
      window.clearTimeout(pillTimer)
      ac.abort()
    }
  }, [
    item.key,
    pageKey,
    targetUrl,
    largePhoto,
    displayWidth,
    displayHeight,
    displayThumbSrc,
    hasMotionPlayback,
    retry,
    storeCache,
  ])

  // Fast neighbor preload (pre-decodes adjacent originals so ArrowRight hits cacheRef in 0ms!)
  useEffect(() => {
    if (largePhoto) return
    const ac = new AbortController()
    const timer = window.setTimeout(() => {
      const seen = new Set([targetUrl])
      for (const n of neighborUrls) {
        if (n.large || !n.url || seen.has(n.url) || cacheRef.current.has(n.url)) continue
        seen.add(n.url)
        void (async () => {
          let url = ''
          try {
            const res = await fetch(n.url, { signal: ac.signal })
            if (!res.ok) return
            const blob = await res.blob()
            if (ac.signal.aborted) return
            url = URL.createObjectURL(blob)
            const probe = await decodeImage(url)
            if (ac.signal.aborted || cacheRef.current.has(n.url)) return
            storeCache(n.url, {
              src: url,
              blobUrl: url,
              w: probe.naturalWidth,
              h: probe.naturalHeight,
              large: false,
            })
            url = ''
          } catch {
            // A speculative request must not replace the current preview.
          } finally {
            if (url) URL.revokeObjectURL(url)
          }
        })()
      }
    }, 90)
    return () => {
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [item.key, pageKey, largePhoto, neighborUrls, targetUrl, storeCache])

  // Full-resolution JPEG viewport region refinement when zoomed in on giant JPEGs
  useEffect(() => {
    if (!usesRegionTiles(item) || zoomScale <= 1.25) {
      setRegionTileSrc(null)
      return
    }
    const timer = window.setTimeout(() => {
      const f = frameRef.current
      const dispW = f.width * zoomScale
      const dispH = f.height * zoomScale
      const imgCenterX = f.left + f.width / 2 + pan.x
      const imgCenterY = f.top + f.height / 2 + pan.y
      const imgLeft = imgCenterX - dispW / 2
      const imgTop = imgCenterY - dispH / 2
      const visLeft = Math.max(0, imgLeft)
      const visTop = Math.max(0, imgTop)
      const visRight = Math.min(liveVw, imgLeft + dispW)
      const visBottom = Math.min(liveVh, imgTop + dispH)
      if (visRight <= visLeft || visBottom <= visTop) return

      const rx = clamp(((visLeft - imgLeft) / dispW) * f.natW, 0, f.natW)
      const ry = clamp(((visTop - imgTop) / dispH) * f.natH, 0, f.natH)
      const rw = clamp(((visRight - visLeft) / dispW) * f.natW, 64, f.natW - rx)
      const rh = clamp(((visBottom - visTop) / dispH) * f.natH, 64, f.natH - ry)
      const dpr = window.devicePixelRatio || 1
      const url = regionUrl(item.id, item.localPhoto?.thumbnailVersion, {
        x: rx,
        y: ry,
        w: rw,
        h: rh,
        outW: Math.min(2560, Math.round((visRight - visLeft) * dpr)),
        outH: Math.min(2560, Math.round((visBottom - visTop) * dpr)),
      })
      setRegionTileSrc(url)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [item, zoomScale, pan.x, pan.y, liveVw, liveVh])

  // Native non-passive wheel zoom listener across the entire stage
  const onZoomChangeRef = useRef(onZoomChange)
  const onPrevRef = useRef(onPrev)
  const onNextRef = useRef(onNext)
  const canPrevRef = useRef(canPrev)
  const canNextRef = useRef(canNext)
  onZoomChangeRef.current = onZoomChange
  onPrevRef.current = onPrev
  onNextRef.current = onNext
  canPrevRef.current = canPrev
  canNextRef.current = canNext

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const handleNativeWheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.av-film-wrap, .av-panel, .av-spine')) {
        return
      }
      e.preventDefault()

      const curScale = zoomRef.current
      const curPan = panRef.current

      if (
        !e.ctrlKey &&
        !e.metaKey &&
        curScale <= 1.01 &&
        Math.abs(e.deltaX) > Math.abs(e.deltaY) &&
        Math.abs(e.deltaX) > 36
      ) {
        if (e.deltaX > 0 && canNextRef.current) onNextRef.current()
        else if (e.deltaX < 0 && canPrevRef.current) onPrevRef.current()
        return
      }

      if (e.deltaY === 0) return
      const stepFactor = e.ctrlKey
        ? Math.exp(-e.deltaY * 0.008)
        : e.deltaY < 0
          ? 1.18
          : 1 / 1.18
      const nextScale = clamp(curScale * stepFactor, 0.5, 16)

      if (nextScale <= 1.03 && curScale > 1.03 && e.deltaY > 0) {
        onZoomChangeRef.current(1, { x: 0, y: 0 }, false)
        return
      }
      if (nextScale <= 1.0) {
        onZoomChangeRef.current(nextScale, { x: 0, y: 0 }, false)
        return
      }

      const f = frameRef.current
      const originX = f.left + f.width / 2
      const originY = f.top + f.height / 2
      const cx = e.clientX - originX
      const cy = e.clientY - originY
      const ratio = nextScale / curScale

      onZoomChangeRef.current(
        nextScale,
        clampPanToStage(
          {
            x: cx - (cx - curPan.x) * ratio,
            y: cy - (cy - curPan.y) * ratio,
          },
          f,
          nextScale
        ),
        false
      )
    }

    el.addEventListener('wheel', handleNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleNativeWheel)
  }, [])

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if (e.target instanceof Element && e.target.closest(INTERACTIVE_EXCLUDE)) return
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: pan.x,
      panY: pan.y,
      moved: false,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // ignore
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) > 4) {
      d.moved = true
      setDragging(true)
    }
    if (d.moved) {
      const clamped = clampPanToStage(
        { x: d.panX + dx, y: d.panY + dy },
        frameRef.current,
        zoomScale
      )
      onZoomChange(zoomScale, clamped, false)
    }
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)

    if (!d.moved) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = window.setTimeout(() => {
        onToggleChrome()
      }, 175)
    }
  }

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target instanceof Element && e.target.closest(INTERACTIVE_EXCLUDE)) return
    window.clearTimeout(clickTimerRef.current)
    if (zoomScale > 1.05 || Math.hypot(pan.x, pan.y) > 4) {
      onZoomChange(1, { x: 0, y: 0 }, true)
    } else {
      const targetScale = clamp(1 / Math.max(0.12, frame.fitScale), 1.85, 4)
      const cx = e.clientX - (frame.left + frame.width / 2)
      const cy = e.clientY - (frame.top + frame.height / 2)
      onZoomChange(
        targetScale,
        clampPanToStage(
          { x: cx * (1 - targetScale), y: cy * (1 - targetScale) },
          frame,
          targetScale
        ),
        true
      )
    }
  }

  const handleStageContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!hasMultiPages) return
    if (e.target instanceof Element && e.target.closest(`${INTERACTIVE_EXCLUDE}, .av-panel, .av-spine`)) {
      return
    }
    e.preventDefault()
    e.stopPropagation()
    const centerX = frame.left + frame.width / 2
    if (e.clientX >= centerX) {
      onNextPage?.()
    } else {
      onPrevPage?.()
    }
  }

  const nextEdgeRight = inspectorOpen && liveVw > 520 ? 312 + 24 : 16
  const showRoundedCorners = zoomScale <= 1.03
  const activeErrorMsg = errorState && errorState.pageKey === pageKey ? errorState.msg : ''
  const reduced = document.documentElement.dataset.reduce === 'true'
  const skipSlideAnim = reduced || slideDirection === 0 || st.isBurst

  const compact = liveVw <= 520
  const sLeft = compact ? 64 : 74
  const sRight = compact ? 16 : inspectorOpen ? 346 : 74
  const sTop = compact ? 62 : inspectorOpen ? 24 : 58
  const sBottom = filmstripOpen ? 96 : compact ? 16 : 24
  const hPad = sLeft + sRight
  const vPad = sTop + sBottom
  const safeW = Math.max(1, stageItemW)
  const safeH = Math.max(1, stageItemH)
  const ratioWH = (safeW / safeH).toFixed(6)
  const ratioHW = (safeH / safeW).toFixed(6)

  return (
    <div
      ref={stageRef}
      data-viewer-stage="true"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        dragRef.current = null
        setDragging(false)
      }}
      onContextMenu={handleStageContextMenu}
      onDoubleClick={handleDoubleClick}
      className={cn(
        'fixed inset-0 z-20 overflow-hidden select-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}
      style={{ opacity: contentVisible ? 1 : 0 }}
    >
      {/* Pure CSS 100vw/100vh Stage Host:
          - Blink C++ layout engine resizes & centers the media frame synchronously on Frame 0 of Win32 WM_SIZE / F11 fullscreen!
          - Each slide owns its own frozen aspect ratio & stage inset so exiting landscape photos never squish into portrait frames. */}
      <div
        data-viewer-anchor="true"
        data-anchor-left={frame.left}
        data-anchor-top={frame.top}
        data-anchor-width={frame.width}
        data-anchor-height={frame.height}
        className="relative size-full"
      >
        <AnimatePresence key={reduced ? pageKey : st.burstEpoch} initial={false} custom={slideDirection}>
          <m.div
            key={pageKey}
            data-viewer-slide={pageKey}
            custom={slideDirection}
            variants={{
              enter: (dir: number) =>
                dir === 0 ? { opacity: 1, x: 0 } : { opacity: 0, x: dir * 26 },
              center: { opacity: 1, x: 0 },
              exit: (dir: number) =>
                dir === 0 ? { opacity: 0, x: 0 } : { opacity: 0, x: -dir * 26 },
            }}
            initial={skipSlideAnim ? false : 'enter'}
            animate="center"
            exit="exit"
            transition={{ duration: 0.145, ease: [0.22, 1, 0.36, 1] }}
            className={cn(
              'absolute flex items-center justify-center',
              chromeLayoutAnim &&
                'transition-[left,right,top,bottom] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]'
            )}
            style={{
              left: sLeft,
              right: sRight,
              top: sTop,
              bottom: sBottom,
            }}
          >
            {/* Inner Camera Layer: Exact CSS min() analytical fit + GPU Zoom + Pan + 8px Rounded Corners */}
            <div
              data-viewer-camera="true"
              data-viewer-media-frame="true"
              className={cn(
                'relative shrink-0 overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.45)] will-change-transform',
                showRoundedCorners ? 'rounded-[8px]' : 'rounded-none',
                chromeLayoutAnim
                  ? 'transition-[width,height,border-radius] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]'
                  : smoothZoom
                    ? 'transition-[transform,border-radius] duration-200 ease-out'
                    : 'transition-[border-radius] duration-200'
              )}
              style={{
                width: `min(100%, calc((100vh - ${vPad}px) * ${ratioWH}), ${safeW}px)`,
                height: `min(100%, calc((100vw - ${hPad}px) * ${ratioHW}), ${safeH}px)`,
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoomScale})`,
                transformOrigin: 'center center',
              }}
            >
              <StagePhoto item={item} thumb={displayThumbSrc} src={effectiveSrc} />

              {hasMotionPlayback && (
                <OnlineMotionLayer
                  animated={item.animated}
                  motionKind={item.motionKind}
                  motionHandle={item.motionKey}
                  remote={item.remote}
                  active={contentVisible}
                  fit="contain"
                  onDimensions={(dims) => {
                    if (dims.w > 1 && dims.h > 1) {
                      setLoadedOriginal((prev) =>
                        prev && prev.pageKey === pageKey && prev.w === dims.w && prev.h === dims.h
                          ? prev
                          : { pageKey, src: effectiveSrc, w: dims.w, h: dims.h }
                      )
                    }
                  }}
                />
              )}
            </div>
          </m.div>
        </AnimatePresence>
      </div>

      {/* Giant JPEG High-Res Viewport Region Overlay */}
      {regionTileSrc && zoomScale > 1.25 && (
        <img
          src={regionTileSrc}
          alt=""
          draggable={false}
          className="pointer-events-none fixed inset-0 z-[22] size-full object-contain"
          style={{ opacity: 0.99 }}
        />
      )}

      {/* Delayed Subtle Loading Indicator (only shown when slow original fetch >240ms) */}
      {loadingPage === pageKey && !activeOriginal && (
        <div className="glass-viewer pointer-events-none fixed top-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] text-white/85">
          <Loader2 className="size-3 animate-spin" />
          <span>加载原图…</span>
        </div>
      )}

      {activeErrorMsg && (
        <div className="glass-viewer pointer-events-none fixed bottom-20 left-1/2 z-30 -translate-x-1/2 rounded-xl px-4 py-2 text-xs text-rose-200">
          {activeErrorMsg}
          <button
            type="button"
            className="pointer-events-auto ml-3 font-medium text-white hover:underline"
            onClick={() => setRetry((attempt) => attempt + 1)}
          >
            重试原图
          </button>
        </div>
      )}

      {/* Prev / Next Edge Navigation Zones */}
      {canPrev && (
        <button
          type="button"
          aria-label="上一张"
          onClick={(e) => {
            e.stopPropagation()
            onPrev()
          }}
          className={cn(
            'av-edge-zone group fixed top-[72px] bottom-[72px] left-[66px] z-25 flex w-14 items-center justify-start pl-1.5 transition-opacity duration-160',
            chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
        >
          <span className="glass-viewer flex size-9 items-center justify-center rounded-full text-white/85 opacity-0 transition-all duration-180 group-hover:opacity-100 group-focus-visible:opacity-100 hover:bg-white/[0.18] hover:text-white">
            <ChevronLeft className="size-5" />
          </span>
        </button>
      )}
      {canNext && (
        <button
          type="button"
          aria-label="下一张"
          onClick={(e) => {
            e.stopPropagation()
            onNext()
          }}
          style={{ right: nextEdgeRight }}
          className={cn(
            'av-edge-zone group fixed top-[72px] bottom-[72px] z-25 flex w-14 items-center justify-end pr-1.5 transition-[right,opacity] duration-220',
            chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
        >
          <span className="glass-viewer flex size-9 items-center justify-center rounded-full text-white/85 opacity-0 transition-all duration-180 group-hover:opacity-100 group-focus-visible:opacity-100 hover:bg-white/[0.18] hover:text-white">
            <ChevronRight className="size-5" />
          </span>
        </button>
      )}
    </div>
  )
}
