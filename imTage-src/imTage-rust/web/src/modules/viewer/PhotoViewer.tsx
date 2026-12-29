import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { TooltipGlassToneProvider } from '@/components/glass'
import { fetchLocalArtworkPages, originalUrl, previewUrl, thumbUrl } from '@/lib/api/local'
import {
  getCachedOnlineDetail,
  getWorkMotionHandle,
  getWorkPageUrls,
  mergeOnlineWorkDetail,
  rememberWorkPage,
  resolveOnlineWorkDetail,
} from '@/lib/api/online'
import type {
  LocalPhoto,
  OnlineRelatedTarget,
  OnlineSite,
  OnlineWork,
  TagChip,
  ViewerItem,
} from '@/lib/api/types'
import { deriveViewerPalette } from '@/lib/color'
import { useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { clamp, cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SharedElementOverlay } from './SharedElementOverlay'
import {
  computeExitStageFlipGeometry,
  computeViewerStageFrame,
  findViewerTrigger,
  readCardFlipGeometry,
  type FlipSourceDrawable,
  type StageFrameResult,
  type ViewerFlipTransition,
} from './viewer-motion'
import type { CameraUiSnapshot } from './viewer-camera'
import { ViewerFilmstrip } from './ViewerFilmstrip'
import type { OnlineTagActions } from '@/modules/search/useOnlineTags'
import { ViewerInspector, type WorkPageEntry } from './ViewerInspector'
import { ViewerSpine, type ZoomPreset } from './ViewerSpine'
import { ViewerStage, type EntryFlipLock, type ViewerStageHandle } from './ViewerStage'
import { scheduleViewerWarmup } from './webgl-stage'

export interface PhotoViewerProps {
  onlineTags: OnlineTagActions
  onToggleFavorite: (item: ViewerItem) => Promise<void>
  onTrashOrRestore: (item: ViewerItem) => Promise<void>
  onDownloadOnline: (item: ViewerItem, pages?: number[]) => Promise<void>
  onJumpFilterTag: (tag: TagChip, mode: 'local' | 'online') => void
  onToggleFilterTag: (tag: TagChip, mode: 'local' | 'online', currentlyFiltered: boolean) => void
  onOpenActiveFilteredWall: (mode: 'local' | 'online') => void
  onOpenArtist: (
    artistId: number,
    artistName: string,
    opts?: { artistTag?: string; site?: OnlineSite }
  ) => void
  onOpenRelated: (target: OnlineRelatedTarget) => void
  onLocalPhotoUpdated: (photo: LocalPhoto) => void
  onScrollWallToKey: (key: string, opts?: { onlyIfOffscreen?: boolean }) => boolean
}

function buildOnlinePages(work: OnlineWork | null | undefined): WorkPageEntry[] {
  if (!work || !Array.isArray(work.pages) || work.pages.length === 0) return []
  return work.pages.map((pg, idx) => {
    const u = getWorkPageUrls(work, idx)
    return {
      key: `${work.site}-${work.remote}-p${idx}`,
      pageIndex: idx,
      displayPage: idx + 1,
      thumbSrc: u.thumb,
      previewSrc: u.preview,
      originalSrc: u.original,
      width: pg.width > 0 ? pg.width : work.width,
      height: pg.height > 0 ? pg.height : work.height,
    }
  })
}

function resolveInitialSeed(item: ViewerItem | null, initialPage?: number): {
  seedWork: OnlineWork | null
  seedPages: WorkPageEntry[]
  startPage: number
} {
  if (!item) return { seedWork: null, seedPages: [], startPage: 0 }
  if (item.mode === 'online' && item.site && item.remote) {
    const cached = getCachedOnlineDetail(item.site, item.remote)
    const seedWork = cached
      ? mergeOnlineWorkDetail(item.onlineWork, cached)
      : item.onlineWork || null
    const seedPages = buildOnlinePages(seedWork)
    const req = typeof initialPage === 'number' && initialPage > 0 ? initialPage : 0
    const startPage = seedPages.length > 1 ? clamp(req, 0, seedPages.length - 1) : 0
    return { seedWork, seedPages, startPage }
  }
  return { seedWork: null, seedPages: [], startPage: 0 }
}

const softAuraCache = new Map<string, string>()

// A small software raster scales to the same farthest-corner ellipse as the
// viewport gradient, without compiling a full-window gradient on first entry.
function paintVignette(canvas: HTMLCanvasElement | null) {
  const ctx = canvas?.getContext('2d', { willReadFrequently: true })
  if (!ctx || !canvas) return
  const r = canvas.width / 2
  const shade = ctx.createRadialGradient(r, r, 0, r, r, r * Math.SQRT2)
  shade.addColorStop(0, 'rgba(24,26,34,0.14)')
  shade.addColorStop(1, 'rgba(18,20,26,0.48)')
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = shade
  ctx.fillRect(0, 0, canvas.width, canvas.height)
}

function softenAuraDataUrl(auraDataUrl: string): Promise<string> {
  if (!auraDataUrl) return Promise.resolve('')
  const hit = softAuraCache.get(auraDataUrl)
  if (hit) return Promise.resolve(hit)
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const c = document.createElement('canvas')
        c.width = 6
        c.height = 6
        const ctx = c.getContext('2d', { willReadFrequently: true })
        if (!ctx) {
          resolve(auraDataUrl)
          return
        }
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, 6, 6)
        const soft = c.toDataURL('image/png')
        if (softAuraCache.size >= 48) {
          const oldest = softAuraCache.keys().next().value
          if (oldest) softAuraCache.delete(oldest)
        }
        softAuraCache.set(auraDataUrl, soft)
        resolve(soft)
      } catch {
        resolve(auraDataUrl)
      }
    }
    img.onerror = () => resolve(auraDataUrl)
    img.src = auraDataUrl
  })
}

export function PhotoViewer(props: PhotoViewerProps) {
  const session = useAppStore((s) => s.viewer)
  useEffect(scheduleViewerWarmup, [])
  const sessionEpochRef = useRef(0)
  const prevOpenRef = useRef(false)
  const isOpen = Boolean(session)
  if (isOpen && !prevOpenRef.current) {
    sessionEpochRef.current += 1
  }
  prevOpenRef.current = isOpen

  if (!session) return null
  return <PhotoViewerActive key={sessionEpochRef.current} {...props} />
}

