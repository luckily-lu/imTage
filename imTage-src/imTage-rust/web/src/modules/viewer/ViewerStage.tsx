import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { regionUrl } from '@/lib/api/local'
import type { ViewerItem } from '@/lib/api/types'
import { hasDesktopIpc } from '@/lib/ipc'
import { normalizeMotionKind } from '@/lib/onlineMotion'
import { Spring } from '@/lib/spring'
import { clamp, cn } from '@/lib/utils'
import { OnlineMotionLayer } from '@/modules/gallery/OnlineMotionLayer'
import { computeViewerStageFrame, type StageFrameResult } from './viewer-motion'

const IMAGE_CACHE_MAX = 12
const INTERACTIVE_EXCLUDE = 'button, a, input, textarea, [role="button"], .av-film-wrap, .av-edge-zone'

interface CachedImageEntry {
  src: string
  blobUrl: string | null
  w: number
  h: number
  large: boolean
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
  const imgRef = useRef<HTMLImageElement>(null)
  const cacheRef = useRef<Map<string, CachedImageEntry>>(new Map())
  const [resolvedSrc, setResolvedSrc] = useState<string>(displayThumbSrc || displayPreviewSrc)
  const [loadedDims, setLoadedDims] = useState<{ w: number; h: number } | null>(null)
  const [loadingOriginal, setLoadingOriginal] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [regionTileSrc, setRegionTileSrc] = useState<string | null>(null)
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth || 1160,
    h: window.innerHeight || 811,
  }))
  const [chromeLayoutAnim, setChromeLayoutAnim] = useState(false)
  const prevChromeLayoutRef = useRef({ inspectorOpen, filmstripOpen })
  const [dragging, setDragging] = useState(false)

  const clickTimerRef = useRef<number>(0)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    panX: number
    panY: number
    moved: boolean
  } | null>(null)

  // Keep live refs for native non-passive wheel listener & stable loader effects
  const zoomRef = useRef(zoomScale)
  const panRef = useRef(pan)
  const itemRef = useRef(item)
  zoomRef.current = zoomScale
  panRef.current = pan
  itemRef.current = item

  // Track window viewport dimensions synchronously on resize
  useEffect(() => {
    const onResize = () => {
      setViewport({ w: window.innerWidth || 1160, h: window.innerHeight || 811 })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.clearTimeout(clickTimerRef.current)
    }
  }, [])

  // Smoothly animate stage geometry ONLY when Inspector / Filmstrip chrome toggles
  // (never lag/letterbox during entry FLIP, page switches, window resize, or natural aspect-ratio snap)
  useEffect(() => {
    const prev = prevChromeLayoutRef.current
    if (prev.inspectorOpen !== inspectorOpen || prev.filmstripOpen !== filmstripOpen) {
      prevChromeLayoutRef.current = { inspectorOpen, filmstripOpen }
      setChromeLayoutAnim(true)
      const t = window.setTimeout(() => setChromeLayoutAnim(false), 280)
      return () => window.clearTimeout(t)
    }
  }, [inspectorOpen, filmstripOpen])

  // Compute exact same StageFrame as SharedElementOverlay (uses real decoded natural dims if feed lacked accurate dimensions)
  const useNatural = !usesRegionTiles(item) && loadedDims && loadedDims.w > 1 && loadedDims.h > 1
  const frame = computeViewerStageFrame({
    itemWidth: useNatural ? loadedDims.w : displayWidth || item.width,
    itemHeight: useNatural ? loadedDims.h : displayHeight || item.height,
    viewportWidth: viewport.w,
    viewportHeight: viewport.h,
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

  // Keep panned image strictly within stage bounds whenever window / panel / zoom changes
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

  // Revoke all blob URLs on unmount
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

  const regionMode = usesRegionTiles(item)
  const largePhoto = isLargePhoto(item)
  const motionKind = item.mode === 'online' && item.animated ? normalizeMotionKind(item.motionKind) : ''
  const hasMotionPlayback =
    Boolean(motionKind) && (motionKind === 'ugoira' ? Boolean(item.remote) : Boolean(item.motionKey))

  // Progressive full-res loader (keyed on stable primitive media identity so parent re-renders never wipe loadedDims!)
  useEffect(() => {
    setErrorMsg('')
    setRegionTileSrc(null)
    setLoadedDims(null)

    const targetUrl = regionMode
      ? `${displayPreviewSrc}&detail=1`
      : displayOriginalSrc || displayPreviewSrc || displayThumbSrc

    const cached = cacheRef.current.get(targetUrl)
    if (cached) {
      setResolvedSrc(cached.src)
      if (!cached.large && cached.w > 1 && cached.h > 1) setLoadedDims({ w: cached.w, h: cached.h })
      setLoadingOriginal(false)
      return
    }

    setResolvedSrc(displayThumbSrc || displayPreviewSrc || targetUrl)
    if (!targetUrl || targetUrl === displayThumbSrc || hasMotionPlayback) {
      setLoadingOriginal(false)
      return
    }

    const ac = new AbortController()
    setLoadingOriginal(true)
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
        const probe = new Image()
        probe.src = blobUrl
        if (typeof probe.decode === 'function') {
          await probe.decode().catch(() => {})
        }
        if (ac.signal.aborted) {
          URL.revokeObjectURL(blobUrl)
          return
        }
        const curItem = itemRef.current
        storeCache(targetUrl, {
          src: blobUrl,
          blobUrl,
          w: large ? displayWidth || curItem.width : probe.naturalWidth || displayWidth || curItem.width,
          h: large ? displayHeight || curItem.height : probe.naturalHeight || displayHeight || curItem.height,
          large,
        })
        if (!large && probe.naturalWidth > 1 && probe.naturalHeight > 1) {
          setLoadedDims({ w: probe.naturalWidth, h: probe.naturalHeight })
        }
        setResolvedSrc(blobUrl)
        setLoadingOriginal(false)
      } catch (err) {
        if (blobUrl) URL.revokeObjectURL(blobUrl)
        if (ac.signal.aborted) return
        setLoadingOriginal(false)
        setErrorMsg((err as Error).message || '加载原图失败')
      }
    })()

    return () => ac.abort()
  }, [
    item.key,
    pageKey,
    regionMode,
    largePhoto,
    displayWidth,
    displayHeight,
    displayOriginalSrc,
    displayPreviewSrc,
    displayThumbSrc,
    hasMotionPlayback,
    storeCache,
  ])

  // Sync natural dimensions for already-complete / cached images (guarantees 8px frame strictly hugs image pixels!)
  useEffect(() => {
    if (regionMode) return
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 1 && img.naturalHeight > 1) {
      setLoadedDims((prev) =>
        prev && prev.w === img.naturalWidth && prev.h === img.naturalHeight
          ? prev
          : { w: img.naturalWidth, h: img.naturalHeight }
      )
    }
  }, [regionMode, resolvedSrc, pageKey])

  // Low-priority neighbor preload (works AND multi-page neighbors; skips giant photos)
  useEffect(() => {
    if (largePhoto) return
    const timer = window.setTimeout(() => {
      for (const n of neighborUrls) {
        if (n.large || !n.url) continue
        if (cacheRef.current.has(n.url)) continue
        fetch(n.url)
          .then((r) => (r.ok ? r.blob() : null))
          .then((blob) => {
            if (!blob) return
            const url = URL.createObjectURL(blob)
            storeCache(n.url, {
              src: url,
              blobUrl: url,
              w: n.width,
              h: n.height,
              large: false,
            })
          })
          .catch(() => {})
      }
    }, 260)
    return () => window.clearTimeout(timer)
  }, [item.key, pageKey, largePhoto, neighborUrls, storeCache])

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
      const visRight = Math.min(viewport.w, imgLeft + dispW)
      const visBottom = Math.min(viewport.h, imgTop + dispH)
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
  }, [item, zoomScale, pan.x, pan.y, viewport.w, viewport.h])

  // Native non-passive wheel zoom listener across the entire stage (works over photo AND lower area!)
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

      // Horizontal trackpad flick when not zoomed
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

      // Cleanly snap back to 1.0x centered when zooming down past fit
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

    // Single click without drag toggles HUD / toolbar chrome cleanly (drag only pans image)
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

  // Right-click left half = previous page, right half = next page inside multi-page artworks!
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

  const nextEdgeRight = inspectorOpen && viewport.w > 520 ? 312 + 24 : 16
  const showRoundedCorners = zoomScale <= 1.03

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
      {/* Exact Analytical Frame Anchor (Matches SharedElementOverlay 1:1 — Zero Entry/Exit Displacement!) */}
      <div
        className={cn(
          'absolute',
          chromeLayoutAnim && 'transition-[left,top,width,height] duration-250 ease-out'
        )}
        style={{
          left: frame.left,
          top: frame.top,
          width: frame.width,
          height: frame.height,
        }}
      >
        {/* Outer Layer: Motion Slide Transition ONLY (never touches zoomScale!) */}
        <AnimatePresence initial={false} custom={slideDirection} mode="popLayout">
          <m.div
            key={pageKey}
            custom={slideDirection}
            variants={{
              enter: (dir: number) =>
                dir === 0 ? { opacity: 1, x: 0 } : { opacity: 0.25, x: dir * 68 },
              center: { opacity: 1, x: 0 },
              exit: (dir: number) =>
                dir === 0 ? { opacity: 0, x: 0 } : { opacity: 0, x: -dir * 68 },
            }}
            initial={slideDirection === 0 ? false : 'enter'}
            animate="center"
            exit="exit"
            transition={Spring.presets.smooth}
            className="size-full"
          >
            {/* Inner Camera Layer: Pure GPU Zoom + Pan + Pull-to-Dismiss + Window-Matched 8px Rounded Corners */}
            <div
              data-viewer-camera="true"
              data-viewer-media-frame="true"
              className={cn(
                'relative size-full overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.45)] will-change-transform transition-[border-radius] duration-200',
                showRoundedCorners ? 'rounded-[8px]' : 'rounded-none',
                smoothZoom && 'transition-[transform,border-radius] duration-200 ease-out'
              )}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoomScale})`,
                transformOrigin: 'center center',
              }}
            >
              {/* Static Base / Poster Frame */}
              <img
                ref={imgRef}
                src={resolvedSrc}
                alt={item.title}
                draggable={false}
                onLoad={(e) => {
                  if (usesRegionTiles(item)) return
                  const img = e.currentTarget
                  if (img.naturalWidth > 1 && img.naturalHeight > 1) {
                    setLoadedDims((prev) =>
                      prev && prev.w === img.naturalWidth && prev.h === img.naturalHeight
                        ? prev
                        : { w: img.naturalWidth, h: img.naturalHeight }
                    )
                  }
                }}
                className="size-full object-contain"
              />

              {/* Online Motion Overlay inside Viewer (Pixiv Ugoira Canvas + Booru MP4/WebM/GIF) */}
              {hasMotionPlayback && (
                <OnlineMotionLayer
                  animated={item.animated}
                  motionKind={item.motionKind}
                  motionHandle={item.motionKey}
                  remote={item.remote}
                  active={contentVisible}
                  fit="contain"
                  onDimensions={(dims) =>
                    setLoadedDims((prev) =>
                      prev && prev.w === dims.w && prev.h === dims.h ? prev : dims
                    )
                  }
                />
              )}
            </div>
          </m.div>
        </AnimatePresence>
      </div>

      {/* Giant JPEG High-Res Viewport Region Overlay (fixed viewport aligned when zoomed) */}
      {regionTileSrc && zoomScale > 1.25 && (
        <img
          src={regionTileSrc}
          alt=""
          draggable={false}
          className="pointer-events-none fixed inset-0 z-[22] size-full object-contain"
          style={{ opacity: 0.99 }}
        />
      )}

      {/* Subtle Loading Indicator */}
      {loadingOriginal && (
        <div className="glass-viewer pointer-events-none fixed top-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] text-white/85">
          <Loader2 className="size-3 animate-spin" />
          <span>加载原图…</span>
        </div>
      )}

      {errorMsg && (
        <div className="glass-viewer pointer-events-none fixed bottom-20 left-1/2 z-30 -translate-x-1/2 rounded-xl px-4 py-2 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* Legacy Prev / Next Edge Navigation Zones (Hover-revealed frosted chevrons) */}
      {canPrev && (
        <button
          type="button"
          aria-label="上一张"
          onClick={(e) => {
            e.stopPropagation()
            onPrev()
          }}
          className={cn(
            'av-edge-zone group fixed top-[72px] bottom-[72px] left-[66px] z-25 flex w-14 items-center justify-start pl-1.5 transition-opacity duration-200',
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
            'av-edge-zone group fixed top-[72px] bottom-[72px] z-25 flex w-14 items-center justify-end pr-1.5 transition-[right,opacity] duration-250',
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
