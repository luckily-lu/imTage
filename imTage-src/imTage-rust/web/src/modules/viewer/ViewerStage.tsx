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
const THUMB_DIMS_CACHE_MAX = 160
const DECODED_URL_CACHE_MAX = 128
const MAX_REGION_PIXELS_SAFE = 8_500_000
const INTERACTIVE_EXCLUDE = 'button, a, input, textarea, [role="button"], .av-film-wrap, .av-edge-zone'

const thumbDimsCache = new Map<string, { w: number; h: number }>()
const decodedUrlCache = new Set<string>()

function recordThumbDims(src: string, w: number, h: number) {
  if (!src || w <= 1 || h <= 1) return
  if (thumbDimsCache.has(src)) thumbDimsCache.delete(src)
  thumbDimsCache.set(src, { w, h })
  while (thumbDimsCache.size > THUMB_DIMS_CACHE_MAX) {
    const oldest = thumbDimsCache.keys().next().value
    if (!oldest) break
    thumbDimsCache.delete(oldest)
  }
}

function markUrlDecoded(src: string) {
  if (!src) return
  if (decodedUrlCache.has(src)) decodedUrlCache.delete(src)
  decodedUrlCache.add(src)
  while (decodedUrlCache.size > DECODED_URL_CACHE_MAX) {
    const oldest = decodedUrlCache.keys().next().value
    if (!oldest) break
    decodedUrlCache.delete(oldest)
  }
}

function findMatchingDomImage(itemKey: string, src: string): HTMLImageElement | null {
  if (!src) return null
  const tile = findViewerTrigger(itemKey)?.querySelector('img')
  if (tile?.getAttribute('src') === src && tile.complete && tile.naturalWidth > 0) {
    return tile
  }
  const stripImg = document.querySelector<HTMLImageElement>(
    '[data-multipage-strip] img[src="' + CSS.escape(src) + '"]'
  )
  if (stripImg && stripImg.complete && stripImg.naturalWidth > 0) {
    return stripImg
  }
  return null
}

function lookupThumbDims(itemKey: string, thumbSrc: string): { w: number; h: number } | null {
  if (!thumbSrc) return null
  const cached = thumbDimsCache.get(thumbSrc)
  if (cached) return cached
  const domImg = findMatchingDomImage(itemKey, thumbSrc)
  if (domImg && domImg.naturalWidth > 1 && domImg.naturalHeight > 1) {
    recordThumbDims(thumbSrc, domImg.naturalWidth, domImg.naturalHeight)
    return { w: domImg.naturalWidth, h: domImg.naturalHeight }
  }
  return null
}

function isHttpUrlSynchronouslyDecoded(src: string, itemKey: string): boolean {
  if (!src || src.startsWith('blob:')) return false
  if (decodedUrlCache.has(src)) return true
  const domImg = findMatchingDomImage(itemKey, src)
  if (domImg) {
    markUrlDecoded(src)
    if (domImg.naturalWidth > 1 && domImg.naturalHeight > 1) {
      recordThumbDims(src, domImg.naturalWidth, domImg.naturalHeight)
    }
    return true
  }
  return false
}

