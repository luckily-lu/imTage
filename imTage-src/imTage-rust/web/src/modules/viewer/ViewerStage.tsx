import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { TooltipGlass } from '@/components/glass'
import type { ViewerItem } from '@/lib/api/types'
import { normalizeMotionKind } from '@/lib/onlineMotion'
import { cn } from '@/lib/utils'
import {
  ViewerCamera,
  clampPanToStage,
  type CameraUiSnapshot,
} from './viewer-camera'
import type { StageFrameResult } from './viewer-motion'
import { ViewerMotionStage } from './ViewerMotionStage'
import type { ZoomPreset } from './ViewerSpine'
import {
  WebGLPhotoStage,
  takeViewerCanvas,
  type ExitSnapshot,
  type StageTelemetry,
} from './webgl-stage'

const INTERACTIVE_EXCLUDE =
  'button, a, input, textarea, [role="button"], .av-film-wrap, .av-edge-zone'

export interface EntryFlipLock {
  itemW: number
  itemH: number
  aspect: number
}

export interface ViewerStageHandle {
  selectPreset: (preset: ZoomPreset) => void
  zoomStep: (factor: number) => void
  panStep: (dx: number, dy: number) => boolean
  resetZoomPan: (immediate?: boolean) => void
  getZoomScale: () => number
  captureExitSnapshot: () => ExitSnapshot | null
}

export interface ViewerStageProps {
  item: ViewerItem
  pageKey: string
  isFirstPage?: boolean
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
  entryFlying?: boolean
  entryFlipLock?: EntryFlipLock | null
  fadeClosing?: boolean
  onCameraUiChange: (snap: CameraUiSnapshot) => void
  onPrev: () => void
  onNext: () => void
  onPrevPage?: () => void
  onNextPage?: () => void
  onToggleChrome: () => void
  onFrameChange: (frame: StageFrameResult) => void
  onMediaDimensions?: (pageKey: string, dims: { w: number; h: number }) => void
  contentVisible: boolean
  neighborUrls: Array<{ url: string; thumbUrl?: string; width: number; height: number; large?: boolean }>
}

