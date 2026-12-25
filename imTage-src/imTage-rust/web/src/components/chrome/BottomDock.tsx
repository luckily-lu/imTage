import { Globe, Heart, Images, RotateCcw, Settings, Trash2 } from 'lucide-react'
import { LayoutGroup, m } from 'motion/react'
import { TooltipGlass } from '@/components/glass'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface DockTab {
  id: string
  label: string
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
      {/* Main Slim Pure-Text Optical Frosted Navigation (8/10 Transparent, exact concentric geometry: 40px outer / 30px inner) */}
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
                aria-label={isOnline ? '切换至本地图库' : '切换至在线图库'}
                aria-pressed={isOnline}
                onClick={onToggleMode}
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

            {/* 5 Pure-Text Navigation Tabs */}
            <LayoutGroup id="im-dock">
              <nav
                aria-label={isOnline ? '在线导航' : '相册导航'}
                className="flex items-center gap-0.5"
              >
                {tabs.map((tab) => {
                  const selected = tab.id === activeTab
                  return (
                    <button
                      key={`${mode}-${tab.id}`}
                      type="button"
                      aria-current={selected ? 'page' : undefined}
                      onClick={() => onSelectTab(tab.id)}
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
                      <span className="relative z-10 whitespace-nowrap">
                        {tab.label}
                      </span>
                    </button>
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
          onClick={onOpenSettings}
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