interface CachedImageEntry {
  src: string
  blobUrl: string | null
  img: HTMLImageElement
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

interface RegionTileState {
  cameraKey: string
  requestUrl: string
  blobUrl: string
  left: number
  top: number
  width: number
  height: number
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

interface ActiveBufferState {
  activeSlot: 0 | 1
  activeSrc: string
  activeStageW: number
  activeStageH: number
}

interface StageSlideProps {
  item: ViewerItem
  pageKey: string
  desiredSrc: string
  desiredW: number
  desiredH: number
  thumbSrc: string
  thumbDims: { w: number; h: number } | null
  fallbackHttpSlot: { src: string; stageW: number; stageH: number } | null
  cachedImg: HTMLImageElement | null
  slideDirection: number
  skipSlideAnim: boolean
  reduced: boolean
  chromeLayoutAnim: boolean
  dragging: boolean
  smoothZoom: boolean
  showRoundedCorners: boolean
  sLeft: number
  sRight: number
  sTop: number
  sBottom: number
  hPad: number
  vPad: number
  pan: { x: number; y: number }
  zoomScale: number
  hasMotionPlayback: boolean
  contentVisible: boolean
  onImageDecoded: (src: string, natW: number, natH: number, stageW: number, stageH: number) => void
  onMotionDimensions: (dims: { w: number; h: number }) => void
}

// Double-buffered slide host: keeps two permanent <img> slots so neither blob: upgrades,
// reduced-motion cuts (NEW-L-R1-01), rapid bursts (O-11b), nor aspect-mismatched originals (O-06)
// can ever expose a `complete: false / naturalWidth: 0` or mismatched-aspect frame.
function StageSlide({
  item,
  pageKey,
  desiredSrc,
  desiredW,
  desiredH,
  thumbSrc,
  thumbDims,
  fallbackHttpSlot,
  cachedImg,
  slideDirection,
  skipSlideAnim,
  reduced,
  chromeLayoutAnim,
  dragging,
  smoothZoom,
  showRoundedCorners,
  sLeft,
  sRight,
  sTop,
  sBottom,
  hPad,
  vPad,
  pan,
  zoomScale,
  hasMotionPlayback,
  contentVisible,
  onImageDecoded,
  onMotionDimensions,
}: StageSlideProps) {
  const slot0Ref = useRef<HTMLImageElement>(null)
  const slot1Ref = useRef<HTMLImageElement>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement>(null)
  const failedStagingRef = useRef<Set<string>>(new Set())

  const onImageDecodedRef = useRef(onImageDecoded)
  onImageDecodedRef.current = onImageDecoded

  // Seed slot 0 with a synchronously-ready HTTP image whenever desiredSrc is a blob: URL
  // (Chromium resets img.complete=false for 1 frame on fresh blob: assignment!) or uncached offscreen URL.
  const [buffer, setBuffer] = useState<ActiveBufferState>(() => {
    if (desiredSrc && isHttpUrlSynchronouslyDecoded(desiredSrc, item.key)) {
      return { activeSlot: 0, activeSrc: desiredSrc, activeStageW: desiredW, activeStageH: desiredH }
    }
    if (thumbSrc && thumbSrc !== desiredSrc && isHttpUrlSynchronouslyDecoded(thumbSrc, item.key)) {
      let tw = desiredW
      let th = desiredH
      if (thumbDims && thumbDims.w > 1 && thumbDims.h > 1) {
        const tAspect = thumbDims.w / thumbDims.h
        const dAspect = Math.max(1, desiredW) / Math.max(1, desiredH)
        if (Math.abs(tAspect / dAspect - 1) > 0.04) {
          const area = Math.max(1, desiredW * desiredH)
          const scale = Math.max(1, Math.sqrt(area / Math.max(1, thumbDims.w * thumbDims.h)))
          tw = Math.max(1, Math.round(thumbDims.w * scale))
          th = Math.max(1, Math.round(thumbDims.h * scale))
        }
      }
      return { activeSlot: 0, activeSrc: thumbSrc, activeStageW: tw, activeStageH: th }
    }
    if (fallbackHttpSlot && fallbackHttpSlot.src && fallbackHttpSlot.src !== desiredSrc) {
      return {
        activeSlot: 0,
        activeSrc: fallbackHttpSlot.src,
        activeStageW: fallbackHttpSlot.stageW,
        activeStageH: fallbackHttpSlot.stageH,
      }
    }
    return { activeSlot: 0, activeSrc: desiredSrc, activeStageW: desiredW, activeStageH: desiredH }
  })

  const needsStaging = Boolean(
    desiredSrc &&
      desiredSrc !== buffer.activeSrc &&
      !failedStagingRef.current.has(desiredSrc)
  )
  const stagingSlotSrc = needsStaging ? desiredSrc : ''
  const activeSlotSrc = buffer.activeSrc || desiredSrc

  const desiredTargetRef = useRef({ src: desiredSrc, w: desiredW, h: desiredH })
  desiredTargetRef.current = { src: desiredSrc, w: desiredW, h: desiredH }

  // Hold activeSlot's exact stage dimensions while stagingSlot is loading a different image,
  // and track live desiredW/H immediately once activeSlot matches desiredSrc (e.g. animated GIF resize).
  const shownW = needsStaging ? buffer.activeStageW : desiredW
  const shownH = needsStaging ? buffer.activeStageH : desiredH

  const commitStaging = useCallback((loadedSrc: string, natW: number, natH: number) => {
    const target = desiredTargetRef.current
    if (!loadedSrc || target.src !== loadedSrc) return
    if (natW > 0 && natH > 0) {
      onImageDecodedRef.current(loadedSrc, natW, natH, target.w, target.h)
    }
    setBuffer((prev) => {
      if (prev.activeSrc === loadedSrc) return prev
      return {
        activeSlot: prev.activeSlot === 0 ? 1 : 0,
        activeSrc: loadedSrc,
        activeStageW: target.w,
        activeStageH: target.h,
      }
    })
  }, [])

  const handleStagingLoaded = useCallback(
    (loadedSrc: string, el: HTMLImageElement) => {
      if (!loadedSrc || desiredTargetRef.current.src !== loadedSrc) return
      const finish = () => {
        if (desiredTargetRef.current.src !== loadedSrc) return
        commitStaging(loadedSrc, el.naturalWidth, el.naturalHeight)
      }
      if (typeof el.decode === 'function') {
        el.decode().catch(() => {}).finally(finish)
      } else {
        finish()
      }
    },
    [commitStaging]
  )

  const handleStagingError = useCallback((failedSrc: string) => {
    if (!failedSrc) return
    failedStagingRef.current.add(failedSrc)
    const target = desiredTargetRef.current
    if (target.src !== failedSrc) return
    setBuffer((prev) => ({
      activeSlot: prev.activeSlot === 0 ? 1 : 0,
      activeSrc: failedSrc,
      activeStageW: target.w,
      activeStageH: target.h,
    }))
  }, [])

  // Synchronous commit BEFORE paint when staging <img> is already complete in Blink's HTTP MemoryCache
  useLayoutEffect(() => {
    if (!stagingSlotSrc) return
    const stagingEl = buffer.activeSlot === 0 ? slot1Ref.current : slot0Ref.current
    if (
      stagingEl &&
      stagingEl.complete &&
      stagingEl.naturalWidth > 0 &&
      stagingEl.getAttribute('src') === stagingSlotSrc
    ) {
      commitStaging(stagingSlotSrc, stagingEl.naturalWidth, stagingEl.naturalHeight)
    }
  }, [stagingSlotSrc, buffer.activeSlot, commitStaging])

  // Safety timeout so a stalled staging URL never freezes an old slide forever
  useEffect(() => {
    if (!stagingSlotSrc) return
    const timer = window.setTimeout(() => {
      if (desiredTargetRef.current.src === stagingSlotSrc) {
        handleStagingError(stagingSlotSrc)
      }
    }, 450)
    return () => window.clearTimeout(timer)
  }, [stagingSlotSrc, handleStagingError])

  // Canvas bridge on cold first mount if active <img> is not yet synchronously decoded
  useLayoutEffect(() => {
    const canvas = previewCanvasRef.current
    const activeEl = buffer.activeSlot === 0 ? slot0Ref.current : slot1Ref.current
    if (!canvas || !activeEl) return
    if (activeEl.complete && activeEl.naturalWidth > 0) {
      canvas.hidden = true
      onImageDecodedRef.current(
        activeSlotSrc,
        activeEl.naturalWidth,
        activeEl.naturalHeight,
        shownW,
        shownH
      )
      return
    }
    canvas.hidden = true
    const source =
      activeSlotSrc === thumbSrc
        ? findMatchingDomImage(item.key, thumbSrc)
        : cachedImg && cachedImg.complete && cachedImg.naturalWidth > 0
          ? cachedImg
          : null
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
      // ignore discarded source
    }
  }, [item.key, thumbSrc, activeSlotSrc, buffer.activeSlot, cachedImg, shownW, shownH])

