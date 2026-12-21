import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { fetchLocalArtworkPages, originalUrl, previewUrl, thumbUrl } from '@/lib/api/local'
import {
  getCachedOnlineDetail,
  getWorkPageUrls,
  mergeOnlineWorkDetail,
  rememberWorkPage,
  resolveOnlineWorkDetail,
} from '@/lib/api/online'
import type { LocalPhoto, OnlineWork, TagChip, ViewerItem } from '@/lib/api/types'
import { deriveViewerPalette } from '@/lib/color'
import { useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { Spring } from '@/lib/spring'
import { clamp, cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SharedElementOverlay } from './SharedElementOverlay'
import {
  computeViewerStageFrame,
  findViewerTrigger,
  readElementFrame,
  type StageFrameResult,
  type ViewerFlipTransition,
} from './viewer-motion'
import { ViewerFilmstrip } from './ViewerFilmstrip'
import { ViewerInspector, type WorkPageEntry } from './ViewerInspector'
import { ViewerSpine, type ZoomPreset } from './ViewerSpine'
import { ViewerStage } from './ViewerStage'

export interface PhotoViewerProps {
  onToggleFavorite: (item: ViewerItem) => Promise<void>
  onTrashOrRestore: (item: ViewerItem) => Promise<void>
  onDownloadOnline: (item: ViewerItem, pages?: number[]) => Promise<void>
  onFilterByTag: (tag: TagChip, mode: 'local' | 'online') => void
  onOpenArtist: (artistId: number, artistName: string) => void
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

export function PhotoViewer({
  onToggleFavorite,
  onTrashOrRestore,
  onDownloadOnline,
  onFilterByTag,
  onOpenArtist,
  onLocalPhotoUpdated,
  onScrollWallToKey,
}: PhotoViewerProps) {
  const session = useAppStore((s) => s.viewer)
  const setViewerIndex = useAppStore((s) => s.setViewerIndex)
  const updateViewerItems = useAppStore((s) => s.updateViewerItems)
  const setViewerClosing = useAppStore((s) => s.setViewerClosing)
  const closeViewerStore = useAppStore((s) => s.closeViewer)
  const inspectorOpen = useAppStore((s) => s.viewerInspectorOpen)
  const setInspectorOpen = useAppStore((s) => s.setViewerInspectorOpen)
  const prefs = useAppStore((s) => s.prefs)
  const updatePref = useAppStore((s) => s.updatePref)
  const showToast = useAppStore((s) => s.showToast)

  const dragHandlers = useWindowDragHandlers()

  const [closing, setClosing] = useState(false)
  const [flipTransition, setFlipTransition] = useState<ViewerFlipTransition | null>(null)
  const [contentVisible, setContentVisible] = useState(false)
  const [slideDir, setSlideDir] = useState(0)
  const [chromeVisible, setChromeVisible] = useState(true)
  const [filmstripOpen, setFilmstripOpen] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playPaused, setPlayPaused] = useState(false)
  const [playProgress, setPlayProgress] = useState(0)
  const [zoomScale, setZoomScale] = useState(1)
  const [fitScaleState, setFitScaleState] = useState(1)
  const [zoomPreset, setZoomPreset] = useState<ZoomPreset | 'custom'>('fit')
  const [smoothZoom, setSmoothZoom] = useState(false)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [palette, setPalette] = useState<{ accent: string; auraDataUrl: string }>({
    accent: '#b4b8c5',
    auraDataUrl: '',
  })

  // Unified single-source-of-truth multi-page & online detail hydration
  const [resolvedOnlineDetail, setResolvedOnlineDetail] = useState<OnlineWork | null>(null)
  const [workPages, setWorkPages] = useState<WorkPageEntry[]>([])
  const [activePage, setActivePage] = useState(0)
  const [savingOnline, setSavingOnline] = useState(false)

  const frameMetricsRef = useRef<StageFrameResult | null>(null)
  const idleTimerRef = useRef<number>(0)
  const hiddenTriggerRef = useRef<HTMLElement | null>(null)
  const loadingMoreRef = useRef(false)
  const enterFromRightRef = useRef(false)
  const pendingInitialPageRef = useRef<number | null>(null)

  const currentItem = session ? session.items[session.index] : null

  const restoreHiddenTrigger = useCallback(() => {
    if (hiddenTriggerRef.current) {
      hiddenTriggerRef.current.style.removeProperty('visibility')
      hiddenTriggerRef.current = null
    }
  }, [])

  const resetZoomPan = useCallback(() => {
    setZoomScale(1)
    setZoomPreset('fit')
    setSmoothZoom(false)
    setPan({ x: 0, y: 0 })
  }, [])

  // Start entry FLIP transition when a new viewer session opens
  useLayoutEffect(() => {
    if (!session || !currentItem) {
      setFlipTransition(null)
      setContentVisible(false)
      setClosing(false)
      enterFromRightRef.current = false
      restoreHiddenTrigger()
      return
    }
    setClosing(false)
    setSlideDir(0)
    enterFromRightRef.current = false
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
      return
    }

    const triggerEl = findViewerTrigger(currentItem.key, session.triggerElement)
    const fromRect = triggerEl ? readElementFrame(triggerEl) : null
    if (!triggerEl || !fromRect) {
      setContentVisible(true)
      setFlipTransition(null)
      return
    }

    restoreHiddenTrigger()
    hiddenTriggerRef.current = triggerEl
    triggerEl.style.visibility = 'hidden'

    // When opening a multi-page online card already flipped via right-click, fly that exact page's image!
    let flipSrc = currentItem.thumbSrc || currentItem.previewSrc
    let flipW = currentItem.width
    let flipH = currentItem.height
    if (
      currentItem.mode === 'online' &&
      currentItem.site &&
      currentItem.remote &&
      typeof session.initialPage === 'number' &&
      session.initialPage > 0
    ) {
      const cachedWork = getCachedOnlineDetail(currentItem.site, currentItem.remote)
      const seedWork = cachedWork
        ? mergeOnlineWorkDetail(currentItem.onlineWork, cachedWork)
        : currentItem.onlineWork
      if (seedWork && Array.isArray(seedWork.pages) && seedWork.pages[session.initialPage]) {
        const pgUrls = getWorkPageUrls(seedWork, session.initialPage)
        if (pgUrls.thumb) flipSrc = pgUrls.thumb
        if (pgUrls.width > 1 && pgUrls.height > 1) {
          flipW = pgUrls.width
          flipH = pgUrls.height
        }
      }
    }

    const toRect = computeViewerStageFrame({
      itemWidth: flipW,
      itemHeight: flipH,
      viewportWidth: window.innerWidth || 1160,
      viewportHeight: window.innerHeight || 811,
      inspectorOpen: !session.autoplay && inspectorOpen,
      filmstripOpen: false,
    })

    setContentVisible(false)
    setFlipTransition({
      variant: 'entry',
      itemKey: currentItem.key,
      imageSrc: flipSrc,
      from: fromRect,
      to: {
        left: toRect.left,
        top: toRect.top,
        width: toRect.width,
        height: toRect.height,
        borderRadius: 8,
      },
    })
    // Run only when viewer session opens/closes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.triggerElement, Boolean(session)])

  useEffect(() => () => restoreHiddenTrigger(), [restoreHiddenTrigger])

  // Hydrate work detail & multi-page list ONCE per active work (zero duplicate fetches, preserves feed tags!)
  useEffect(() => {
    resetZoomPan()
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
        setActivePage(clamp(requestedInitial, 0, seedPages.length - 1))
      } else {
        setActivePage(landAtLast && seedPages.length > 1 ? seedPages.length - 1 : 0)
      }

      if (seed) {
        resolveOnlineWorkDetail(seed, ac.signal)
          .then((merged) => {
            if (ac.signal.aborted) return
            setResolvedOnlineDetail(merged)
            const pages = buildOnlinePages(merged)
            setWorkPages(pages)
            if (requestedInitial !== null && pages.length > 1) {
              setActivePage(clamp(requestedInitial, 0, pages.length - 1))
            } else if (landAtLast && pages.length > 1) {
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
          .catch(() => setWorkPages([]))
      } else {
        setWorkPages([])
        setActivePage(0)
      }
    }

    return () => ac.abort()
  }, [currentItem?.key, currentItem?.id, currentItem?.mode, currentItem?.site, currentItem?.remote, currentItem?.trashed, resetZoomPan])

  // Sync active page back to shared remembered-page map for multi-page online works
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

  // Extract soft photo-derived accent & ambient aura (updates when switching pages too!)
  useEffect(() => {
    if (!currentItem) return
    let cancelled = false
    deriveViewerPalette(dispThumb || dispPreview).then((res) => {
      if (!cancelled && res) setPalette(res)
    })
    return () => {
      cancelled = true
    }
  }, [currentItem?.key, dispThumb, dispPreview])

  // Legacy idle HUD behavior: auto-hide chrome ONLY while Slideshow Play is actively running;
  // in normal browsing, user clicks the stage to toggle HUD on/off cleanly.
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

  const ensureMore = useCallback(async () => {
    if (!session?.onLoadMore || loadingMoreRef.current) return
    if (session.index < session.items.length - 5) return
    loadingMoreRef.current = true
    try {
      const more = await session.onLoadMore()
      if (more.length > 0) {
        const existingKeys = new Set(session.items.map((x) => x.key))
        const unique = more.filter((m) => !existingKeys.has(m.key))
        if (unique.length > 0) {
          updateViewerItems([...session.items, ...unique])
        }
      }
    } catch {
      // ignore load more error
    } finally {
      loadingMoreRef.current = false
    }
  }, [session, updateViewerItems])

  useEffect(() => {
    void ensureMore()
  }, [session?.index, ensureMore])

  // In-work-first multi-page navigation: flip pages within multi-page works before advancing to prev/next work!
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

  const handleZoomChange = useCallback(
    (nextScale: number, nextPan: { x: number; y: number }, smooth = false) => {
      setSmoothZoom(smooth)
      setZoomScale(nextScale)
      setPan(nextPan)
      setZoomPreset(Math.abs(nextScale - 1) < 0.02 ? 'fit' : 'custom')
    },
    []
  )

  const handleSelectZoomPreset = useCallback((preset: ZoomPreset) => {
    const f = frameMetricsRef.current
    const fitScale = f?.fitScale || 1
    let nextScale = 1
    if (preset === 'fit') nextScale = 1
    else if (preset === 'width') nextScale = clamp((f?.widthScale || 1) / fitScale, 0.5, 16)
    else if (preset === 'raw') nextScale = clamp(1 / fitScale, 0.5, 16)
    else if (preset === '125') nextScale = clamp(1.25 / fitScale, 0.5, 16)
    else if (preset === '150') nextScale = clamp(1.5 / fitScale, 0.5, 16)
    else if (preset === '200') nextScale = clamp(2.0 / fitScale, 0.5, 16)

    setSmoothZoom(true)
    setZoomScale(nextScale)
    setPan({ x: 0, y: 0 })
    setZoomPreset(preset)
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

  // Exit with FLIP animation back to the current card in the waterfall wall
  const requestClose = useCallback(() => {
    if (!session || !currentItem || closing) return
    setPlaying(false)
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
    }
    if (prefs.reduceMotion) {
      restoreHiddenTrigger()
      closeViewerStore()
      return
    }

    // Only scroll the gallery wall if the target tile is genuinely off-screen.
    // Partially visible tiles stay at their exact scroll position (zero exit jump).
    const didScroll = onScrollWallToKey(currentItem.key, { onlyIfOffscreen: true })
    setClosing(true)
    // Begin restoring gallery chrome immediately alongside the viewer backdrop fade-out
    setViewerClosing(true)

    const startExitFlip = () => {
      const targetEl = findViewerTrigger(currentItem.key, session.triggerElement)
      const toRect = targetEl ? readElementFrame(targetEl) : null
      if (!targetEl || !toRect) {
        restoreHiddenTrigger()
        closeViewerStore()
        return
      }

      restoreHiddenTrigger()
      hiddenTriggerRef.current = targetEl
      targetEl.style.visibility = 'hidden'

      const fromRect = computeViewerStageFrame({
        itemWidth: dispWidth,
        itemHeight: dispHeight,
        viewportWidth: window.innerWidth || 1160,
        viewportHeight: window.innerHeight || 811,
        inspectorOpen: inspectorOpen && !playing,
        filmstripOpen,
      })

      const scaledW = fromRect.width * zoomScale
      const scaledH = fromRect.height * zoomScale
      const exitFromLeft = fromRect.left + (fromRect.width - scaledW) / 2 + pan.x
      const exitFromTop = fromRect.top + (fromRect.height - scaledH) / 2 + pan.y

      setContentVisible(false)
      setFlipTransition({
        variant: 'exit',
        itemKey: currentItem.key,
        imageSrc: dispThumb || dispPreview,
        from: {
          left: exitFromLeft,
          top: exitFromTop,
          width: scaledW,
          height: scaledH,
          borderRadius: zoomScale <= 1.03 ? 8 : 0,
        },
        to: toRect,
      })
    }

    if (didScroll) {
      requestAnimationFrame(() => requestAnimationFrame(startExitFlip))
    } else {
      requestAnimationFrame(startExitFlip)
    }
  }, [
    session,
    currentItem,
    closing,
    prefs.reduceMotion,
    onScrollWallToKey,
    setViewerClosing,
    inspectorOpen,
    playing,
    filmstripOpen,
    dispWidth,
    dispHeight,
    dispThumb,
    dispPreview,
    zoomScale,
    pan.x,
    pan.y,
    restoreHiddenTrigger,
    closeViewerStore,
  ])

  // Global keyboard shortcuts inside viewer (including legacy M/N/F5 shortcuts!)
  useEffect(() => {
    if (!session || !currentItem) return
    const onKeyDown = (e: KeyboardEvent) => {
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
      const lower = e.key.toLowerCase()
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        goPrev()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        goNext()
      } else if (e.key === ' ') {
        if (currentItem.mode === 'local' && !currentItem.trashed) {
          e.preventDefault()
          if (!playing) {
            setPlaying(true)
            setPlayPaused(false)
          } else {
            setPlayPaused((p) => !p)
          }
        }
      } else if (e.key === 'F5' && currentItem.mode === 'local' && !currentItem.trashed) {
        e.preventDefault()
        setPlaying(true)
        setPlayPaused(false)
      } else if (lower === 'i' || lower === 'm') {
        e.preventDefault()
        setInspectorOpen(!inspectorOpen)
      } else if (lower === 'g') {
        e.preventDefault()
        setFilmstripOpen((v) => !v)
      } else if (lower === 'f' || lower === 'n') {
        e.preventDefault()
        void onToggleFavorite(currentItem)
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        handleZoomChange(clamp(zoomScale * 1.25, 0.5, 16), pan, true)
      } else if (e.key === '-') {
        e.preventDefault()
        const next = clamp(zoomScale / 1.25, 0.5, 16)
        handleZoomChange(next, next <= 1.02 ? { x: 0, y: 0 } : pan, true)
      } else if (e.key === '0') {
        e.preventDefault()
        handleSelectZoomPreset('fit')
      } else if (e.key === 'F11') {
        e.preventDefault()
        handleToggleFullscreen()
      } else if (e.key === 'Delete' && currentItem.mode === 'local') {
        e.preventDefault()
        void onTrashOrRestore(currentItem)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    session,
    currentItem,
    playing,
    inspectorOpen,
    zoomScale,
    pan,
    setInspectorOpen,
    requestClose,
    goPrev,
    goNext,
    handleZoomChange,
    handleSelectZoomPreset,
    handleToggleFullscreen,
    onToggleFavorite,
    onTrashOrRestore,
  ])

  // Preload both next/prev page within multi-page work AND adjacent works!
  const neighborUrls = useMemo(() => {
    if (!session) return []
    const out: Array<{ url: string; width: number; height: number; large?: boolean }> = []
    if (workPages.length > 1) {
      const nextPg = workPages[activePage + 1]
      if (nextPg?.originalSrc) {
        out.push({ url: nextPg.originalSrc, width: nextPg.width, height: nextPg.height })
      }
      const prevPg = workPages[activePage - 1]
      if (prevPg?.originalSrc) {
        out.push({ url: prevPg.originalSrc, width: prevPg.width, height: prevPg.height })
      }
    }
    if (session.index + 1 < session.items.length) {
      const n = session.items[session.index + 1]
      const large = (n.bytes || 0) > 32 * 1024 * 1024 || n.width * n.height > 40_000_000
      if (n.originalSrc) out.push({ url: n.originalSrc, width: n.width, height: n.height, large })
    }
    if (session.index - 1 >= 0) {
      const p = session.items[session.index - 1]
      const large = (p.bytes || 0) > 32 * 1024 * 1024 || p.width * p.height > 40_000_000
      if (p.originalSrc) out.push({ url: p.originalSrc, width: p.width, height: p.height, large })
    }
    return out
  }, [session, workPages, activePage])

  const handleFrameChange = useCallback((f: StageFrameResult) => {
    frameMetricsRef.current = f
    setFitScaleState(f.fitScale)
  }, [])

  const handleFlipHandoff = useCallback(() => {
    setContentVisible(true)
  }, [])

  const handleFlipComplete = useCallback(() => {
    setFlipTransition((prev) => {
      const wasExit = prev?.variant === 'exit'
      if (wasExit) {
        restoreHiddenTrigger()
        closeViewerStore()
      } else {
        restoreHiddenTrigger()
        setContentVisible(true)
      }
      return null
    })
  }, [restoreHiddenTrigger, closeViewerStore])

  // Enrich item passed to stage/inspector/download with hydrated detail (memoized to keep stable reference!)
  const enrichedItem: ViewerItem | null = useMemo(() => {
    if (!currentItem) return null
    return currentItem.mode === 'online' && resolvedOnlineDetail
      ? { ...currentItem, onlineWork: resolvedOnlineDetail }
      : currentItem
  }, [currentItem, resolvedOnlineDetail])

  if (!session || !currentItem || !enrichedItem) return null

  const effectiveInspectorOpen = inspectorOpen && !playing
  const zoomPct = Math.round(fitScaleState * zoomScale * 100)
  const canPrev = activePage > 0 || session.index > 0
  const canNext =
    (workPages.length > 1 && activePage < workPages.length - 1) ||
    session.index < session.items.length - 1
  const pageKey = `${currentItem.key}-p${activePage}`

  return (
    <div
      data-viewer-root="true"
      data-viewer-closing={closing ? 'true' : 'false'}
      data-theme="imtage-dark"
      role="dialog"
      aria-modal="true"
      aria-label="照片看图器"
      onPointerMove={wakePlayChrome}
      style={{ '--viewer-accent': palette.accent } as React.CSSProperties}
      className={cn(
        'dark fixed inset-0 z-50 select-none overflow-hidden text-white/95',
        closing && 'pointer-events-none'
      )}
    >
      {/* Lighter Luminous Frosted Darkroom Backdrop + Photo-Derived Ambient Aura */}
      <m.div
        data-viewer-backdrop="true"
        initial={{ opacity: 0 }}
        animate={{ opacity: closing ? 0 : 1 }}
        transition={
          closing
            ? { duration: 0.24, ease: [0.22, 1, 0.36, 1] }
            : Spring.presets.snappy
        }
        className="fixed inset-0 bg-[#1a1c22]"
      >
        <AnimatePresence mode="sync">
          {palette.auraDataUrl && (
            <m.img
              key={palette.auraDataUrl}
              src={palette.auraDataUrl}
              alt=""
              aria-hidden="true"
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.42 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.55 }}
              className="pointer-events-none fixed inset-0 size-full scale-115 object-cover blur-[68px] saturate-145"
            />
          )}
        </AnimatePresence>
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_center,rgba(24,26,34,0.14)_0%,rgba(18,20,26,0.48)_100%)]"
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

      {/* Main Photo Stage (0px FLIP Handoff, Native Non-Passive Wheel Zoom, Click-to-Toggle HUD, Motion Playback) */}
      <ViewerStage
        item={enrichedItem}
        pageKey={pageKey}
        displayWidth={dispWidth}
        displayHeight={dispHeight}
        displayThumbSrc={dispThumb}
        displayPreviewSrc={dispPreview}
        displayOriginalSrc={dispOriginal}
        slideDirection={slideDir}
        hasMultiPages={workPages.length > 1}
        canPrev={canPrev}
        canNext={canNext}
        chromeVisible={chromeVisible}
        inspectorOpen={effectiveInspectorOpen}
        filmstripOpen={filmstripOpen && !playing}
        zoomScale={zoomScale}
        pan={pan}
        smoothZoom={smoothZoom}
        onZoomChange={handleZoomChange}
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
        contentVisible={contentVisible && !closing}
        neighborUrls={neighborUrls}
      />

      {/* Legacy Left Vertical Frosted Tool Spine */}
      <ViewerSpine
        item={enrichedItem}
        visible={contentVisible && !closing && chromeVisible}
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
        onZoomIn={() => handleZoomChange(clamp(zoomScale * 1.25, 0.5, 16), pan, true)}
        onZoomOut={() => {
          const next = clamp(zoomScale / 1.25, 0.5, 16)
          handleZoomChange(next, next <= 1.02 ? { x: 0, y: 0 } : pan, true)
        }}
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
          currentItem.mode === 'online' && !currentItem.animated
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
        open={contentVisible && !closing && filmstripOpen && !playing}
        items={session.items}
        currentIndex={session.index}
        inspectorOpen={effectiveInspectorOpen}
        onSelect={(idx) => {
          enterFromRightRef.current = false
          setSlideDir(idx > session.index ? 1 : -1)
          setViewerIndex(idx)
        }}
      />

      {/* Legacy Aligned Right Column (Top-Right Bar with ← Back + Right Tag Sheet) */}
      <ViewerInspector
        item={enrichedItem}
        onlineDetail={resolvedOnlineDetail}
        workPages={workPages}
        index={session.index}
        totalCount={session.totalCount || session.items.length}
        open={effectiveInspectorOpen && contentVisible && !closing}
        chromeVisible={chromeVisible && contentVisible && !closing}
        activePage={activePage}
        onCloseViewer={requestClose}
        onToggleFullscreen={handleToggleFullscreen}
        onSelectWorkPage={handleSelectWorkPage}
        onFilterByTag={(tag) => {
          closeViewerStore()
          restoreHiddenTrigger()
          onFilterByTag(tag, currentItem.mode)
        }}
        onOpenArtist={(artistId, artistName) => {
          closeViewerStore()
          restoreHiddenTrigger()
          onOpenArtist(artistId, artistName)
        }}
        onDownloadOnline={(pages) => void onDownloadOnline(enrichedItem, pages)}
        onToggleFavorite={() => void onToggleFavorite(enrichedItem)}
        onLocalPhotoUpdated={onLocalPhotoUpdated}
        onNotify={(msg) => showToast(msg)}
      />

      {/* Shared-Element FLIP Transition Overlay */}
      {flipTransition && (
        <SharedElementOverlay
          transition={flipTransition}
          onHandoffReady={handleFlipHandoff}
          onComplete={handleFlipComplete}
        />
      )}
    </div>
  )
}