function PhotoViewerActive({
  onlineTags,
  onToggleFavorite,
  onTrashOrRestore,
  onDownloadOnline,
  onJumpFilterTag,
  onToggleFilterTag,
  onOpenActiveFilteredWall,
  onOpenArtist,
  onOpenRelated,
  onLocalPhotoUpdated,
  onScrollWallToKey,
}: PhotoViewerProps) {
  const session = useAppStore((s) => s.viewer)
  const storeViewerClosing = useAppStore((s) => s.viewerClosing)
  const setViewerIndex = useAppStore((s) => s.setViewerIndex)
  const setViewerClosing = useAppStore((s) => s.setViewerClosing)
  const fadeCloseViewer = useAppStore((s) => s.fadeCloseViewer)
  const closeViewerStore = useAppStore((s) => s.closeViewer)
  const inspectorOpen = useAppStore((s) => s.viewerInspectorOpen)
  const setInspectorOpen = useAppStore((s) => s.setViewerInspectorOpen)
  const prefs = useAppStore((s) => s.prefs)
  const updatePref = useAppStore((s) => s.updatePref)
  const showToast = useAppStore((s) => s.showToast)
  const recordOnlineHistory = useAppStore((s) => s.recordOnlineHistory)

  const dragHandlers = useWindowDragHandlers()

  const currentItem = session ? session.items[session.index] : null

  const [closing, setClosing] = useState(false)
  const [flipTransition, setFlipTransition] = useState<ViewerFlipTransition | null>(null)
  const [entryFlipLock, setEntryFlipLock] = useState<EntryFlipLock | null>(null)
  const [contentVisible, setContentVisible] = useState(false)
  const [slideDir, setSlideDir] = useState(0)
  const [chromeVisible, setChromeVisible] = useState(true)
  const [filmstripOpen, setFilmstripOpen] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playPaused, setPlayPaused] = useState(false)
  const [playProgress, setPlayProgress] = useState(0)
  const [zoomScale, setZoomScale] = useState(1)
  const [zoomPct, setZoomPct] = useState(100)
  const [zoomPreset, setZoomPreset] = useState<ZoomPreset | 'custom'>('fit')
  const [liveMediaDims, setLiveMediaDims] = useState<{ pageKey: string; w: number; h: number } | null>(null)
  const [palette, setPalette] = useState<{ accent: string; auraDataUrl: string }>({
    accent: '#b4b8c5',
    auraDataUrl: '',
  })

  // Unified single-source-of-truth multi-page & online detail hydration (seeded synchronously!)
  const [resolvedOnlineDetail, setResolvedOnlineDetail] = useState<OnlineWork | null>(
    () => resolveInitialSeed(currentItem, session?.initialPage).seedWork
  )
  const [workPages, setWorkPages] = useState<WorkPageEntry[]>(
    () => resolveInitialSeed(currentItem, session?.initialPage).seedPages
  )
  const [activePage, setActivePage] = useState<number>(
    () => resolveInitialSeed(currentItem, session?.initialPage).startPage
  )
  const [savingOnline, setSavingOnline] = useState(false)

  const stageRef = useRef<ViewerStageHandle>(null)
  const frameMetricsRef = useRef<StageFrameResult | null>(null)
  const idleTimerRef = useRef<number>(0)
  const hiddenTriggerRef = useRef<HTMLElement | null>(null)
  const pendingTriggerRef = useRef<HTMLElement | null>(null)
  const enterFromRightRef = useRef(false)
  const pendingInitialPageRef = useRef<number | null>(null)
  const closePendingRef = useRef(false)

  const restoreHiddenTrigger = useCallback(() => {
    pendingTriggerRef.current = null
    if (hiddenTriggerRef.current) {
      hiddenTriggerRef.current.style.removeProperty('visibility')
      hiddenTriggerRef.current = null
    }
  }, [])

  const hidePendingTriggerNow = useCallback(() => {
    const el = pendingTriggerRef.current
    if (!el) return
    pendingTriggerRef.current = null
    if (hiddenTriggerRef.current && hiddenTriggerRef.current !== el) {
      hiddenTriggerRef.current.style.removeProperty('visibility')
    }
    hiddenTriggerRef.current = el
    el.style.visibility = 'hidden'
  }, [])

  const resetZoomPan = useCallback(() => {
    setZoomScale(1)
    setZoomPreset('fit')
    stageRef.current?.resetZoomPan(true)
  }, [])

  // Start entry FLIP transition when a new viewer session opens
  useLayoutEffect(() => {
    if (!session || !currentItem) {
      setFlipTransition(null)
      setEntryFlipLock(null)
      setContentVisible(false)
      setClosing(false)
      closePendingRef.current = false
      enterFromRightRef.current = false
      restoreHiddenTrigger()
      return
    }
    setClosing(false)
    closePendingRef.current = false
    setSlideDir(0)
    enterFromRightRef.current = false

    // Synchronously seed initial multi-page state BEFORE first paint so Frame 0 already renders the exact page!
    const { seedWork, seedPages, startPage } = resolveInitialSeed(currentItem, session.initialPage)
    setResolvedOnlineDetail(seedWork)
    setWorkPages(seedPages)
    setActivePage(startPage)
    pendingInitialPageRef.current =
      typeof session.initialPage === 'number' && session.initialPage > 0
        ? session.initialPage
        : null

    resetZoomPan()
    setPlaying(Boolean(session.autoplay))
    setPlayPaused(false)
    setFilmstripOpen(false)
    setChromeVisible(true)

    if (prefs.reduceMotion) {
      setContentVisible(true)
      setFlipTransition(null)
      setEntryFlipLock(null)
      return
    }

    const triggerEl = findViewerTrigger(currentItem.key, session.triggerElement)
    let flipSrc = currentItem.thumbSrc || currentItem.previewSrc
    let flipW = currentItem.width
    let flipH = currentItem.height

    if (seedPages[startPage]) {
      const pg = seedPages[startPage]
      if (pg.thumbSrc) flipSrc = pg.thumbSrc
      if (pg.width > 1 && pg.height > 1) {
        flipW = pg.width
        flipH = pg.height
      }
    }

    const cardGeom = triggerEl ? readCardFlipGeometry(triggerEl, flipW, flipH, true) : null
    if (!triggerEl || !cardGeom) {
      setContentVisible(true)
      setFlipTransition(null)
      setEntryFlipLock(null)
      return
    }

    // O-06: Ensure entry FLIP target aspect strictly matches the actual card thumbnail pixels
    // (tight 0.8% tolerance prevents even brief subtle online entry stretching).
    const cardImg = cardGeom.imgEl
    if (cardImg && cardImg.complete && cardImg.naturalWidth > 1 && cardImg.naturalHeight > 1) {
      const imgAspect = cardImg.naturalWidth / cardImg.naturalHeight
      const metaAspect = Math.max(1, flipW) / Math.max(1, flipH)
      if (flipW <= 1 || flipH <= 1 || Math.abs(imgAspect / metaAspect - 1) > 0.008) {
        const area = Math.max(cardImg.naturalWidth * cardImg.naturalHeight, flipW * flipH, 1)
        const scale = Math.max(1, Math.sqrt(area / Math.max(1, cardImg.naturalWidth * cardImg.naturalHeight)))
        flipW = Math.max(1, Math.round(cardImg.naturalWidth * scale))
        flipH = Math.max(1, Math.round(cardImg.naturalHeight * scale))
      }
    }

    restoreHiddenTrigger()
    // Defer hiding triggerEl until SharedElementOverlay blits pixels onto <canvas> (same synchronous layout turn when decoded!)
    pendingTriggerRef.current = triggerEl

    const toRect = computeViewerStageFrame({
      itemWidth: flipW,
      itemHeight: flipH,
      viewportWidth: window.innerWidth || 1160,
      viewportHeight: window.innerHeight || 811,
      inspectorOpen: !session.autoplay && inspectorOpen,
      filmstripOpen: false,
    })

    setContentVisible(false)
    setEntryFlipLock({
      itemW: flipW,
      itemH: flipH,
      aspect: Math.max(1, flipW) / Math.max(1, flipH),
    })
    setFlipTransition({
      variant: 'entry',
      itemKey: currentItem.key,
      imageSrc: flipSrc,
      sourceImage: cardGeom.imgEl,
      targetElement: triggerEl,
      from: cardGeom.outer,
      fromInner: cardGeom.inner,
      to: {
        left: toRect.left,
        top: toRect.top,
        width: toRect.width,
        height: toRect.height,
        borderRadius: 8,
      },
      toInner: {
        x: 0,
        y: 0,
        width: toRect.width,
        height: toRect.height,
      },
    })
    // Run only when viewer session opens/closes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.triggerElement, Boolean(session)])

  useEffect(() => () => restoreHiddenTrigger(), [restoreHiddenTrigger])

  // Reset the page and zoom together before rendering a new work. Otherwise the
  // first slide for B can receive the last page, dimensions and zoom of A.
  const entryInspector = useRef(inspectorOpen)
  const [pageOwner, setPageOwner] = useState(currentItem?.key)
  if (currentItem?.key !== pageOwner) {
    const seed = resolveInitialSeed(currentItem)
    setPageOwner(currentItem?.key)
    setResolvedOnlineDetail(seed.seedWork)
    setWorkPages(seed.seedPages)
    setActivePage(enterFromRightRef.current ? Math.max(0, seed.seedPages.length - 1) : 0)
    resetZoomPan()
  }

  // An interrupted entry must not keep the original tile over a different slide.
  useLayoutEffect(() => {
    if (flipTransition?.variant !== 'entry' || closing) return
    const moved = flipTransition.itemKey !== currentItem?.key ||
      activePage !== (session?.initialPage ?? 0)
    const changedLayout = playing !== Boolean(session?.autoplay) ||
      inspectorOpen !== entryInspector.current || filmstripOpen || zoomScale !== 1
    if (moved || changedLayout) {
      restoreHiddenTrigger()
      setContentVisible(true)
      setEntryFlipLock(null)
      setFlipTransition(null)
    }
  }, [flipTransition, currentItem?.key, activePage, session?.initialPage,
    session?.autoplay, closing, playing, inspectorOpen, filmstripOpen, zoomScale, restoreHiddenTrigger])

  // Resolve detail once for each work. The initial page is seeded before paint.
  useEffect(() => {
    if (!currentItem) {
      setResolvedOnlineDetail(null)
      setWorkPages([])
      setActivePage(0)
      return
    }

    const ac = new AbortController()
    const landAtLast = enterFromRightRef.current
    const requestedInitial = pendingInitialPageRef.current
    enterFromRightRef.current = false
    pendingInitialPageRef.current = null

    if (currentItem.mode === 'online' && currentItem.site && currentItem.remote) {
      const cached = getCachedOnlineDetail(currentItem.site, currentItem.remote)
      const seed = cached
        ? mergeOnlineWorkDetail(currentItem.onlineWork, cached)
        : currentItem.onlineWork || null

      setResolvedOnlineDetail(seed)
      const seedPages = buildOnlinePages(seed)
      setWorkPages(seedPages)
      if (requestedInitial !== null && seedPages.length > 1) {
        const targetPg = clamp(requestedInitial, 0, seedPages.length - 1)
        setActivePage((prev) => (prev === targetPg ? prev : targetPg))
      } else {
        const targetPg = landAtLast && seedPages.length > 1 ? seedPages.length - 1 : 0
        setActivePage((prev) => (prev === targetPg ? prev : targetPg))
      }

      if (seed) {
        resolveOnlineWorkDetail(seed, ac.signal)
          .then((merged) => {
            if (ac.signal.aborted) return
            setResolvedOnlineDetail(merged)
            const pages = buildOnlinePages(merged)
            setWorkPages(pages)
            if (requestedInitial !== null && pages.length > 1) {
              const targetPg = clamp(requestedInitial, 0, pages.length - 1)
              if (seedPages.length <= 1) setActivePage(targetPg)
            } else if (landAtLast && seedPages.length <= 1 && pages.length > 1) {
              setActivePage(pages.length - 1)
            }
          })
          .catch(() => {})
      }
    } else if (currentItem.mode === 'local') {
      setResolvedOnlineDetail(null)
      const wid = currentItem.localPhoto?.workId
      if (wid) {
        setWorkPages([])
        setActivePage(0)
        fetchLocalArtworkPages(wid)
          .then((res) => {
            if (ac.signal.aborted || !Array.isArray(res.pages)) return
            const visible = res.pages.filter(
              (p) => !p.missing && Boolean(currentItem.trashed) === p.recycled > 0
            )
            const mapped: WorkPageEntry[] = visible.map((p, idx) => ({
              key: `local-${p.id}`,
              pageIndex: idx,
              displayPage: idx + 1,
              thumbSrc: thumbUrl(p.id, p.thumbnailVersion),
              previewSrc: previewUrl(p.id, p.thumbnailVersion),
              originalSrc: originalUrl(p.id, p.thumbnailVersion),
              width: p.width || currentItem.width,
              height: p.height || currentItem.height,
            }))
            setWorkPages(mapped)
            if (landAtLast && mapped.length > 1) {
              setActivePage(mapped.length - 1)
            } else {
              const matchIdx = visible.findIndex((p) => p.id === currentItem.id)
              setActivePage(matchIdx >= 0 ? matchIdx : 0)
            }
          })
          .catch(() => { if (!ac.signal.aborted) setWorkPages([]) })
      } else {
        setWorkPages([])
        setActivePage(0)
      }
    }

    return () => ac.abort()
  }, [currentItem?.key, currentItem?.id, currentItem?.mode, currentItem?.site, currentItem?.remote, currentItem?.trashed, resetZoomPan])

  // Sync active page back to shared remembered-page map (live-notifies OnlineWorkCard underneath!)
  useEffect(() => {
    if (currentItem?.mode === 'online' && workPages.length > 1) {
      rememberWorkPage(currentItem.key, activePage)
    }
  }, [currentItem?.mode, currentItem?.key, workPages.length, activePage])

  const activePageEntry = workPages[activePage] || null
  const dispThumb = activePageEntry?.thumbSrc || currentItem?.thumbSrc || ''
  const dispPreview = activePageEntry?.previewSrc || currentItem?.previewSrc || ''
  const dispOriginal = activePageEntry?.originalSrc || currentItem?.originalSrc || ''
  const dispWidth = activePageEntry?.width || currentItem?.width || 1
  const dispHeight = activePageEntry?.height || currentItem?.height || 1

  // Publish stage-center & filmstrip CSS vars for ToastBanner alignment (L-10 / O-12b)
  const effectiveInspectorForVars = inspectorOpen && !playing
  const effectiveFilmstripForVars = filmstripOpen && !playing
  useLayoutEffect(() => {
    const root = document.documentElement
    const updateVars = () => {
      const vw = window.innerWidth || 1160
      // Desktop stage spans [74 .. vw - 346] when inspector open -> center shifts by -(346 - 74)/2 = -272px/2
      const inspectorShift = effectiveInspectorForVars && vw > 520 ? 272 : 0
      root.style.setProperty('--im-viewer-inspector-w', `${inspectorShift}px`)
      root.style.setProperty('--im-viewer-filmstrip-open', effectiveFilmstripForVars ? '1' : '0')
    }
    updateVars()
    window.addEventListener('resize', updateVars)
    return () => window.removeEventListener('resize', updateVars)
  }, [effectiveInspectorForVars, effectiveFilmstripForVars])

  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--viewer-accent', palette.accent)
    return () => {
      root.style.removeProperty('--viewer-accent')
    }
  }, [palette.accent])

  useEffect(() => {
    return () => {
      const root = document.documentElement
      root.style.setProperty('--im-viewer-inspector-w', '0px')
      root.style.setProperty('--im-viewer-filmstrip-open', '0')
    }
  }, [])

  // Defer ambient aura extraction past entry FLIP + handoff and pre-soften to 6×6 PNG
  // (eliminating the ~42ms first-time Skia full-viewport CSS blur shader compile in A03, L-18-1).
  // Include synchronous isPendingEntryFlip on Render 1 before useLayoutEffect runs so neither
  // ViewerStage nor ViewerInspector fires a phantom Commit-1 fetch that Commit 2 immediately aborts (NEW-R2-01).
  const isEntryFlying = flipTransition?.variant === 'entry'
  const effectiveClosing = closing || storeViewerClosing
  const isPendingEntryFlip = Boolean(
    session && !prefs.reduceMotion && !contentVisible && !effectiveClosing && !flipTransition
  )
  const entryFlying = isEntryFlying || isPendingEntryFlip
  useEffect(() => {
    if (!currentItem || entryFlying || effectiveClosing) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      deriveViewerPalette(dispThumb || dispPreview).then(async (res) => {
        if (cancelled || !res) return
        const softAura = await softenAuraDataUrl(res.auraDataUrl)
        if (!cancelled) setPalette({ accent: res.accent, auraDataUrl: softAura })
      })
    }, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [currentItem?.key, dispThumb, dispPreview, entryFlying, effectiveClosing])

  const wakePlayChrome = useCallback(() => {
    if (!playing || playPaused) return
    setChromeVisible(true)
    window.clearTimeout(idleTimerRef.current)
    idleTimerRef.current = window.setTimeout(() => {
      setChromeVisible(false)
    }, 2200)
  }, [playing, playPaused])

  useEffect(() => {
    window.clearTimeout(idleTimerRef.current)
    if (playing && !playPaused) {
      wakePlayChrome()
    }
    return () => window.clearTimeout(idleTimerRef.current)
  }, [playing, playPaused, wakePlayChrome])

  const goPrev = useCallback(() => {
    if (!session) return
    if (workPages.length > 1 && activePage > 0) {
      setSlideDir(-1)
      setActivePage((p) => Math.max(0, p - 1))
      resetZoomPan()
      return
    }
    if (session.index <= 0) return
    enterFromRightRef.current = true
    setSlideDir(-1)
    setViewerIndex(session.index - 1)
  }, [session, workPages.length, activePage, setViewerIndex, resetZoomPan])

  const goNext = useCallback(() => {
    if (!session) return
    if (workPages.length > 1 && activePage < workPages.length - 1) {
      setSlideDir(1)
      setActivePage((p) => Math.min(workPages.length - 1, p + 1))
      resetZoomPan()
      return
    }
    if (session.index < session.items.length - 1) {
      enterFromRightRef.current = false
      setSlideDir(1)
      setViewerIndex(session.index + 1)
    } else if (playing && session.items.length > 1) {
      enterFromRightRef.current = false
      setSlideDir(1)
      setViewerIndex(0)
    }
  }, [session, workPages.length, activePage, setViewerIndex, playing, resetZoomPan])

  const goPrevWork = useCallback(() => {
    if (!session || session.index <= 0) return
    enterFromRightRef.current = false
    setSlideDir(-1)
    setViewerIndex(session.index - 1)
  }, [session, setViewerIndex])

  const goNextWork = useCallback(() => {
    if (!session) return
    if (session.index < session.items.length - 1) {
      enterFromRightRef.current = false
      setSlideDir(1)
      setViewerIndex(session.index + 1)
    } else if (playing && session.items.length > 1) {
      enterFromRightRef.current = false
      setSlideDir(1)
      setViewerIndex(0)
    }
  }, [session, setViewerIndex, playing])

  const handleSelectWorkPage = useCallback(
    (pageIdx: number) => {
      if (pageIdx === activePage || pageIdx < 0 || pageIdx >= workPages.length) return
      setSlideDir(pageIdx > activePage ? 1 : -1)
      setActivePage(pageIdx)
      resetZoomPan()
    },
    [activePage, workPages.length, resetZoomPan]
  )

  // Slideshow timer + smooth progress bar
  useEffect(() => {
    if (!session || !playing || playPaused || closing) {
      setPlayProgress(0)
      return
    }
    const ms = prefs.seconds * 1000
    const start = performance.now()
    let raf = 0
    const tick = (now: number) => {
      const pct = clamp((now - start) / ms, 0, 1)
      setPlayProgress(pct)
      if (pct >= 1) {
        goNext()
        return
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [session, playing, playPaused, closing, prefs.seconds, session?.index, activePage, goNext])

  const handleCameraUiChange = useCallback((snap: CameraUiSnapshot) => {
    setZoomScale(snap.zoomScale)
    setZoomPct(snap.zoomPct)
    setZoomPreset(snap.zoomPreset)
  }, [])

  const handleSelectZoomPreset = useCallback((preset: ZoomPreset) => {
    stageRef.current?.selectPreset(preset)
  }, [])

  const handleToggleChrome = useCallback(() => {
    if (inspectorOpen && window.innerWidth <= 780) {
      setInspectorOpen(false)
    } else {
      setChromeVisible((v) => !v)
    }
  }, [inspectorOpen, setInspectorOpen])

  const handleToggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else document.documentElement.requestFullscreen().catch(() => {})
  }, [])

  // Zero-blank-frame Exit FLIP animation back to the current card in the waterfall wall
  const requestClose = useCallback(() => {
    if (!session || !currentItem || closing || storeViewerClosing || closePendingRef.current) return
    setPlaying(false)
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
    }
    if (prefs.reduceMotion) {
      restoreHiddenTrigger()
      closeViewerStore()
      return
    }

    // Snapshot active stage geometry & drawable (supports WebGL2 static/tiled, Motion stage, and in-flight entry FLIP)
    const flight =
      flipTransition?.variant === 'entry'
        ? document.querySelector<HTMLElement>('[data-flip-overlay]')
        : null
    const stageSnap = flight ? null : stageRef.current?.captureExitSnapshot() ?? null
    const exitStageGeom = flight
      ? computeExitStageFlipGeometry(flight, flight.querySelector('canvas, img'))
      : stageSnap
        ? { outer: stageSnap.outer, inner: stageSnap.inner }
        : null
    if (!exitStageGeom) {
      restoreHiddenTrigger()
      fadeCloseViewer()
      return
    }
    const flightDrawable = flight?.querySelector<HTMLCanvasElement | HTMLImageElement>('canvas, img') ?? null
    const stageSource: FlipSourceDrawable | null = flight ? flightDrawable : stageSnap?.source ?? null

    closePendingRef.current = true

    const readDrawableSize = (src: FlipSourceDrawable | null): { w: number; h: number } => {
      if (!src) return { w: 0, h: 0 }
      if (src instanceof HTMLImageElement) {
        return src.complete ? { w: src.naturalWidth, h: src.naturalHeight } : { w: 0, h: 0 }
      }
      if (src instanceof HTMLVideoElement) {
        return src.readyState >= 2 ? { w: src.videoWidth, h: src.videoHeight } : { w: 0, h: 0 }
      }
      return { w: src.width, h: src.height }
    }

    const launchExitFlip = () => {
      closePendingRef.current = false
      if (!useAppStore.getState().viewer) return
      const targetEl = findViewerTrigger(currentItem.key, session.triggerElement)
      const cardGeom = targetEl
        ? readCardFlipGeometry(targetEl, dispWidth, dispHeight, false)
        : null
      if (!targetEl || !cardGeom) {
        restoreHiddenTrigger()
        fadeCloseViewer()
        return
      }

      restoreHiddenTrigger()
      pendingTriggerRef.current = targetEl

      // Avoid rasterizing a huge bitmap for a shrinking flight when
      // this exact page's decoded tile already covers both ends at native DPI.
      const tile = cardGeom.imgEl
      const dpr = window.devicePixelRatio || 1
      const canUseTile =
        !currentItem.animated &&
        tile?.complete &&
        tile.getAttribute('src') === dispThumb &&
        tile.naturalWidth >= Math.max(exitStageGeom.inner.width, cardGeom.inner.width) * dpr &&
        tile.naturalHeight >= Math.max(exitStageGeom.inner.height, cardGeom.inner.height) * dpr
      const stageSize = readDrawableSize(stageSource)
      const readyStage = stageSize.w > 0 && stageSize.h > 0
      const chosenSource: FlipSourceDrawable | null =
        canUseTile || !readyStage ? tile : stageSource

      // Preserve aspect of the chosen exit bitmap when card thumb aspect differs from decoded original (O-06)
      let exitToInner = cardGeom.inner
      const chosenSize = readDrawableSize(chosenSource)
      if (
        chosenSource &&
        chosenSource === stageSource &&
        chosenSize.w > 1 &&
        chosenSize.h > 1
      ) {
        const srcAspect = chosenSize.w / chosenSize.h
        const innerAspect = Math.max(1, cardGeom.inner.width) / Math.max(1, cardGeom.inner.height)
        if (Math.abs(srcAspect / innerAspect - 1) > 0.04) {
          const coverScale = Math.max(
            cardGeom.outer.width / chosenSize.w,
            cardGeom.outer.height / chosenSize.h
          )
          const iw = chosenSize.w * coverScale
          const ih = chosenSize.h * coverScale
          exitToInner = {
            x: (cardGeom.outer.width - iw) / 2,
            y: (cardGeom.outer.height - ih) / 2,
            width: iw,
            height: ih,
          }
        }
      }

      // O-11a: Synchronize closing/viewerClosing + backdrop fade + SharedElementOverlay in the EXACT same frame!
      setClosing(true)
      setViewerClosing(true)
      setContentVisible(false)
      setEntryFlipLock(null)
      setFlipTransition({
        variant: 'exit',
        itemKey: currentItem.key,
        imageSrc: dispThumb || dispPreview,
        sourceImage: chosenSource,
        targetElement: targetEl,
        from: exitStageGeom.outer,
        fromInner: exitStageGeom.inner,
        to: cardGeom.outer,
        toInner: exitToInner,
      })
    }

    const didScroll = onScrollWallToKey(currentItem.key, { onlyIfOffscreen: true })
    if (!didScroll) {
      // Synchronous same-frame handoff: ZERO blank frame between ViewerStage and SharedElementOverlay!
      launchExitFlip()
    } else {
      // O-11a: Keep viewer opaque until VirtualMasonry commits the scrolled-to card so backdrop fade & FLIP launch together!
      requestAnimationFrame(() => {
        if (!useAppStore.getState().viewer) {
          closePendingRef.current = false
          return
        }
        if (findViewerTrigger(currentItem.key, session.triggerElement)) {
          launchExitFlip()
        } else {
          requestAnimationFrame(launchExitFlip)
        }
      })
    }
  }, [
    session,
    currentItem,
    closing,
    storeViewerClosing,
    prefs.reduceMotion,
    activePage,
    flipTransition,
    onScrollWallToKey,
    setViewerClosing,
    fadeCloseViewer,
    dispWidth,
    dispHeight,
    dispThumb,
    dispPreview,
    restoreHiddenTrigger,
    closeViewerStore,
  ])

  // Global keyboard shortcuts inside viewer (including legacy M/N/F5 shortcuts!)
  useEffect(() => {
    if (!session || !currentItem) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (useAppStore.getState().viewerClosing || closePendingRef.current) return
      // Radix tooltips also prevent Escape when a trigger regains focus.
      // Only an actual open popover owns that key.
      if (e.defaultPrevented && e.key !== 'Escape') return
      const openOverlay = document.querySelector(
        '.im-radix-pop[data-state="open"], [role="menu"][data-state="open"]'
      )
      if (openOverlay) return
      const target = e.target instanceof Element ? e.target : null
      const inInput = Boolean(target?.closest('input, textarea, [contenteditable]'))
      if (e.key === 'Escape') {
        e.preventDefault()
        if (inInput && target instanceof HTMLElement) target.blur()
        else if (playing) {
          setPlaying(false)
          setPlayPaused(false)
          setChromeVisible(true)
        } else requestClose()
        return
      }
      if (inInput) return
      // L-11: When slideshow is active, Space always toggles pause/play unless focus is inside
      // a text input or open popover/menu (even if a spine trigger button previously held focus).
      if (e.key === ' ') {
        const inNestedPopup = Boolean(
          target?.closest('[role="dialog"]:not([data-viewer-root]), [role="menu"], [data-radix-popper-content-wrapper]')
        )
        if (inNestedPopup) return
        if (playing) {
          e.preventDefault()
          setPlayPaused((p) => !p)
          return
        }
        if (target?.closest('button')) return
        if (currentItem.mode === 'local' && !currentItem.trashed) {
          e.preventDefault()
          setPlaying(true)
          setPlayPaused(false)
        }
        return
      }
      const cmd = e.ctrlKey || e.metaKey
      const lower = e.key.toLowerCase()

      if (cmd && !e.shiftKey && lower === 'z') {
        const undoFn = useAppStore.getState().toast?.onUndo
        if (undoFn) {
          e.preventDefault()
          useAppStore.getState().dismissToast()
          undoFn()
        }
        return
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (cmd) goPrevWork()
        else goPrev()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (cmd) goNextWork()
        else goNext()
      } else if (e.key === 'PageUp') {
        e.preventDefault()
        goPrevWork()
      } else if (e.key === 'PageDown') {
        e.preventDefault()
        goNextWork()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (!stageRef.current?.panStep(0, 140)) goPrev()
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (!stageRef.current?.panStep(0, -140)) goNext()
      } else if (!cmd && !e.altKey && lower === 'a') {
        e.preventDefault()
        goPrev()
      } else if (!cmd && !e.altKey && lower === 'd') {
        e.preventDefault()
        goNext()
      } else if (e.key === 'F5' && currentItem.mode === 'local' && !currentItem.trashed) {
        e.preventDefault()
        setPlaying(true)
        setPlayPaused(false)
      } else if (!cmd && (lower === 'i' || lower === 'm')) {
        e.preventDefault()
        setInspectorOpen(!inspectorOpen)
      } else if (!cmd && lower === 'h') {
        e.preventDefault()
        handleToggleChrome()
      } else if (!cmd && lower === 'g') {
        e.preventDefault()
        setFilmstripOpen((v) => !v)
      } else if (!cmd && (lower === 'f' || lower === 'n') && !currentItem.trashed) {
        e.preventDefault()
        void onToggleFavorite(currentItem)
      } else if (!cmd && lower === 's' && currentItem.mode === 'online' && !currentItem.animated && !savingOnline) {
        e.preventDefault()
        const targetPages = e.shiftKey && workPages.length > 1 ? [activePage] : undefined
        setSavingOnline(true)
        void onDownloadOnline(currentItem, targetPages).finally(() => setSavingOnline(false))
      } else if (!cmd && lower === 't' && currentItem.mode === 'local' && !currentItem.trashed) {
        e.preventDefault()
        if (!inspectorOpen) setInspectorOpen(true)
        window.setTimeout(() => {
          window.dispatchEvent(new CustomEvent('imtage-viewer-focus-add-tag'))
        }, 40)
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        stageRef.current?.zoomStep(1.25)
      } else if (e.key === '-') {
        e.preventDefault()
        stageRef.current?.zoomStep(1 / 1.25)
      } else if (e.key === '0') {
        e.preventDefault()
        handleSelectZoomPreset('fit')
      } else if (e.key === '1') {
        e.preventDefault()
        handleSelectZoomPreset(zoomPreset === 'raw' ? 'fit' : 'raw')
      } else if (e.key === 'F11') {
        e.preventDefault()
        handleToggleFullscreen()
      } else if (e.key === 'Delete' && currentItem.mode === 'local') {
        e.preventDefault()
        setSlideDir(1)
        void onTrashOrRestore(currentItem)
      }
    }
    const onMouseBackForward = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault()
        goPrev()
      } else if (e.button === 4) {
        e.preventDefault()
        goNext()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseBackForward)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mouseup', onMouseBackForward)
    }
  }, [
    session,
    currentItem,
    playing,
    inspectorOpen,
    setInspectorOpen,
    requestClose,
    goPrev,
    goNext,
    goPrevWork,
    goNextWork,
    handleToggleChrome,
    handleSelectZoomPreset,
    handleToggleFullscreen,
    zoomPreset,
    savingOnline,
    workPages.length,
    activePage,
    onDownloadOnline,
    onToggleFavorite,
    onTrashOrRestore,
  ])

  // Preload both next/prev page within multi-page work AND adjacent works (original + lightweight thumb)!
  const neighborUrls = useMemo(() => {
    if (!session) return []
    const out: Array<{ url: string; thumbUrl?: string; width: number; height: number; large?: boolean }> = []
    if (workPages.length > 1) {
      const nextPg = workPages[activePage + 1]
      if (nextPg?.originalSrc) {
        out.push({ url: nextPg.originalSrc, thumbUrl: nextPg.thumbSrc, width: nextPg.width, height: nextPg.height })
      }
      const prevPg = workPages[activePage - 1]
      if (prevPg?.originalSrc) {
        out.push({ url: prevPg.originalSrc, thumbUrl: prevPg.thumbSrc, width: prevPg.width, height: prevPg.height })
      }
    }
    if (session.index + 1 < session.items.length) {
      const n = session.items[session.index + 1]
      const large =
        Boolean(n.animated) ||
        (n.bytes || 0) > 32 * 1024 * 1024 ||
        n.width * n.height > 16_000_000 ||
        n.width > 8192 ||
        n.height > 8192
      if (n.originalSrc) out.push({ url: n.originalSrc, thumbUrl: n.thumbSrc, width: n.width, height: n.height, large })
    }
    if (session.index - 1 >= 0) {
      const p = session.items[session.index - 1]
      const large =
        Boolean(p.animated) ||
        (p.bytes || 0) > 32 * 1024 * 1024 ||
        p.width * p.height > 16_000_000 ||
        p.width > 8192 ||
        p.height > 8192
      if (p.originalSrc) out.push({ url: p.originalSrc, thumbUrl: p.thumbSrc, width: p.width, height: p.height, large })
    }
    return out
  }, [session, workPages, activePage])

  const handleFrameChange = useCallback((f: StageFrameResult) => {
    frameMetricsRef.current = f
  }, [])

  const handleFlipHandoff = useCallback(() => {
    setContentVisible(true)
  }, [])

  const handleFlipComplete = useCallback(() => {
    restoreHiddenTrigger()
    if (flipTransition?.variant === 'exit') closeViewerStore()
    else setContentVisible(true)
    setEntryFlipLock(null)
    setFlipTransition(null)
  }, [flipTransition, restoreHiddenTrigger, closeViewerStore])

  const handleMediaDimensions = useCallback((pk: string, dims: { w: number; h: number }) => {
    setLiveMediaDims((prev) =>
      prev && prev.pageKey === pk && prev.w === dims.w && prev.h === dims.h
        ? prev
        : { pageKey: pk, w: dims.w, h: dims.h }
    )
  }, [])

  const enrichedItem: ViewerItem | null = useMemo(() => {
    if (!currentItem) return null
    if (currentItem.mode !== 'online' || !resolvedOnlineDetail) return currentItem
    const merged = mergeOnlineWorkDetail(currentItem.onlineWork, resolvedOnlineDetail)
    return {
      ...currentItem,
      animated: Boolean(merged.animated || currentItem.animated),
      motionKind: merged.motionKind || currentItem.motionKind,
      motionKey: getWorkMotionHandle(merged) || currentItem.motionKey,
      onlineWork: merged,
    }
  }, [currentItem, resolvedOnlineDetail])

  // Record every viewed online work into session history (since app launch)
  useEffect(() => {
    if (!enrichedItem || enrichedItem.mode !== 'online' || !enrichedItem.onlineWork) return
    recordOnlineHistory(enrichedItem.onlineWork)
  }, [enrichedItem?.key, enrichedItem?.onlineWork, recordOnlineHistory])

  if (!session || !currentItem || !enrichedItem) return null

  const effectiveInspectorOpen = inspectorOpen && !playing
  const canPrev = activePage > 0 || session.index > 0
  const canNext =
    (workPages.length > 1 && activePage < workPages.length - 1) ||
    session.index < session.items.length - 1
  const pageKey = `${currentItem.key}-p${activePage}`
  const isExitFlipMounted = flipTransition?.variant === 'exit'

  return (
    <TooltipGlassToneProvider tone="dark">
    <div
      data-viewer-root="true"
      data-viewer-closing={effectiveClosing ? 'true' : 'false'}
      data-theme="imtage-dark"
      role="dialog"
      aria-modal="true"
      aria-label="照片看图器"
      onPointerMove={wakePlayChrome}
      style={{ '--viewer-accent': palette.accent } as React.CSSProperties}
      className={cn(
        'dark fixed inset-0 z-50 select-none overflow-hidden text-white/95',
        effectiveClosing && '[&_*]:pointer-events-none!'
      )}
    >
      {/* Lighter Luminous Frosted Darkroom Backdrop + Photo-Derived Ambient Aura */}
      <m.div
        data-viewer-backdrop="true"
        initial={prefs.reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: effectiveClosing ? 0 : 1 }}
        transition={
          effectiveClosing
            ? { duration: 0.21, ease: [0.36, 0, 0.66, 1] }
            : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }
        }
        className="fixed inset-0 bg-[#1a1c22]"
      >
        <AnimatePresence mode="popLayout">
          {palette.auraDataUrl && (
            <m.img
              key={palette.auraDataUrl}
              src={palette.auraDataUrl}
              alt=""
              aria-hidden="true"
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.42 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.38 }}
              className="pointer-events-none fixed inset-0 size-full scale-125 object-cover"
            />
          )}
        </AnimatePresence>
        <canvas
          ref={paintVignette}
          width={96}
          height={96}
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 size-full"
        />
      </m.div>

      {/* Top Invisible Frameless Window Drag Strip (stops before 312px right column) */}
      <div
        aria-hidden="true"
        className="fixed top-0 right-[344px] left-0 z-25 h-5 cursor-grab active:cursor-grabbing"
        {...dragHandlers}
      />

      {/* Slideshow Progress Track */}
      {playing && (
        <div className="pointer-events-none fixed top-0 right-0 left-0 z-40 h-[2px] bg-white/15">
          <div
            className="h-full bg-white/80"
            style={{ width: `${Math.round(playProgress * 100)}%` }}
          />
        </div>
      )}

      {/* Main Photo Stage (WebGL2 Tiled/Mipmap + Dedicated Motion Stage + Imperative Camera) */}
      <ViewerStage
        ref={stageRef}
        item={enrichedItem}
        pageKey={pageKey}
        isFirstPage={activePage === 0}
        displayWidth={dispWidth}
        displayHeight={dispHeight}
        displayThumbSrc={dispThumb}
        displayPreviewSrc={dispPreview}
        displayOriginalSrc={dispOriginal}
        slideDirection={slideDir}
        hasMultiPages={workPages.length > 1}
        canPrev={canPrev}
        canNext={canNext}
        chromeVisible={chromeVisible && !effectiveClosing}
        inspectorOpen={effectiveInspectorOpen}
        filmstripOpen={filmstripOpen && !playing}
        entryFlying={entryFlying}
        entryFlipLock={isEntryFlying ? entryFlipLock : null}
        fadeClosing={effectiveClosing && !isExitFlipMounted}
        onCameraUiChange={handleCameraUiChange}
        onPrev={goPrev}
        onNext={goNext}
        onPrevPage={() => {
          if (workPages.length <= 1) return
          const nextIdx = (activePage - 1 + workPages.length) % workPages.length
          setSlideDir(-1)
          setActivePage(nextIdx)
          resetZoomPan()
        }}
        onNextPage={() => {
          if (workPages.length <= 1) return
          const nextIdx = (activePage + 1) % workPages.length
          setSlideDir(1)
          setActivePage(nextIdx)
          resetZoomPan()
        }}
        onToggleChrome={handleToggleChrome}
        onFrameChange={handleFrameChange}
        onMediaDimensions={handleMediaDimensions}
        contentVisible={contentVisible && !isExitFlipMounted}
        neighborUrls={neighborUrls}
      />

      {/* Left Vertical Frosted Tool Spine (enters smoothly from Frame 0, dissolves rapidly on close) */}
      <ViewerSpine
        item={enrichedItem}
        activePage={activePage}
        visible={!effectiveClosing && chromeVisible}
        closing={effectiveClosing}
        totalCount={session.totalCount || session.items.length}
        inspectorOpen={effectiveInspectorOpen}
        filmstripOpen={filmstripOpen}
        playing={playing}
        playPaused={playPaused}
        seconds={prefs.seconds}
        zoomPct={zoomPct}
        zoomPreset={zoomPreset}
        savingOnline={savingOnline}
        onToggleFavorite={() => void onToggleFavorite(enrichedItem)}
        onToggleInspector={() => setInspectorOpen(!inspectorOpen)}
        onSelectZoomPreset={handleSelectZoomPreset}
        onZoomIn={() => stageRef.current?.zoomStep(1.25)}
        onZoomOut={() => stageRef.current?.zoomStep(1 / 1.25)}
        onToggleFilmstrip={() => setFilmstripOpen((v) => !v)}
        onStartPlay={() => {
          setPlaying(true)
          setPlayPaused(false)
        }}
        onTogglePlayPause={() => setPlayPaused((p) => !p)}
        onChangeSeconds={(sec) => updatePref('seconds', sec)}
        onExitPlay={() => {
          setPlaying(false)
          setPlayPaused(false)
          setChromeVisible(true)
        }}
        onDownloadOnline={
          enrichedItem.mode === 'online' && !enrichedItem.animated
            ? async (pages) => {
                setSavingOnline(true)
                try {
                  await onDownloadOnline(enrichedItem, pages)
                } finally {
                  setSavingOnline(false)
                }
              }
            : undefined
        }
        onTrashOrRestore={
          currentItem.mode === 'local'
            ? () => void onTrashOrRestore(currentItem)
            : undefined
        }
      />

      {/* Bottom Collapsible Filmstrip */}
      <ViewerFilmstrip
        open={!effectiveClosing && filmstripOpen && !playing}
        items={session.items}
        currentIndex={session.index}
        inspectorOpen={effectiveInspectorOpen}
        onSelect={(idx) => {
          enterFromRightRef.current = false
          setSlideDir(idx > session.index ? 1 : -1)
          setViewerIndex(idx)
        }}
      />

      {/* Right Aligned Column (Top-Right Bar with ← Back & Window Controls available from Frame 0!) */}
      <ViewerInspector
        onlineTags={onlineTags}
        item={enrichedItem}
        onlineDetail={enrichedItem.onlineWork ?? null}
        workPages={workPages}
        index={session.index}
        totalCount={session.totalCount || session.items.length}
        open={effectiveInspectorOpen && !effectiveClosing}
        chromeVisible={chromeVisible && !effectiveClosing}
        closing={effectiveClosing}
        entryFlying={entryFlying}
        activePage={activePage}
        liveDimensions={liveMediaDims?.pageKey === pageKey ? { w: liveMediaDims.w, h: liveMediaDims.h } : null}
        onCloseViewer={requestClose}
        onToggleFullscreen={handleToggleFullscreen}
        onSelectWorkPage={handleSelectWorkPage}
        onJumpFilterTag={(tag) => {
          fadeCloseViewer()
          restoreHiddenTrigger()
          onJumpFilterTag(tag, currentItem.mode)
        }}
        onToggleFilterTag={(tag, currentlyFiltered) => {
          onToggleFilterTag(tag, currentItem.mode, currentlyFiltered)
        }}
        onOpenActiveFilteredWall={() => {
          fadeCloseViewer()
          restoreHiddenTrigger()
          onOpenActiveFilteredWall(currentItem.mode)
        }}
        onOpenArtist={(artistId, artistName, opts) => {
          fadeCloseViewer()
          restoreHiddenTrigger()
          onOpenArtist(artistId, artistName, opts)
        }}
        onOpenRelated={(target) => {
          fadeCloseViewer()
          restoreHiddenTrigger()
          onOpenRelated(target)
        }}
        onDownloadOnline={
          enrichedItem.mode === 'online' && !enrichedItem.animated
            ? (pages) => void onDownloadOnline(enrichedItem, pages)
            : undefined
        }
        onToggleFavorite={() => void onToggleFavorite(enrichedItem)}
        onLocalPhotoUpdated={onLocalPhotoUpdated}
        onNotify={(msg, opts) => showToast(msg, opts)}
      />

      {/* Shared-Element Crop-Morphing FLIP Transition Overlay */}
      {flipTransition && (
        <SharedElementOverlay
          key={flipTransition.variant}
          transition={flipTransition}
          onPaintReady={hidePendingTriggerNow}
          onHandoffReady={handleFlipHandoff}
          onComplete={handleFlipComplete}
        />
      )}
    </div>
    </TooltipGlassToneProvider>
  )
}
