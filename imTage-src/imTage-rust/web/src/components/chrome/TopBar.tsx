import * as React from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  ArrowLeft,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Copy,
  Minus,
  MoreHorizontal,
  Search,
  Sparkles,
  Square,
  X,
} from 'lucide-react'
import {
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassTrigger,
  TooltipGlass,
} from '@/components/glass'
import { ImtageMark } from './ImtageMark'
import { LinearBlur } from './LinearBlur'
import type { TagChip } from '@/lib/api/types'
import { desktopWindow } from '@/lib/ipc'
import { useWindowControlsCapsuleDrag, useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { useWindowState } from '@/lib/hooks/useWindowState'
import { Spring } from '@/lib/spring'
import { cn, fmtTagNum } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface TopBarSortOption {
  value: string
  label: string
}

export interface TopBarTagSuggestion {
  id: string
  name: string
  raw?: string
  site?: string
  count?: number
  isInc?: boolean
  isExc?: boolean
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
  onTagSearchQueryChange?: (q: string) => void
  tagSuggestions?: TopBarTagSuggestion[]
  onPickTagSuggestion?: (sug: TopBarTagSuggestion, filterMode: 'include' | 'exclude') => void
  onCommitTagSearch?: (picked?: TopBarTagSuggestion) => void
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
  onTagSearchQueryChange,
  tagSuggestions = [],
  onPickTagSuggestion,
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
  const [handleHovered, setHandleHovered] = React.useState(false)
  const [handlePressed, setHandlePressed] = React.useState(false)
  const [beamPhase, setBeamPhase] = React.useState<'idle' | 'active' | 'finishing'>(
    loading ? 'active' : 'idle'
  )
  const [draft, setDraft] = React.useState(searchQuery)
  const [composing, setComposing] = React.useState(false)
  const [inputFocused, setInputFocused] = React.useState(false)
  const [activeSugIdx, setActiveSugIdx] = React.useState(-1)
  const [filterPopoverOpen, setFilterPopoverOpen] = React.useState(false)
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

  React.useEffect(() => {
    setActiveSugIdx(-1)
  }, [tagSearchQuery, tagSearchMode, mode])

  const hasActiveFileSearch = Boolean(searchQuery.trim())
  const searchExpanded = (tagSearchMode || searchOpen) && !selectMode

  // Focus & select when user explicitly opens filename search or presses Ctrl+F / '/'
  React.useEffect(() => {
    if (!searchExpanded) {
      if (searchWrapRef.current) searchWrapRef.current.scrollLeft = 0
      setInputFocused(false)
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

  // Dismiss tag autocomplete popover on outside click
  React.useEffect(() => {
    if (!tagSearchMode || !inputFocused) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (searchClusterRef.current?.contains(target)) return
      setInputFocused(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [tagSearchMode, inputFocused])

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

  const rawTagDraft = tagSearchQuery.trim()
  const isNegTagDraft = rawTagDraft.startsWith('-') && rawTagDraft.length > 1
  const tagNeedle = isNegTagDraft ? rawTagDraft.slice(1).trim() : rawTagDraft
  const showTagAutocomplete =
    tagSearchMode &&
    !hidden &&
    !selectMode &&
    inputFocused &&
    Boolean(tagNeedle) &&
    tagSuggestions.length > 0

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
          <TooltipGlass content={brandTooltip}>
            <button
              type="button"
              data-topbar-brand-btn="true"
              data-brand-state={isExitAction ? 'back' : 'brand'}
              aria-label={brandTooltip}
              onClick={handleBrandClick}
              className="glass-topbar relative flex size-[34px] shrink-0 items-center justify-center overflow-hidden rounded-[11px] text-slate-900/90 transition-colors duration-150 hover:bg-white/40 hover:text-slate-950"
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
            <h1
              data-topbar-title="true"
              title={selectMode ? `已选择 ${selectedCount} 项` : title}
              className={cn(
                'truncate text-[15px] font-semibold tracking-tight text-slate-950',
                showActiveFilters && 'shrink-0 max-w-[128px]'
              )}
            >
              {selectMode ? `已选择 ${selectedCount} 项` : title}
            </h1>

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
                      <m.button
                        key={`tb-chip-${excluded ? 'exc' : 'inc'}-${tag.id}`}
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
                        title={excluded ? `「${tag.name}」排除中 · 点击移除 · 右键切换为包含` : `「${tag.name}」筛选中 · 点击移除 · 右键切换为排除`}
                        onClick={() => onRemoveActiveTag?.(tag.id)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          onFlipActiveTag?.(tag, excluded)
                        }}
                        className={cn(
                          'inline-flex h-[22px] max-w-[104px] shrink-0 items-center gap-1 rounded-full text-[11px] font-medium transition-colors active:scale-95',
                          excluded
                            ? 'border border-rose-500/30 bg-rose-500/14 pr-1.5 pl-1.5 text-rose-700 hover:bg-rose-500/22'
                            : 'bg-slate-900/[0.13] pr-1.5 pl-2 text-slate-900 ring-1 ring-inset ring-slate-900/[0.06] hover:bg-slate-900/[0.19] hover:text-slate-950'
                        )}
                      >
                        {excluded && <Minus className="size-2.5 shrink-0" />}
                        <span className="truncate">{tag.name}</span>
                        <X className="size-2.5 shrink-0 opacity-60" />
                      </m.button>
                    ))}
                  </AnimatePresence>

                  {overflowActiveCount > 0 && (
                    <button
                      type="button"
                      data-topbar-active-overflow="true"
                      aria-expanded={filterPopoverOpen}
                      title="展开查看全部已选标签"
                      onClick={() => setFilterPopoverOpen((v) => !v)}
                      className={cn(
                        'inline-flex h-[22px] shrink-0 items-center gap-0.5 rounded-full px-2 text-[11px] font-semibold tabular-nums transition-colors',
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
                  )}
                </div>

                {currentSortOpt && nextSortOpt && onSelectSort && (
                  <>
                    <span
                      aria-hidden="true"
                      className="mx-0.5 h-3.5 w-px shrink-0 bg-slate-900/[0.12]"
                    />
                    <TooltipGlass
                      content={`当前排序：${currentSortOpt.label} · 点击切换为「${nextSortOpt.label}」`}
                    >
                      <button
                        type="button"
                        data-topbar-sort-cycle="true"
                        aria-label={`当前排序 ${currentSortOpt.label}，点击切换为 ${nextSortOpt.label}`}
                        onClick={() => onSelectSort(nextSortOpt.value)}
                        className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full bg-slate-900/[0.07] px-2 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-900/[0.13] hover:text-slate-950"
                      >
                        <ArrowUpDown className="size-2.5 shrink-0 opacity-65" />
                        <span>{currentSortOpt.label}</span>
                      </button>
                    </TooltipGlass>
                  </>
                )}

                {onClearActiveTags && (
                  <button
                    type="button"
                    data-topbar-active-clear="true"
                    title="清空全部标签筛选"
                    onClick={() => {
                      setFilterPopoverOpen(false)
                      onClearActiveTags()
                    }}
                    className="inline-flex h-[22px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-600"
                  >
                    清空
                  </button>
                )}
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
                      <button
                        key={`pop-chip-${excluded ? 'exc' : 'inc'}-${tag.id}`}
                        type="button"
                        title={excluded ? '点击移除 · 右键切换为包含' : '点击移除 · 右键切换为排除'}
                        onClick={() => onRemoveActiveTag?.(tag.id)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          onFlipActiveTag?.(tag, excluded)
                        }}
                        className={cn(
                          'inline-flex h-[23px] max-w-full items-center gap-1 rounded-full text-[11.5px] font-medium transition-colors',
                          excluded
                            ? 'border border-rose-500/30 bg-rose-500/14 pr-2 pl-2 text-rose-700 hover:bg-rose-500/22'
                            : 'bg-slate-900/[0.13] pr-2 pl-2.5 text-slate-900 ring-1 ring-inset ring-slate-900/[0.06] hover:bg-slate-900/[0.19] hover:text-slate-950'
                        )}
                      >
                        {excluded && <Minus className="size-2.5 shrink-0" />}
                        <span className="truncate">{tag.name}</span>
                        <X className="size-2.5 shrink-0 opacity-60" />
                      </button>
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

        {/* Right: Dual Concentric Optical Frosted Glass Segments */}
        <div className="flex shrink-0 items-center gap-2">
          {/* Segment 1: Unified Morphing Search (Filename in Normal Mode / Tag Search in Tag Browse) + More Menu */}
          <div ref={searchClusterRef} className="relative">
            <div
              data-topbar-segment="actions"
              className="glass-topbar flex h-[34px] items-center gap-[2px] rounded-[11px] p-[3px]"
            >
              {selectMode ? (
                <>
                  <button
                    type="button"
                    onClick={onSelectAll}
                    className="flex h-[26px] items-center rounded-[7px] px-2.5 text-xs font-medium text-slate-900 transition-colors hover:bg-slate-900/[0.10] hover:text-slate-950"
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={onCancelSelection}
                    className="flex h-[26px] items-center rounded-[7px] bg-slate-900/90 px-2.5 text-xs font-medium text-white transition-colors hover:bg-slate-900"
                  >
                    完成
                  </button>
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
                      content={
                        tagSearchMode
                          ? '搜索标签（输入后自动筛选下方标签，- 开头排除）'
                          : searchExpanded
                            ? '收起搜索框'
                            : hasActiveFileSearch
                              ? `当前搜索：${searchQuery.trim()}`
                              : mode === 'local'
                                ? '搜索图片名'
                                : '搜索作品'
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
                          'relative flex size-[26px] shrink-0 items-center justify-center rounded-[7px] transition-colors duration-150',
                          searchExpanded
                            ? tagSearchMode
                              ? 'text-slate-700 hover:text-slate-950'
                              : 'text-slate-600 hover:text-slate-950'
                            : 'text-slate-900 hover:bg-slate-900/[0.10] hover:text-slate-950'
                        )}
                      >
                        <Search className="size-[14px]" />
                        {!tagSearchMode && hasActiveFileSearch && !searchExpanded && (
                          <span
                            aria-hidden="true"
                            className="absolute top-[3px] right-[3px] size-1.5 rounded-full bg-sky-600 ring-1 ring-white/80"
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
                          ? '搜索标签（中/英，- 排除）…'
                          : mode === 'local'
                            ? '搜索图片名…'
                            : '搜索标题 / ID / 画师…'
                      }
                      onFocus={() => setInputFocused(true)}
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
                          if (e.key === 'ArrowDown' && tagSuggestions.length > 0) {
                            e.preventDefault()
                            setActiveSugIdx((i) => (i + 1) % tagSuggestions.length)
                            return
                          }
                          if (e.key === 'ArrowUp' && tagSuggestions.length > 0) {
                            e.preventDefault()
                            setActiveSugIdx((i) => (i <= 0 ? tagSuggestions.length - 1 : i - 1))
                            return
                          }
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            const picked = activeSugIdx >= 0 ? tagSuggestions[activeSugIdx] : undefined
                            onCommitTagSearch?.(picked)
                            setActiveSugIdx(-1)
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
                              setInputFocused(false)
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
                        'absolute top-[3px] right-[3px] flex size-[20px] items-center justify-center rounded-[5px] text-slate-500 transition-all duration-150 hover:bg-slate-900/[0.10] hover:text-slate-950',
                        showClearBtn ? 'scale-100 opacity-100' : 'pointer-events-none scale-75 opacity-0'
                      )}
                    >
                      <X className="size-3" />
                    </button>
                  </div>

                  {searchExpanded && (
                    <span
                      aria-hidden="true"
                      className="mx-[1px] h-3.5 w-px shrink-0 bg-slate-900/[0.10]"
                    />
                  )}

                  <DropdownMenuGlass>
                    <TooltipGlass content="更多浏览选项">
                      <DropdownMenuGlassTrigger asChild>
                        <button
                          type="button"
                          aria-label="更多浏览选项"
                          className="relative flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-900 transition-colors duration-150 hover:bg-slate-900/[0.10] hover:text-slate-950 data-[state=open]:bg-slate-900/[0.14] data-[state=open]:text-slate-950"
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

            {/* Floating Live Tag Autocomplete Popover (aligned pixel-flush to the search capsule) */}
            <AnimatePresence>
              {showTagAutocomplete && (
                <m.div
                  key="topbar-tag-autocomplete"
                  data-topbar-tag-suggestions="true"
                  initial={reduceMotion ? { opacity: 1 } : { opacity: 0, y: -4, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985 }}
                  transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                  className="glass-chrome absolute top-[calc(100%+6px)] right-0 left-0 z-40 rounded-[11px] p-2"
                >
                  <div className="mb-1.5 flex items-center gap-1 px-0.5 text-[10.5px] font-medium text-slate-600">
                    <Sparkles className="size-3" />
                    <span>{isNegTagDraft ? '回车或点选排除标签' : '标签联想（左键包含 · 右键排除）'}</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {tagSuggestions.map((sug, idx) => {
                      const isActive = idx === activeSugIdx
                      return (
                        <button
                          key={`tb-sug-${sug.id}`}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            onPickTagSuggestion?.(sug, isNegTagDraft ? 'exclude' : 'include')
                            setActiveSugIdx(-1)
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            onPickTagSuggestion?.(sug, 'exclude')
                            setActiveSugIdx(-1)
                          }}
                          className={cn(
                            'inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px] font-medium transition-colors',
                            sug.isInc
                              ? 'border-slate-900/30 bg-slate-900 text-white'
                              : sug.isExc
                                ? 'border-rose-500/35 bg-rose-500/14 text-rose-700'
                                : isActive
                                  ? 'border-slate-900/45 bg-white text-slate-950 ring-1 ring-slate-900/20'
                                  : 'border-slate-900/[0.10] bg-white/68 text-slate-800 hover:bg-white hover:text-slate-950'
                          )}
                        >
                          <span>{sug.name}</span>
                          {sug.count !== undefined && sug.count > 0 && (
                            <span
                              className={cn(
                                'text-[10px] tabular-nums',
                                sug.isInc ? 'text-white/70' : 'text-slate-400'
                              )}
                            >
                              {fmtTagNum(sug.count)}
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </m.div>
              )}
            </AnimatePresence>
          </div>

          {/* Segment 2: Window Controls */}
          {!fullscreen && (
            <div
              role="group"
              data-topbar-segment="window"
              aria-label="窗口控制（可按住拖动窗口）"
              className="glass-topbar flex h-[34px] items-center gap-[2px] rounded-[11px] p-[3px]"
              {...winControlsDrag}
            >
              <TooltipGlass content="最小化">
                <button
                  type="button"
                  aria-label="最小化"
                  onClick={() => desktopWindow.minimize()}
                  className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-900 transition-colors duration-150 hover:bg-slate-900/[0.10] hover:text-slate-950"
                >
                  <Minus className="size-[13px]" />
                </button>
              </TooltipGlass>

              <TooltipGlass content={maximized ? '还原' : '最大化'}>
                <button
                  type="button"
                  aria-label={maximized ? '还原' : '最大化'}
                  onClick={() => desktopWindow.toggleMaximize()}
                  className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-900 transition-colors duration-150 hover:bg-slate-900/[0.10] hover:text-slate-950"
                >
                  {maximized ? (
                    <Copy className="size-[12px]" />
                  ) : (
                    <Square className="size-[11.5px]" />
                  )}
                </button>
              </TooltipGlass>

              <TooltipGlass content="关闭">
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={() => desktopWindow.close()}
                  className="group/close flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-slate-900 transition-colors duration-150 hover:bg-rose-500/85 hover:text-white"
                >
                  <X className="size-[13.5px]" />
                </button>
              </TooltipGlass>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