  const safeW = Math.max(1, shownW)
  const safeH = Math.max(1, shownH)
  const ratioWH = (safeW / safeH).toFixed(6)
  const ratioHW = (safeH / safeW).toFixed(6)

  return (
    <m.div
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
      transition={{ duration: reduced ? 0 : 0.145, ease: [0.22, 1, 0.36, 1] }}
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
          chromeLayoutAnim && !dragging
            ? 'transition-[width,height,transform,border-radius] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]'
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
        {([0, 1] as const).map((slotIdx) => {
          const isActive = slotIdx === buffer.activeSlot
          const slotSrc = isActive ? activeSlotSrc : stagingSlotSrc
          const slotRef = slotIdx === 0 ? slot0Ref : slot1Ref
          if (!slotSrc) {
            return (
              <img
                key={slotIdx}
                ref={slotRef}
                alt=""
                aria-hidden="true"
                className="pointer-events-none hidden"
              />
            )
          }
          return (
            <img
              key={slotIdx}
              ref={slotRef}
              data-viewer-primary-img={isActive ? 'true' : undefined}
              aria-hidden={isActive ? undefined : true}
              decoding={isActive ? 'sync' : 'async'}
              src={slotSrc}
              alt={isActive ? item.title : ''}
              draggable={false}
              onLoad={(e) => {
                const el = e.currentTarget
                if (isActive) {
                  if (previewCanvasRef.current) previewCanvasRef.current.hidden = true
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    onImageDecodedRef.current(
                      slotSrc,
                      el.naturalWidth,
                      el.naturalHeight,
                      shownW,
                      shownH
                    )
                  }
                } else {
                  handleStagingLoaded(slotSrc, el)
                }
              }}
              onError={() => {
                if (!isActive) handleStagingError(slotSrc)
              }}
              className={
                isActive
                  ? 'relative z-[1] size-full object-contain'
                  : 'pointer-events-none absolute inset-0 z-0 size-full object-contain opacity-0'
              }
            />
          )
        })}

