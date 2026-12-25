import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Check, Globe, Heart, Images, RotateCcw, Settings, Trash2 } from 'lucide-react'
import { LayoutGroup, m } from 'motion/react'
import { TooltipGlass } from '@/components/glass'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface DockTabMenuOption {
  value: string
  label: string
}

export interface DockTabMenu {
  value: string
  tooltip: string
  options: DockTabMenuOption[]
  onSelect: (value: string) => void
}

export interface DockTab {
  id: string
  label: string
  menu?: DockTabMenu
}

export interface BottomDockProps {
  mode: 'local' | 'online'
  onToggleMode: () => void
  tabs: DockTab[]
  activeTab: string
  onSelectTab: (id: string) => void
  onOpenSettings: () => void
  settingsActiveDot?: boolean
  selectMode?: boolean
  selectedCount?: number
  isTrashPage?: boolean
  allSelectedFavorited?: boolean
  onBatchFavorite?: () => void
  onBatchTrashOrRestore?: () => void
  hidden?: boolean
}

export function BottomDock({
  mode,
  onToggleMode,
  tabs,
  activeTab,
  onSelectTab,
  onOpenSettings,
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
  const searchDrawerOpen = useAppStore((s) => s.searchDrawerOpen)
  const settingsOpen = useAppStore((s) => s.settings.open)
  const [openMenuTabId, setOpenMenuTabId] = React.useState<string | null>(null)

  // Always dismiss the upward sort menu when mode, active tab, selection, drawers or chrome visibility changes.
  React.useEffect(() => {
    setOpenMenuTabId(null)
  }, [mode, activeTab, selectMode, hidden, searchDrawerOpen, settingsOpen])

  return (
    <div
      data-bottom-dock="true"
      className={cn(
        'pointer-events-none fixed inset-x-0 bottom-4 z-30 flex items-center justify-center gap-2 will-change-transform',
        reduceMotion
          ? 'transition-none duration-0'
          : hidden
            ? 'transition-transform duration-160 ease-out'
            : 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
        hidden ? 'translate-y-[76px] [&_*]:pointer-events-none!' : 'translate-y-0'
      )}
    >
      {/* Main Slim Pure-Text Optical Frosted Navigation (exact concentric geometry: 40px outer / 30px inner) */}
      <div className="glass-chrome pointer-events-auto flex h-[40px] items-center rounded-[13px] p-[4px]">
        {selectMode ? (
          <div className="flex items-center gap-1 px-0.5">
            {!isTrashPage && (
              <button
                type="button"
                disabled={selectedCount === 0}
                onClick={onBatchFavorite}
                className="flex h-[30px] items-center gap-1.5 rounded-[8px] px-3 text-xs font-medium text-slate-900 transition-colors hover:bg-slate-900/[0.09] hover:text-slate-950 disabled:opacity-40"
              >
                <Heart className={cn('size-3.5', allSelectedFavorited && 'fill-rose-500 text-rose-500')} />
                <span>{allSelectedFavorited ? '取消收藏' : '收藏'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={onBatchTrashOrRestore}
              className={cn(
                'flex h-[30px] items-center gap-1.5 rounded-[8px] px-3 text-xs font-medium transition-colors disabled:opacity-40',
                isTrashPage
                  ? 'text-slate-900 hover:bg-slate-900/[0.09] hover:text-slate-950'
                  : 'text-rose-600 hover:bg-rose-500/14 hover:text-rose-700'
              )}
            >
              {isTrashPage ? <RotateCcw className="size-3.5" /> : <Trash2 className="size-3.5" />}
              <span>{isTrashPage ? '恢复照片' : '移入回收站'}</span>
            </button>
          </div>
        ) : (
          <>
            {/* Restrained Local / Online Switch */}
            <TooltipGlass
              side="top"
              content={isOnline ? '当前：在线图库（点击切回本地）' : '当前：本地图库（点击切换在线）'}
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
                  'relative flex h-[30px] items-center gap-1.5 rounded-[8px] px-2.5 text-xs font-medium transition-colors duration-150',
                  isOnline
                    ? 'bg-slate-900/[0.08] text-slate-950 hover:bg-slate-900/[0.13]'
                    : 'text-slate-700 hover:bg-slate-900/[0.07] hover:text-slate-950'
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
                    className="size-1.5 rounded-full bg-sky-600 ring-1 ring-white/75"
                  />
                )}
              </button>
            </TooltipGlass>

            {/* Hairline Separator distinguishing mode switch from pure-text page tabs */}
            <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-slate-900/[0.14]" />

            {/* 5 Pure-Text Navigation Tabs (re-clicking active sortable tab expands compact upward glass menu) */}
            <LayoutGroup id="im-dock">
              <nav
                aria-label={isOnline ? '在线导航' : '相册导航'}
                className="flex items-center gap-0.5"
              >
                {tabs.map((tab) => {
                  const selected = tab.id === activeTab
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
                        'relative flex h-[30px] items-center rounded-[8px] px-3 text-xs font-medium transition-colors duration-150',
                        selected
                          ? 'font-semibold text-slate-950'
                          : 'text-slate-700 hover:text-slate-950'
                      )}
                    >
                      {selected && (
                        <m.span
                          layoutId="im-dock-active-indicator"
                          transition={reduceMotion ? { duration: 0 } : Spring.presets.snappy}
                          className="absolute inset-0 rounded-[8px] border border-white/30 bg-white/25 shadow-[0_1px_3px_rgba(15,23,42,0.09)]"
                        />
                      )}
                      <span className="relative z-10 whitespace-nowrap">{tab.label}</span>
                    </button>
                  )

                  if (!hasMenu || !tab.menu) {
                    return <React.Fragment key={tabKey}>{buttonEl}</React.Fragment>
                  }

                  const menu = tab.menu
                  return (
                    <PopoverPrimitive.Root
                      key={tabKey}
                      open={isMenuOpen}
                      onOpenChange={(open) => {
                        if (!open) setOpenMenuTabId(null)
                      }}
                    >
                      <PopoverPrimitive.Anchor asChild>
                        <span className="relative flex">
                          <TooltipGlass
                            side="top"
                            content={menu.tooltip}
                            disabled={!selected || isMenuOpen}
                          >
                            {buttonEl}
                          </TooltipGlass>
                        </span>
                      </PopoverPrimitive.Anchor>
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
                })}
              </nav>
            </LayoutGroup>
          </>
        )}
      </div>

      {/* Independent Companion Settings Block (Concentric 40×40px / 13px radius matching Dock) */}
      <TooltipGlass side="top" content="设置">
        <button
          type="button"
          aria-label="设置"
          onClick={() => {
            setOpenMenuTabId(null)
            onOpenSettings()
          }}
          className="glass-chrome pointer-events-auto relative flex size-[40px] items-center justify-center rounded-[13px] text-slate-900 transition-colors duration-150 hover:bg-white/45 hover:text-slate-950"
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
  )
}
