import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Check, Globe, Heart, Images, RotateCcw, Settings, Trash2 } from 'lucide-react'
import { LayoutGroup, m } from 'motion/react'
import { TooltipGlass } from '@/components/glass'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface DockTabMenuOption {
  value: string
  label: string
}

export interface DockTabMenu {
  value: string
  options: DockTabMenuOption[]
  onSelect: (value: string) => void
}

export interface DockTab {
  id: string
  label: string
  slotClassName?: string
  menu?: DockTabMenu
}

export interface BottomDockProps {
  mode: 'local' | 'online'
  onToggleMode: () => void
  /** First tab ("全部" or "推荐") that fuses with "标签" into "标签浏览" */
  primaryTab: DockTab
  /** Remaining 3 tabs after the [Primary + 标签] pair */
  trailingTabs: DockTab[]
  activeTab: string
  tagBrowseActive: boolean
  activeTagFilterCount?: number
  onSelectTab: (id: string) => void
  onToggleTagBrowse: () => void
  onOpenSettings: () => void
  shiftLeft?: number
  settingsActiveDot?: boolean
  selectMode?: boolean
  selectedCount?: number
  isTrashPage?: boolean
  allSelectedFavorited?: boolean
  onBatchFavorite?: () => void
  onBatchTrashOrRestore?: () => void
  hidden?: boolean
}

const INDICATOR_SPRING = {
  type: 'spring' as const,
  stiffness: 430,
  damping: 32,
  mass: 0.85,
}

const MERGE_CONVERGE_TRANSITION = {
  duration: 0.17,
  ease: [0.32, 0, 0.2, 1] as const,
}

const MERGE_DIVERGE_TRANSITION = {
  type: 'spring' as const,
  stiffness: 440,
  damping: 32,
  mass: 0.8,
  delay: 0.045,
}

const MERGED_LABEL_IN_TRANSITION = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 30,
  mass: 0.78,
  delay: 0.055,
}

const MERGED_LABEL_OUT_TRANSITION = {
  duration: 0.12,
  ease: [0.4, 0, 1, 1] as const,
}