        <canvas
          ref={previewCanvasRef}
          hidden
          data-viewer-preview="true"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[2] size-full object-contain"
        />

        {hasMotionPlayback && (
          <OnlineMotionLayer
            animated={item.animated}
            motionKind={item.motionKind}
            motionHandle={item.motionKey}
            remote={item.remote}
            active={contentVisible}
            fit="contain"
            onDimensions={onMotionDimensions}
          />
        )}
      </div>
    </m.div>
  )
}

export interface EntryFlipLock {
  itemW: number
  itemH: number
  aspect: number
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
  zoomScale: number
  pan: { x: number; y: number }
  smoothZoom: boolean
  entryFlying?: boolean
  entryFlipLock?: EntryFlipLock | null
  fadeClosing?: boolean
  onZoomChange: (nextScale: number, nextPan: { x: number; y: number }, smooth?: boolean) => void
  onPrev: () => void
  onNext: () => void
  onPrevPage?: () => void
  onNextPage?: () => void
  onToggleChrome: () => void
  onFrameChange: (frame: StageFrameResult) => void
  onMediaDimensions?: (pageKey: string, dims: { w: number; h: number }) => void
  contentVisible: boolean
  neighborUrls: Array<{ url: string; width: number; height: number; large?: boolean }>
}

export function ViewerStage({
  item,
  pageKey,
  isFirstPage = true,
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
  entryFlying = false,
  entryFlipLock = null,
  fadeClosing = false,
  onZoomChange,
  onPrev,
  onNext,
  onPrevPage,
  onNextPage,
  onToggleChrome,
  onFrameChange,
  onMediaDimensions,
  contentVisible,
  neighborUrls,
}: ViewerStageProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const cacheRef = useRef<Map<string, CachedImageEntry>>(new Map())
  const lastPaintedHttpRef = useRef<{ src: string; stageW: number; stageH: number } | null>(null)
  const regionBlobRef = useRef<string | null>(null)
  const onMediaDimensionsRef = useRef(onMediaDimensions)
  onMediaDimensionsRef.current = onMediaDimensions

  // Scoped strictly to `pageKey` so Render 1 of a photo switch NEVER shows the previous photo's src or dimensions!
  const [loadedOriginal, setLoadedOriginal] = useState<ScopedOriginalState | null>(null)
  const [loadingPage, setLoadingPage] = useState('')
  const [retry, setRetry] = useState(0)
  const [errorState, setErrorState] = useState<{ pageKey: string; msg: string } | null>(null)
  const [regionTile, setRegionTile] = useState<RegionTileState | null>(null)
  const [, bumpViewportTick] = useState(0)
  const [dragging, setDragging] = useState(false)

  const replaceRegionTile = useCallback((next: RegionTileState | null) => {
    setRegionTile((prev) => {
      if (prev?.blobUrl && prev.blobUrl !== next?.blobUrl) {
        URL.revokeObjectURL(prev.blobUrl)
      }
      regionBlobRef.current = next?.blobUrl ?? null
      return next
    })
  }, [])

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
    const nextBurst = st.lastSwitchAt > 0 && delta < 210
    if (nextBurst && !st.isBurst) {
      // Flush any exiting crossfade slide once on burst entry without tearing down <StagePhoto> on every burst step (O-11b)
      st.burstEpoch += 1
    }
    st.isBurst = nextBurst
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
  const rawOriginal: ScopedOriginalState | null =
    loadedOriginal && loadedOriginal.pageKey === pageKey
      ? loadedOriginal
      : cachedHit
        ? { pageKey, src: cachedHit.src, w: cachedHit.w, h: cachedHit.h }
        : null

  // O-06: During entry FLIP handoff, defer swapping to an aspect-mismatched original until
  // SharedElementOverlay finishes fading out so an orthogonal `+` cross overlap is impossible.
  const deferOriginalForEntryFlip = Boolean(
    entryFlipLock &&
      rawOriginal &&
      rawOriginal.w > 1 &&
      rawOriginal.h > 1 &&
      Math.abs(rawOriginal.w / rawOriginal.h / entryFlipLock.aspect - 1) > 0.04
  )
  const activeOriginal: ScopedOriginalState | null = deferOriginalForEntryFlip ? null : rawOriginal

  // Immediate synchronous render-time target URL for `pageKey` (NEVER stale from previous photo!)
  const desiredSrc = activeOriginal?.src || displayThumbSrc || displayPreviewSrc || targetUrl

  // Compute stage geometry matched strictly to the currently displayed image's aspect ratio (O-06):
  // NEVER size `[data-viewer-camera]` to detail/original aspect while still painting a differently-proportioned thumbnail!
  const metaW = displayWidth || item.width
  const metaH = displayHeight || item.height
  let desiredW = metaW
  let desiredH = metaH

  const knownThumbDims = !regionMode && !hasMotionPlayback
    ? lookupThumbDims(item.key, displayThumbSrc)
    : null

  if (entryFlipLock && (!activeOriginal || deferOriginalForEntryFlip)) {
    desiredW = entryFlipLock.itemW
    desiredH = entryFlipLock.itemH
  } else if (!regionMode && activeOriginal && activeOriginal.w > 1 && activeOriginal.h > 1) {
    if (metaW <= 1 || metaH <= 1 || activeOriginal.w >= metaW * 0.85) {
      desiredW = activeOriginal.w
      desiredH = activeOriginal.h
    } else {
      // Preserve metadata scale while adopting exact decoded aspect ratio
      desiredW = metaW
      desiredH = Math.max(1, Math.round(metaW * (activeOriginal.h / activeOriginal.w)))
    }
  } else if (!regionMode && !hasMotionPlayback) {
    if (knownThumbDims) {
      const thumbAspect = knownThumbDims.w / knownThumbDims.h
      const metaAspect = Math.max(1, metaW) / Math.max(1, metaH)
      if (Math.abs(thumbAspect / metaAspect - 1) > 0.04) {
        const area = Math.max(1, metaW * metaH)
        const scale = Math.max(1, Math.sqrt(area / Math.max(1, knownThumbDims.w * knownThumbDims.h)))
        desiredW = Math.max(1, Math.round(knownThumbDims.w * scale))
        desiredH = Math.max(1, Math.round(knownThumbDims.h * scale))
      }
    } else if (isFirstPage && item.width > 1 && item.height > 1) {
      const feedAspect = item.width / item.height
      const metaAspect = Math.max(1, metaW) / Math.max(1, metaH)
      if (Math.abs(feedAspect / metaAspect - 1) > 0.04) {
        desiredW = item.width
        desiredH = item.height
      }
    }
  }

  const stageItemW = desiredW
  const stageItemH = desiredH

  const handlePrimaryImageDecoded = useCallback(
    (decodedSrc: string, w: number, h: number, stageW: number, stageH: number) => {
      if (!decodedSrc || w <= 0 || h <= 0) return
      if (!decodedSrc.startsWith('blob:')) {
        markUrlDecoded(decodedSrc)
        lastPaintedHttpRef.current = {
          src: decodedSrc,
          stageW: stageW > 1 ? stageW : w,
          stageH: stageH > 1 ? stageH : h,
        }
      }
      if (decodedSrc === displayThumbSrc) {
        const prev = thumbDimsCache.get(decodedSrc)
        recordThumbDims(decodedSrc, w, h)
        if (!prev || prev.w !== w || prev.h !== h) {
          const metaAspect = Math.max(1, displayWidth || item.width) / Math.max(1, displayHeight || item.height)
          if (Math.abs(w / h / metaAspect - 1) > 0.04) {
            bumpViewportTick((n) => n + 1)
          }
        }
      }
    },
    [displayThumbSrc, displayWidth, displayHeight, item.width, item.height]
  )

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
      // R12-2: Animate pan clamp smoothly when Inspector/Filmstrip layout shifts
      const smooth = layoutTrackRef.current.animUntil > (typeof performance !== 'undefined' ? performance.now() : Date.now())
      onZoomChange(zoomScale, clamped, smooth)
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
      if (regionBlobRef.current) {
        URL.revokeObjectURL(regionBlobRef.current)
        regionBlobRef.current = null
      }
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

  // Progressive full-res loader: deferred past entry FLIP (L-18-1) & pending Commit-1 FLIP (NEW-R2-01)
  // so mid-flight frames stay 4.2ms and originalUrl is fetched strictly ONCE per opened photo.
  const isEntryFlying = Boolean(entryFlying || entryFlipLock)

  useEffect(() => {
    setErrorState(null)
    replaceRegionTile(null)
    setLoadingPage('')

    const cached = targetUrl ? cacheRef.current.get(targetUrl) : undefined
    if (cached) {
      setLoadedOriginal({
        pageKey,
        src: cached.src,
        w: cached.w,
        h: cached.h,
      })
      if (!cached.large && cached.w > 1 && cached.h > 1) {
        onMediaDimensionsRef.current?.(pageKey, { w: cached.w, h: cached.h })
      }
      return
    }

    if (isEntryFlying || !targetUrl || targetUrl === displayThumbSrc || hasMotionPlayback) {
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
          img: probe,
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
        if (!large && realW > 1 && realH > 1) {
          onMediaDimensionsRef.current?.(pageKey, { w: realW, h: realH })
        }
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
    isEntryFlying,
    largePhoto,
    displayWidth,
    displayHeight,
    displayThumbSrc,
    hasMotionPlayback,
    retry,
    storeCache,
    replaceRegionTile,
  ])

  // Fast neighbor preload: deferred well past entry FLIP & aura (L-18-1) and sequenced 1-by-1!
  useEffect(() => {
    if (largePhoto || isEntryFlying) return
    const ac = new AbortController()
    const timer = window.setTimeout(() => {
      void (async () => {
        const seen = new Set([targetUrl])
        for (const n of neighborUrls) {
          if (ac.signal.aborted) return
          if (n.large || !n.url || seen.has(n.url) || cacheRef.current.has(n.url)) continue
          seen.add(n.url)
          let url = ''
          try {
            const res = await fetch(n.url, { signal: ac.signal })
            if (!res.ok) continue
            const blob = await res.blob()
            if (ac.signal.aborted) return
            url = URL.createObjectURL(blob)
            const probe = await decodeImage(url)
            if (ac.signal.aborted || cacheRef.current.has(n.url)) continue
            storeCache(n.url, {
              src: url,
              blobUrl: url,
              img: probe,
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
          // Yield a frame between neighbor decodes so UI animations stay at 4ms
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        }
      })()
    }, 340)
    return () => {
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [item.key, pageKey, largePhoto, isEntryFlying, neighborUrls, targetUrl, storeCache])

  const regionCameraKey = `${pageKey}|${zoomScale.toFixed(4)}|${pan.x.toFixed(1)}|${pan.y.toFixed(1)}|${liveVw}x${liveVh}|${inspectorOpen ? 1 : 0}|${filmstripOpen ? 1 : 0}`

  // Full-resolution JPEG viewport region refinement when zoomed in on giant JPEGs (L-01)
  useEffect(() => {
    // Immediately clear any stale region tile whenever camera moves, zooms, drags, resizes, or switches
    replaceRegionTile(null)
    if (!usesRegionTiles(item) || zoomScale <= 1.25 || dragging || chromeLayoutAnim || !contentVisible) {
      return
    }
    const ac = new AbortController()
    const delayMs = smoothZoom ? 225 : 165
    const timer = window.setTimeout(() => {
      void (async () => {
        if (ac.signal.aborted) return
        const f = frameRef.current
        const activeSlideCam = stageRef.current?.querySelector<HTMLElement>(
          `[data-viewer-slide="${CSS.escape(pageKey)}"] [data-viewer-camera]`
        )
        const camRect = activeSlideCam?.getBoundingClientRect()
        const dispW = camRect && camRect.width > 1 ? camRect.width : f.width * zoomScale
        const dispH = camRect && camRect.height > 1 ? camRect.height : f.height * zoomScale
        const imgLeft =
          camRect && camRect.width > 1
            ? camRect.left
            : f.left + f.width / 2 + pan.x - dispW / 2
        const imgTop =
          camRect && camRect.height > 1
            ? camRect.top
            : f.top + f.height / 2 + pan.y - dispH / 2

        const visLeft = Math.max(0, imgLeft)
        const visTop = Math.max(0, imgTop)
        const visRight = Math.min(liveVw, imgLeft + dispW)
        const visBottom = Math.min(liveVh, imgTop + dispH)
        if (visRight <= visLeft + 1 || visBottom <= visTop + 1) return

        const natW = Math.max(1, f.natW)
        const natH = Math.max(1, f.natH)
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
        const density = (dispW / natW) * dpr
        const divisors: Array<1 | 2 | 4 | 8> =
          density <= 0.125
            ? [8]
            : density <= 0.25
              ? [4, 8]
              : density <= 0.5
                ? [2, 4, 8]
                : [1, 2, 4, 8]

        let chosen: {
          d: 1 | 2 | 4 | 8
          x: number
          y: number
          w: number
          h: number
          sw: number
          sh: number
        } | null = null

        for (const d of divisors) {
          const sw = Math.ceil(natW / d)
          const sh = Math.ceil(natH / d)
          const x0 = clamp(Math.floor(((visLeft - imgLeft) / dispW) * sw), 0, Math.max(0, sw - 1))
          const y0 = clamp(Math.floor(((visTop - imgTop) / dispH) * sh), 0, Math.max(0, sh - 1))
          const x1 = clamp(Math.ceil(((visRight - imgLeft) / dispW) * sw), x0 + 1, sw)
          const y1 = clamp(Math.ceil(((visBottom - imgTop) / dispH) * sh), y0 + 1, sh)
          const w = x1 - x0
          const h = y1 - y0
          if (w * h <= MAX_REGION_PIXELS_SAFE || d === 8) {
            chosen = { d, x: x0, y: y0, w, h, sw, sh }
            break
          }
        }
        if (!chosen) return

        const url = regionUrl(item.id, item.localPhoto?.thumbnailVersion, {
          x: chosen.x,
          y: chosen.y,
          w: chosen.w,
          h: chosen.h,
          d: chosen.d,
        })

        let blobUrl: string | null = null
        try {
          const res = await fetch(url, { signal: ac.signal })
          if (!res.ok || ac.signal.aborted) return
          const blob = await res.blob()
          if (ac.signal.aborted) return
          blobUrl = URL.createObjectURL(blob)
          const probe = await decodeImage(blobUrl)
          if (ac.signal.aborted || !probe.naturalWidth || !probe.naturalHeight) {
            URL.revokeObjectURL(blobUrl)
            return
          }
          // Align tile pixel-for-pixel over `[data-viewer-camera]`'s visible intersection
          const tileLeft = imgLeft + (chosen.x / chosen.sw) * dispW
          const tileTop = imgTop + (chosen.y / chosen.sh) * dispH
          const tileWidth = (chosen.w / chosen.sw) * dispW
          const tileHeight = (chosen.h / chosen.sh) * dispH
          replaceRegionTile({
            cameraKey: regionCameraKey,
            requestUrl: url,
            blobUrl,
            left: tileLeft,
            top: tileTop,
            width: tileWidth,
            height: tileHeight,
          })
          blobUrl = null
        } catch {
          if (blobUrl) URL.revokeObjectURL(blobUrl)
        }
      })()
    }, delayMs)

    return () => {
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [
    item,
    pageKey,
    zoomScale,
    pan.x,
    pan.y,
    liveVw,
    liveVh,
    inspectorOpen,
    filmstripOpen,
    dragging,
    chromeLayoutAnim,
    smoothZoom,
    contentVisible,
    regionCameraKey,
    replaceRegionTile,
  ])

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
      layoutTrackRef.current.animUntil = 0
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
      layoutTrackRef.current.animUntil = 0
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
  const handleMotionDimensions = useCallback(
    (dims: { w: number; h: number }) => {
      if (dims.w > 1 && dims.h > 1) {
        setLoadedOriginal((prev) =>
          prev && prev.pageKey === pageKey && prev.w === dims.w && prev.h === dims.h
            ? prev
            : { pageKey, src: desiredSrc, w: dims.w, h: dims.h }
        )
        onMediaDimensionsRef.current?.(pageKey, { w: dims.w, h: dims.h })
      }
    },
    [pageKey, desiredSrc]
  )

  const instantMode = reduced || st.isBurst
  const stageCenterX = Math.round(frame.stageLeft + frame.stageWidth / 2)
  const activeRegionTile =
    regionTile &&
    regionTile.cameraKey === regionCameraKey &&
    !dragging &&
    !chromeLayoutAnim &&
    zoomScale > 1.25 &&
    contentVisible
      ? regionTile
      : null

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
        fadeClosing && 'transition-opacity duration-190 ease-out',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}
      style={{ opacity: contentVisible && !fadeClosing ? 1 : 0 }}
    >
      {/* Pure CSS 100vw/100vh Stage Host:
          - Never remount <AnimatePresence> on reduced-motion switches (NEW-L-R1-01).
          - Persistent double-buffered StageSlide for both reduced-motion & rapid-burst switches guarantees 0 blank / VIEWER_NO_IMG frames. */}
      <div
        data-viewer-anchor="true"
        data-anchor-left={frame.left}
        data-anchor-top={frame.top}
        data-anchor-width={frame.width}
        data-anchor-height={frame.height}
        className="relative size-full"
      >
        <AnimatePresence key={st.burstEpoch} initial={false} custom={slideDirection}>
          <StageSlide
            key={instantMode ? 'instant-slide' : pageKey}
            item={item}
            pageKey={pageKey}
            desiredSrc={desiredSrc}
            desiredW={desiredW}
            desiredH={desiredH}
            thumbSrc={displayThumbSrc}
            thumbDims={knownThumbDims}
            fallbackHttpSlot={instantMode ? lastPaintedHttpRef.current : null}
            cachedImg={cachedHit?.img ?? null}
            slideDirection={slideDirection}
            skipSlideAnim={skipSlideAnim}
            reduced={reduced}
            chromeLayoutAnim={chromeLayoutAnim}
            dragging={dragging}
            smoothZoom={smoothZoom}
            showRoundedCorners={showRoundedCorners}
            sLeft={sLeft}
            sRight={sRight}
            sTop={sTop}
            sBottom={sBottom}
            hPad={hPad}
            vPad={vPad}
            pan={pan}
            zoomScale={zoomScale}
            hasMotionPlayback={hasMotionPlayback}
            contentVisible={contentVisible}
            onImageDecoded={handlePrimaryImageDecoded}
            onMotionDimensions={handleMotionDimensions}
          />
        </AnimatePresence>
      </div>

      {/* Giant JPEG High-Res Viewport Region Overlay (L-01: offscreen-decoded, pixel-aligned to camera box, zero ghost) */}
      {activeRegionTile && (
        <img
          data-viewer-region-tile="true"
          data-region-url={activeRegionTile.requestUrl}
          src={activeRegionTile.blobUrl}
          alt=""
          draggable={false}
          onError={() => replaceRegionTile(null)}
          className="pointer-events-none absolute top-0 left-0 z-[22] max-h-none max-w-none object-fill"
          style={{
            width: activeRegionTile.width,
            height: activeRegionTile.height,
            transform: `translate3d(${activeRegionTile.left}px, ${activeRegionTile.top}px, 0)`,
          }}
        />
      )}

      {/* Delayed Subtle Loading Indicator (O-12b: stage-centered, accounts for open Inspector width) */}
      {loadingPage === pageKey && !activeOriginal && (
        <div
          style={{ left: stageCenterX }}
          className="glass-viewer pointer-events-none fixed top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-xl px-3 py-1 text-[11px] text-white/85 transition-[left] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]"
        >
          <Loader2 className="size-3 animate-spin" />
          <span>加载原图…</span>
        </div>
      )}

      {activeErrorMsg && (
        <div
          style={{ left: stageCenterX, bottom: filmstripOpen ? 96 : 80 }}
          className="glass-viewer pointer-events-none fixed z-30 -translate-x-1/2 rounded-xl px-4 py-2 text-xs text-rose-200 transition-[left,bottom] duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]"
        >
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
