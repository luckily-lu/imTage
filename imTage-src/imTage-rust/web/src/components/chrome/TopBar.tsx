import * as React from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  ArrowLeft,
  ArrowUpDown,
  Ban,
  Bookmark,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Minus,
  MoreHorizontal,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import {
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
  TooltipGlass,
} from '@/components/glass'
import { ImtageMark } from './ImtageMark'
import { LinearBlur } from './LinearBlur'
import {
  WinCloseIcon,
  WinMaxIcon,
  WinMinIcon,
  WinRestoreIcon,
} from './WindowControlIcons'
import { resolveLocalTagMeta } from '@/lib/api/local'
import { ONLINE_SITES } from '@/lib/api/online'
import type { OnlineSite, OnlineSiteStatusEntry, TagChip } from '@/lib/api/types'
import { desktopWindow } from '@/lib/ipc'
import { useWindowControlsCapsuleDrag, useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { useWindowState } from '@/lib/hooks/useWindowState'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface TopBarSortOption {
  value: string
  label: string
}

export interface TopBarProps {
  mode: 'local' | 'online'
  title: string
  countText?: string
  showBack?: boolean
  onBack?: () => void
  onScrollTop?: () => void
  /** Scheme D: Interactive top-left active tag chips + sort cycler + clear */
  activeIncludeTags?: TagChip[]
  activeExcludeTags?: TagChip[]
  onRemoveActiveTag?: (id: string) => void
  onFlipActiveTag?: (tag: TagChip, currentlyExcluded: boolean) => void
  onToggleActiveTagHyponyms?: (id: string) => void
  siteStatuses?: OnlineSiteStatusEntry[]
  onRetrySite?: (site: OnlineSite) => void
  onBookmarkActiveTag?: (tag: TagChip, resolvedMeta?: { id: string; version: number; bookmarked: boolean } | null) => Promise<void> | void
  isActiveTagBookmarked?: (tag: TagChip) => boolean
  onGlobalExcludeActiveTag?: (tag: TagChip) => void
  isActiveTagGloballyExcluded?: (tag: TagChip) => boolean
  onClearActiveTags?: () => void
  sortOptions?: TopBarSortOption[]
  currentSort?: string
  onSelectSort?: (value: string) => void
  searchOpen: boolean
  searchQuery: string
  onSearchOpenChange: (open: boolean) => void
  onSearchQueryChange: (q: string) => void
  /** When Tag Browse is open, TopBar's search box auto-expands & aligns exactly to tagGridWidth */
  tagSearchMode?: boolean
  tagSearchTargetWidth?: number
  tagSearchQuery?: string
  activeTagCategory?: string
  onTagSearchQueryChange?: (q: string) => void
  onCommitTagSearch?: () => void
  onBackspaceEmptyTagSearch?: () => void
  focusSearchNonce?: number
  moreMenuContent: React.ReactNode
  moreBadgeTone?: 'none' | 'warn' | 'danger'
  selectMode?: boolean
  selectedCount?: number
  onSelectAll?: () => void
  onCancelSelection?: () => void
  loading?: boolean
  loadingLabel?: string
  hidden?: boolean
}

const ICON_OUT_TRANSITION = {
  duration: 0.08,
  delay: 0,
  ease: [0.4, 0, 1, 1] as const,
}

const ICON_IN_TRANSITION = {
  duration: 0.13,
  delay: 0.055,
  ease: [0.22, 1, 0.36, 1] as const,
}

function chipVisualUnits(text: string): number {
  let u = 0
  for (const ch of text) {
    u += ch.charCodeAt(0) <= 0x7f ? 0.56 : 1
  }
  return u
}

export function TopBar({
  mode,
  title,
  countText,
  showBack,
  onBack,
  onScrollTop,
  activeIncludeTags = [],
  activeExcludeTags = [],
  onRemoveActiveTag,
  onFlipActiveTag,
  onToggleActiveTagHyponyms,
  siteStatuses = [],
  onRetrySite,
  onBookmarkActiveTag,
  isActiveTagBookmarked,
  onGlobalExcludeActiveTag,
  isActiveTagGloballyExcluded,
  onClearActiveTags,
  sortOptions,
  currentSort,
  onSelectSort,
  searchOpen,
  searchQuery,
  onSearchOpenChange,
  onSearchQueryChange,
  tagSearchMode = false,
  tagSearchTargetWidth,
  tagSearchQuery = '',
  activeTagCategory = '',
  onTagSearchQueryChange,
  onCommitTagSearch,
  onBackspaceEmptyTagSearch,
  focusSearchNonce = 0,
  moreMenuContent,
  moreBadgeTone = 'none',
  selectMode = false,
  selectedCount = 0,
  onSelectAll,
  onCancelSelection,
  loading = false,
  loadingLabel = '加载中',
  hidden = false,
}: TopBarProps) {
  const dragHandlers = useWindowDragHandlers()
  const winControlsDrag = useWindowControlsCapsuleDrag()
  const { maximized, fullscreen } = useWindowState()
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)
  const settingsOpen = useAppStore((s) => s.settings.open)
  const tipsDisabled = settingsOpen || hidden
  const [handleHovered, setHandleHovered] = React.useState(false)
  const [handlePressed, setHandlePressed] = React.useState(false)
  const [beamPhase, setBeamPhase] = React.useState<'idle' | 'active' | 'finishing'>(
    loading ? 'active' : 'idle'
  )
  const [draft, setDraft] = React.useState(searchQuery)
  const [composing, setComposing] = React.useState(false)
  const [filterPopoverOpen, setFilterPopoverOpen] = React.useState(false)
  const [chipMenu, setChipMenu] = React.useState<{
    tag: TagChip
    excluded: boolean
    x: number
    y: number
  } | null>(null)
  const [chipMenuMeta, setChipMenuMeta] = React.useState<{
    tagId: string
    id: string
    version: number
    bookmarked: boolean
  } | null>(null)
  const [viewportWidth, setViewportWidth] = React.useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )
  const searchWrapRef = React.useRef<HTMLDivElement>(null)
  const searchClusterRef = React.useRef<HTMLDivElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const activeFiltersWrapRef = React.useRef<HTMLDivElement>(null)
  const debounceTimerRef = React.useRef<number>(0)
  const prevLoadingRef = React.useRef(loading)
  const loadingStartedAtRef = React.useRef<number>(loading ? performance.now() : 0)

  React.useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize, { passive: true })
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const combinedActiveTags = React.useMemo(
    () => [
      ...activeIncludeTags.map((tag) => ({ tag, excluded: false })),
      ...activeExcludeTags.map((tag) => ({ tag, excluded: true })),
    ],
    [activeIncludeTags, activeExcludeTags]
  )
  const showActiveFilters = !selectMode && combinedActiveTags.length > 0

  const { inlineActiveTags, overflowActiveCount } = React.useMemo(() => {
    if (combinedActiveTags.length === 0) {
      return { inlineActiveTags: [] as Array<{ tag: TagChip; excluded: boolean }>, overflowActiveCount: 0 }
    }
    const maxCount = viewportWidth >= 1480 ? 3 : viewportWidth >= 1120 ? 2 : 1
    const maxUnits = viewportWidth >= 1480 ? 15 : viewportWidth >= 1120 ? 10 : 7
    const picked: Array<{ tag: TagChip; excluded: boolean }> = []
    let usedUnits = 0
    for (const item of combinedActiveTags) {
      const units = Math.min(7.5, chipVisualUnits(item.tag.name) + (item.excluded ? 0.8 : 0))
      if (picked.length === 0) {
        picked.push(item)
        usedUnits += units
        continue
      }
      if (picked.length >= maxCount || usedUnits + units + 1.5 > maxUnits) break
      picked.push(item)
      usedUnits += units + 1.5
    }
    return {
      inlineActiveTags: picked,
      overflowActiveCount: Math.max(0, combinedActiveTags.length - picked.length),
    }
  }, [combinedActiveTags, viewportWidth])

  React.useEffect(() => {
    if (!showActiveFilters || overflowActiveCount === 0 || hidden) {
      setFilterPopoverOpen(false)
    }
  }, [showActiveFilters, overflowActiveCount, hidden])

  React.useEffect(() => {
    if (hidden || settingsOpen || selectMode) {
      setChipMenu(null)
    }
  }, [hidden, settingsOpen, selectMode, mode])

  // Resolve fresh local tag bookmark/version metadata whenever the TopBar filter chip menu opens
  React.useEffect(() => {
    if (!chipMenu || mode !== 'local') {
      setChipMenuMeta(null)
      return
    }
    const ac = new AbortController()
    const tagId = chipMenu.tag.id
    resolveLocalTagMeta(tagId, ac.signal)
      .then((meta) => {
        if (!ac.signal.aborted && meta) {
          setChipMenuMeta({ tagId, ...meta })
        }
      })
      .catch(() => {})
    return () => ac.abort()
  }, [chipMenu, mode])

  const openChipMenu = React.useCallback(
    (e: React.MouseEvent, tag: TagChip, excluded: boolean) => {
      e.preventDefault()
      e.stopPropagation()
      setChipMenu({ tag, excluded, x: e.clientX, y: e.clientY })
    },
    []
  )

  const chipMenuBookmarked = React.useMemo(() => {
    if (!chipMenu) return false
    if (mode === 'local') {
      return chipMenuMeta?.tagId === chipMenu.tag.id ? chipMenuMeta.bookmarked : false
    }
    return isActiveTagBookmarked ? isActiveTagBookmarked(chipMenu.tag) : false
  }, [chipMenu, mode, chipMenuMeta, isActiveTagBookmarked])

  const chipMenuGloballyExcluded = React.useMemo(() => {
    if (!chipMenu || !isActiveTagGloballyExcluded) return false
    return isActiveTagGloballyExcluded(chipMenu.tag)
  }, [chipMenu, isActiveTagGloballyExcluded])

  React.useEffect(() => {
    if (!filterPopoverOpen) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (activeFiltersWrapRef.current?.contains(target)) return
      setFilterPopoverOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setFilterPopoverOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [filterPopoverOpen])

  const activeSortIdx = React.useMemo(() => {
    if (!sortOptions || sortOptions.length === 0) return -1
    const idx = sortOptions.findIndex((o) => o.value === currentSort)
    return idx >= 0 ? idx : 0
  }, [sortOptions, currentSort])

  const currentSortOpt = activeSortIdx >= 0 && sortOptions ? sortOptions[activeSortIdx] : null
  const nextSortOpt =
    activeSortIdx >= 0 && sortOptions && sortOptions.length > 1
      ? sortOptions[(activeSortIdx + 1) % sortOptions.length]
      : null

  React.useEffect(() => {
    setDraft(searchQuery)
  }, [searchQuery])

  const hasActiveFileSearch = Boolean(searchQuery.trim())
  const searchExpanded = (tagSearchMode || searchOpen) && !selectMode

  // Focus & select when user explicitly opens filename search or presses Ctrl+F / '/'
  React.useEffect(() => {
    if (!searchExpanded) {
      if (searchWrapRef.current) searchWrapRef.current.scrollLeft = 0
      return
    }
    if (!searchOpen || tagSearchMode || selectMode || hidden) return
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 55)
    return () => window.clearTimeout(timer)
  }, [searchExpanded, searchOpen, tagSearchMode, selectMode, hidden])

  // Explicit Ctrl+F / '/' focus request works in BOTH filename mode and Tag Browse mode
  React.useEffect(() => {
    if (!focusSearchNonce || selectMode || hidden) return
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 40)
    return () => window.clearTimeout(timer)
  }, [focusSearchNonce, selectMode, hidden])

  // Collapse filename search gracefully on outside click only when empty (Tag Browse stays open)
  React.useEffect(() => {
    if (!searchOpen || tagSearchMode) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (searchClusterRef.current?.contains(target)) return
      if (!draft.trim() && !searchQuery.trim()) {
        onSearchOpenChange(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [searchOpen, tagSearchMode, draft, searchQuery, onSearchOpenChange])

  React.useEffect(() => () => window.clearTimeout(debounceTimerRef.current), [])

  React.useEffect(() => {
    const wasLoading = prevLoadingRef.current
    prevLoadingRef.current = loading
    if (loading) {
      loadingStartedAtRef.current = performance.now()
      setBeamPhase('active')
      return
    }
    const elapsed = performance.now() - loadingStartedAtRef.current
    if (wasLoading && elapsed >= 100 && !reduceMotion && !hidden) {
      setBeamPhase('finishing')
      const timer = window.setTimeout(() => {
        setBeamPhase('idle')
      }, 360)
      return () => window.clearTimeout(timer)
    }
    setBeamPhase('idle')
  }, [loading, reduceMotion, hidden])

  const commitSearchNow = React.useCallback(
    (value: string) => {
      window.clearTimeout(debounceTimerRef.current)
      onSearchQueryChange(value.trim())
    },
    [onSearchQueryChange]
  )

  const handleFileDraftChange = (next: string) => {
    setDraft(next)
    window.clearTimeout(debounceTimerRef.current)
    const trimmed = next.trim()
    if (!trimmed) {
      if (searchQuery) onSearchQueryChange('')
      return
    }
    // Local SQLite filename search is sub-10ms -> responsive live search.
    // Online mode commits on Enter to avoid spamming upstream APIs per keystroke.
    if (mode === 'local') {
      debounceTimerRef.current = window.setTimeout(() => {
        onSearchQueryChange(trimmed)
      }, 170)
    }
  }

  const showInlineLoading = loading && !selectMode && !hidden
  const inputValue = tagSearchMode ? tagSearchQuery : draft
  const showClearBtn = tagSearchMode ? Boolean(tagSearchQuery) : searchExpanded

  // Unified top-left exit stack: batch selection takes priority over folder/artist back,
  // keeping the ← icon stable with zero flicker when toggling selection inside a folder.
  const isExitAction = selectMode || Boolean(showBack && onBack)
  const brandTooltip = selectMode
    ? '退出批量选择'
    : showBack && onBack
      ? '返回上一级'
      : '回到顶部'

  const handleBrandClick = () => {
    if (selectMode) {
      onCancelSelection?.()
    } else if (showBack && onBack) {
      onBack()
    } else {
      onScrollTop?.()
    }
  }

  return (
    <header
      data-topbar-root="true"
      className={cn(
        'fixed top-0 right-0 left-0 z-30 will-change-transform',
        reduceMotion
          ? 'transition-none duration-0'
          : hidden
            ? 'transition-transform duration-160 ease-out'
            : 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
        hidden ? 'pointer-events-none -translate-y-[72px]' : 'translate-y-0'
      )}
    >
      {/* Balanced Neutral Optical Progressive Blur — blurs BOTH Photo Wall AND Open Tag Canvas seamlessly */}
      <LinearBlur
        className="pointer-events-none absolute inset-x-0 top-0 z-[-1] h-[60px]"
        tint="rgb(245 246 249 / 0.36)"
        steps={8}
        strength={68}
        side="top"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 z-[-1] h-[56px] bg-gradient-to-b from-[#f5f6f9]/44 via-[#f5f6f9]/18 to-transparent"
      />

      {/* Top-Edge 2px Indeterminate Optical Progress Beam */}
      <div
        aria-hidden="true"
        data-topbar-loading-beam={beamPhase}
        className={cn(
          'pointer-events-none absolute top-0 right-0 left-0 z-20 h-[2px] overflow-hidden',
          reduceMotion ? 'transition-none' : 'transition-opacity duration-200',
          beamPhase !== 'idle' && !hidden ? 'opacity-100' : 'opacity-0'
        )}
      >
        {beamPhase === 'active' && (
          <div className="im-top-beam-runner h-full w-[42%] rounded-full" />
        )}
        {beamPhase === 'finishing' && (
          <div className="im-top-beam-finish h-full rounded-full" />
        )}
      </div>

      <div
        className="relative flex h-[50px] items-center justify-between gap-3 px-3.5"
        {...dragHandlers}
      >
        {/* Left: Concentric 34x34 Frosted Brand/Back Tile + Open Title & Scheme D Interactive Filter Bar */}
        <div
          className={cn(
            'flex min-w-0 items-center gap-2.5',
            !fullscreen && 'max-w-[calc(50%-68px)]'
          )}
        >
          <TooltipGlass disabled={tipsDisabled} content={brandTooltip}>
            <button
              type="button"
              data-topbar-brand-btn="true"
              data-brand-state={isExitAction ? 'back' : 'brand'}
              aria-label={brandTooltip}
              onClick={handleBrandClick}
              className="im-topbar-capsule relative flex size-[34px] shrink-0 items-center justify-center overflow-hidden rounded-[11px] text-slate-900/90 transition-[background-color,color,transform,box-shadow] duration-150 hover:bg-white/40 hover:text-slate-950 active:scale-[0.94]"
            >
              <m.span
                aria-hidden={isExitAction}
                initial={false}
                animate={{
                  opacity: isExitAction ? 0 : 1,
                  scale: isExitAction ? 0.8 : 1,
                  x: isExitAction ? -3 : 0,
                }}
                transition={
                  reduceMotion
                    ? { duration: 0 }
                    : isExitAction
                      ? ICON_OUT_TRANSITION
                      : ICON_IN_TRANSITION
                }
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <ImtageMark className="w-[17px] translate-x-[0.5px]" />
              </m.span>

              <m.span
                aria-hidden={!isExitAction}
                initial={false}
                animate={{
                  opacity: isExitAction ? 1 : 0,
                  scale: isExitAction ? 1 : 0.8,
                  x: isExitAction ? 0 : 3,
                }}
                transition={
                  reduceMotion
                    ? { duration: 0 }
                    : isExitAction
                      ? ICON_IN_TRANSITION
                      : ICON_OUT_TRANSITION
                }
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <ArrowLeft className="size-4" />
              </m.span>
            </button>
          </TooltipGlass>

          <div
            ref={activeFiltersWrapRef}
            className="relative flex min-w-0 items-center gap-1.5"
          >
            <TooltipGlass
              disabled={tipsDisabled}
              onlyWhenTruncated
              align="start"
              content={selectMode ? `已选择 ${selectedCount} 项` : title}
            >
              <h1
                data-topbar-title="true"
                className={cn(
                  'truncate text-[15px] font-semibold tracking-tight text-slate-950',
                  showActiveFilters && 'shrink-0 max-w-[128px]'
                )}
              >
                {selectMode ? `已选择 ${selectedCount} 项` : title}
              </h1>
            </TooltipGlass>

            {/* Scheme D: Top-Left Integrated Interactive Active Filter Bar */}
            {showActiveFilters && (
              <div
                data-topbar-active-filters="true"
                data-no-drag="true"
                className="flex min-w-0 items-center gap-1.5"
              >
                <span aria-hidden="true" className="shrink-0 text-xs font-medium text-slate-400">
                  ·
                </span>
                <div className="flex min-w-0 items-center gap-1">
                  <AnimatePresence initial={false} mode="popLayout">
                    {inlineActiveTags.map(({ tag, excluded }) => (
                      <TooltipGlass
                        key={`tb-chip-${excluded ? 'exc' : 'inc'}-${tag.id}`}
                        disabled={tipsDisabled || Boolean(chipMenu)}
                        side="bottom"
                        content={excluded ? `「${tag.name}」排除中` : `「${tag.name}」筛选中`}
                        hint="左键移出筛选 · 右键更多"
                      >
                        <m.button
                          layout={!reduceMotion}
                          initial={reduceMotion ? false : { opacity: 0, scale: 0.86 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.84 }}
                          transition={
                            reduceMotion
                              ? { duration: 0 }
                              : { type: 'spring', stiffness: 500, damping: 32, mass: 0.7 }
                          }
                          type="button"
                          data-topbar-active-chip={tag.id}
                          data-topbar-chip-mode={excluded ? 'exclude' : 'include'}
                          onClick={() => onRemoveActiveTag?.(tag.id)}
                          onContextMenu={(e) => openChipMenu(e, tag, excluded)}
                          className={cn(
                            'inline-flex h-[23px] max-w-[108px] shrink-0 items-center gap-1 rounded-full text-[11px] font-medium transition-[background-color,color,box-shadow,transform] duration-150 active:scale-95',
                            excluded
                              ? 'border border-rose-500/30 bg-rose-500/14 pr-1.5 pl-1.5 text-rose-700 hover:bg-rose-500/22'
                              : 'bg-slate-900/[0.11] pr-1.5 pl-2 text-slate-900 ring-1 ring-inset ring-slate-900/[0.07] hover:bg-slate-900/[0.17] hover:text-slate-950'
                          )}
                        >
                          {excluded && <Minus className="size-2.5 shrink-0" />}
                          <span className="truncate">{tag.name}</span>
                          {tag.includeHyponyms && (
                            <span className="shrink-0 rounded bg-sky-500/20 px-1 text-[9px] font-semibold text-sky-800">
                              含下位
                            </span>
                          )}
                          <X className="size-2.5 shrink-0 opacity-60" />
                        </m.button>
                      </TooltipGlass>
                    ))}
                  </AnimatePresence>

                  {overflowActiveCount > 0 && (
                    <TooltipGlass
                      disabled={tipsDisabled || filterPopoverOpen}
                      content="展开查看全部已选标签"
                    >
                      <button
                        type="button"
                        data-topbar-active-overflow="true"
                        aria-expanded={filterPopoverOpen}
                        onClick={() => setFilterPopoverOpen((v) => !v)}
                        className={cn(
                          'inline-flex h-[23px] shrink-0 items-center gap-0.5 rounded-full px-2 text-[11px] font-semibold tabular-nums transition-colors',
                          filterPopoverOpen
                            ? 'bg-slate-900/16 text-slate-950'
                            : 'bg-slate-900/[0.08] text-slate-700 hover:bg-slate-900/[0.15] hover:text-slate-950'
                        )}
                      >
                        <span>+{overflowActiveCount}</span>
                        {filterPopoverOpen ? (
                          <ChevronUp className="size-3 opacity-75" />
                        ) : (
                          <ChevronDown className="size-3 opacity-75" />
                        )}
                      </button>
                    </TooltipGlass>
                  )}
                </div>

                {currentSortOpt && nextSortOpt && onSelectSort && (
                  <>
                    <span
                      aria-hidden="true"
                      className="mx-0.5 h-3.5 w-px shrink-0 bg-slate-900/[0.12]"
                    />
                    <TooltipGlass
                      disabled={tipsDisabled}
                      content={`当前排序：${currentSortOpt.label}`}
                      hint={`点击切换为「${nextSortOpt.label}」`}
                    >
                      <button
                        type="button"
                        data-topbar-sort-cycle="true"
                        aria-label={`当前排序 ${currentSortOpt.label}，点击切换为 ${nextSortOpt.label}`}
                        onClick={() => onSelectSort(nextSortOpt.value)}
                        className="inline-flex h-[23px] shrink-0 items-center gap-1 rounded-full bg-slate-900/[0.07] px-2 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-900/[0.13] hover:text-slate-950"
                      >
                        <ArrowUpDown className="size-2.5 shrink-0 opacity-65" />
                        <span>{currentSortOpt.label}</span>
                      </button>
                    </TooltipGlass>
                  </>
                )}

                {onClearActiveTags && (
                  <TooltipGlass disabled={tipsDisabled} content="清空全部标签筛选">
                    <button
                      type="button"
                      data-topbar-active-clear="true"
                      onClick={() => {
                        setFilterPopoverOpen(false)
                        onClearActiveTags()
                      }}
                      className="inline-flex h-[23px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-600"
                    >
                      清空
                    </button>
                  </TooltipGlass>
                )}

                {mode === 'online' &&
                  siteStatuses
                    .filter((st) =>
                      st.status === 'verifying_missing_tag' ||
                      st.status === 'cooling' ||
                      st.status === 'restricted' ||
                      st.status === 'conflict' ||
                      st.status === 'duplicate_cursor_paused'
                    )
                    .slice(0, 2)
                    .map((st) => {
                      const label =
                        st.status === 'verifying_missing_tag'
                          ? `${ONLINE_SITES[st.site]} 查证中`
                          : st.status === 'cooling'
                            ? `${ONLINE_SITES[st.site]} 冷却`
                            : st.status === 'restricted'
                              ? `${ONLINE_SITES[st.site]} 受限`
                              : st.status === 'conflict'
                                ? '条件冲突'
                                : `${ONLINE_SITES[st.site]} 已暂停`
                      const retryable =
                        st.status === 'cooling' ||
                        st.status === 'verifying_missing_tag' ||
                        st.status === 'duplicate_cursor_paused'
                      return (
                        <TooltipGlass
                          key={`st-${st.site}`}
                          disabled={tipsDisabled}
                          content={st.reason || label}
                          hint={retryable ? '点击仅重试该图源' : undefined}
                        >
                          <button
                            type="button"
                            data-site-status-pill={st.site}
                            data-site-status-kind={st.status}
                            disabled={!retryable || !onRetrySite}
                            onClick={() => retryable && onRetrySite?.(st.site)}
                            className={cn(
                              'inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2 text-[10.5px] font-medium transition-colors',
                              st.status === 'conflict'
                                ? 'bg-rose-500/15 text-rose-700'
                                : st.status === 'verifying_missing_tag'
                                  ? 'bg-sky-500/12 text-sky-700 hover:bg-sky-500/20'
                                  : 'bg-amber-500/14 text-amber-800 hover:bg-amber-500/22'
                            )}
                          >
                            <span>{label}</span>
                            {retryable && <RefreshCw className="size-2.5 opacity-75" />}
                          </button>
                        </TooltipGlass>
                      )
                    })}
              </div>
            )}

            {!selectMode && countText && (
              <span
                data-topbar-count="true"
                className={cn(
                  'shrink-0 text-xs font-semibold tabular-nums text-slate-700',
                  showActiveFilters && 'ml-0.5 text-slate-500'
                )}
              >
                {countText}
              </span>
            )}
            <AnimatePresence initial={false}>
              {showInlineLoading && (
                <m.div
                  key="topbar-loading-indicator"
                  role="status"
                  aria-live="polite"
                  data-topbar-loading-indicator="true"
                  initial={reduceMotion ? { opacity: 1, x: 0 } : { opacity: 0, x: -4 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, x: -3 }}
                  transition={
                    reduceMotion
                      ? { duration: 0 }
                      : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
                  }
                  className="pointer-events-none flex shrink-0 items-center gap-1.5"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    className="im-thin-spinner size-[13px] shrink-0 text-sky-600"
                  >
                    <circle cx="8" cy="8" r="6" stroke="rgba(15,23,42,0.12)" strokeWidth="1.8" />
                    <path
                      d="M14 8a6 6 0 0 0-6-6"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                    />
                  </svg>
                  <span className="text-[11px] font-medium whitespace-nowrap text-slate-500">
                    {loadingLabel}
                  </span>
                </m.div>
              )}
            </AnimatePresence>

            {/* Scheme D Overflow Popover: Full active tag chips + segmented sort switcher + clear */}
            <AnimatePresence>
              {showActiveFilters && filterPopoverOpen && (
                <m.div
                  key="topbar-active-filters-popover"
                  data-topbar-active-filters-popover="true"
                  data-no-drag="true"
                  initial={reduceMotion ? { opacity: 1 } : { opacity: 0, y: -4, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985 }}
                  transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                  className="glass-chrome absolute top-[calc(100%+8px)] left-0 z-40 w-[348px] max-w-[min(46vw,380px)] rounded-[13px] p-2.5"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-700">
                      全部已选筛选 · {combinedActiveTags.length}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {sortOptions && sortOptions.length > 1 && onSelectSort && (
                        <div className="flex items-center rounded-[7px] bg-slate-900/[0.06] p-0.5">
                          {sortOptions.map((opt) => (
                            <button
                              key={`pop-sort-${opt.value || 'default'}`}
                              type="button"
                              onClick={() => onSelectSort(opt.value)}
                              className={cn(
                                'rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium transition-colors',
                                currentSort === opt.value
                                  ? 'bg-white text-slate-950 shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-950'
                              )}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                      {onClearActiveTags && (
                        <button
                          type="button"
                          onClick={() => {
                            setFilterPopoverOpen(false)
                            onClearActiveTags()
                          }}
                          className="rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-600"
                        >
                          清空
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="im-scroll flex max-h-[168px] flex-wrap gap-1.5 overflow-y-auto overscroll-contain">
                    {combinedActiveTags.map(({ tag, excluded }) => (
                      <TooltipGlass
                        key={`pop-chip-${excluded ? 'exc' : 'inc'}-${tag.id}`}
                        disabled={tipsDisabled || Boolean(chipMenu)}
                        side="bottom"
                        content={excluded ? `「${tag.name}」排除中` : `「${tag.name}」筛选中`}
                        hint="左键移出筛选 · 右键更多"
                      >
                        <button
                          type="button"
                          onClick={() => onRemoveActiveTag?.(tag.id)}
                          onContextMenu={(e) => openChipMenu(e, tag, excluded)}
                          className={cn(
                            'inline-flex h-[23px] max-w-full items-center gap-1 rounded-full text-[11.5px] font-medium transition-colors',
                            excluded
                              ? 'border border-rose-500/30 bg-rose-500/14 pr-2 pl-2 text-rose-700 hover:bg-rose-500/22'
                              : 'bg-slate-900/[0.11] pr-2 pl-2.5 text-slate-900 ring-1 ring-inset ring-slate-900/[0.07] hover:bg-slate-900/[0.17] hover:text-slate-950'
                          )}
                        >
                          {excluded && <Minus className="size-2.5 shrink-0" />}
                          <span className="truncate">{tag.name}</span>
                          {tag.includeHyponyms && (
                            <span className="shrink-0 rounded bg-sky-500/20 px-1 text-[9px] font-semibold text-sky-800">
                              含下位
                            </span>
                          )}
                          <X className="size-2.5 shrink-0 opacity-60" />
                        </button>
                      </TooltipGlass>
                    ))}
                  </div>
                </m.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Center: Interactive Window Drag Handle */}
        {!fullscreen && (
          <div
            aria-label="拖动移动窗口"
            role="presentation"
            onPointerEnter={() => setHandleHovered(true)}
            onPointerLeave={() => {
              setHandleHovered(false)
              setHandlePressed(false)
            }}
            onPointerDown={(e) => {
              setHandlePressed(true)
              dragHandlers.onPointerDown(e)
            }}
            onPointerUp={() => setHandlePressed(false)}
            onPointerCancel={() => setHandlePressed(false)}
            onDoubleClick={dragHandlers.onDoubleClick}
            onContextMenu={dragHandlers.onContextMenu}
            className="absolute top-[6px] left-1/2 z-10 flex h-5 w-28 -translate-x-1/2 cursor-grab items-center justify-center active:cursor-grabbing"
          >
            <m.span
              animate={{
                width: handlePressed ? 86 : handleHovered ? 78 : 64,
                height: handlePressed ? 5 : handleHovered ? 4.5 : 4,
                backgroundColor: handlePressed
                  ? 'rgba(15, 23, 42, 0.72)'
                  : handleHovered
                    ? 'rgba(15, 23, 42, 0.48)'
                    : 'rgba(15, 23, 42, 0.26)',
                boxShadow: handlePressed
                  ? '0 2px 10px rgba(15, 23, 42, 0.22)'
                  : handleHovered
                    ? '0 2px 8px rgba(15, 23, 42, 0.14)'
                    : '0 1px 3px rgba(15, 23, 42, 0.08)',
              }}
              transition={Spring.presets.snappy}
              className="block rounded-full"
            />
          </div>
        )}

        {/* Right: Dual Concentric Optical Frosted Glass Segments (Original 11px / 7px Geometry) */}
        <div className="flex shrink-0 items-center gap-2">
          {/* Segment 1: Unified Morphing Search (Filename in Normal Mode / Tag Search in Tag Browse) + More Menu */}
          <div ref={searchClusterRef} className="relative">
            <div
              data-topbar-segment="actions"
              className="im-topbar-capsule flex h-[34px] items-center gap-[2px] rounded-[11px] p-[3px]"
            >
              {selectMode ? (
                <>
                  <TooltipGlass disabled={tipsDisabled} content="全选当前已加载照片" shortcut="Ctrl+A">
                    <button
                      type="button"
                      onClick={onSelectAll}
                      className="flex h-[26px] items-center rounded-[7px] px-2.5 text-xs font-medium text-slate-800 transition-[background-color,color,transform] duration-150 hover:bg-white/38 hover:text-slate-950 active:scale-[0.95]"
                    >
                      全选
                    </button>
                  </TooltipGlass>
                  <TooltipGlass disabled={tipsDisabled} content="退出批量选择" shortcut="Esc">
                    <button
                      type="button"
                      onClick={onCancelSelection}
                      className="flex h-[26px] items-center rounded-[7px] bg-slate-900/90 px-2.5 text-xs font-medium text-white shadow-[0_1px_4px_rgba(15,23,42,0.22)] transition-[background-color,transform] duration-150 hover:bg-slate-900 active:scale-[0.95]"
                    >
                      完成
                    </button>
                  </TooltipGlass>
                </>
              ) : (
                <>
                  {/* Left-expanding morphing search field — aligns pixel-flush to Tag Stream when in Tag Browse */}
                  <div
                    ref={searchWrapRef}
                    data-topbar-search-morph={searchExpanded ? 'expanded' : 'collapsed'}
                    data-topbar-search-mode={tagSearchMode ? 'tag' : 'file'}
                    style={
                      tagSearchMode && searchExpanded && tagSearchTargetWidth
                        ? { width: Math.max(150, tagSearchTargetWidth - 41) }
                        : undefined
                    }
                    className={cn(
                      'relative flex h-[26px] items-center overflow-clip rounded-[7px] bg-transparent will-change-[width]',
                      reduceMotion
                        ? 'transition-none duration-0'
                        : 'transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
                      searchExpanded
                        ? tagSearchMode
                          ? ''
                          : 'w-[clamp(162px,22vw,246px)]'
                        : 'w-[26px]'
                    )}
                  >
                    <TooltipGlass
                      disabled={tipsDisabled}
                      content={
                        tagSearchMode
                          ? activeTagCategory
                            ? `在「${activeTagCategory}」中搜索标签`
                            : '搜索标签'
                          : searchExpanded
                            ? '收起搜索框'
                            : hasActiveFileSearch
                              ? `当前搜索：${searchQuery.trim()}`
                              : mode === 'local'
                                ? '搜索图片名'
                                : '搜索作品'
                      }
                      hint={
                        tagSearchMode
                          ? activeTagCategory
                            ? `仅显示「${activeTagCategory}」分类下的匹配结果，- 开头排除`
                            : '输入后筛选下方标签，- 开头排除'
                          : undefined
                      }
                      shortcut={!searchExpanded ? 'Ctrl+F' : undefined}
                    >
                      <button
                        type="button"
                        data-topbar-search-btn="true"
                        aria-label={
                          tagSearchMode
                            ? '搜索标签'
                            : mode === 'local'
                              ? '搜索图片名'
                              : '搜索作品'
                        }
                        aria-expanded={searchExpanded}
                        onClick={() => {
                          if (tagSearchMode) {
                            searchInputRef.current?.focus()
                            return
                          }
                          if (!searchExpanded) {
                            onSearchOpenChange(true)
                          } else if (draft.trim() !== searchQuery.trim()) {
                            commitSearchNow(draft)
                            searchInputRef.current?.focus()
                          } else {
                            onSearchOpenChange(false)
                          }
                        }}
                        className={cn(
                          'relative flex size-[26px] shrink-0 items-center justify-center rounded-[7px] transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.94]',
                          searchExpanded
                            ? tagSearchMode
                              ? 'text-slate-700 hover:text-slate-950'
                              : 'text-slate-600 hover:text-slate-950'
                            : 'text-slate-800 hover:bg-white/36 hover:text-slate-950 hover:shadow-[inset_0_0.5px_0_rgba(255,255,255,0.68),0_1px_4px_rgba(15,23,42,0.08)] hover:ring-1 hover:ring-inset hover:ring-white/35 active:bg-white/22'
                        )}
                      >
                        <Search className="size-[13.5px] stroke-[2]" />
                        {!tagSearchMode && hasActiveFileSearch && !searchExpanded && (
                          <span
                            aria-hidden="true"
                            className="absolute top-[3px] right-[3px] size-1.5 rounded-full bg-sky-600 ring-1 ring-white/90"
                          />
                        )}
                      </button>
                    </TooltipGlass>

                    <input
                      ref={searchInputRef}
                      type="text"
                      value={inputValue}
                      tabIndex={searchExpanded ? 0 : -1}
                      aria-label={
                        tagSearchMode
                          ? '搜索标签'
                          : mode === 'local'
                            ? '按图片名搜索'
                            : '搜索作品关键词'
                      }
                      placeholder={
                        tagSearchMode
                          ? activeTagCategory
                            ? `在「${activeTagCategory}」中搜索标签…`
                            : '搜索标签（中/英，- 排除）…'
                          : mode === 'local'
                            ? '搜索图片名…'
                            : '搜索标题 / ID / 画师…'
                      }
                      onChange={(e) => {
                        if (tagSearchMode) {
                          onTagSearchQueryChange?.(e.target.value)
                        } else {
                          handleFileDraftChange(e.target.value)
                        }
                      }}
                      onCompositionStart={() => setComposing(true)}
                      onCompositionEnd={(e) => {
                        setComposing(false)
                        const val = (e.target as HTMLInputElement).value
                        if (tagSearchMode) {
                          onTagSearchQueryChange?.(val)
                        } else {
                          handleFileDraftChange(val)
                        }
                      }}
                      onKeyDown={(e) => {
                        if (composing) return
                        if (tagSearchMode) {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            onCommitTagSearch?.()
                            return
                          }
                          if (e.key === 'Backspace' && !tagSearchQuery) {
                            e.preventDefault()
                            onBackspaceEmptyTagSearch?.()
                            return
                          }
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            if (tagSearchQuery) {
                              onTagSearchQueryChange?.('')
                            } else {
                              searchInputRef.current?.blur()
                            }
                            return
                          }
                          return
                        }
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitSearchNow(draft)
                          return
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          if (draft.trim() || searchQuery.trim()) {
                            setDraft('')
                            commitSearchNow('')
                          }
                          onSearchOpenChange(false)
                          searchInputRef.current?.blur()
                        }
                      }}
                      className={cn(
                        'min-w-0 flex-1 bg-transparent pr-6 text-xs text-slate-950 placeholder:text-slate-500/80 outline-none',
                        reduceMotion
                          ? 'transition-none'
                          : 'transition-opacity duration-160 ease-out',
                        searchExpanded ? 'opacity-100' : 'pointer-events-none opacity-0'
                      )}
                    />

                    <TooltipGlass
                      disabled={tipsDisabled || !showClearBtn}
                      content={
                        tagSearchMode
                          ? '清空标签搜索'
                          : draft || searchQuery
                            ? '清空搜索'
                            : '收起搜索框'
                      }
                    >
                      <button
                        type="button"
                        tabIndex={showClearBtn ? 0 : -1}
                        aria-label={
                          tagSearchMode
                            ? '清空标签搜索'
                            : draft || searchQuery
                              ? '清空搜索'
                              : '收起搜索框'
                        }
                        onClick={(e) => {
                          if (tagSearchMode) {
                            onTagSearchQueryChange?.('')
                            searchInputRef.current?.focus()
                            return
                          }
                          window.clearTimeout(debounceTimerRef.current)
                          if (draft || searchQuery) {
                            setDraft('')
                            onSearchQueryChange('')
                            searchInputRef.current?.focus()
                          } else {
                            e.currentTarget.blur()
                            onSearchOpenChange(false)
                          }
                        }}
                        className={cn(
                          'absolute top-[3px] right-[3px] flex size-[20px] items-center justify-center rounded-[5px] text-slate-500 transition-all duration-150 hover:bg-white/42 hover:text-slate-950',
                          showClearBtn ? 'scale-100 opacity-100' : 'pointer-events-none scale-75 opacity-0'
                        )}
                      >
                        <X className="size-3" />
                      </button>
                    </TooltipGlass>
                  </div>

                  {searchExpanded && (
                    <span
                      aria-hidden="true"
                      className="mx-[1px] h-3.5 w-px shrink-0 bg-slate-900/[0.10]"
                    />
                  )}

                  <DropdownMenuGlass>
                    <TooltipGlass disabled={tipsDisabled} content="更多浏览选项">
                      <DropdownMenuGlassTrigger asChild>
                        <button
                          type="button"
                          aria-label="更多浏览选项"
                          className="relative flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-800 transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-white/36 hover:text-slate-950 hover:shadow-[inset_0_0.5px_0_rgba(255,255,255,0.68),0_1px_4px_rgba(15,23,42,0.08)] hover:ring-1 hover:ring-inset hover:ring-white/35 active:scale-[0.94] active:bg-white/22 data-[state=open]:bg-white/44 data-[state=open]:text-slate-950 data-[state=open]:ring-1 data-[state=open]:ring-inset data-[state=open]:ring-white/40"
                        >
                          <MoreHorizontal className="size-[15px]" />
                          {moreBadgeTone !== 'none' && (
                            <span
                              aria-hidden="true"
                              className={cn(
                                'absolute top-[3px] right-[3px] size-1.5 rounded-full ring-1 ring-white/80',
                                moreBadgeTone === 'danger' ? 'bg-rose-500' : 'bg-amber-500'
                              )}
                            />
                          )}
                        </button>
                      </DropdownMenuGlassTrigger>
                    </TooltipGlass>
                    <DropdownMenuGlassContent align="end" className="min-w-[204px]">
                      {moreMenuContent}
                    </DropdownMenuGlassContent>
                  </DropdownMenuGlass>
                </>
              )}
            </div>
          </div>

          {/* Segment 2: Optical Glass Window Controls (Original 11px / 7px Geometry, exact 90px width) */}
          {!fullscreen && (
            <div
              role="group"
              data-topbar-segment="window"
              aria-label="窗口控制（可按住拖动窗口）"
              className="im-topbar-capsule flex h-[34px] items-center gap-[2px] rounded-[11px] p-[3px]"
              {...winControlsDrag}
            >
              <TooltipGlass disabled={tipsDisabled} content="最小化">
                <button
                  type="button"
                  aria-label="最小化"
                  onClick={() => desktopWindow.minimize()}
                  className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-800 transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-white/36 hover:text-slate-950 hover:shadow-[inset_0_0.5px_0_rgba(255,255,255,0.68),0_1px_4px_rgba(15,23,42,0.08)] hover:ring-1 hover:ring-inset hover:ring-white/35 active:scale-[0.94] active:bg-white/22"
                >
                  <WinMinIcon />
                </button>
              </TooltipGlass>

              <TooltipGlass disabled={tipsDisabled} content={maximized ? '还原窗口' : '最大化'}>
                <button
                  type="button"
                  aria-label={maximized ? '还原' : '最大化'}
                  onClick={() => desktopWindow.toggleMaximize()}
                  className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-800 transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-white/36 hover:text-slate-950 hover:shadow-[inset_0_0.5px_0_rgba(255,255,255,0.68),0_1px_4px_rgba(15,23,42,0.08)] hover:ring-1 hover:ring-inset hover:ring-white/35 active:scale-[0.94] active:bg-white/22"
                >
                  {maximized ? <WinRestoreIcon /> : <WinMaxIcon />}
                </button>
              </TooltipGlass>

              <TooltipGlass disabled={tipsDisabled} align="end" content="关闭窗口">
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={() => desktopWindow.close()}
                  className="group/close flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-800 transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-rose-500/72 hover:text-white hover:shadow-[inset_0_0.5px_0_rgba(255,255,255,0.38),0_2px_8px_rgba(225,29,72,0.24)] hover:ring-1 hover:ring-inset hover:ring-rose-300/45 active:scale-[0.94]"
                >
                  <WinCloseIcon />
                </button>
              </TooltipGlass>
            </div>
          )}
        </div>
      </div>

      {/* Right-Click Context Menu for TopBar Active Filter Chips: 收藏标签 · 排除标签 · 全局排除标签 */}
      {chipMenu && (
        <DropdownMenuGlass
          open
          modal={false}
          onOpenChange={(isOpen) => {
            if (!isOpen) setChipMenu(null)
          }}
        >
          <DropdownMenuGlassTrigger asChild>
            <span
              className="pointer-events-none fixed size-px"
              style={{ left: chipMenu.x, top: chipMenu.y }}
            />
          </DropdownMenuGlassTrigger>
          <DropdownMenuGlassContent
            align="start"
            aria-label="筛选标签操作"
            onEscapeKeyDown={(event) => event.stopPropagation()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <DropdownMenuGlassItem
              onSelect={() => {
                const resolved =
                  mode === 'local' && chipMenuMeta?.tagId === chipMenu.tag.id
                    ? {
                        id: chipMenuMeta.id,
                        version: chipMenuMeta.version,
                        bookmarked: chipMenuMeta.bookmarked,
                      }
                    : null
                void onBookmarkActiveTag?.(chipMenu.tag, resolved)
              }}
            >
              <Bookmark
                className={cn(
                  'size-3.5',
                  chipMenuBookmarked && 'fill-amber-400 text-amber-500'
                )}
              />
              <span>{chipMenuBookmarked ? '取消收藏标签' : '收藏标签'}</span>
            </DropdownMenuGlassItem>

            {mode === 'online' && onToggleActiveTagHyponyms && (
              <DropdownMenuGlassItem
                onSelect={() => onToggleActiveTagHyponyms(chipMenu.tag.cid || chipMenu.tag.id)}
              >
                <GitBranch
                  className={cn('size-3.5', chipMenu.tag.includeHyponyms && 'text-sky-600')}
                />
                <span>
                  {chipMenu.tag.includeHyponyms ? '改为仅匹配同义词' : '包含已核准下位标签'}
                </span>
              </DropdownMenuGlassItem>
            )}

            <DropdownMenuGlassItem
              onSelect={() => {
                if (chipMenu.excluded) {
                  onRemoveActiveTag?.(chipMenu.tag.cid || chipMenu.tag.id)
                } else {
                  onFlipActiveTag?.(chipMenu.tag, false)
                }
              }}
            >
              <Minus className={cn('size-3.5', chipMenu.excluded && 'text-rose-600')} />
              <span>{chipMenu.excluded ? '取消排除标签' : '排除标签'}</span>
            </DropdownMenuGlassItem>

            <DropdownMenuGlassItem
              onSelect={() => onGlobalExcludeActiveTag?.(chipMenu.tag)}
            >
              <Ban className={cn('size-3.5', chipMenuGloballyExcluded && 'text-rose-600')} />
              <span>{chipMenuGloballyExcluded ? '取消全局排除' : '全局排除标签'}</span>
            </DropdownMenuGlassItem>
          </DropdownMenuGlassContent>
        </DropdownMenuGlass>
      )}
    </header>
  )
}