export const ViewerStage = forwardRef<ViewerStageHandle, ViewerStageProps>(function ViewerStage(
  {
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
    entryFlying = false,
    entryFlipLock = null,
    fadeClosing = false,
    onCameraUiChange,
    onPrev,
    onNext,
    onPrevPage,
    onNextPage,
    onToggleChrome,
    onFrameChange,
    onMediaDimensions,
    contentVisible,
    neighborUrls,
  },
  ref
) {
  const stageRef = useRef<HTMLDivElement>(null)
  const canvasHostRef = useRef<HTMLDivElement>(null)
  const webglStageRef = useRef<WebGLPhotoStage | null>(null)

  const [dragging, setDragging] = useState(false)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [retryAttempt, setRetryAttempt] = useState(0)
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth || 1160 : 1160,
    h: typeof window !== 'undefined' ? window.innerHeight || 811 : 811,
  }))
  const [decodedDims, setDecodedDims] = useState<{ pageKey: string; w: number; h: number } | null>(
    null
  )
  const [telemetry, setTelemetry] = useState<StageTelemetry>({
    renderer: 'webgl2',
    tileMode: false,
    ready: false,
    tilesLoaded: 0,
    targetDiv: 1,
  })
  const [zoomAttr, setZoomAttr] = useState(1)

  const onCameraUiChangeRef = useRef(onCameraUiChange)
  const onFrameChangeRef = useRef(onFrameChange)
  const onMediaDimensionsRef = useRef(onMediaDimensions)
  const onPrevRef = useRef(onPrev)
  const onNextRef = useRef(onNext)
  const canPrevRef = useRef(canPrev)
  const canNextRef = useRef(canNext)
  onCameraUiChangeRef.current = onCameraUiChange
  onFrameChangeRef.current = onFrameChange
  onMediaDimensionsRef.current = onMediaDimensions
  onPrevRef.current = onPrev
  onNextRef.current = onNext
  canPrevRef.current = canPrev
  canNextRef.current = canNext

  // Determine whether current slide is handled by dedicated ViewerMotionStage
  const isLocalMotion = item.mode === 'local' && Boolean(item.animated)
  const onlineMotionKind =
    item.mode === 'online' && item.animated ? normalizeMotionKind(item.motionKind) : ''
  const isOnlineMotion =
    Boolean(onlineMotionKind) &&
    (onlineMotionKind === 'ugoira' ? Boolean(item.remote) : Boolean(item.motionKey))
  const isMotionItem = isLocalMotion || isOnlineMotion

  const stageItemW = entryFlipLock
    ? entryFlipLock.itemW
    : decodedDims?.pageKey === pageKey && decodedDims.w > 1
      ? decodedDims.w
      : displayWidth || item.width || 1200
  const stageItemH = entryFlipLock
    ? entryFlipLock.itemH
    : decodedDims?.pageKey === pageKey && decodedDims.h > 1
      ? decodedDims.h
      : displayHeight || item.height || 900

  // Single imperative ViewerCamera per mounted viewer session
  const cameraRef = useRef<ViewerCamera | null>(null)
  if (!cameraRef.current) {
    cameraRef.current = new ViewerCamera({
      viewportWidth: viewport.w,
      viewportHeight: viewport.h,
      inspectorOpen,
      filmstripOpen,
      natW: stageItemW,
      natH: stageItemH,
    })
  }
  const camera = cameraRef.current

  // Rapid-switch burst tracking so burst navigation cuts instantaneously without queueing fade animations
  const switchTrackRef = useRef({
    pageKey,
    lastSwitchAt: 0,
    isBurst: false,
  })
  const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const st = switchTrackRef.current
  if (st.pageKey !== pageKey) {
    const delta = nowMs - st.lastSwitchAt
    st.isBurst = st.lastSwitchAt > 0 && delta < 210
    st.lastSwitchAt = nowMs
    st.pageKey = pageKey
  }

  // Track chrome-layout transition vs slide change
  const prevChromeRef = useRef({ inspectorOpen, filmstripOpen, pageKey })

  // Wire camera listeners once
  useEffect(() => {
    camera.setUiListener((snap) => {
      setZoomAttr(Number(snap.zoomScale.toFixed(3)))
      onCameraUiChangeRef.current(snap)
    })
    camera.setFrameListener((frame) => {
      onFrameChangeRef.current(frame)
    })
    onFrameChangeRef.current(camera.getFrame())
    return () => {
      camera.setUiListener(null)
      camera.setFrameListener(null)
    }
  }, [camera])

  // Track viewport resize & fullscreen changes synchronously
  useLayoutEffect(() => {
    const onResize = () => {
      setViewport({
        w: window.innerWidth || 1160,
        h: window.innerHeight || 811,
      })
    }
    window.addEventListener('resize', onResize)
    document.addEventListener('fullscreenchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      document.removeEventListener('fullscreenchange', onResize)
    }
  }, [])

  const handleDimsFromEngine = useCallback((pk: string, dims: { w: number; h: number }) => {
    if (dims.w > 1 && dims.h > 1) {
      setDecodedDims((prev) =>
        prev && prev.pageKey === pk && prev.w === dims.w && prev.h === dims.h
          ? prev
          : { pageKey: pk, w: dims.w, h: dims.h }
      )
      onMediaDimensionsRef.current?.(pk, dims)
    }
  }, [])

  // Mount / dispose WebGLPhotoStage once per ViewerStage lifecycle
  useLayoutEffect(() => {
    const host = canvasHostRef.current
    if (!host) return
    const canvas = takeViewerCanvas()
    canvas.dataset.viewerWebglCanvas = 'true'
    canvas.className = 'size-full'
    host.appendChild(canvas)
    const engine = new WebGLPhotoStage(canvas, camera, {
      onLoadingChange: (isLoading) => setLoading(isLoading),
      onErrorChange: (msg) => setErrorMsg(msg),
      onDimensions: handleDimsFromEngine,
      onTelemetry: (t) => setTelemetry(t),
    })
    webglStageRef.current = engine
    return () => {
      engine.dispose()
      canvas.remove()
      webglStageRef.current = null
    }
  }, [camera, handleDimsFromEngine])

  // Reset camera zoom/pan synchronously before paint whenever pageKey changes
  const prevPageKeyForResetRef = useRef(pageKey)
  useLayoutEffect(() => {
    if (prevPageKeyForResetRef.current !== pageKey) {
      prevPageKeyForResetRef.current = pageKey
      setLoading(false)
      setErrorMsg('')
      setRetryAttempt(0)
      camera.resetZoomPan(true)
    }
  }, [camera, pageKey])

  // Sync camera layout (viewport, inspector/filmstrip 240ms tween, image aspect)
  useLayoutEffect(() => {
    const reduced = document.documentElement.dataset.reduce === 'true'
    camera.setReducedMotion(reduced)
    const prev = prevChromeRef.current
    const chromeChangedOnSamePage =
      prev.pageKey === pageKey &&
      (prev.inspectorOpen !== inspectorOpen || prev.filmstripOpen !== filmstripOpen)
    prevChromeRef.current = { inspectorOpen, filmstripOpen, pageKey }

    camera.updateLayout(
      {
        viewportWidth: viewport.w,
        viewportHeight: viewport.h,
        inspectorOpen,
        filmstripOpen,
        natW: stageItemW,
        natH: stageItemH,
      },
      chromeChangedOnSamePage
    )
  }, [camera, viewport.w, viewport.h, inspectorOpen, filmstripOpen, stageItemW, stageItemH, pageKey])

  // Sync active static slide to WebGLPhotoStage (and hide WebGL2 canvas whenever ViewerMotionStage owns the slide)
  const prevRetryRef = useRef(retryAttempt)
  useLayoutEffect(() => {
    const engine = webglStageRef.current
    if (!engine) return
    const forceRetry = prevRetryRef.current !== retryAttempt
    prevRetryRef.current = retryAttempt

    if (isMotionItem) {
      engine.setHidden(true)
      return
    }
    engine.setHidden(false)
    const reduced = document.documentElement.dataset.reduce === 'true'
    engine.setSlide(
      {
        item,
        pageKey,
        displayWidth: stageItemW,
        displayHeight: stageItemH,
        thumbSrc: displayThumbSrc,
        previewSrc: displayPreviewSrc,
        originalSrc: displayOriginalSrc,
        slideDirection,
        instant: reduced || st.isBurst || slideDirection === 0,
        entryFlying: Boolean(entryFlying || entryFlipLock),
        entryFlipAspectLock: entryFlipLock ? entryFlipLock.aspect : null,
        contentVisible,
      },
      forceRetry
    )
  }, [
    isMotionItem,
    item,
    pageKey,
    stageItemW,
    stageItemH,
    displayThumbSrc,
    displayPreviewSrc,
    displayOriginalSrc,
    slideDirection,
    st.isBurst,
    entryFlying,
    entryFlipLock,
    contentVisible,
    retryAttempt,
  ])

  // Preload adjacent static originals (deferred 340ms past FLIP)
  useEffect(() => {
    const engine = webglStageRef.current
    if (!engine) return
    engine.preloadNeighbors(neighborUrls, Boolean(entryFlying || entryFlipLock || isMotionItem))
  }, [neighborUrls, entryFlying, entryFlipLock, isMotionItem, pageKey])

  // Expose imperative handle to PhotoViewer
  useImperativeHandle(
    ref,
    () => ({
      selectPreset: (preset) => camera.selectPreset(preset),
      zoomStep: (factor) => camera.zoomStep(factor),
      panStep: (dx, dy) => {
        const curZoom = camera.getZoom()
        if (curZoom <= 1.01) return false
        const curPan = camera.getPan()
        const clamped = clampPanToStage(
          { x: curPan.x + dx, y: curPan.y + dy },
          camera.getFrame(),
          curZoom
        )
        if (Math.abs(clamped.x - curPan.x) < 0.5 && Math.abs(clamped.y - curPan.y) < 0.5) {
          return false
        }
        camera.setZoomPan(curZoom, clamped, true)
        return true
      },
      resetZoomPan: (immediate = true) => camera.resetZoomPan(immediate),
      getZoomScale: () => camera.getZoom(),
      captureExitSnapshot: () => {
        if (!isMotionItem) {
          return webglStageRef.current?.captureExitSnapshot() ?? null
        }
        const rect = camera.getImageRect()
        const vw = window.innerWidth || 1160
        const vh = window.innerHeight || 811
        const left = Math.max(0, rect.left)
        const top = Math.max(0, rect.top)
        const width = Math.min(vw, rect.left + rect.width) - left
        const height = Math.min(vh, rect.top + rect.height) - top
        if (width <= 0 || height <= 0 || rect.width <= 0 || rect.height <= 0) return null

        const host = stageRef.current?.querySelector<HTMLElement>('[data-viewer-motion-stage]')
        let source: ExitSnapshot['source'] = null
        if (host) {
          const vid = host.querySelector<HTMLVideoElement>('video')
          const cvs = host.querySelector<HTMLCanvasElement>('canvas')
          const primImg = host.querySelector<HTMLImageElement>('img[data-viewer-primary-img]')
          const anyImg = host.querySelector<HTMLImageElement>('img')
          if (vid && vid.readyState >= 2 && vid.videoWidth > 0) source = vid
          else if (cvs && cvs.width > 0 && cvs.height > 0 && host.dataset.viewerMotionReady === 'true')
            source = cvs
          else if (primImg && primImg.complete && primImg.naturalWidth > 0) source = primImg
          else if (anyImg && anyImg.complete && anyImg.naturalWidth > 0) source = anyImg
        }
        return {
          outer: { left, top, width, height, borderRadius: rect.borderRadius },
          inner: {
            x: rect.left - left,
            y: rect.top - top,
            width: rect.width,
            height: rect.height,
          },
          source,
        }
      },
    }),
    [camera, isMotionItem]
  )

  // Native non-passive wheel listener directly driving ViewerCamera (0 React re-renders!)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const handleNativeWheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.av-film-wrap, .av-panel, .av-spine')) {
        return
      }
      e.preventDefault()

      const curScale = camera.getZoom()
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
      camera.zoomAtClientPoint(e.clientX, e.clientY, stepFactor, e.deltaY > 0)
    }

    el.addEventListener('wheel', handleNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleNativeWheel)
  }, [camera])

  // Pointer drag/pan + click-to-toggle-chrome disambiguated from double-click
  const clickTimerRef = useRef<number>(0)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    panX: number
    panY: number
    moved: boolean
  } | null>(null)

  useEffect(() => () => window.clearTimeout(clickTimerRef.current), [])

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if (e.target instanceof Element && e.target.closest(INTERACTIVE_EXCLUDE)) return
    const pan = camera.getPan()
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
      camera.setDragging(true)
      setDragging(true)
    }
    if (d.moved) {
      const curZoom = camera.getZoom()
      const clamped = clampPanToStage(
        { x: d.panX + dx, y: d.panY + dy },
        camera.getFrame(),
        curZoom
      )
      camera.setZoomPan(curZoom, clamped, false)
    }
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    dragRef.current = null
    camera.setDragging(false)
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
    camera.toggleDoubleClick(e.clientX, e.clientY)
  }

  const handleStageContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!hasMultiPages) return
    if (
      e.target instanceof Element &&
      e.target.closest(`${INTERACTIVE_EXCLUDE}, .av-panel, .av-spine`)
    ) {
      return
    }
    e.preventDefault()
    e.stopPropagation()
    const frame = camera.getFrame()
    const centerX = frame.left + frame.width / 2
    if (e.clientX >= centerX) {
      onNextPage?.()
    } else {
      onPrevPage?.()
    }
  }

  const frame = camera.getFrame()
  const nextEdgeRight = inspectorOpen && viewport.w > 520 ? 312 + 24 : 16
  const stageCenterX = Math.round(frame.stageLeft + frame.stageWidth / 2)

  return (
    <div
      ref={stageRef}
      data-viewer-stage="true"
      data-viewer-slide={pageKey}
      data-viewer-renderer={isMotionItem ? 'motion' : telemetry.renderer}
      data-viewer-tile-mode={isMotionItem ? 'false' : telemetry.tileMode ? 'true' : 'false'}
      data-viewer-tiles-loaded={isMotionItem ? 0 : telemetry.tilesLoaded}
      data-viewer-tiles-level={isMotionItem ? 0 : telemetry.targetDiv}
      data-viewer-ready={isMotionItem ? 'motion' : telemetry.ready ? 'true' : 'false'}
      data-viewer-zoom={zoomAttr}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        dragRef.current = null
        camera.setDragging(false)
        setDragging(false)
      }}
      onContextMenu={handleStageContextMenu}
      onDoubleClick={handleDoubleClick}
      className={cn(
        'fixed inset-0 z-20 overflow-hidden select-none',
        fadeClosing && 'transition-opacity duration-190 ease-out',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}
      style={{ opacity: contentVisible && !fadeClosing ? 1 : 0 }}
    >
      {/* Layout anchor metadata for automated geometry & FLIP audits */}
      <div
        data-viewer-anchor="true"
        data-anchor-left={frame.left}
        data-anchor-top={frame.top}
        data-anchor-width={frame.width}
        data-anchor-height={frame.height}
        className="pointer-events-none absolute inset-0"
      />

      {/* WebGL2 Tiled + Mipmap + Bicubic Static Renderer */}
      <div
        ref={canvasHostRef}
        className={cn(
          'pointer-events-none fixed inset-0 z-[1] size-full',
          isMotionItem && 'invisible'
        )}
      />

      {/* Dedicated Decoupled Animated Stage (Local GIF/APNG/WebP, Ugoira, Online GIF/APNG/WebP, Silent Looping MP4/WebM) */}
      {isMotionItem && (
        <ViewerMotionStage
          key={pageKey}
          item={item}
          pageKey={pageKey}
          thumbSrc={displayThumbSrc}
          originalSrc={displayOriginalSrc}
          camera={camera}
          active={contentVisible}
          retryAttempt={retryAttempt}
          onDimensions={handleDimsFromEngine}
          onLoadingChange={setLoading}
          onErrorChange={setErrorMsg}
        />
      )}

      {/* Delayed Subtle Loading Pill (stage-centered, accounts for open Inspector width) */}
      {loading && (
        <div
          style={{ left: stageCenterX }}
          className="glass-viewer pointer-events-none fixed top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] text-white/85 transition-[left] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]"
        >
          <Loader2 className="size-3 animate-spin" />
          <span>{isMotionItem ? '加载动图…' : '加载原图…'}</span>
        </div>
      )}

      {/* Non-silent Error / Size-Limit Pill */}
      {errorMsg && (
        <div
          data-viewer-error="true"
          style={{ left: stageCenterX, bottom: filmstripOpen ? 96 : 80 }}
          className="glass-viewer pointer-events-none fixed z-30 -translate-x-1/2 rounded-xl px-4 py-2 text-xs text-rose-200 transition-[left,bottom] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]"
        >
          {errorMsg}
          <button
            type="button"
            className="pointer-events-auto ml-3 font-medium text-white hover:underline"
            onClick={() => setRetryAttempt((n) => n + 1)}
          >
            {isMotionItem ? '重试' : '重试原图'}
          </button>
        </div>
      )}

      {/* Prev / Next Edge Navigation Zones */}
      {canPrev && (
        <TooltipGlass tone="dark" side="right" content={chromeVisible ? '上一张' : ''} shortcut="←">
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
        </TooltipGlass>
      )}
      {canNext && (
        <TooltipGlass tone="dark" side="left" content={chromeVisible ? '下一张' : ''} shortcut="→">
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
        </TooltipGlass>
      )}
    </div>
  )
})
