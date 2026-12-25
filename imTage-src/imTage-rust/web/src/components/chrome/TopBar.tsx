import * as React from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  ArrowLeft,
  Copy,
  Minus,
  MoreHorizontal,
  Search,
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
import { desktopWindow } from '@/lib/ipc'
import { useWindowControlsCapsuleDrag, useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { useWindowState } from '@/lib/hooks/useWindowState'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface TopBarProps {
  title: string
  countText?: string
  showBack?: boolean
  onBack?: () => void
  onScrollTop?: () => void
  searchOpen: boolean
  hasActiveFilter: boolean
  onToggleSearch: () => void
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

export function TopBar({
  title,
  countText,
  showBack,
  onBack,
  onScrollTop,
  searchOpen,
  hasActiveFilter,
  onToggleSearch,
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
  const prevLoadingRef = React.useRef(loading)
  const loadingStartedAtRef = React.useRef<number>(loading ? performance.now() : 0)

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

  const showInlineLoading = loading && !selectMode && !hidden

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
      {/* Balanced Neutral Optical Progressive Blur (keeps top text/controls crisp over any art without milky fog) */}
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

      {/* Top-Edge 2px Indeterminate Optical Progress Beam (A-Scheme Zero-Overlay Chrome Feedback) */}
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
        {/* Left: Concentric 34x34 Frosted Brand/Back Tile + Open Title & Count */}
        <div className="flex min-w-0 items-center gap-2.5">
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

          <div className="flex min-w-0 items-center gap-2">
            <h1
              data-topbar-title="true"
              className="truncate text-[15px] font-semibold tracking-tight text-slate-950"
            >
              {selectMode ? `已选择 ${selectedCount} 项` : title}
            </h1>
            {!selectMode && countText && (
              <span
                data-topbar-count="true"
                className="shrink-0 text-xs font-semibold tabular-nums text-slate-700"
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
          </div>
        </div>

        {/* Center: Interactive Window Drag Handle (shifted up 8px, +12px each side = 64px idle, spring hover/drag feedback) */}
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

        {/* Right: Dual Concentric Optical Frosted Glass Segments
            Exact concentric math:
            Outer: h-[34px] + 1px border + p-[3px] -> inner exact height = 26px
            Inner: size-[26px], r_outer (11px) - inset (4px) = r_inner (7px) -> 0.0px overflow! */}
        <div className="flex shrink-0 items-center gap-2">
          {/* Segment 1: Actions (Search + More) or Batch Select Controls */}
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
                <TooltipGlass content="搜索与标签筛选" shortcut="Ctrl+F">
                  <button
                    type="button"
                    aria-label="搜索与标签筛选"
                    aria-expanded={searchOpen}
                    onClick={onToggleSearch}
                    className={cn(
                      'relative flex size-[26px] shrink-0 items-center justify-center rounded-[7px] transition-colors duration-150',
                      searchOpen
                        ? 'bg-slate-900/[0.14] text-slate-950'
                        : 'text-slate-900 hover:bg-slate-900/[0.10] hover:text-slate-950'
                    )}
                  >
                    <Search className="size-[14px]" />
                    {hasActiveFilter && (
                      <span
                        aria-hidden="true"
                        className="absolute top-[3px] right-[3px] size-1.5 rounded-full bg-sky-600 ring-1 ring-white/80"
                      />
                    )}
                  </button>
                </TooltipGlass>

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

          {/* Segment 2: Window Controls (Concentric 34px outer / 26px inner, symmetric 3px inset) */}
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