export function BottomDock({
  mode,
  onToggleMode,
  primaryTab,
  trailingTabs,
  activeTab,
  tagBrowseActive,
  activeTagFilterCount = 0,
  onSelectTab,
  onToggleTagBrowse,
  onOpenSettings,
  shiftLeft = 0,
  settingsActiveDot = false,
  selectMode = false,
  selectedCount = 0,
  isTrashPage = false,
  allSelectedFavorited = false,
  onBatchFavorite,
  onBatchTrashOrRestore,
  hidden = false,
}: BottomDockProps) {
  const isOnline = mode === 'online'
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)
  const searchBarOpen = useAppStore((s) => s.searchBarOpen)
  const settingsOpen = useAppStore((s) => s.settings.open)
  const [openMenuTabId, setOpenMenuTabId] = React.useState<string | null>(null)

  React.useEffect(() => {
    setOpenMenuTabId(null)
  }, [mode, activeTab, tagBrowseActive, selectMode, hidden, searchBarOpen, settingsOpen])

  const primarySelected = activeTab === primaryTab.id && !tagBrowseActive
  const primaryHasMenu = Boolean(primaryTab.menu && primaryTab.menu.options.length > 0)
  const primaryMenuOpen = primarySelected && primaryHasMenu && openMenuTabId === primaryTab.id
  const primaryKey = `${mode}-${primaryTab.id}`

  const renderMenuPopover = (
    tab: DockTab,
    tabKey: string,
    isOpen: boolean,
    triggerEl: React.ReactNode
  ) => {
    const menu = tab.menu
    if (!menu || menu.options.length === 0) return triggerEl
    return (
      <PopoverPrimitive.Root
        open={isOpen}
        onOpenChange={(open) => {
          if (!open) setOpenMenuTabId(null)
        }}
      >
        <PopoverPrimitive.Anchor asChild>{triggerEl}</PopoverPrimitive.Anchor>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            role="menu"
            data-dock-sort-menu={tab.id}
            side="top"
            align="center"
            sideOffset={13}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onPointerDownOutside={(e) => {
              const target = e.target as HTMLElement | null
              if (target?.closest(`[data-dock-tab="${tabKey}"]`)) {
                e.preventDefault()
              }
            }}
            className="im-dock-popover z-[60] min-w-[92px] rounded-[12px] p-1 text-slate-900 outline-none"
          >
            <div className="flex flex-col gap-0.5">
              {menu.options.map((opt) => {
                const checked = opt.value === menu.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    data-dock-sort-option={opt.value}
                    onClick={() => {
                      setOpenMenuTabId(null)
                      menu.onSelect(opt.value)
                    }}
                    className={cn(
                      'flex h-[28px] w-full items-center justify-between gap-2.5 rounded-[8px] px-2.5 text-xs transition-colors duration-150',
                      checked
                        ? 'bg-slate-900/[0.08] font-semibold text-slate-950'
                        : 'font-medium text-slate-700 hover:bg-slate-900/[0.07] hover:text-slate-950'
                    )}
                  >
                    <span className="whitespace-nowrap">{opt.label}</span>
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {checked && <Check className="size-3.5 text-slate-900" />}
                    </span>
                  </button>
                )
              })}
            </div>
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    )
  }

  const primaryButton = (
    <button
      type="button"
      data-dock-tab={primaryKey}
      tabIndex={tagBrowseActive ? -1 : 0}
      aria-hidden={tagBrowseActive}
      aria-current={primarySelected ? 'page' : undefined}
      aria-haspopup={primarySelected && primaryHasMenu ? 'menu' : undefined}
      aria-expanded={primarySelected && primaryHasMenu ? primaryMenuOpen : undefined}
      onClick={() => {
        if (tagBrowseActive) return
        if (primarySelected && primaryHasMenu) {
          setOpenMenuTabId((prev) => (prev === primaryTab.id ? null : primaryTab.id))
          return
        }
        setOpenMenuTabId(null)
        onSelectTab(primaryTab.id)
      }}
      className={cn(
        'relative flex h-[30px] w-[56px] shrink-0 items-center justify-center rounded-[9px] text-xs font-medium transition-colors duration-150',
        tagBrowseActive
          ? 'pointer-events-none'
          : primarySelected
            ? 'font-semibold text-slate-950'
            : 'text-slate-700 hover:bg-white/18 hover:text-slate-950'
      )}
    >
      {primarySelected && (
        <m.span
          layoutId="im-dock-active-indicator"
          transition={reduceMotion ? { duration: 0 } : INDICATOR_SPRING}
          className="im-dock-lens pointer-events-none"
        />
      )}
      <m.span
        initial={false}
        animate={{
          x: tagBrowseActive ? 22 : 0,
          scale: tagBrowseActive ? 0.82 : 1,
          opacity: tagBrowseActive ? 0 : 1,
          filter: reduceMotion ? 'none' : tagBrowseActive ? 'blur(3px)' : 'blur(0px)',
        }}
        transition={
          reduceMotion
            ? { duration: 0 }
            : tagBrowseActive
              ? MERGE_CONVERGE_TRANSITION
              : MERGE_DIVERGE_TRANSITION
        }
        className="relative z-10 whitespace-nowrap will-change-transform"
      >
        {primaryTab.label}
      </m.span>
    </button>
  )

  return (
    <div
      data-bottom-dock="true"
      className={cn(
        'pointer-events-none fixed inset-x-0 bottom-4 z-30 flex items-center justify-center will-change-transform',
        reduceMotion
          ? 'transition-none duration-0'
          : hidden
            ? 'transition-transform duration-160 ease-out'
            : 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
        hidden ? 'translate-y-[76px] [&_*]:pointer-events-none!' : 'translate-y-0'
      )}
    >
      <div
        style={{
          transform: shiftLeft > 0 ? `translate3d(-${shiftLeft}px, 0, 0)` : 'translate3d(0, 0, 0)',
        }}
        className={cn(
          'flex items-center justify-center gap-2 will-change-transform',
          reduceMotion
            ? 'transition-none duration-0'
            : shiftLeft > 0
              ? 'transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]'
              : 'transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]'
        )}
      >
      {/* Main Slim Pure-Text Optical Frosted Navigation (exact concentric geometry: 40px outer / 14px radius -> 30px inner / 9px radius) */}
      <div className="glass-chrome im-dock-shell pointer-events-auto flex h-[40px] items-center rounded-[14px] p-[4px]">
        {selectMode ? (
          <div className="flex items-center gap-1 px-0.5">
            {!isTrashPage && (
              <TooltipGlass
                side="top"
                disabled={settingsOpen || hidden}
                content={allSelectedFavorited ? '取消收藏所选照片' : '收藏所选照片'}
              >
                <button
                  type="button"
                  disabled={selectedCount === 0}
                  onClick={onBatchFavorite}
                  className="flex h-[30px] items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium text-slate-900 transition-colors hover:bg-white/45 hover:text-slate-950 disabled:opacity-40"
                >
                  <Heart className={cn('size-3.5', allSelectedFavorited && 'fill-rose-500 text-rose-500')} />
                  <span>{allSelectedFavorited ? '取消收藏' : '收藏'}</span>
                </button>
              </TooltipGlass>
            )}
            <TooltipGlass
              side="top"
              disabled={settingsOpen || hidden}
              content={isTrashPage ? '恢复所选照片到原文件夹' : '将所选照片移入回收站'}
              shortcut={!isTrashPage ? 'Del' : undefined}
            >
              <button
                type="button"
                disabled={selectedCount === 0}
                onClick={onBatchTrashOrRestore}
                className={cn(
                  'flex h-[30px] items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition-colors disabled:opacity-40',
                  isTrashPage
                    ? 'text-slate-900 hover:bg-white/45 hover:text-slate-950'
                    : 'text-rose-600 hover:bg-rose-500/14 hover:text-rose-700'
                )}
              >
                {isTrashPage ? <RotateCcw className="size-3.5" /> : <Trash2 className="size-3.5" />}
                <span>{isTrashPage ? '恢复照片' : '移入回收站'}</span>
              </button>
            </TooltipGlass>
          </div>
        ) : (
          <>
            {/* Fixed-width Local / Online Mode Switch for exact dock alignment across modes */}
            <TooltipGlass
              side="top"
              disabled={settingsOpen || hidden}
              content={isOnline ? '当前：在线图库' : '当前：本地图库'}
              hint={isOnline ? '点击切回本地图库' : '点击切换至在线图库'}
            >
              <button
                type="button"
                data-dock-mode-switch="true"
                aria-label={isOnline ? '切换至本地图库' : '切换至在线图库'}
                aria-pressed={isOnline}
                onClick={() => {
                  setOpenMenuTabId(null)
                  onToggleMode()
                }}
                className={cn(
                  'relative flex h-[30px] w-[68px] shrink-0 items-center justify-center gap-1.5 rounded-[9px] text-xs font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.96]',
                  isOnline
                    ? 'bg-slate-900/[0.08] text-slate-950 hover:bg-slate-900/[0.13]'
                    : 'text-slate-700 hover:bg-white/28 hover:text-slate-950'
                )}
              >
                {isOnline ? (
                  <Globe className="size-3.5 shrink-0" />
                ) : (
                  <Images className="size-3.5 shrink-0" />
                )}
                <span className="text-[11px] font-semibold tracking-tight">
                  {isOnline ? '在线' : '本地'}
                </span>
                {isOnline && (
                  <span
                    aria-hidden="true"
                    className="absolute top-[5px] right-[5px] size-1.5 rounded-full bg-sky-600 ring-1 ring-white/80"
                  />
                )}
              </button>
            </TooltipGlass>

            {/* Hairline Separator */}
            <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-slate-900/[0.14]" />

            {/* Aligned 5-Slot Pure-Text Navigation Bar with Liquid-Glass [Primary + 标签] ⇄ 标签浏览 Morph */}
            <LayoutGroup id="im-dock">
              <nav
                aria-label={isOnline ? '在线导航' : '相册导航'}
                className="flex items-center gap-[2px]"
              >
                {/* Slots 0 & 1: Exact 114px Merge Pair ([56px] + 2px + [56px] ⇄ [114px 标签浏览]) */}
                <div
                  data-dock-tag-pair="true"
                  data-merged={tagBrowseActive ? 'true' : 'false'}
                  className="relative flex h-[30px] w-[114px] shrink-0 items-center gap-[2px]"
                >
                  {/* Shared active lens expands smoothly across both slots when merged */}
                  {tagBrowseActive && (
                    <m.span
                      layoutId="im-dock-active-indicator"
                      transition={reduceMotion ? { duration: 0 } : INDICATOR_SPRING}
                      className="im-dock-lens pointer-events-none"
                    />
                  )}

                  {/* Slot 0: 全部 / 推荐 */}
                  {renderMenuPopover(primaryTab, primaryKey, primaryMenuOpen, primaryButton)}

                  {/* Slot 1: 标签 */}
                  <TooltipGlass
                    side="top"
                    disabled={settingsOpen || hidden}
                    content={
                      !tagBrowseActive && activeTagFilterCount > 0
                        ? `标签浏览（已筛选 ${activeTagFilterCount} 项）`
                        : ''
                    }
                  >
                    <button
                      type="button"
                      data-dock-tab={`${mode}-tags`}
                      tabIndex={tagBrowseActive ? -1 : 0}
                      aria-hidden={tagBrowseActive}
                      aria-expanded={tagBrowseActive}
                      onClick={() => {
                        if (tagBrowseActive) return
                        setOpenMenuTabId(null)
                        onToggleTagBrowse()
                      }}
                      className={cn(
                        'relative flex h-[30px] w-[56px] shrink-0 items-center justify-center rounded-[9px] text-xs font-medium transition-colors duration-150',
                        tagBrowseActive
                          ? 'pointer-events-none'
                          : 'text-slate-700 hover:bg-white/18 hover:text-slate-950'
                      )}
                    >
                      <m.span
                        initial={false}
                        animate={{
                          x: tagBrowseActive ? -22 : 0,
                          scale: tagBrowseActive ? 0.82 : 1,
                          opacity: tagBrowseActive ? 0 : 1,
                          filter: reduceMotion ? 'none' : tagBrowseActive ? 'blur(3px)' : 'blur(0px)',
                        }}
                        transition={
                          reduceMotion
                            ? { duration: 0 }
                            : tagBrowseActive
                              ? MERGE_CONVERGE_TRANSITION
                              : MERGE_DIVERGE_TRANSITION
                        }
                        className="relative z-10 whitespace-nowrap will-change-transform"
                      >
                        标签
                      </m.span>
                      {!tagBrowseActive && activeTagFilterCount > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute top-[5px] right-[7px] z-10 size-1.5 rounded-full bg-sky-600 ring-1 ring-white/80"
                        />
                      )}
                    </button>
                  </TooltipGlass>

                  {/* Unified Merged Hit Layer & Converged "标签浏览" Typography */}
                  <TooltipGlass
                    side="top"
                    disabled={settingsOpen || hidden}
                    content={tagBrowseActive ? '点击收起标签栏' : ''}
                    shortcut={tagBrowseActive ? 'Esc' : undefined}
                  >
                    <button
                      type="button"
                      data-dock-tab={`${mode}-tag-browse`}
                      tabIndex={tagBrowseActive ? 0 : -1}
                      aria-hidden={!tagBrowseActive}
                      aria-current={tagBrowseActive ? 'page' : undefined}
                      aria-label="收起标签浏览栏"
                      onClick={() => {
                        if (!tagBrowseActive) return
                        setOpenMenuTabId(null)
                        onToggleTagBrowse()
                      }}
                      className={cn(
                        'absolute inset-0 z-10 flex items-center justify-center rounded-[9px] text-xs font-semibold tracking-wide text-slate-950',
                        tagBrowseActive ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'
                      )}
                    >
                      <m.span
                        initial={false}
                        animate={{
                          opacity: tagBrowseActive ? 1 : 0,
                          scale: tagBrowseActive ? 1 : 0.84,
                          scaleX: tagBrowseActive ? 1 : 0.88,
                          filter: reduceMotion ? 'none' : tagBrowseActive ? 'blur(0px)' : 'blur(3px)',
                        }}
                        transition={
                          reduceMotion
                            ? { duration: 0 }
                            : tagBrowseActive
                              ? MERGED_LABEL_IN_TRANSITION
                              : MERGED_LABEL_OUT_TRANSITION
                        }
                        className="inline-flex items-center gap-1 whitespace-nowrap will-change-transform"
                      >
                        <span>标签浏览</span>
                        {activeTagFilterCount > 0 && (
                          <span className="inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-slate-900/85 px-1 text-[9.5px] font-semibold tabular-nums text-white">
                            {activeTagFilterCount}
                          </span>
                        )}
                      </m.span>
                    </button>
                  </TooltipGlass>
                </div>

                {/* Slots 2, 3, 4: Aligned Trailing Tabs (文件夹/排行 · 收藏/收藏 · 回收站/历史记录) */}
                {trailingTabs.map((tab) => {
                  const selected = !tagBrowseActive && tab.id === activeTab
                  const hasMenu = Boolean(tab.menu && tab.menu.options.length > 0)
                  const isMenuOpen = selected && hasMenu && openMenuTabId === tab.id
                  const tabKey = `${mode}-${tab.id}`

                  const buttonEl = (
                    <button
                      type="button"
                      data-dock-tab={tabKey}
                      aria-current={selected ? 'page' : undefined}
                      aria-haspopup={selected && hasMenu ? 'menu' : undefined}
                      aria-expanded={selected && hasMenu ? isMenuOpen : undefined}
                      onClick={() => {
                        if (selected && hasMenu) {
                          setOpenMenuTabId((prev) => (prev === tab.id ? null : tab.id))
                          return
                        }
                        setOpenMenuTabId(null)
                        onSelectTab(tab.id)
                      }}
                      className={cn(
                        'relative flex h-[30px] shrink-0 items-center justify-center rounded-[9px] px-2.5 text-xs font-medium transition-colors duration-150',
                        tab.slotClassName,
                        selected
                          ? 'font-semibold text-slate-950'
                          : 'text-slate-700 hover:bg-white/18 hover:text-slate-950'
                      )}
                    >
                      {selected && (
                        <m.span
                          layoutId="im-dock-active-indicator"
                          transition={reduceMotion ? { duration: 0 } : INDICATOR_SPRING}
                          className="im-dock-lens pointer-events-none"
                        />
                      )}
                      <span className="relative z-10 whitespace-nowrap">{tab.label}</span>
                    </button>
                  )

                  return (
                    <React.Fragment key={tabKey}>
                      {hasMenu ? renderMenuPopover(tab, tabKey, isMenuOpen, buttonEl) : buttonEl}
                    </React.Fragment>
                  )
                })}
              </nav>
            </LayoutGroup>
          </>
        )}
      </div>

      {/* Independent Companion Settings Block (Concentric 40×40px / 14px radius matching Dock) */}
      <TooltipGlass side="top" disabled={settingsOpen || hidden} content="设置">
        <button
          type="button"
          aria-label="设置"
          onClick={() => {
            setOpenMenuTabId(null)
            onOpenSettings()
          }}
          className="glass-chrome im-dock-shell pointer-events-auto relative flex size-[40px] items-center justify-center rounded-[14px] text-slate-800 transition-[background-color,color,transform] duration-150 hover:bg-white/32 hover:text-slate-950 active:scale-[0.95]"
        >
          <Settings className="size-4" />
          {settingsActiveDot && (
            <span
              aria-hidden="true"
              className="absolute top-2 right-2 size-1.5 rounded-full bg-[var(--status-info)] animate-pulse"
            />
          )}
        </button>
      </TooltipGlass>
      </div>
    </div>
  )
}
