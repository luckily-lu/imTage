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
import { clamp, cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SharedElementOverlay } from './SharedElementOverlay'
import {
  computeExitStageFlipGeometry,
  computeViewerStageFrame,
  findViewerTrigger,
  readCardFlipGeometry,
  type StageFrameResult,
  type ViewerFlipTransition,
} from './viewer-motion'
import { ViewerFilmstrip } from './ViewerFilmstrip'
import type { OnlineTagActions } from '@/modules/search/useOnlineTags'
import { ViewerInspector, type WorkPageEntry } from './ViewerInspector'
import { ViewerSpine, type ZoomPreset } from './ViewerSpine'
import { ViewerStage } from './ViewerStage'

export interface PhotoViewerProps {
  onlineTags: OnlineTagActions
  onToggleFavorite: (item: ViewerItem) => Promise<void>
  onTrashOrRestore: (item: ViewerItem) => Promise<void>
  onDownloadOnline: (item: ViewerItem, pages?: number[]) => Promise<void>
  onFilterByTags: (tags: TagChip[], mode: 'local' | 'online') => void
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

export function PhotoViewer(props: PhotoViewerProps) {
  const session = useAppStore((s) => s.viewer)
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
  onFilterByTags,
  onOpenArtist,
  onLocalPhotoUpdated,
  onScrollWallToKey,
}: PhotoViewerProps) {
  const session = useAppStore((s) => s.viewer)
  const setViewerIndex = useAppStore((s) => s.setViewerIndex)
  const setViewerClosing = useAppStore((s) => s.setViewerClosing)
  const closeViewerStore = useAppStore((s) => s.closeViewer)
  const inspectorOpen = useAppStore((s) => s.viewerInspectorOpen)
  const setInspectorOpen = useAppStore((s) => s.setViewerInspectorOpen)
  const prefs = useAppStore((s) => s.prefs)
  const updatePref = useAppStore((s) => s.updatePref)
  const showToast = useAppStore((s) => s.showToast)

  const dragHandlers = useWindowDragHandlers()

  const currentItem = session ? session.items[session.index] : null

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

  const frameMetricsRef = useRef<StageFrameResult | null>(null)
  const idleTimerRef = useRef<number>(0)
  const hiddenTriggerRef = useRef<HTMLElement | null>(null)
  const pendingTriggerRef = useRef<HTMLElement | null>(null)
  const enterFromRightRef = useRef(false)
  const pendingInitialPageRef = useRef<number | null>(null)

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
      return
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

  // The entry layout effect can schedule a second render on mount. Defer
  // sampling so the stale first effect never starts a readback during flight.
  const isEntryFlying = flipTransition?.variant === 'entry'
  useEffect(() => {
    if (!currentItem || isEntryFlying || closing) return
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      deriveViewerPalette(dispThumb || dispPreview).then((res) => {
        if (!cancelled && res) setPalette(res)
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [currentItem?.key, dispThumb, dispPreview, isEntryFlying, closing])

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

  // Zero-blank-frame Exit FLIP animation back to the current card in the waterfall wall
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

    // During a crossfade the outgoing slide is still mounted. Snapshot only
    // the active page, using its current (possibly animated) camera bounds.
    const slideKey = CSS.escape(currentItem.key + '-p' + activePage)
    const liveStageImg = document.querySelector<HTMLImageElement>(
      '[data-viewer-slide="' + slideKey + '"] [data-viewer-primary-img]'
    )
    const flight = flipTransition?.variant === 'entry'
      ? document.querySelector<HTMLElement>('[data-flip-overlay]')
      : null
    const exitStageGeom = computeExitStageFlipGeometry(
      flight || liveStageImg,
      flight?.querySelector('canvas, img') ?? liveStageImg
    )
    if (!exitStageGeom) {
      restoreHiddenTrigger()
      closeViewerStore()
      return
    }

    const didScroll = onScrollWallToKey(currentItem.key, { onlyIfOffscreen: true })
    setClosing(true)
    setViewerClosing(true)

    const launchExitFlip = () => {
      if (!useAppStore.getState().viewerClosing) return
      const targetEl = findViewerTrigger(currentItem.key, session.triggerElement)
      const cardGeom = targetEl
        ? readCardFlipGeometry(targetEl, dispWidth, dispHeight, false)
        : null
      if (!targetEl || !cardGeom) {
        restoreHiddenTrigger()
        closeViewerStore()
        return
      }

      restoreHiddenTrigger()
      pendingTriggerRef.current = targetEl

      // Avoid rasterizing the entire original for a shrinking flight when
      // this exact page's decoded tile already covers both ends at native DPI.
      const tile = cardGeom.imgEl
      const dpr = window.devicePixelRatio || 1
      const canUseTile =
        tile?.complete && tile.getAttribute('src') === dispThumb &&
        tile.naturalWidth >= Math.max(exitStageGeom.inner.width, cardGeom.inner.width) * dpr &&
        tile.naturalHeight >= Math.max(exitStageGeom.inner.height, cardGeom.inner.height) * dpr
      const readyStage = liveStageImg?.complete && liveStageImg.naturalWidth > 0
      setContentVisible(false)
      setFlipTransition({
        variant: 'exit',
        itemKey: currentItem.key,
        imageSrc: dispThumb || dispPreview,
        sourceImage: canUseTile || !readyStage ? tile : liveStageImg,
        targetElement: targetEl,
        from: exitStageGeom.outer,
        fromInner: exitStageGeom.inner,
        to: cardGeom.outer,
        toInner: cardGeom.inner,
      })
    }

    if (!didScroll) {
      // Synchronous same-frame handoff: ZERO blank frame between ViewerStage and SharedElementOverlay!
      launchExitFlip()
    } else {
      // Wait 1 layout frame for VirtualMasonry to mount the scrolled-to card while keeping ViewerStage 100% visible!
      requestAnimationFrame(launchExitFlip)
    }
  }, [
    session,
    currentItem,
    closing,
    prefs.reduceMotion,
    activePage,
    flipTransition,
    onScrollWallToKey,
    setViewerClosing,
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
      if (useAppStore.getState().viewerClosing) return
      // Radix tooltips also prevent Escape when a trigger regains focus.
      // Only an actual open popover owns that key.
      if (e.defaultPrevented && e.key !== 'Escape') return
      if (document.querySelector('.im-radix-pop[data-state="open"]')) return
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
      if (inInput || (e.key === ' ' && target?.closest('button'))) return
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
        setSlideDir(1)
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
    restoreHiddenTrigger()
    if (flipTransition?.variant === 'exit') closeViewerStore()
    else setContentVisible(true)
    setFlipTransition(null)
  }, [flipTransition, restoreHiddenTrigger, closeViewerStore])

  const enrichedItem: ViewerItem | null = useMemo(() => {
    if (!currentItem) return null
    return currentItem.mode === 'online' && resolvedOnlineDetail
      ? { ...currentItem, onlineWork: mergeOnlineWorkDetail(currentItem.onlineWork, resolvedOnlineDetail) }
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
  const isExitFlipMounted = flipTransition?.variant === 'exit'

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
        closing && '[&_*]:pointer-events-none!'
      )}
    >
      {/* Lighter Luminous Frosted Darkroom Backdrop + Photo-Derived Ambient Aura */}
      <m.div
        data-viewer-backdrop="true"
        initial={prefs.reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: closing ? 0 : 1 }}
        transition={
          closing
            ? { duration: 0.23, ease: [0.36, 0, 0.66, 1] }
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

      {/* Main Photo Stage (0px FLIP Handoff, Zero Blank Exit Frame, Adaptive Fast-Switch, Wheel Zoom) */}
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
        chromeVisible={chromeVisible && !closing}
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
        contentVisible={contentVisible && !isExitFlipMounted}
        neighborUrls={neighborUrls}
      />

      {/* Left Vertical Frosted Tool Spine (enters smoothly from Frame 0, dissolves rapidly on close) */}
      <ViewerSpine
        item={enrichedItem}
        activePage={activePage}
        visible={!closing && chromeVisible}
        closing={closing}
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
        open={!closing && filmstripOpen && !playing}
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
        open={effectiveInspectorOpen && !closing}
        chromeVisible={chromeVisible && !closing}
        closing={closing}
        activePage={activePage}
        onCloseViewer={requestClose}
        onToggleFullscreen={handleToggleFullscreen}
        onSelectWorkPage={handleSelectWorkPage}
        onFilterByTags={(tags) => {
          closeViewerStore()
          restoreHiddenTrigger()
          onFilterByTags(tags, currentItem.mode)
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
  )
}
