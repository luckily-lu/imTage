import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { m } from 'motion/react'
import {
  ArrowDownWideNarrow,
  CheckSquare,
  Clock,
  Crown,
  Download,
  FolderOpen,
  Globe,
  Images,
  LayoutGrid,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { BottomDock, type DockTab, type DockTabMenuOption } from '@/components/chrome/BottomDock'
import { FloatingScrollbar } from '@/components/chrome/FloatingScrollbar'
import { ToastBanner } from '@/components/chrome/ToastBanner'
import { TopBar } from '@/components/chrome/TopBar'
import { WindowResizeEdges } from '@/components/chrome/WindowResizeEdges'
import {
  ButtonGlass,
  ConfirmDialogGlass,
  DropdownMenuGlassItem,
  DropdownMenuGlassLabel,
  DropdownMenuGlassSeparator,
  DropdownMenuGlassSub,
  DropdownMenuGlassSubContent,
  DropdownMenuGlassSubTrigger,
  ModalGlassContent,
  ModalGlassDescription,
  ModalGlassRoot,
  ModalGlassTitle,
} from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import { applyBookmarkTag, resolveLocalTagMeta } from '@/lib/api/local'
import {
  getRememberedWorkPage,
  getWorkAuthor,
  getWorkMotionHandle,
  getWorkPageCount,
  getWorkPageUrls,
  ONLINE_SITES,
  onlineApi,
  PIXIV_MIN_BOOKMARKS_CHOICES,
  PIXIV_POPULAR_ORDER_CHOICES,
  PIXIV_SEARCH_DURATION_CHOICES,
  RATING_TIERS,
} from '@/lib/api/online'
import type {
  DensityPreset,
  LocalPage,
  LocalPhoto,
  LocalSort,
  OnlineSite,
  OnlineSort,
  OnlineTab,
  OnlineWork,
  RankPeriod,
  ViewerItem,
} from '@/lib/api/types'
import { useKeyboardModality } from '@/lib/hooks/useKeyboardModality'
import { fmtNum, normTagKey } from '@/lib/utils'
import {
  PhotoContextMenu,
  type PhotoContextMenuState,
} from '@/modules/gallery/ContextMenuGlass'
import { DensityHud } from '@/modules/gallery/DensityHud'
import { LocalPhotoCard } from '@/modules/gallery/LocalPhotoCard'
import { OnlineMasonrySkeleton } from '@/modules/gallery/OnlineMasonrySkeleton'
import { OnlineWorkCard } from '@/modules/gallery/OnlineWorkCard'
import { notifyLocalTagBookmarkChanged, useLocalGallery } from '@/modules/gallery/useLocalGallery'
import { emptyFeedMessage, isRetryable } from '@/modules/gallery/onlineFeed'
import { useOnlineGallery, type OnlineLoadingKind } from '@/modules/gallery/useOnlineGallery'
import {
  VirtualMasonry,
  type MasonryMeasurable,
  type VirtualMasonryHandle,
} from '@/modules/gallery/VirtualMasonry'
import { invalidateOnlineTagSessionCache } from '@/modules/search/onlineTagSessionCache'
import { TagFilterPanel, type TagFilterPanelHandle } from '@/modules/search/TagFilterPanel'
import { useOnlineTags } from '@/modules/search/useOnlineTags'
import { FoldersWorkspace, prewarmLocalFolders } from '@/modules/sections/FoldersWorkspace'
import { SettingsModal } from '@/modules/settings/SettingsModal'
import { AI_CHOICES, useOnlineSettings } from '@/modules/settings/useOnlineSettings'
import { PhotoViewer } from '@/modules/viewer/PhotoViewer'
import { useAppStore } from '@/store/appStore'

const PERIOD_LABELS: Record<RankPeriod, string> = {
  day: '日榜',
  week: '周榜',
  month: '月榜',
}

const LOCAL_SORT_SHORT: Record<LocalSort, string> = {
  latest: '最新',
  random: '随机',
  fit: '匹配',
}

const ONLINE_SORT_CHOICES: Array<[OnlineSort, string]> = [
  ['', '默认最新'],
  ['popular', '高分热门'],
  ['random', '随机探索'],
]

const ONLINE_LOADING_LABELS: Record<Exclude<OnlineLoadingKind, 'idle'>, string> = {
  cold: '加载中',
  period: '切榜中',
  filter: '筛选中',
  refresh: '刷新中',
}

function buildLocalScrollKey(page: LocalPage, folder: string): string {
  return `local:${page}:${folder}`
}

function buildOnlineScrollKey(
  tab: OnlineTab,
  period: RankPeriod,
  artistSite: string,
  artistIdOrTag: string | number,
  relatedSite: string,
  relatedRemote: string
): string {
  return `online:${tab}:${tab === 'rank' ? period : ''}:${artistSite}:${artistIdOrTag || ''}:${relatedSite}:${relatedRemote}`
}

function localPhotoToViewerItem(p: LocalPhoto): ViewerItem {
  return {
    key: p.id,
    mode: 'local',
    id: p.id,
    title: p.title,
    width: p.width,
    height: p.height,
    bytes: p.bytes,
    format: p.format,
    animated: Boolean(p.animated),
    folder: p.folder,
    artist: p.artist,
    site: p.site as OnlineSite | undefined,
    remote: p.remote,
    url: p.url,
    favorite: p.favorite,
    partialFavorite: p.partialFavorite,
    trashed: p.trashed,
    pageCount: p.pageCount,
    page: p.page,
    thumbSrc: p.src,
    previewSrc: p.previewSrc,
    originalSrc: p.originalSrc,
    localPhoto: p,
  }
}

function onlineWorkToViewerItem(w: OnlineWork): ViewerItem {
  const key = `${w.site}-${w.remote}`
  const p0 = getWorkPageUrls(w, 0)
  const pageCount = getWorkPageCount(w)
  return {
    key,
    mode: 'online',
    id: w.remote,
    title: w.title || `${ONLINE_SITES[w.site] || w.site} #${w.remote}`,
    width: p0.width || w.width,
    height: p0.height || w.height,
    artist: getWorkAuthor(w) || undefined,
    site: w.site,
    remote: w.remote,
    url: w.url,
    favorite: Boolean(w.favorite),
    partialFavorite: Boolean(w.partialFavorite),
    saved: Boolean(w.saved),
    animated: Boolean(w.animated),
    motionKind: w.motionKind,
    motionKey: getWorkMotionHandle(w) || undefined,
    pageCount,
    thumbSrc: p0.thumb,
    previewSrc: p0.preview,
    originalSrc: p0.original,
    onlineWork: w,
  }
}

export function App() {
  useKeyboardModality()

  const mode = useAppStore((s) => s.mode)
  const setMode = useAppStore((s) => s.setMode)
  const localPage = useAppStore((s) => s.localPage)
  const localTrail = useAppStore((s) => s.localTrail)
  const setLocalPage = useAppStore((s) => s.setLocalPage)
  const openLocalTagBrowse = useAppStore((s) => s.openLocalTagBrowse)
  const localTagPanelOpen = useAppStore((s) => s.localTagPanelOpen)
  const setLocalTagPanelOpen = useAppStore((s) => s.setLocalTagPanelOpen)
  const localTagCategory = useAppStore((s) => s.localTagCategory)
  const setLocalTagCategory = useAppStore((s) => s.setLocalTagCategory)
  const localSort = useAppStore((s) => s.localSort)
  const setLocalSort = useAppStore((s) => s.setLocalSort)
  const localQuery = useAppStore((s) => s.localQuery)
  const setLocalQuery = useAppStore((s) => s.setLocalQuery)
  const localScopeFolder = useAppStore((s) => s.localScopeFolder)
  const localFolderTitle = useAppStore((s) => s.localFolderTitle)
  const enterLocalFolder = useAppStore((s) => s.enterLocalFolder)
  const backLocal = useAppStore((s) => s.backLocal)
  const localInclude = useAppStore((s) => s.localInclude)
  const localExclude = useAppStore((s) => s.localExclude)
  const localGlobalExclude = useAppStore((s) => s.localGlobalExclude)
  const toggleLocalGlobalExclude = useAppStore((s) => s.toggleLocalGlobalExclude)
  const localRecentTags = useAppStore((s) => s.localRecentTags)
  const clearLocalRecentTags = useAppStore((s) => s.clearLocalRecentTags)
  const browseLocalWithTag = useAppStore((s) => s.browseLocalWithTag)
  const toggleLocalTagFilter = useAppStore((s) => s.toggleLocalTagFilter)
  const flipLocalTagFilter = useAppStore((s) => s.flipLocalTagFilter)
  const removeLocalTagFilter = useAppStore((s) => s.removeLocalTagFilter)
  const removeLastLocalTagFilter = useAppStore((s) => s.removeLastLocalTagFilter)
  const clearLocalFilters = useAppStore((s) => s.clearLocalFilters)
  const localSelectMode = useAppStore((s) => s.localSelectMode)
  const setLocalSelectMode = useAppStore((s) => s.setLocalSelectMode)
  const localSelectedIds = useAppStore((s) => s.localSelectedIds)
  const toggleLocalSelected = useAppStore((s) => s.toggleLocalSelected)
  const setLocalSelectedIds = useAppStore((s) => s.setLocalSelectedIds)
  const localRefreshTick = useAppStore((s) => s.localRefreshTick)
  const bumpLocalRefresh = useAppStore((s) => s.bumpLocalRefresh)

  const onlineTab = useAppStore((s) => s.onlineTab)
  const onlineTrail = useAppStore((s) => s.onlineTrail)
  const setOnlineTab = useAppStore((s) => s.setOnlineTab)
  const openOnlineTagBrowse = useAppStore((s) => s.openOnlineTagBrowse)
  const onlineTagPanelOpen = useAppStore((s) => s.onlineTagPanelOpen)
  const setOnlineTagPanelOpen = useAppStore((s) => s.setOnlineTagPanelOpen)
  const onlineTagPanelTab = useAppStore((s) => s.onlineTagPanelTab)
  const setOnlineTagPanelTab = useAppStore((s) => s.setOnlineTagPanelTab)
  const onlineTagCategory = useAppStore((s) => s.onlineTagCategory)
  const setOnlineTagCategory = useAppStore((s) => s.setOnlineTagCategory)
  const onlinePeriod = useAppStore((s) => s.onlinePeriod)
  const setOnlinePeriod = useAppStore((s) => s.setOnlinePeriod)
  const onlineSort = useAppStore((s) => s.onlineSort)
  const setOnlineSort = useAppStore((s) => s.setOnlineSort)
  const onlineQuery = useAppStore((s) => s.onlineQuery)
  const setOnlineQuery = useAppStore((s) => s.setOnlineQuery)
  const onlineSiteFilter = useAppStore((s) => s.onlineSiteFilter)
  const setOnlineSiteFilter = useAppStore((s) => s.setOnlineSiteFilter)
  const onlineArtistId = useAppStore((s) => s.onlineArtistId)
  const onlineArtistTag = useAppStore((s) => s.onlineArtistTag)
  const onlineArtistSite = useAppStore((s) => s.onlineArtistSite)
  const onlineArtistName = useAppStore((s) => s.onlineArtistName)
  const enterOnlineArtist = useAppStore((s) => s.enterOnlineArtist)
  const backOnline = useAppStore((s) => s.backOnline)
  const onlineRelated = useAppStore((s) => s.onlineRelated)
  const enterOnlineRelated = useAppStore((s) => s.enterOnlineRelated)
  const onlineInclude = useAppStore((s) => s.onlineInclude)
  const onlineExclude = useAppStore((s) => s.onlineExclude)
  const onlineRecentTags = useAppStore((s) => s.onlineRecentTags)
  const clearOnlineRecentTags = useAppStore((s) => s.clearOnlineRecentTags)
  const onlineHistory = useAppStore((s) => s.onlineHistory)
  const clearOnlineHistory = useAppStore((s) => s.clearOnlineHistory)
  const browseOnlineWithTag = useAppStore((s) => s.browseOnlineWithTag)
  const toggleOnlineTagFilter = useAppStore((s) => s.toggleOnlineTagFilter)
  const addOnlineOrBranch = useAppStore((s) => s.addOnlineOrBranch)
  const toggleOnlineTagHyponyms = useAppStore((s) => s.toggleOnlineTagHyponyms)
  const flipOnlineTagFilter = useAppStore((s) => s.flipOnlineTagFilter)
  const removeOnlineTagFilter = useAppStore((s) => s.removeOnlineTagFilter)
  const removeLastOnlineTagFilter = useAppStore((s) => s.removeLastOnlineTagFilter)
  const clearOnlineFilters = useAppStore((s) => s.clearOnlineFilters)
  const bumpOnlineRefresh = useAppStore((s) => s.bumpOnlineRefresh)
  const bumpOnlineTagsRefresh = useAppStore((s) => s.bumpOnlineTagsRefresh)

  const searchBarOpen = useAppStore((s) => s.searchBarOpen)
  const setSearchBarOpen = useAppStore((s) => s.setSearchBarOpen)
  const tagSearchQuery = useAppStore((s) => s.tagSearchQuery)
  const setTagSearchQuery = useAppStore((s) => s.setTagSearchQuery)
  const settingsOpen = useAppStore((s) => s.settings.open)
  const openSettings = useAppStore((s) => s.openSettings)
  const setPendingDrop = useAppStore((s) => s.setPendingDrop)
  const prefs = useAppStore((s) => s.prefs)
  const updatePref = useAppStore((s) => s.updatePref)
  const viewer = useAppStore((s) => s.viewer)
  const viewerClosing = useAppStore((s) => s.viewerClosing)
  const openViewer = useAppStore((s) => s.openViewer)
  const viewerHidesChrome = Boolean(viewer) && !viewerClosing
  const updateViewerItems = useAppStore((s) => s.updateViewerItems)
  const toast = useAppStore((s) => s.toast)
  const showToast = useAppStore((s) => s.showToast)
  const dismissToast = useAppStore((s) => s.dismissToast)
  const densityHudCols = useAppStore((s) => s.densityHudCols)
  const showDensityHud = useAppStore((s) => s.showDensityHud)
  const backgroundBusy = useAppStore((s) => s.backgroundBusy)
  const setBackgroundBusy = useAppStore((s) => s.setBackgroundBusy)

  const scrollerRef = useRef<HTMLDivElement>(null)
  const masonryRef = useRef<VirtualMasonryHandle>(null)
  const tagPanelRef = useRef<TagFilterPanelHandle>(null)
  const lastShiftAnchorRef = useRef<string | null>(null)
  const [contextMenu, setContextMenu] = useState<PhotoContextMenuState | null>(null)
  const [systemRecycle, setSystemRecycle] = useState<LocalPhoto | null>(null)
  const [recycleDialogOpen, setRecycleDialogOpen] = useState(false)
  const [focusSearchNonce, setFocusSearchNonce] = useState(0)

  // Open Tag Canvas geometry aligned pixel-flush to TopBar right capsules:
  // TopBar: [Actions (width = tagGridWidth)] --8px-- [Window Controls (90px)] --14px-- edge
  // Canvas: --14px-- [Tag Stream (tagGridWidth)] --8px-- [13-Cat Column (90px)] --14px-- edge
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth || 1280)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const catRailWidth = 90
  const tagGridWidth = Math.max(244, Math.min(392, Math.round(viewportWidth * 0.245)))
  const totalTagCanvasWidth = 14 + tagGridWidth + 8 + catRailWidth + 14

  const [returningToLocal, setReturningToLocal] = useState(false)
  const [openingFolder, setOpeningFolder] = useState('')
  const localGallery = useLocalGallery(mode === 'local' || returningToLocal)
  useEffect(() => {
    if (mode !== 'local') return
    const timer = window.setTimeout(prewarmLocalFolders, 80)
    return () => window.clearTimeout(timer)
  }, [mode])
  const keepFoldersVisible = mode === 'local' && localPage === 'photos' &&
    !!openingFolder && openingFolder === localScopeFolder && localGallery.needsReload
  useEffect(() => {
    if (!openingFolder) return
    if (!keepFoldersVisible) {
      setOpeningFolder('')
      return
    }
    const timer = window.setTimeout(() => setOpeningFolder(''), 150)
    return () => window.clearTimeout(timer)
  }, [openingFolder, keepFoldersVisible])
  const onlineGallery = useOnlineGallery(mode === 'online')
  const onlineSettings = useOnlineSettings(onlineGallery.cfg, onlineGallery.setCfg, showToast)
  const onlineTags = useOnlineTags(onlineGallery.cfg, onlineGallery.setCfg, showToast)

  const onlineTagContentScope = JSON.stringify([
    onlineGallery.cfg.disabled,
    onlineGallery.cfg.pixiv,
    onlineGallery.cfg.pixivPremium,
    onlineGallery.cfg.route,
    onlineSettings.currentRatings,
    onlineGallery.cfg.ai,
    onlineGallery.cfg.thumbQuality,
  ])

  const localTagBrowseActive =
    mode === 'local' && localPage === 'photos' && localTagPanelOpen && !localSelectMode
  const onlineTagBrowseActive =
    mode === 'online' &&
    onlineTab === 'discover' &&
    onlineTagPanelOpen &&
    !onlineArtistName &&
    !onlineRelated
  // Keep open Tag Canvas & Photo Wall geometry locked while Viewer is open above it so
  // shared-element enter/exit fly transitions land on the exact tile pixel with zero reflow.
  const tagPanelActive =
    localTagBrowseActive || (onlineTagBrowseActive && onlineGallery.started)

  // Wall right inset leaves the exact space for the open Tag Canvas
  const wallInsetRight = tagPanelActive ? totalTagCanvasWidth : 12

  // Per-mode / per-tab #scroller scrollTop isolation & restoration (Tag panel toggle does NOT change viewScrollKey!)
  const viewScrollKey =
    mode === 'local'
      ? buildLocalScrollKey(localPage, localScopeFolder)
      : buildOnlineScrollKey(
          onlineTab,
          onlinePeriod,
          onlineArtistSite,
          onlineArtistId || onlineArtistTag,
          onlineRelated?.site || '',
          onlineRelated?.remote || ''
        )
  const viewFilterKey = useMemo(
    () =>
      mode === 'local'
        ? `${localSort}|${localQuery}|${localInclude.map((t) => t.id).join(',')}|${localExclude.map((t) => t.id).join(',')}`
        : `${onlineSort}|${onlineQuery}|${onlineSiteFilter}|${onlineInclude.map((t) => t.id).join(',')}|${onlineExclude.map((t) => t.id).join(',')}`,
    [
      mode,
      localSort,
      localQuery,
      localInclude,
      localExclude,
      onlineSort,
      onlineQuery,
      onlineSiteFilter,
      onlineInclude,
      onlineExclude,
    ]
  )
  const scrollPositionsRef = useRef<Map<string, number>>(new Map())
  const activeScrollKeyRef = useRef(viewScrollKey)
  const lastCommittedViewKeyRef = useRef(viewScrollKey)
  const prevFilterKeyRef = useRef(viewFilterKey)
  const pendingRestoreRef = useRef<{ key: string; top: number } | null>(null)
  const explicitRestoreRef = useRef(false)
  const suppressScrollSaveRef = useRef(false)
  const suppressRafRef = useRef(0)

  const armSuppressScrollSave = useCallback(() => {
    suppressScrollSaveRef.current = true
    cancelAnimationFrame(suppressRafRef.current)
    suppressRafRef.current = requestAnimationFrame(() => {
      suppressScrollSaveRef.current = false
    })
  }, [])

  const prepareScrollSwitch = useCallback(
    (nextKey: string) => {
      const scroller = scrollerRef.current
      const curKey = activeScrollKeyRef.current
      if (scroller && !suppressScrollSaveRef.current) {
        scrollPositionsRef.current.set(curKey, scroller.scrollTop)
      }
      const targetTop = scrollPositionsRef.current.get(nextKey) ?? 0
      activeScrollKeyRef.current = nextKey
      pendingRestoreRef.current = { key: nextKey, top: targetTop }
      if (scroller) {
        armSuppressScrollSave()
        scroller.scrollTop = targetTop
      }
    },
    [armSuppressScrollSave]
  )

  const restoreScrollPosition = useCallback(
    (nextKey: string, targetTop: number) => {
      const scroller = scrollerRef.current
      const safeTop = Math.max(0, targetTop)
      const curKey = activeScrollKeyRef.current
      if (scroller && !suppressScrollSaveRef.current) {
        scrollPositionsRef.current.set(curKey, scroller.scrollTop)
      }
      scrollPositionsRef.current.set(nextKey, safeTop)
      activeScrollKeyRef.current = nextKey
      pendingRestoreRef.current = { key: nextKey, top: safeTop }
      explicitRestoreRef.current = true
      if (scroller) {
        armSuppressScrollSave()
        scroller.scrollTop = safeTop
      }
    },
    [armSuppressScrollSave]
  )

  const canGoBack = Boolean(
    mode === 'local'
      ? localTrail.length > 0 || Boolean(localScopeFolder)
      : onlineTrail.length > 0 ||
        onlineArtistId > 0 ||
        Boolean(onlineArtistTag) ||
        Boolean(onlineRelated)
  )

  const handleBack = useCallback(() => {
    if (mode === 'local') {
      const popped = backLocal()
      if (popped) {
        restoreScrollPosition(
          buildLocalScrollKey(popped.localPage, popped.localScopeFolder),
          popped.scrollTop
        )
      } else {
        prepareScrollSwitch(buildLocalScrollKey('folders', ''))
      }
    } else {
      const popped = backOnline()
      if (popped) {
        restoreScrollPosition(
          buildOnlineScrollKey(
            popped.onlineTab,
            popped.onlinePeriod,
            popped.onlineArtistSite,
            popped.onlineArtistId || popped.onlineArtistTag,
            popped.onlineRelated?.site || '',
            popped.onlineRelated?.remote || ''
          ),
          popped.scrollTop
        )
      }
    }
  }, [mode, backLocal, backOnline, restoreScrollPosition, prepareScrollSwitch])

  const handleCloseTagPanel = useCallback(() => {
    if (mode === 'local') {
      const restored = setLocalTagPanelOpen(false)
      if (restored) {
        restoreScrollPosition(
          buildLocalScrollKey(restored.localPage, restored.localScopeFolder),
          restored.scrollTop
        )
      }
    } else {
      const restored = setOnlineTagPanelOpen(false)
      if (restored) {
        restoreScrollPosition(
          buildOnlineScrollKey(
            restored.onlineTab,
            restored.onlinePeriod,
            restored.onlineArtistSite,
            restored.onlineArtistId || restored.onlineArtistTag,
            restored.onlineRelated?.site || '',
            restored.onlineRelated?.remote || ''
          ),
          restored.scrollTop
        )
      }
    }
  }, [mode, setLocalTagPanelOpen, setOnlineTagPanelOpen, restoreScrollPosition])

  // After a save, keep the online wall in place for the first local query.
  // Commit scroll restoration and the new wall together, even on a fast host.
  useLayoutEffect(() => {
    if (!returningToLocal) return
    const finish = () => {
      setReturningToLocal(false)
      if (mode !== 'online' || viewer) return
      prepareScrollSwitch(buildLocalScrollKey(localPage, localScopeFolder))
      setMode('local')
    }
    if (!localGallery.needsReload || mode !== 'online' || viewer) {
      finish()
      return
    }
    // A slow host should not trap the user on the previous tab.
    const timer = window.setTimeout(finish, 150)
    return () => window.clearTimeout(timer)
  }, [returningToLocal, localGallery.needsReload, mode, viewer, localPage, localScopeFolder, prepareScrollSwitch, setMode])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const onScroll = () => {
      if (suppressScrollSaveRef.current) return
      scrollPositionsRef.current.set(activeScrollKeyRef.current, scroller.scrollTop)
    }
    const cancelPendingRestore = () => {
      pendingRestoreRef.current = null
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('wheel', cancelPendingRestore, { passive: true })
    scroller.addEventListener('pointerdown', cancelPendingRestore, { passive: true })
    return () => {
      cancelAnimationFrame(suppressRafRef.current)
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('wheel', cancelPendingRestore)
      scroller.removeEventListener('pointerdown', cancelPendingRestore)
    }
  }, [])

  // Belt-and-suspenders guard: when the Open Tag Canvas is visible, never let wheel events
  // inside its horizontal footprint scroll the Photo Wall (#scroller) behind it.
  useEffect(() => {
    if (!tagPanelActive || viewerHidesChrome) return
    const scroller = scrollerRef.current
    if (!scroller) return
    const onWallWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return
      if (e.clientX >= window.innerWidth - totalTagCanvasWidth) {
        e.preventDefault()
      }
    }
    scroller.addEventListener('wheel', onWallWheel, { passive: false })
    return () => scroller.removeEventListener('wheel', onWallWheel)
  }, [tagPanelActive, viewerHidesChrome, totalTagCanvasWidth])

  const gallery = mode === 'local' ? localGallery : onlineGallery
  const count = mode === 'local' ? localGallery.totalCount : null
  const viewing = !!viewer
  const heldKey = viewer?.items[viewer.index]?.key
  const viewerSourceScope = useRef<string | null>(null)
  // Gallery updates replace their arrays. Reuse the projection while navigating
  // a session, and release it as soon as the viewer closes.
  const projection = useRef<{ source: typeof gallery.items; items: ViewerItem[] } | null>(null)
  const viewerItems = useCallback(() => {
    if (projection.current?.source === gallery.items) return projection.current.items
    const items = mode === 'local'
      ? localGallery.items.map(localPhotoToViewerItem)
      : onlineGallery.items.map(onlineWorkToViewerItem)
    projection.current = { source: gallery.items, items }
    return items
  }, [mode, gallery.items, localGallery.items, onlineGallery.items])

  useLayoutEffect(() => {
    if (!viewing) {
      viewerSourceScope.current = null
      projection.current = null
      return
    }
    const session = useAppStore.getState().viewer
    if (!session || viewerClosing || (!gallery.items.length && gallery.loading)) return
    let items = viewerItems()
    if (heldKey && (session.items === items || items.some((item) => item.key === heldKey))) {
      viewerSourceScope.current = gallery.itemsScopeKey
    } else if (heldKey && viewerSourceScope.current !== gallery.itemsScopeKey &&
               session.items[session.index]?.key === heldKey) {
      // Only a filter change pins a hidden work. Keep it out of the cached
      // list so that navigation drops it. Same-scope deletion advances normally.
      items = items.slice()
      items.splice(session.index, 0, session.items[session.index])
    }
    updateViewerItems(items, Math.max(count ?? 0, items.length))
  }, [viewing, viewerClosing, heldKey, viewerItems, count, gallery.items.length,
    gallery.loading, gallery.itemsScopeKey, updateViewerItems])

  const nearEnd = !!viewer && viewer.index >= viewer.items.length - 5
  useEffect(() => {
    if (nearEnd && !viewerClosing && gallery.hasMore && !gallery.loading) {
      void gallery.loadMore()
    }
  }, [nearEnd, viewerClosing, gallery.hasMore, gallery.loading, gallery.loadMore, gallery.items.length])

  // Sync root document background color while darkroom viewer is active
  useEffect(() => {
    const color = viewerHidesChrome ? '#1a1c22' : ''
    document.documentElement.style.backgroundColor = color
    document.body.style.backgroundColor = color
    return () => {
      document.documentElement.style.backgroundColor = ''
      document.body.style.backgroundColor = ''
    }
  }, [viewerHidesChrome])

  // Listen to native Windows folder drop events
  useEffect(() => {
    const onDrop = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail || typeof detail.id !== 'string' || typeof detail.path !== 'string') return
      setPendingDrop({ id: detail.id, path: detail.path })
      openSettings('library')
    }
    window.addEventListener('imtage-folder-drop', onDrop)
    return () => window.removeEventListener('imtage-folder-drop', onDrop)
  }, [setPendingDrop, openSettings])

  // Subtle background activity indicator on Settings button
  useEffect(() => {
    const check = () => {
      adminApi
        .getStatus()
        .then((st) => {
          const active =
            Boolean(st.activeScans) ||
            ['loading_model', 'running', 'stopping'].includes(st.tagging?.state || '')
          setBackgroundBusy(active)
        })
        .catch(() => {})
    }
    check()
    const timer = window.setInterval(check, 6000)
    return () => window.clearInterval(timer)
  }, [setBackgroundBusy])

  // Local selection helpers
  const selectedIdSet = useMemo(() => new Set(localSelectedIds), [localSelectedIds])
  const selectedPhotos = useMemo(
    () => selectedIdSet.size ? localGallery.items.filter((p) => selectedIdSet.has(p.id)) : [],
    [localGallery.items, selectedIdSet]
  )
  const allSelectedFav =
    selectedPhotos.length > 0 && selectedPhotos.every((p) => p.favorite)

  const handleToggleSelectLocal = useCallback(
    (photo: LocalPhoto, shiftKey: boolean) => {
      if (shiftKey && lastShiftAnchorRef.current) {
        const idxA = localGallery.items.findIndex((p) => p.id === lastShiftAnchorRef.current)
        const idxB = localGallery.items.findIndex((p) => p.id === photo.id)
        if (idxA >= 0 && idxB >= 0) {
          const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA]
          const rangeIds = localGallery.items.slice(lo, hi + 1).map((p) => p.id)
          const merged = Array.from(new Set([...localSelectedIds, ...rangeIds]))
          setLocalSelectedIds(merged)
          setLocalSelectMode(true)
          return
        }
      }
      lastShiftAnchorRef.current = photo.id
      toggleLocalSelected(photo.id)
    },
    [localGallery.items, localSelectedIds, setLocalSelectedIds, setLocalSelectMode, toggleLocalSelected]
  )

  const openGalleryItem = useCallback(
    (key: string, triggerElement: HTMLElement | null, autoplay: boolean, initialPage?: number) => {
      const items = viewerItems()
      const index = items.findIndex((it) => it.key === key)
      if (index < 0) return
      openViewer({
        items, index, initialPage, triggerElement, autoplay,
        totalCount: Math.max(count ?? 0, items.length),
        onIndexSync: (item) => { masonryRef.current?.scrollToKey(item.key) },
      })
    },
    [viewerItems, count, openViewer]
  )

  const openLocalPhotoInViewer = useCallback(
    (photo: LocalPhoto, triggerEl: HTMLElement | null, autoplay = false) =>
      openGalleryItem(photo.id, triggerEl, autoplay),
    [openGalleryItem]
  )

  const openOnlineWorkInViewer = useCallback(
    (work: OnlineWork, triggerEl: HTMLElement | null, initialPage?: number) => {
      const key = `${work.site}-${work.remote}`
      const page = typeof initialPage === 'number' && initialPage >= 0
        ? initialPage : getRememberedWorkPage(key)
      openGalleryItem(key, triggerEl, false, page)
    },
    [openGalleryItem]
  )

  const openLocalContextMenu = useCallback((e: React.MouseEvent, photo: LocalPhoto) => {
    e.preventDefault()
    const photos = selectedIdSet.has(photo.id) ? selectedPhotos : [photo]
    setContextMenu({ x: e.clientX, y: e.clientY, photos })
  }, [selectedIdSet, selectedPhotos])

  const startSlideshow = useCallback(() => {
    if (mode !== 'local' || localPage === 'trash' || localGallery.items.length === 0) return
    openLocalPhotoInViewer(localGallery.items[0], null, true)
  }, [mode, localPage, localGallery.items, openLocalPhotoInViewer])

  // Global keyboard shortcuts (outside viewer/settings)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (viewer || settingsOpen) return
      const target = e.target instanceof Element ? e.target : null
      const inInput = Boolean(target?.closest('input, textarea, [contenteditable]'))
      const cmd = e.ctrlKey || e.metaKey
      const k = e.key.toLowerCase()

      if (cmd && !e.shiftKey && k === 'f') {
        e.preventDefault()
        if (tagPanelActive) {
          setFocusSearchNonce((n) => n + 1)
        } else {
          setSearchBarOpen(true)
        }
        return
      }
      if (e.key === 'Escape') {
        const openMenu = document.querySelector(
          '.im-radix-pop[data-state="open"], [role="menu"][data-state="open"], [data-topbar-active-filters-popover="true"]'
        )
        if (openMenu) return
        if (tagPanelActive && tagSearchQuery.trim()) {
          e.preventDefault()
          setTagSearchQuery('')
        } else if (searchBarOpen) {
          e.preventDefault()
          setSearchBarOpen(false)
        } else if (localSelectMode) {
          e.preventDefault()
          setLocalSelectMode(false)
        } else if (mode === 'local' && localTagPanelOpen) {
          e.preventDefault()
          handleCloseTagPanel()
        } else if (mode === 'online' && onlineTagPanelOpen) {
          e.preventDefault()
          handleCloseTagPanel()
        } else if (canGoBack) {
          e.preventDefault()
          handleBack()
        }
        return
      }
      if (e.key === 'F11') {
        e.preventDefault()
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
        else document.documentElement.requestFullscreen().catch(() => {})
        return
      }
      if (inInput) return

      if (e.altKey && e.key === 'ArrowLeft' && canGoBack) {
        e.preventDefault()
        handleBack()
        return
      }

      if (e.key === '/' && !cmd && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        if (tagPanelActive) {
          setFocusSearchNonce((n) => n + 1)
        } else {
          setSearchBarOpen(true)
        }
        return
      }
      if (cmd && !e.shiftKey && k === 'z' && toast?.onUndo) {
        e.preventDefault()
        toast.onUndo()
        dismissToast()
        return
      }
      if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        mode === 'local' &&
        localSelectMode &&
        localSelectedIds.length > 0 &&
        localPage !== 'trash'
      ) {
        e.preventDefault()
        void localGallery.trashPhotos(selectedPhotos)
        setLocalSelectMode(false)
        return
      }
      if (cmd && !e.shiftKey && k === 'r') {
        e.preventDefault()
        if (mode === 'local') {
          if (localSort === 'random' && localPage !== 'trash') setLocalSort('random', true)
          else bumpLocalRefresh()
        } else {
          bumpOnlineRefresh()
        }
        return
      }
      if (cmd && !e.shiftKey && k === 'a' && mode === 'local' && localGallery.items.length > 0) {
        e.preventDefault()
        setLocalSelectMode(true)
        setLocalSelectedIds(localGallery.items.map((p) => p.id))
        return
      }
      if (e.key === 'F5' && mode === 'local' && localPage !== 'trash') {
        e.preventDefault()
        startSlideshow()
      }
    }
    const onMouseBack = (e: MouseEvent) => {
      if (viewer || settingsOpen || e.button !== 3 || !canGoBack) return
      e.preventDefault()
      handleBack()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseBack)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mouseup', onMouseBack)
    }
  }, [
    viewer,
    settingsOpen,
    searchBarOpen,
    setSearchBarOpen,
    tagPanelActive,
    tagSearchQuery,
    setTagSearchQuery,
    localSelectMode,
    setLocalSelectMode,
    localTagPanelOpen,
    onlineTagPanelOpen,
    handleCloseTagPanel,
    canGoBack,
    handleBack,
    mode,
    localSort,
    localPage,
    localSelectedIds,
    selectedPhotos,
    localGallery,
    toast,
    dismissToast,
    setLocalSort,
    bumpLocalRefresh,
    bumpOnlineRefresh,
    setLocalSelectedIds,
    startSlideshow,
  ])

  const handleColumnsChange = useCallback(
    (cols: number) => {
      updatePref('columns', cols)
      showDensityHud(cols)
    },
    [updatePref, showDensityHud]
  )

  const scrollToTop = useCallback(() => {
    scrollPositionsRef.current.set(viewScrollKey, 0)
    pendingRestoreRef.current = null
    scrollerRef.current?.scrollTo({
      top: 0,
      behavior: prefs.reduceMotion ? 'auto' : 'smooth',
    })
  }, [viewScrollKey, prefs.reduceMotion])

  const handleSelectLocalSort = useCallback(
    (val: string) => {
      const next = val as LocalSort
      const reshuffle = next === 'random'
      setLocalSort(next, reshuffle)
      scrollPositionsRef.current.set(viewScrollKey, 0)
      pendingRestoreRef.current = { key: viewScrollKey, top: 0 }
      scrollerRef.current?.scrollTo({ top: 0, behavior: 'auto' })
    },
    [setLocalSort, viewScrollKey]
  )

  const handleSelectOnlinePeriod = useCallback(
    (val: string) => {
      const next = val as RankPeriod
      if (next === onlinePeriod) {
        bumpOnlineRefresh()
        scrollPositionsRef.current.set(viewScrollKey, 0)
        pendingRestoreRef.current = { key: viewScrollKey, top: 0 }
        scrollerRef.current?.scrollTo({ top: 0, behavior: 'auto' })
      } else {
        const nextKey = buildOnlineScrollKey('rank', next, '', '', '', '')
        prepareScrollSwitch(nextKey)
        setOnlinePeriod(next)
      }
    },
    [onlinePeriod, bumpOnlineRefresh, setOnlinePeriod, viewScrollKey, prepareScrollSwitch]
  )

  const isLocalGrid =
    mode === 'local' && (localPage === 'photos' || localPage === 'favorites' || localPage === 'trash')
  const isOnlineGrid = mode === 'online'
  const retryableSite = onlineGallery.siteStatuses.find(isRetryable)
  const hasSearch = Boolean(onlineGallery.activeQueryExpr)
  const onlineNotices = onlineGallery.siteStatuses
  const onlineAwaitingConsent =
    mode === 'online' &&
    (onlineGallery.needsConsent || (!onlineGallery.started && onlineGallery.cfg.consent === false))
  const onlinePreSession =
    mode === 'online' && onlineTab !== 'history' && !onlineGallery.started && !onlineGallery.error

  // A local favorites read usually completes within one paint. Avoid flashing
  // a full skeleton on the way to a populated or empty archive.
  const waitingForFavorites = mode === 'online' && onlineTab === 'favorites' &&
    onlineGallery.started && onlineGallery.loading && onlineGallery.items.length === 0
  const [slowFavorites, setSlowFavorites] = useState(false)
  useEffect(() => {
    if (!waitingForFavorites) {
      setSlowFavorites(false)
      return
    }
    const timer = window.setTimeout(() => setSlowFavorites(true), 140)
    return () => window.clearTimeout(timer)
  }, [waitingForFavorites])

  const showOnlineSkeleton =
    mode === 'online' &&
    onlineTab !== 'history' &&
    (onlineAwaitingConsent ||
      onlinePreSession ||
      (onlineGallery.items.length === 0 &&
        (onlineGallery.isCrossTabLoading || onlineGallery.loading)))

  const prevOnlineSkeletonRef = useRef(false)
  const onlineRevealFromSkeleton = !showOnlineSkeleton && prevOnlineSkeletonRef.current
  useEffect(() => {
    prevOnlineSkeletonRef.current = showOnlineSkeleton
  }, [showOnlineSkeleton])

  const onlineChromeLoading =
    mode === 'online' &&
    onlineTab !== 'history' &&
    !onlineAwaitingConsent &&
    (onlineGallery.started || onlineGallery.cfg.consent === true) &&
    onlineGallery.loadingKind !== 'idle'

  const onlineLoadingLabel =
    onlineGallery.loadingKind !== 'idle'
      ? ONLINE_LOADING_LABELS[onlineGallery.loadingKind]
      : '加载中'

  const onlineYieldVeilMode: 'none' | 'soft' | 'subtle' =
    onlineChromeLoading && !showOnlineSkeleton && onlineGallery.items.length > 0 && !viewerHidesChrome
      ? onlineGallery.loadingKind === 'refresh'
        ? 'subtle'
        : 'soft'
      : 'none'

  const showTopBarActiveFilters =
    mode === 'local'
      ? isLocalGrid && localPage !== 'trash' && (localInclude.length > 0 || localExclude.length > 0)
      : onlineTab === 'discover' &&
        !onlineArtistName &&
        !onlineRelated &&
        (onlineInclude.length > 0 || onlineExclude.length > 0)

  const topBarSortOptions = useMemo(() => {
    if (mode === 'local') {
      const opts: Array<{ value: string; label: string }> = [
        { value: 'latest', label: '最新' },
        { value: 'random', label: '随机' },
      ]
      if (localInclude.length > 0) {
        opts.unshift({ value: 'fit', label: '匹配' })
      }
      return opts
    }
    return [
      { value: '', label: '默认' },
      { value: 'popular', label: '热门' },
      { value: 'random', label: '随机' },
    ]
  }, [mode, localInclude.length])

  const headerTitle = useMemo(() => {
    if (mode === 'online') {
      if (onlineRelated) return '相似作品'
      if (onlineArtistName) return onlineArtistName
      if (onlineTab === 'rank') return PERIOD_LABELS[onlinePeriod]
      if (onlineTab === 'favorites') return '收藏'
      if (onlineTab === 'history') return '历史记录'
      if (onlineTagBrowseActive) {
        const parts = ['标签浏览']
        if (!showTopBarActiveFilters && onlineTagCategory) parts.push(onlineTagCategory)
        if (onlineSiteFilter) parts.push(ONLINE_SITES[onlineSiteFilter as OnlineSite] || onlineSiteFilter)
        return parts.join(' · ')
      }
      return '推荐'
    }
    const sortSuffix =
      !showTopBarActiveFilters && localSort !== 'latest'
        ? ` / ${LOCAL_SORT_SHORT[localSort]}`
        : ''
    if (localScopeFolder) {
      return `${localFolderTitle || '文件夹'}${sortSuffix}`
    }
    if (localPage === 'photos') {
      if (localTagBrowseActive) {
        const ctx = !showTopBarActiveFilters ? localTagCategory : ''
        return ctx ? `标签浏览 · ${ctx}${sortSuffix}` : `标签浏览${sortSuffix}`
      }
      return showTopBarActiveFilters || localSort === 'latest' ? '全部' : `全部${sortSuffix}`
    }
    if (localPage === 'favorites') {
      return `收藏${sortSuffix}`
    }
    if (localPage === 'folders') return '文件夹'
    return '回收站'
  }, [
    mode,
    onlineRelated,
    onlineArtistName,
    onlineTab,
    onlinePeriod,
    onlineTagBrowseActive,
    onlineTagCategory,
    onlineSiteFilter,
    showTopBarActiveFilters,
    localScopeFolder,
    localFolderTitle,
    localPage,
    localTagBrowseActive,
    localTagCategory,
    localSort,
  ])

  const headerCount =
    mode === 'local' && isLocalGrid && localGallery.totalCount !== null
      ? `${fmtNum(localGallery.totalCount)}`
      : mode === 'online' && onlineTab === 'history' && onlineGallery.items.length > 0
        ? `${fmtNum(onlineGallery.items.length)}`
        : undefined

  const localSortMenuOptions: DockTabMenuOption[] = useMemo(() => {
    const opts: DockTabMenuOption[] = [
      { value: 'latest', label: '最新' },
      { value: 'random', label: '随机' },
    ]
    if (localInclude.length > 0) {
      opts.unshift({ value: 'fit', label: '匹配' })
    }
    return opts
  }, [localInclude.length])

  const onlinePeriodMenuOptions: DockTabMenuOption[] = useMemo(
    () => [
      { value: 'day', label: '日榜' },
      { value: 'week', label: '周榜' },
      { value: 'month', label: '月榜' },
    ],
    []
  )

  const dockPrimaryTab: DockTab = useMemo(() => {
    if (mode === 'local') {
      return {
        id: 'photos',
        label: '全部',
        menu: {
          value: localSort,
          options: localSortMenuOptions,
          onSelect: handleSelectLocalSort,
        },
      }
    }
    return { id: 'discover', label: '推荐' }
  }, [mode, localSort, localSortMenuOptions, handleSelectLocalSort])

  const dockTrailingTabs: DockTab[] = useMemo(() => {
    if (mode === 'local') {
      return [
        { id: 'folders', label: '文件夹', slotClassName: 'w-[60px]' },
        {
          id: 'favorites',
          label: '收藏',
          slotClassName: 'w-[54px]',
          menu: {
            value: localSort,
            options: localSortMenuOptions,
            onSelect: handleSelectLocalSort,
          },
        },
        { id: 'trash', label: '回收站', slotClassName: 'w-[68px]' },
      ]
    }
    return [
      {
        id: 'rank',
        label: '排行',
        slotClassName: 'w-[60px]',
        menu: {
          value: onlinePeriod,
          options: onlinePeriodMenuOptions,
          onSelect: handleSelectOnlinePeriod,
        },
      },
      { id: 'favorites', label: '收藏', slotClassName: 'w-[54px]' },
      { id: 'history', label: '历史记录', slotClassName: 'w-[68px]' },
    ]
  }, [
    mode,
    localSort,
    localSortMenuOptions,
    handleSelectLocalSort,
    onlinePeriod,
    onlinePeriodMenuOptions,
    handleSelectOnlinePeriod,
  ])

  const hasActiveLocalFilter =
    Boolean(localQuery.trim()) || localInclude.length > 0 || localExclude.length > 0
  const activeTagFilterCount =
    mode === 'local'
      ? localInclude.length + localExclude.length
      : onlineInclude.length + onlineExclude.length

  const activeItemCount = mode === 'local' ? localGallery.items.length : onlineGallery.items.length
  const targetScopeScrollTop =
    pendingRestoreRef.current?.key === viewScrollKey ? pendingRestoreRef.current.top : 0
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    if (explicitRestoreRef.current) {
      explicitRestoreRef.current = false
      lastCommittedViewKeyRef.current = viewScrollKey
      prevFilterKeyRef.current = viewFilterKey
    } else if (lastCommittedViewKeyRef.current !== viewScrollKey) {
      if (activeScrollKeyRef.current !== viewScrollKey) {
        if (!suppressScrollSaveRef.current) {
          scrollPositionsRef.current.set(lastCommittedViewKeyRef.current, scroller.scrollTop)
        }
        activeScrollKeyRef.current = viewScrollKey
        const targetTop = scrollPositionsRef.current.get(viewScrollKey) ?? 0
        pendingRestoreRef.current = { key: viewScrollKey, top: targetTop }
      }
      lastCommittedViewKeyRef.current = viewScrollKey
      prevFilterKeyRef.current = viewFilterKey
    } else if (prevFilterKeyRef.current !== viewFilterKey) {
      prevFilterKeyRef.current = viewFilterKey
      scrollPositionsRef.current.set(viewScrollKey, 0)
      pendingRestoreRef.current = { key: viewScrollKey, top: 0 }
    }

    const pending = pendingRestoreRef.current
    if (!pending || pending.key !== viewScrollKey) return

    armSuppressScrollSave()
    const before = scroller.scrollTop
    scroller.scrollTop = pending.top
    if (scroller.scrollTop !== before) {
      scroller.dispatchEvent(new Event('scroll'))
    }

    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    if (pending.top === 0 || maxScroll >= pending.top - 2) {
      pendingRestoreRef.current = null
    }
  }, [viewScrollKey, viewFilterKey, activeItemCount, armSuppressScrollSave])

  const localMasonryItems = useMemo<Array<MasonryMeasurable & { photo: LocalPhoto }>>(
    () =>
      localGallery.items.map((photo) => ({
        key: photo.id,
        width: photo.width,
        height: photo.height,
        photo,
      })),
    [localGallery.items]
  )

  const onlineMasonryItems = useMemo<Array<MasonryMeasurable & { work: OnlineWork }>>(
    () =>
      onlineGallery.items.map((work) => ({
        key: `${work.site}-${work.remote}`,
        width: work.width,
        height: work.height,
        work,
      })),
    [onlineGallery.items]
  )

  const moreMenuContent =
    mode === 'local' ? (
      <>
        {isLocalGrid && localPage !== 'trash' && localGallery.items.length > 0 && (
          <DropdownMenuGlassItem shortcut="F5" onSelect={startSlideshow}>
            <Play className="size-3.5 text-slate-500" />
            <span>幻灯片播放</span>
          </DropdownMenuGlassItem>
        )}

        {isLocalGrid && (
          <DropdownMenuGlassSub>
            <DropdownMenuGlassSubTrigger>
              <LayoutGrid className="size-3.5 text-slate-500" />
              <span>
                {prefs.columns !== null ? `网格列数 · ${prefs.columns} 列` : '缩略图密度'}
              </span>
            </DropdownMenuGlassSubTrigger>
            <DropdownMenuGlassSubContent>
              {([
                ['large', '大缩略图'],
                ['standard', '标准缩略图'],
                ['small', '小缩略图'],
              ] as Array<[DensityPreset, string]>).map(([val, label]) => (
                <DropdownMenuGlassItem
                  key={val}
                  checked={prefs.columns === null && prefs.density === val}
                  onSelect={() => {
                    updatePref('columns', null)
                    updatePref('density', val)
                  }}
                >
                  {label}
                </DropdownMenuGlassItem>
              ))}
            </DropdownMenuGlassSubContent>
          </DropdownMenuGlassSub>
        )}

        {isLocalGrid && localGallery.items.length > 0 && (
          <>
            <DropdownMenuGlassSeparator />
            <DropdownMenuGlassItem onSelect={() => setLocalSelectMode(!localSelectMode)}>
              <CheckSquare className="size-3.5 text-slate-500" />
              <span>{localSelectMode ? '退出多选' : '批量选择'}</span>
            </DropdownMenuGlassItem>
            <DropdownMenuGlassItem
              shortcut="Ctrl+A"
              onSelect={() => {
                setLocalSelectMode(true)
                setLocalSelectedIds(localGallery.items.map((p) => p.id))
              }}
            >
              <Images className="size-3.5 text-slate-500" />
              <span>全选当前已加载</span>
            </DropdownMenuGlassItem>
          </>
        )}

        <DropdownMenuGlassSeparator />
        <DropdownMenuGlassItem
          shortcut="Ctrl+R"
          onSelect={() => {
            if (isLocalGrid && localSort === 'random' && localPage !== 'trash') {
              setLocalSort('random', true)
            } else {
              bumpLocalRefresh()
            }
          }}
        >
          <RefreshCw className="size-3.5 text-slate-500" />
          <span>{localSort === 'random' && isLocalGrid ? '重新随机' : '刷新'}</span>
        </DropdownMenuGlassItem>
      </>
    ) : (
      <>
        <DropdownMenuGlassLabel>按图源筛选</DropdownMenuGlassLabel>
        <DropdownMenuGlassItem
          checked={onlineSiteFilter === ''}
          onSelect={() => setOnlineSiteFilter('')}
        >
          <Globe className="size-3.5 text-slate-500" />
          <span>全部已启用图源</span>
        </DropdownMenuGlassItem>
        {(Object.keys(ONLINE_SITES) as OnlineSite[]).map((site) => (
          <DropdownMenuGlassItem
            key={site}
            checked={onlineSiteFilter === site}
            disabled={onlineGallery.cfg.disabled?.includes(site)}
            onSelect={() => setOnlineSiteFilter(site)}
          >
            <span className="pl-5">{ONLINE_SITES[site]}</span>
          </DropdownMenuGlassItem>
        ))}

        <DropdownMenuGlassSeparator />
        <DropdownMenuGlassSub>
          <DropdownMenuGlassSubTrigger>
            <ArrowDownWideNarrow className="size-3.5 text-slate-500" />
            <span>搜索排序</span>
          </DropdownMenuGlassSubTrigger>
          <DropdownMenuGlassSubContent>
            {ONLINE_SORT_CHOICES.map(([val, label]) => (
              <DropdownMenuGlassItem
                key={val || 'default'}
                checked={onlineSort === val}
                onSelect={() => setOnlineSort(val)}
              >
                {val === 'popular' && onlineGallery.cfg.pixiv && onlineGallery.cfg.pixivPremium
                  ? '高分热门（含 Pixiv 全量人气）'
                  : label}
              </DropdownMenuGlassItem>
            ))}
          </DropdownMenuGlassSubContent>
        </DropdownMenuGlassSub>
        {onlineGallery.cfg.pixiv &&
          onlineGallery.cfg.pixivPremium &&
          !onlineGallery.cfg.disabled?.includes('pixiv') && (
            <DropdownMenuGlassSub>
              <DropdownMenuGlassSubTrigger>
                <Crown className="size-3.5 text-amber-500" />
                <span>Pixiv 会员筛选</span>
              </DropdownMenuGlassSubTrigger>
              <DropdownMenuGlassSubContent>
                <DropdownMenuGlassLabel>人气排序偏向</DropdownMenuGlassLabel>
                {PIXIV_POPULAR_ORDER_CHOICES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={val}
                    checked={(onlineGallery.cfg.pixivPopularOrder || 'popular_desc') === val}
                    disabled={onlineSettings.busy}
                    onSelect={() => {
                      if ((onlineGallery.cfg.pixivPopularOrder || 'popular_desc') !== val) {
                        void onlineSettings.patch({ pixivPopularOrder: val }, `Pixiv 人气排序：${label}`)
                      }
                    }}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
                <DropdownMenuGlassSeparator />
                <DropdownMenuGlassLabel>最低收藏数</DropdownMenuGlassLabel>
                {PIXIV_MIN_BOOKMARKS_CHOICES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={`bm-${val}`}
                    checked={(onlineGallery.cfg.pixivMinBookmarks || 0) === val}
                    disabled={onlineSettings.busy}
                    onSelect={() => {
                      if ((onlineGallery.cfg.pixivMinBookmarks || 0) !== val) {
                        void onlineSettings.patch({ pixivMinBookmarks: val }, `Pixiv 收藏门槛：${label}`)
                      }
                    }}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
                <DropdownMenuGlassSeparator />
                <DropdownMenuGlassLabel>发布时间范围</DropdownMenuGlassLabel>
                {PIXIV_SEARCH_DURATION_CHOICES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={`dur-${val || 'all'}`}
                    checked={(onlineGallery.cfg.pixivSearchDuration || '') === val}
                    disabled={onlineSettings.busy}
                    onSelect={() => {
                      if ((onlineGallery.cfg.pixivSearchDuration || '') !== val) {
                        void onlineSettings.patch({ pixivSearchDuration: val }, `Pixiv 时间范围：${label}`)
                      }
                    }}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassSubContent>
            </DropdownMenuGlassSub>
          )}
        <DropdownMenuGlassSub>
          <DropdownMenuGlassSubTrigger>
            <Sparkles className="size-3.5 text-slate-500" />
            <span>AI 显示</span>
          </DropdownMenuGlassSubTrigger>
          <DropdownMenuGlassSubContent>
            {AI_CHOICES.map(([val, label]) => (
              <DropdownMenuGlassItem
                key={val || 'all'}
                checked={(onlineGallery.cfg.ai || '') === val}
                disabled={onlineSettings.busy}
                onSelect={() => {
                  if ((onlineGallery.cfg.ai || '') !== val) void onlineSettings.patch({ ai: val }, label)
                }}
              >
                {label}
              </DropdownMenuGlassItem>
            ))}
          </DropdownMenuGlassSubContent>
        </DropdownMenuGlassSub>
        <DropdownMenuGlassSub>
          <DropdownMenuGlassSubTrigger>
            <ShieldCheck className="size-3.5 text-slate-500" />
            <span>内容分级</span>
          </DropdownMenuGlassSubTrigger>
          <DropdownMenuGlassSubContent>
            {RATING_TIERS.map(([tier, label]) => (
              <DropdownMenuGlassItem
                key={tier}
                checked={onlineSettings.currentRatings.includes(tier)}
                disabled={onlineSettings.busy}
                onSelect={(event) => {
                  event.preventDefault()
                  onlineSettings.toggleRating(tier)
                }}
              >
                {label}
              </DropdownMenuGlassItem>
            ))}
          </DropdownMenuGlassSubContent>
        </DropdownMenuGlassSub>
        <DropdownMenuGlassSeparator />

        <DropdownMenuGlassItem onSelect={() => openSettings('downloads')}>
          <Download className="size-3.5 text-slate-500" />
          <span>下载管理</span>
        </DropdownMenuGlassItem>
        <DropdownMenuGlassItem onSelect={() => openSettings('online')}>
          <SlidersHorizontal className="size-3.5 text-slate-500" />
          <span>图源与分级设置…</span>
        </DropdownMenuGlassItem>
        <DropdownMenuGlassSeparator />
        {onlineTab === 'history' && onlineHistory.length > 0 && (
          <DropdownMenuGlassItem
            onSelect={() => {
              clearOnlineHistory()
              showToast('已清空本次浏览历史')
            }}
          >
            <Trash2 className="size-3.5 text-rose-500" />
            <span className="text-rose-600">清空本次历史记录</span>
          </DropdownMenuGlassItem>
        )}
        {onlineTagBrowseActive && (
          <DropdownMenuGlassItem
            onSelect={() => {
              void onlineApi.refreshTags().finally(() => {
                invalidateOnlineTagSessionCache()
                bumpOnlineTagsRefresh()
              })
              showToast('正在刷新在线标签与封面…')
            }}
          >
            <RefreshCw className="size-3.5 text-slate-500" />
            <span>刷新标签与封面</span>
          </DropdownMenuGlassItem>
        )}
        {onlineTab !== 'history' && (
          <DropdownMenuGlassItem shortcut="Ctrl+R" onSelect={bumpOnlineRefresh}>
            <RefreshCw className="size-3.5 text-slate-500" />
            <span>刷新列表</span>
          </DropdownMenuGlassItem>
        )}
      </>
    )

  const handleClearTagSearchDraft = useCallback(() => setTagSearchQuery(''), [setTagSearchQuery])
  const handleSelectTagCategory = useCallback(
    (cat: string) => {
      if (mode === 'local') setLocalTagCategory(cat)
      else setOnlineTagCategory(cat)
    },
    [mode, setLocalTagCategory, setOnlineTagCategory]
  )
  const handleToggleTagFromPanel = useCallback(
    (tag: import('@/lib/api/types').TagChip, fMode: 'include' | 'exclude') => {
      if (mode === 'local') toggleLocalTagFilter(tag, fMode)
      else toggleOnlineTagFilter(tag, fMode)
    },
    [mode, toggleLocalTagFilter, toggleOnlineTagFilter]
  )
  const handleRemoveTagFromPanel = useCallback(
    (id: string) => {
      if (mode === 'local') removeLocalTagFilter(id)
      else removeOnlineTagFilter(id)
    },
    [mode, removeLocalTagFilter, removeOnlineTagFilter]
  )
  const handleClearRecentTagsFromPanel = useCallback(() => {
    if (mode === 'local') clearLocalRecentTags()
    else clearOnlineRecentTags()
  }, [mode, clearLocalRecentTags, clearOnlineRecentTags])
  const handleNotifyFromPanel = useCallback(
    (msg: string, opts?: { undoLabel?: string; onUndo?: () => void }) => showToast(msg, opts),
    [showToast]
  )

  return (
    <div id="app" className="relative size-full overflow-hidden bg-[var(--im-bg)]">
      {/* Frameless Top Resize Strips */}
      <WindowResizeEdges />

      {/* Top 50px Single-Row Bar: Filename Search normally; auto-expands into Tag Search in Tag Browse */}
      <TopBar
        mode={mode}
        title={headerTitle}
        countText={headerCount}
        showBack={canGoBack}
        onBack={handleBack}
        onScrollTop={scrollToTop}
        activeIncludeTags={
          showTopBarActiveFilters ? (mode === 'local' ? localInclude : onlineInclude) : undefined
        }
        activeExcludeTags={
          showTopBarActiveFilters ? (mode === 'local' ? localExclude : onlineExclude) : undefined
        }
        onRemoveActiveTag={(id) =>
          mode === 'local' ? removeLocalTagFilter(id) : removeOnlineTagFilter(id)
        }
        onFlipActiveTag={(tag, isExc) =>
          mode === 'local' ? flipLocalTagFilter(tag, isExc) : flipOnlineTagFilter(tag, isExc)
        }
        onToggleActiveTagHyponyms={mode === 'online' ? toggleOnlineTagHyponyms : undefined}
        siteStatuses={mode === 'online' ? onlineNotices : undefined}
        noticeScope={onlineGallery.feedScopeKey}
        retryBusy={onlineGallery.loadingMore || onlineGallery.refreshing}
        onRetrySite={mode === 'online' ? (site) => void onlineGallery.retrySite(site) : undefined}
        onBookmarkActiveTag={async (tag, resolvedMeta) => {
          if (mode === 'local') {
            try {
              const meta = resolvedMeta ?? (await resolveLocalTagMeta(tag.id))
              if (!meta) {
                showToast(`未找到标签「${tag.name}」的本地记录`)
                return
              }
              const nextVersion = await applyBookmarkTag(meta)
              notifyLocalTagBookmarkChanged({
                id: meta.id,
                bookmarked: !meta.bookmarked,
                version: nextVersion ?? meta.version + 1,
              })
              showToast(
                meta.bookmarked
                  ? `已取消收藏标签「${tag.name}」`
                  : `已收藏并置顶标签「${tag.name}」`
              )
            } catch (err) {
              showToast((err as Error).message || '收藏标签失败')
            }
          } else {
            await onlineTags.toggleBookmark(tag)
          }
        }}
        isActiveTagBookmarked={(tag) => (mode === 'online' ? onlineTags.isBookmarked(tag) : false)}
        onGlobalExcludeActiveTag={(tag) => {
          if (mode === 'local') {
            const added = toggleLocalGlobalExclude({ id: tag.id, name: tag.name, raw: tag.raw })
            showToast(
              added ? `已全局排除标签「${tag.name}」` : `已取消全局排除「${tag.name}」`,
              added
                ? {
                    undoLabel: '撤销',
                    onUndo: () => {
                      toggleLocalGlobalExclude({ id: tag.id, name: tag.name, raw: tag.raw })
                    },
                  }
                : undefined
            )
          } else {
            void onlineTags.toggleGlobalExclude(tag)
          }
        }}
        isActiveTagGloballyExcluded={(tag) =>
          mode === 'local'
            ? localGlobalExclude.some((t) => normTagKey(t.id) === normTagKey(tag.id))
            : Boolean(onlineTags.excludedTerm(tag))
        }
        onClearActiveTags={() => (mode === 'local' ? clearLocalFilters() : clearOnlineFilters())}
        sortOptions={showTopBarActiveFilters ? topBarSortOptions : undefined}
        currentSort={mode === 'local' ? localSort : onlineSort}
        onSelectSort={(val) => {
          if (mode === 'local') handleSelectLocalSort(val as LocalSort)
          else setOnlineSort(val as OnlineSort)
        }}
        searchOpen={searchBarOpen}
        searchQuery={mode === 'local' ? localQuery : onlineQuery}
        onSearchOpenChange={setSearchBarOpen}
        onSearchQueryChange={(q) => (mode === 'local' ? setLocalQuery(q) : setOnlineQuery(q))}
        tagSearchMode={tagPanelActive}
        tagSearchTargetWidth={tagGridWidth}
        tagSearchQuery={tagSearchQuery}
        activeTagCategory={mode === 'local' ? localTagCategory : onlineTagCategory}
        onTagSearchQueryChange={setTagSearchQuery}
        onCommitTagSearch={() => tagPanelRef.current?.commitSearch()}
        onBackspaceEmptyTagSearch={() =>
          mode === 'local' ? removeLastLocalTagFilter() : removeLastOnlineTagFilter()
        }
        focusSearchNonce={focusSearchNonce}
        moreMenuContent={moreMenuContent}
        selectMode={mode === 'local' && localSelectMode}
        selectedCount={localSelectedIds.length}
        onSelectAll={() => setLocalSelectedIds(localGallery.items.map((p) => p.id))}
        onCancelSelection={() => setLocalSelectMode(false)}
        loading={onlineChromeLoading}
        loadingLabel={onlineLoadingLabel}
        hidden={viewerHidesChrome}
      />

      {/* Main Scrollable Viewport (aligned cleanly under TopBar) */}
      <main
        id="scroller"
        ref={scrollerRef}
        tabIndex={-1}
        className="scrollbar-hide absolute inset-0 overflow-x-hidden overflow-y-auto outline-none"
      >
        {/* LOCAL MODE VIEWS */}
        {mode === 'local' && isLocalGrid && !keepFoldersVisible && (
          localGallery.showSkeleton ? (
            <OnlineMasonrySkeleton
              scrollerRef={scrollerRef}
              density={prefs.density}
              customColumns={prefs.columns}
              paddingTop={58}
              paddingBottom={76}
              gutter={6}
              insetX={12}
              insetRight={wallInsetRight}
            />
          ) : localGallery.items.length === 0 && !localGallery.loading ? (
            <m.div
              key={`local-empty-${localPage}-${localScopeFolder}`}
              initial={prefs.reduceMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              style={{ paddingRight: tagPanelActive ? totalTagCanvasWidth : 0 }}
              className="flex h-full min-h-[70vh] flex-col items-center justify-center gap-3 px-6 text-center transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
            >
              <div className="glass-card flex size-14 items-center justify-center rounded-2xl text-slate-400">
                <FolderOpen className="size-6" />
              </div>
              <p className="text-sm font-medium text-slate-700">
                {localGallery.error
                  ? localGallery.error
                  : hasActiveLocalFilter
                    ? '当前筛选条件下没有匹配的照片'
                    : localPage === 'trash'
                      ? '回收站是空的'
                      : localPage === 'favorites'
                        ? '还没有收藏任何照片'
                        : '还没有导入照片文件夹'}
              </p>
              {!hasActiveLocalFilter && localPage === 'photos' && (
                <ButtonGlass variant="default" size="sm" onClick={() => openSettings('library')}>
                  导入照片文件夹
                </ButtonGlass>
              )}
              {hasActiveLocalFilter && (
                <ButtonGlass
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setLocalQuery('')
                    clearLocalFilters()
                  }}
                >
                  清空筛选条件
                </ButtonGlass>
              )}
            </m.div>
          ) : (
            <m.div
              key="local-grid-shell"
              initial={prefs.reduceMotion ? false : { opacity: 0.92, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              <VirtualMasonry
                ref={masonryRef}
                items={localMasonryItems}
                scrollerRef={scrollerRef}
                density={prefs.density}
                customColumns={prefs.columns}
                onColumnsChange={handleColumnsChange}
                hasMore={localGallery.hasMore}
                loadingMore={localGallery.loading || localGallery.loadingMore}
                onEndReached={() => void localGallery.loadMore()}
                scopeKey={localGallery.itemsScopeKey}
                scopeScrollTop={targetScopeScrollTop}
                animateScopeSwap={!tagPanelActive}
                paddingTop={58}
                gutter={6}
                insetX={12}
                insetRight={wallInsetRight}
                renderItem={(box) => (
                  <LocalPhotoCard
                    photo={box.item.photo}
                    selectMode={localSelectMode}
                    selected={selectedIdSet.has(box.item.photo.id)}
                    hoverMotionEnabled={!prefs.reduceMotion}
                    onOpen={openLocalPhotoInViewer}
                    onToggleSelect={handleToggleSelectLocal}
                    onContextMenu={openLocalContextMenu}
                  />
                )}
              />
            </m.div>
          )
        )}

        {mode === 'local' && (localPage === 'folders' || keepFoldersVisible) && (
          <FoldersWorkspace
            query={localQuery}
            refreshTick={localRefreshTick}
            onOpenFolder={(id, title) => {
              const curTop = scrollerRef.current?.scrollTop ?? 0
              setOpeningFolder(id)
              prepareScrollSwitch(buildLocalScrollKey('photos', id))
              enterLocalFolder(id, title, { scrollTop: curTop })
            }}
            onOpenSettingsImport={() => openSettings('library')}
          />
        )}

        {/* ONLINE MODE VIEWS */}
        {mode === 'online' && isOnlineGrid && (
          waitingForFavorites && !slowFavorites ? null : showOnlineSkeleton ? (
            <OnlineMasonrySkeleton
              scrollerRef={scrollerRef}
              density={prefs.density}
              customColumns={prefs.columns}
              paddingTop={58}
              paddingBottom={76}
              gutter={6}
              insetX={12}
              insetRight={wallInsetRight}
            />
          ) : onlineGallery.items.length === 0 &&
            !onlineGallery.loading &&
            !onlineGallery.isCrossTabLoading &&
            !onlineGallery.isScopeTransitioning ? (
            <m.div
              key={`online-empty-${onlineTab}`}
              initial={prefs.reduceMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              style={{ paddingRight: tagPanelActive ? totalTagCanvasWidth : 0 }}
              className="flex h-full min-h-[70vh] flex-col items-center justify-center gap-3 px-6 text-center transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
            >
              <div className="glass-card flex size-14 items-center justify-center rounded-2xl text-slate-400">
                {onlineTab === 'history' ? (
                  <Clock className="size-6" />
                ) : (
                  <Globe className="size-6" />
                )}
              </div>
              <p role="status" className="max-w-md text-sm font-medium text-slate-700">
                {onlineGallery.error
                  ? onlineGallery.error
                  : onlineTab === 'history'
                    ? onlineHistory.length > 0
                      ? '当前搜索条件下没有匹配的历史浏览记录'
                      : '本次打开程序后还没有浏览过在线作品'
                    : onlineTab === 'rank' && onlineGallery.noRankingSource
                      ? '当前图源不提供排行，请切换至已启用的 Pixiv、Danbooru 或 Yande.re'
                      : onlineTab === 'favorites'
                        ? '暂无已归档的在线收藏作品'
                        : emptyFeedMessage(onlineNotices, hasSearch)}
              </p>
              {onlineTab !== 'history' && (
                <div className="flex items-center gap-2">
                  {retryableSite && (
                    <ButtonGlass variant="secondary" size="sm" disabled={onlineGallery.loadingMore}
                      onClick={() => void onlineGallery.retrySite(retryableSite.site)}>
                      {retryableSite.status === 'scan_paused' ? '继续搜索' : '重试'} {ONLINE_SITES[retryableSite.site]}
                    </ButtonGlass>
                  )}
                  {hasSearch && <ButtonGlass variant="secondary" size="sm" onClick={clearOnlineFilters}>清空筛选</ButtonGlass>}
                  {onlineGallery.error && <ButtonGlass variant="secondary" size="sm" onClick={bumpOnlineRefresh}>重试</ButtonGlass>}
                  {(onlineGallery.error || onlineNotices.some((s) => s.status === 'error')) ? (
                    <ButtonGlass variant="ghost" size="sm" onClick={() => openSettings('network')}>账号与网络</ButtonGlass>
                  ) : onlineTab !== 'favorites' && !onlineGallery.hasMore && !onlineGallery.loadingMore && (
                    <ButtonGlass variant="ghost" size="sm" onClick={() => openSettings('online')}>图源与筛选</ButtonGlass>
                  )}
                </div>
              )}
            </m.div>
          ) : (
            <m.div
              key="online-grid-shell"
              initial={prefs.reduceMotion ? false : { opacity: 0.92, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              <VirtualMasonry
                ref={masonryRef}
                wallId="ol-wall"
                keepFirstScreen
                items={onlineMasonryItems}
                scrollerRef={scrollerRef}
                density={prefs.density}
                customColumns={prefs.columns}
                onColumnsChange={handleColumnsChange}
                hasMore={onlineGallery.hasMore}
                loadingMore={onlineGallery.loading || onlineGallery.refreshing || onlineGallery.loadingMore}
                onEndReached={() => void onlineGallery.loadMore()}
                scopeKey={onlineGallery.itemsScopeKey}
                scopeScrollTop={targetScopeScrollTop}
                revealOnMount={onlineRevealFromSkeleton}
                animateScopeSwap={!tagPanelActive}
                paddingTop={58}
                gutter={6}
                insetX={12}
                insetRight={wallInsetRight}
                renderItem={({ item }) => (
                  <OnlineWorkCard
                    work={item.work}
                    hoverMotionEnabled={onlineGallery.cfg.hoverMotion !== false && !prefs.reduceMotion}
                    downloading={onlineGallery.downloadingKeys.has(item.key)}
                    onRecoverMedia={onlineTab === 'history' ? onlineGallery.recoverHistoryMedia : undefined}
                    onOpen={openOnlineWorkInViewer}
                    onSave={onlineGallery.saveWork}
                    onToggleFavorite={onlineGallery.toggleFavoriteWork}
                  />
                )}
              />
            </m.div>
          )
        )}

        {isOnlineGrid && onlineGallery.items.length > 0 && (onlineGallery.loadingMore || !onlineGallery.hasMore) &&
          onlineTab !== 'favorites' && onlineTab !== 'history' && !onlineGallery.loading && !onlineGallery.refreshing && (
          <div role="status" style={{ paddingRight: tagPanelActive ? totalTagCanvasWidth : 0 }}
            className="flex items-center justify-center gap-2 pb-[86px] text-xs text-slate-500">
            {onlineGallery.loadingMore ? '正在查找更多作品…'
              : onlineNotices.some((s) => s.nextRetryAt && s.status !== 'paused_budget') ? '正在等待图源恢复，将自动继续'
              : onlineNotices.some((s) => s.status === 'paused_budget' && s.nextRetryAt) ? '暂未找到新匹配，稍后自动继续…'
              : retryableSite ? (
                <>
                  <span>{retryableSite.status === 'scan_paused' ? '连续多轮没有新匹配，已暂停' : '部分图源未能继续加载'}</span>
                  <button type="button" className="py-1 text-sky-700 hover:underline"
                    onClick={() => void onlineGallery.retrySite(retryableSite.site)}>
                    {retryableSite.status === 'scan_paused' ? '继续搜索' : '重试'} {ONLINE_SITES[retryableSite.site]}
                  </button>
                </>
              ) : onlineGallery.limitedByCoverage ? '已按标签匹配比例展示，减少条件可查看更多作品' : '没有更多作品了'}
          </div>
        )}
      </main>

      {/* Soft-Yield Veil for In-Place Online Period/Filter/Refresh Transitions */}
      <div
        aria-hidden="true"
        data-online-yield-veil={onlineYieldVeilMode}
        className={
          prefs.reduceMotion
            ? 'pointer-events-none fixed inset-0 z-10 bg-[#f5f6f9]'
            : onlineYieldVeilMode === 'none'
              ? 'pointer-events-none fixed inset-0 z-10 bg-[#f5f6f9] transition-opacity duration-220 ease-[cubic-bezier(0.22,1,0.36,1)]'
              : 'pointer-events-none fixed inset-0 z-10 bg-[#f5f6f9] transition-opacity duration-240 ease-[cubic-bezier(0.22,1,0.36,1)]'
        }
        style={{
          opacity:
            onlineYieldVeilMode === 'soft'
              ? 0.18
              : onlineYieldVeilMode === 'subtle'
                ? 0.08
                : 0,
        }}
      />

      {/* Overlay Floating Thin Scrollbar (rides smoothly in the 14px channel beside the open Tag Canvas) */}
      <FloatingScrollbar
        scrollerRef={scrollerRef}
        contentVersion={`${mode}-${localPage}-${onlineTab}-${tagPanelActive ? 1 : 0}-${localGallery.items.length}-${onlineGallery.items.length}`}
        rightShift={tagPanelActive ? totalTagCanvasWidth - 15 : 0}
        reduceMotion={prefs.reduceMotion}
        hidden={viewerHidesChrome}
      />

      {/* Open, Borderless Visual Tag Canvas (Tag Stream + Far-Right Fixed 13-Category Strip) */}
      <TagFilterPanel
        ref={tagPanelRef}
        open={tagPanelActive}
        inactive={viewerHidesChrome}
        tagGridWidth={tagGridWidth}
        catRailWidth={catRailWidth}
        mode={mode}
        scopeFolder={localScopeFolder}
        onlineSite={mode === 'online' ? onlineSiteFilter : ''}
        onlineScope={mode === 'online' ? onlineTagContentScope : ''}
        onlineBookmarked={mode === 'online' ? onlineGallery.cfg.bookmarkedTags : undefined}
        onlineActions={mode === 'online' ? onlineTags : undefined}
        onlinePanelTab={mode === 'online' ? onlineTagPanelTab : 'catalog'}
        onSelectOnlinePanelTab={mode === 'online' ? setOnlineTagPanelTab : undefined}
        onlineRelatedIndex={mode === 'online' ? onlineGallery.relatedIndex : null}
        onlineLoadedCount={mode === 'online' ? onlineGallery.items.length : 0}
        onlineHasMoreWorks={mode === 'online' ? onlineGallery.hasMore : false}
        onLoadMoreOnlineWorks={
          mode === 'online' ? () => void onlineGallery.loadMore() : undefined
        }
        onAddOnlineOrBranch={
          mode === 'online'
            ? (tag) => {
                addOnlineOrBranch(tag)
                showToast(`已将「${tag.name}」加入任选组`)
              }
            : undefined
        }
        include={mode === 'local' ? localInclude : onlineInclude}
        exclude={mode === 'local' ? localExclude : onlineExclude}
        recentTags={mode === 'local' ? localRecentTags : onlineRecentTags}
        activeCategory={mode === 'local' ? localTagCategory : onlineTagCategory}
        searchDraft={tagSearchQuery}
        onClearSearchDraft={handleClearTagSearchDraft}
        onSelectCategory={handleSelectTagCategory}
        onToggleTag={handleToggleTagFromPanel}
        onRemoveTag={handleRemoveTagFromPanel}
        onClearRecentTags={handleClearRecentTagsFromPanel}
        onNotify={handleNotifyFromPanel}
      />

      {/* Symmetric Bottom Navigation Dock with Liquid-Glass "标签浏览" Merge Morph */}
      <BottomDock
        mode={mode}
        onToggleMode={() => {
          const nextMode = mode === 'local' ? 'online' : 'local'
          if (nextMode === 'local' && localGallery.needsReload) {
            setReturningToLocal(true)
            return
          }
          const nextKey =
            nextMode === 'local'
              ? buildLocalScrollKey(localPage, localScopeFolder)
              : buildOnlineScrollKey(
                  onlineTab,
                  onlinePeriod,
                  onlineArtistSite,
                  onlineArtistId || onlineArtistTag,
                  onlineRelated?.site || '',
                  onlineRelated?.remote || ''
                )
          prepareScrollSwitch(nextKey)
          setMode(nextMode)
        }}
        primaryTab={dockPrimaryTab}
        trailingTabs={dockTrailingTabs}
        activeTab={mode === 'local' ? localPage : onlineTab}
        tagBrowseActive={mode === 'local' ? localTagBrowseActive : onlineTagBrowseActive}
        activeTagFilterCount={activeTagFilterCount}
        onSelectTab={(id) => {
          if (mode === 'local') {
            const atRoot =
              id === localPage && !localScopeFolder && localTrail.length === 0 && !localTagBrowseActive
            if (atRoot) {
              scrollToTop()
              return
            }
            prepareScrollSwitch(buildLocalScrollKey(id as LocalPage, ''))
            setLocalPage(id as LocalPage)
          } else {
            const atRoot =
              id === onlineTab &&
              !onlineArtistName &&
              !onlineRelated &&
              onlineTrail.length === 0 &&
              !onlineTagBrowseActive
            if (atRoot) {
              scrollToTop()
              return
            }
            const nextTab = id as OnlineTab
            prepareScrollSwitch(buildOnlineScrollKey(nextTab, onlinePeriod, '', '', '', ''))
            setOnlineTab(nextTab)
          }
        }}
        onToggleTagBrowse={() => {
          const curTop = scrollerRef.current?.scrollTop ?? 0
          if (mode === 'local') {
            if (localTagBrowseActive) {
              handleCloseTagPanel()
            } else {
              if (localPage !== 'photos') {
                prepareScrollSwitch(buildLocalScrollKey('photos', localScopeFolder))
              }
              openLocalTagBrowse({ scrollTop: curTop, fromDock: true })
            }
          } else {
            if (onlineTagBrowseActive) {
              handleCloseTagPanel()
            } else {
              if (onlineTab !== 'discover' || onlineArtistName || onlineRelated) {
                prepareScrollSwitch(buildOnlineScrollKey('discover', onlinePeriod, '', '', '', ''))
              }
              openOnlineTagBrowse({ scrollTop: curTop, fromDock: true })
            }
          }
        }}
        onOpenSettings={() => openSettings()}
        settingsActiveDot={backgroundBusy}
        selectMode={mode === 'local' && localSelectMode}
        selectedCount={localSelectedIds.length}
        isTrashPage={localPage === 'trash'}
        allSelectedFavorited={allSelectedFav}
        onBatchFavorite={() => {
          void localGallery.toggleFavorite(selectedPhotos)
          setLocalSelectMode(false)
        }}
        onBatchTrashOrRestore={() => {
          if (localPage === 'trash') void localGallery.restorePhotos(selectedPhotos)
          else void localGallery.trashPhotos(selectedPhotos)
          setLocalSelectMode(false)
        }}
        hidden={viewerHidesChrome}
      />

      {/* Right-Click Context Menu for Local Cards */}
      <PhotoContextMenu
        menu={contextMenu}
        isTrash={localPage === 'trash'}
        onClose={() => setContextMenu(null)}
        onOpen={(photo) => openLocalPhotoInViewer(photo, null, false)}
        onPlay={(photo) => openLocalPhotoInViewer(photo, null, true)}
        onFavorite={(photos) => void localGallery.toggleFavorite(photos)}
        onTrashOrRestore={(photos) => {
          if (localPage === 'trash') void localGallery.restorePhotos(photos)
          else {
            void localGallery.trashPhotos(photos)
            setLocalSelectMode(false)
          }
        }}
        onSystemRecycle={(photo) => {
          setSystemRecycle(photo)
          setRecycleDialogOpen(true)
        }}
      />

      {/* Rebuilt Photo Viewer */}
      <PhotoViewer
        onlineTags={onlineTags}
        onToggleFavorite={async (item) => {
          if (item.mode === 'local' && item.localPhoto) {
            await localGallery.toggleFavorite([item.localPhoto])
          } else if (item.onlineWork) {
            await onlineGallery.toggleFavoriteWork(item.onlineWork)
          }
        }}
        onTrashOrRestore={async (item) => {
          if (!item.localPhoto) return
          if (item.trashed) await localGallery.restorePhotos([item.localPhoto])
          else await localGallery.trashPhotos([item.localPhoto])
        }}
        onDownloadOnline={async (item, pages) => {
          if (item.onlineWork) await onlineGallery.saveWork(item.onlineWork, pages)
        }}
        onJumpFilterTag={(tag, targetMode) => {
          const curTop = scrollerRef.current?.scrollTop ?? 0
          if (targetMode === 'online') {
            prepareScrollSwitch(buildOnlineScrollKey('discover', onlinePeriod, '', '', '', ''))
            browseOnlineWithTag(tag, 'include', { openPanel: true, scrollTop: curTop })
          } else {
            prepareScrollSwitch(buildLocalScrollKey('photos', localScopeFolder))
            browseLocalWithTag(tag, 'include', { openPanel: true, scrollTop: curTop })
          }
        }}
        onToggleFilterTag={(tag, targetMode, currentlyFiltered) => {
          if (targetMode === 'online') {
            if (currentlyFiltered) removeOnlineTagFilter(tag.id)
            else toggleOnlineTagFilter(tag, 'include', { stayInPage: true })
          } else {
            if (currentlyFiltered) removeLocalTagFilter(tag.id)
            else toggleLocalTagFilter(tag, 'include', { stayInPage: true })
          }
        }}
        onOpenActiveFilteredWall={(targetMode) => {
          const curTop = scrollerRef.current?.scrollTop ?? 0
          if (targetMode === 'online') {
            if (onlineTab !== 'discover' || onlineArtistName || onlineRelated) {
              prepareScrollSwitch(buildOnlineScrollKey('discover', onlinePeriod, '', '', '', ''))
            }
            openOnlineTagBrowse({ scrollTop: curTop, fromDock: false })
          } else {
            if (localPage !== 'photos') {
              prepareScrollSwitch(buildLocalScrollKey('photos', localScopeFolder))
            }
            openLocalTagBrowse({ scrollTop: curTop, fromDock: false })
          }
        }}
        onOpenArtist={(artistId, artistName, opts) => {
          const curTop = scrollerRef.current?.scrollTop ?? 0
          const artistSite = opts?.site || (artistId > 0 ? 'pixiv' : '')
          prepareScrollSwitch(
            buildOnlineScrollKey('discover', onlinePeriod, artistSite, artistId || opts?.artistTag || '', '', '')
          )
          enterOnlineArtist(artistId, artistName, { ...opts, scrollTop: curTop })
        }}
        onOpenRelated={(target) => {
          const curTop = scrollerRef.current?.scrollTop ?? 0
          prepareScrollSwitch(
            buildOnlineScrollKey('discover', onlinePeriod, '', '', target.site, target.remote)
          )
          enterOnlineRelated(target, { scrollTop: curTop })
        }}
        onLocalPhotoUpdated={(updated) => localGallery.updateLocalPhotoInList(updated)}
        onScrollWallToKey={(key, opts) =>
          masonryRef.current?.scrollToKey(key, opts) ?? false
        }
      />

      {/* 8-Tab Frosted Glass Settings Modal */}
      <SettingsModal
        onlineCfg={onlineGallery.cfg}
        downloads={onlineGallery.downloads.tasks}
        reloadDownloads={onlineGallery.downloads.reload}
        onOnlineCfgChange={onlineGallery.setCfg}
      />

      {/* First-Time Online Browsing Consent Modal */}
      <ModalGlassRoot
        open={onlineAwaitingConsent}
        onOpenChange={(open) => {
          if (!open) {
            prepareScrollSwitch(buildLocalScrollKey(localPage, localScopeFolder))
            setMode('local')
          }
        }}
      >
        <ModalGlassContent showCloseButton={false} className="w-[min(440px,calc(100vw-32px))] p-5">
          <ModalGlassTitle className="text-base font-semibold text-slate-900">
            启用在线图库浏览？
          </ModalGlassTitle>
          <ModalGlassDescription className="mt-2 space-y-2 text-xs leading-relaxed text-slate-600">
            <p>
              在线模式将直连或通过代理访问 Pixiv、Danbooru、Yande.re 与 Safebooru 获取作品与缩略图；保存的作品会归档到您指定的 imTageOL 目录。
            </p>
            <p className="text-slate-500">
              不会上传任何本地图片文件或本机路径；登录 Pixiv 后，收藏操作可能与账号同步。
            </p>
          </ModalGlassDescription>
          <div className="mt-5 flex justify-end gap-2">
            <ButtonGlass
              variant="ghost"
              size="sm"
              onClick={() => {
                prepareScrollSwitch(buildLocalScrollKey(localPage, localScopeFolder))
                setMode('local')
              }}
            >
              返回本地
            </ButtonGlass>
            <ButtonGlass variant="default" size="sm" onClick={() => void onlineGallery.confirmConsent()}>
              确认并进入在线图库
            </ButtonGlass>
          </div>
        </ModalGlassContent>
      </ModalGlassRoot>

      <ConfirmDialogGlass
        open={recycleDialogOpen}
        title="移至 Windows 回收站？"
        description={`原文件「${systemRecycle?.title || ''}」将从硬盘原文件夹移至系统回收站。`}
        confirmLabel="移动原文件"
        onCancel={() => setRecycleDialogOpen(false)}
        onConfirm={() => {
          if (systemRecycle) void localGallery.systemRecyclePhoto(systemRecycle)
          setRecycleDialogOpen(false)
        }}
      />

      {/* Transient Density HUD & Bottom Toast with Undo */}
      <DensityHud columns={densityHudCols} />
      <ToastBanner
        toast={toast}
        tone={viewer ? 'dark' : 'light'}
        onDismiss={dismissToast}
      />
    </div>
  )
}
