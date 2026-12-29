import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Clock,
  Download,
  Film,
  Heart,
  Layers,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Tag,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react'
import { PopoverGlass, PopoverGlassContent, PopoverGlassTrigger, TooltipGlass } from '@/components/glass'
import type { ViewerItem } from '@/lib/api/types'
import { cn } from '@/lib/utils'

export type ZoomPreset = 'fit' | 'width' | 'raw' | '125' | '150' | '200'

export interface ViewerSpineProps {
  item: ViewerItem
  activePage: number
  visible: boolean
  closing?: boolean
  totalCount: number
  inspectorOpen: boolean
  filmstripOpen: boolean
  playing: boolean
  playPaused: boolean
  seconds: 3 | 5 | 10
  zoomPct: number
  zoomPreset: ZoomPreset | 'custom'
  savingOnline?: boolean
  onToggleFavorite: () => void
  onToggleInspector: () => void
  onSelectZoomPreset: (preset: ZoomPreset) => void
  onZoomIn: () => void
  onZoomOut: () => void
  onToggleFilmstrip: () => void
  onStartPlay: () => void
  onTogglePlayPause: () => void
  onChangeSeconds: (sec: 3 | 5 | 10) => void
  onExitPlay: () => void
  onDownloadOnline?: (pages?: number[]) => void
  onTrashOrRestore?: () => void
}

function SpineButton({
  label,
  shortcut,
  showTooltip = true,
  active,
  liked,
  accent,
  danger,
  disabled,
  onClick,
  children,
}: {
  label: string
  shortcut?: string
  showTooltip?: boolean
  active?: boolean
  liked?: boolean
  accent?: boolean
  danger?: boolean
  disabled?: boolean
  onClick?: () => void
  children: React.ReactNode
}) {
  return (
    <TooltipGlass tone="dark" side="right" content={showTooltip ? label : ''} shortcut={shortcut}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          'flex size-[34px] items-center justify-center rounded-full transition-all duration-150 active:scale-[0.92] disabled:opacity-35',
          danger
            ? 'text-white/82 hover:bg-rose-500/25 hover:text-rose-200'
            : liked
              ? 'text-rose-400 hover:bg-rose-500/20 hover:text-rose-300'
              : accent
                ? 'text-sky-300 hover:bg-sky-500/20 hover:text-sky-200'
                : active
                  ? 'bg-white/[0.18] text-white'
                  : 'text-white/82 hover:bg-white/[0.12] hover:text-white'
        )}
      >
        {children}
      </button>
    </TooltipGlass>
  )
}

const ZOOM_PRESETS: Array<[ZoomPreset, string]> = [
  ['fit', '适屏'],
  ['width', '适宽'],
  ['raw', '原始像素'],
  ['125', '125%'],
  ['150', '150%'],
  ['200', '200%'],
]

/**
 * Faithful legacy imTage Left Vertical Tool Spine styled in 7.5/10 Frosted Glass.
 * Exact legacy tool grouping & order:
 * - Normal mode: [Online Save/Pages] | Favorite, Tags | Zoom Popover, Play, Filmstrip | [Trash/Restore]
 * - Slideshow mode: Status Dot, Pause/Resume | Interval, Zoom | Exit Play
 * (Back/Close Viewer button lives in its original position on the Top-Right aligned bar!)
 */
export function ViewerSpine({
  item,
  activePage,
  visible,
  closing = false,
  totalCount,
  inspectorOpen,
  filmstripOpen,
  playing,
  playPaused,
  seconds,
  zoomPct,
  zoomPreset,
  savingOnline,
  onToggleFavorite,
  onToggleInspector,
  onSelectZoomPreset,
  onZoomIn,
  onZoomOut,
  onToggleFilmstrip,
  onStartPlay,
  onTogglePlayPause,
  onChangeSeconds,
  onExitPlay,
  onDownloadOnline,
  onTrashOrRestore,
}: ViewerSpineProps) {
  const spineRef = useRef<HTMLElement>(null)
  const zoomTriggerRef = useRef<HTMLButtonElement>(null)
  const intervalTriggerRef = useRef<HTMLButtonElement>(null)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [intervalOpen, setIntervalOpen] = useState(false)

  // Close popovers and release button focus whenever HUD hides so no tooltip or focus trap lingers
  useEffect(() => {
    if (!visible) {
      setZoomOpen(false)
      setIntervalOpen(false)
      const activeEl = document.activeElement
      if (activeEl instanceof HTMLElement && spineRef.current?.contains(activeEl)) {
        activeEl.blur()
      }
    }
  }, [visible])

  // Also close interval popover when leaving slideshow mode
  useEffect(() => {
    if (!playing) setIntervalOpen(false)
  }, [playing])

  const isCustomZoom = zoomPreset !== 'fit'

  const zoomPopover = (
    <PopoverGlass open={zoomOpen && visible} onOpenChange={setZoomOpen}>
      <TooltipGlass
        tone="dark"
        side="right"
        content={visible && !zoomOpen ? `缩放 · ${zoomPct}%` : ''}
        shortcut="+/-"
      >
        <PopoverGlassTrigger asChild>
          <button
            ref={zoomTriggerRef}
            type="button"
            aria-label={`缩放（当前 ${zoomPct}%）`}
            className={cn(
              'flex size-[34px] items-center justify-center rounded-full transition-all duration-150 active:scale-[0.92]',
              isCustomZoom
                ? 'bg-sky-500/22 text-sky-300 hover:bg-sky-500/30 hover:text-sky-200'
                : 'text-white/82 hover:bg-white/[0.12] hover:text-white'
            )}
          >
            <ZoomIn className="size-[17px]" />
          </button>
        </PopoverGlassTrigger>
      </TooltipGlass>
      <PopoverGlassContent
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          zoomTriggerRef.current?.blur()
        }}
        tone="dark"
        side="right"
        align="center"
        sideOffset={12}
        className="w-[164px] p-1.5"
      >
        <div className="mb-1 flex items-center justify-between gap-1 border-b border-white/[0.1] px-1.5 pb-1.5">
          <TooltipGlass tone="dark" side="top" content="缩小" shortcut="-">
            <button
              type="button"
              aria-label="缩小"
              onClick={onZoomOut}
              className="flex size-6 items-center justify-center rounded-md text-white/75 hover:bg-white/[0.12] hover:text-white"
            >
              <Minus className="size-3.5" />
            </button>
          </TooltipGlass>
          <span className="text-[11px] font-medium tabular-nums text-white/85">{zoomPct}%</span>
          <TooltipGlass tone="dark" side="top" content="放大" shortcut="+">
            <button
              type="button"
              aria-label="放大"
              onClick={onZoomIn}
              className="flex size-6 items-center justify-center rounded-md text-white/75 hover:bg-white/[0.12] hover:text-white"
            >
              <Plus className="size-3.5" />
            </button>
          </TooltipGlass>
        </div>
        <div className="flex flex-col gap-0.5">
          {ZOOM_PRESETS.map(([preset, label]) => (
            <button
              key={preset}
              type="button"
              onClick={() => onSelectZoomPreset(preset)}
              className={cn(
                'flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
                zoomPreset === preset
                  ? 'bg-white/[0.16] text-white'
                  : 'text-white/80 hover:bg-white/[0.1] hover:text-white'
              )}
            >
              <span>{label}</span>
              {zoomPreset === preset && <Check className="size-3.5 text-white" />}
            </button>
          ))}
        </div>
      </PopoverGlassContent>
    </PopoverGlass>
  )

  return (
    <nav
      ref={spineRef}
      aria-label="看图器工具栏"
      className={cn(
        // Put glass-viewer directly on <nav> (no opacity-animating parent wrapping backdrop-filter)
        // so WebView2 never collapses backdrop-filter blur mid-transition (L-08).
        'av-spine glass-viewer viewer-accent-surface fixed top-1/2 left-4 z-30 flex w-[44px] -translate-y-1/2 flex-col items-center gap-[3px] rounded-[22px] py-[5px] ease-[cubic-bezier(0.22,1,0.36,1)]',
        closing ? 'transition-[transform,opacity] duration-100' : 'transition-[transform,opacity] duration-220',
        visible ? 'opacity-100 translate-x-0' : 'pointer-events-none opacity-0 -translate-x-4'
      )}
    >
      {playing ? (
        <>
          {/* Legacy Slideshow Play Mode Spine */}
          <TooltipGlass tone="dark" side="right" content={visible ? (playPaused ? '幻灯片已暂停' : '幻灯片播放中') : ''}>
            <span
              className={cn(
                'my-1 size-[7px] rounded-full transition-colors',
                playPaused
                  ? 'bg-white/35'
                  : 'bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.7)]'
              )}
            />
          </TooltipGlass>
          <SpineButton
            label={playPaused ? '继续' : '暂停'}
            shortcut="Space"
            showTooltip={visible}
            onClick={onTogglePlayPause}
          >
            {playPaused ? <Play className="size-[17px]" /> : <Pause className="size-[17px]" />}
          </SpineButton>

          <div className="my-[3px] h-[0.5px] w-4 bg-white/[0.18]" />

          <PopoverGlass open={intervalOpen && visible} onOpenChange={setIntervalOpen}>
            <TooltipGlass
              tone="dark"
              side="right"
              content={visible && !intervalOpen ? `切换间隔：${seconds} 秒` : ''}
            >
              <PopoverGlassTrigger asChild>
                <button
                  ref={intervalTriggerRef}
                  type="button"
                  aria-label={`切换间隔：${seconds} 秒`}
                  className="flex size-[34px] items-center justify-center rounded-full text-white/82 transition-all hover:bg-white/[0.12] hover:text-white"
                >
                  <Clock className="size-[17px]" />
                </button>
              </PopoverGlassTrigger>
            </TooltipGlass>
            <PopoverGlassContent
              onEscapeKeyDown={(event) => event.stopPropagation()}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                intervalTriggerRef.current?.blur()
              }}
              tone="dark"
              side="right"
              align="center"
              sideOffset={12}
              className="w-[112px] p-1"
            >
              {([3, 5, 10] as const).map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => onChangeSeconds(sec)}
                  className={cn(
                    'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
                    seconds === sec ? 'bg-white/[0.16] text-white' : 'text-white/80 hover:bg-white/[0.1]'
                  )}
                >
                  <span>{sec} 秒</span>
                  {seconds === sec && <Check className="size-3.5" />}
                </button>
              ))}
            </PopoverGlassContent>
          </PopoverGlass>

          {zoomPopover}

          <div className="my-[3px] h-[0.5px] w-4 bg-white/[0.18]" />

          <SpineButton label="退出播放" shortcut="Esc" showTooltip={visible} onClick={onExitPlay}>
            <X className="size-[15px]" />
          </SpineButton>
        </>
      ) : (
        <>
          {/* Online Save / Page Select Group (exact legacy top extraTools) */}
          {item.mode === 'online' && onDownloadOnline && !item.animated && (
            <>
              <SpineButton
                label={item.saved ? '已保存到本地（点击可重存）' : '保存到本地'}
                shortcut="S"
                showTooltip={visible}
                accent={!item.saved}
                disabled={savingOnline}
                onClick={() => onDownloadOnline()}
              >
                {item.saved ? (
                  <Check className="size-[17px] text-emerald-300" />
                ) : (
                  <Download className="size-[17px]" />
                )}
              </SpineButton>
              {(item.pageCount || 1) > 1 && (
                <SpineButton
                  label="保存当前页"
                  shortcut="Shift+S"
                  showTooltip={visible}
                  onClick={() => onDownloadOnline([activePage])}
                >
                  <Layers className="size-[17px]" />
                </SpineButton>
              )}
              <div className="my-[3px] h-[0.5px] w-4 bg-white/[0.18]" />
            </>
          )}

          {/* Favorite + Tags Panel Toggle (exact legacy main group) */}
          {!item.trashed && (
            <SpineButton
              label={item.favorite ? '取消收藏' : '收藏'}
              shortcut="F"
              showTooltip={visible}
              liked={item.favorite}
              onClick={onToggleFavorite}
            >
              <Heart
                className={cn(
                  'size-[17px]',
                  item.favorite && 'fill-rose-400 text-rose-400'
                )}
              />
            </SpineButton>
          )}

          <SpineButton
            label={inspectorOpen ? '收起标签栏' : '展开标签栏'}
            shortcut="I"
            showTooltip={visible}
            active={inspectorOpen}
            onClick={onToggleInspector}
          >
            <Tag className="size-[17px]" />
          </SpineButton>

          <div className="my-[3px] h-[0.5px] w-4 bg-white/[0.18]" />

          {/* Zoom Popover + Slideshow Play + Filmstrip (exact legacy view group) */}
          {zoomPopover}

          {item.mode === 'local' && !item.trashed && (
            <SpineButton label="幻灯片播放" shortcut="F5" showTooltip={visible} onClick={onStartPlay}>
              <Play className="size-[17px]" />
            </SpineButton>
          )}

          {totalCount > 1 && (
            <SpineButton
              label={filmstripOpen ? '收起缩略图条' : '展开缩略图条'}
              shortcut="G"
              showTooltip={visible}
              active={filmstripOpen}
              onClick={onToggleFilmstrip}
            >
              <Film className="size-[17px]" />
            </SpineButton>
          )}

          {/* Trash / Restore (exact legacy bottom group) */}
          {item.mode === 'local' && onTrashOrRestore && (
            <>
              <div className="my-[3px] h-[0.5px] w-4 bg-white/[0.18]" />
              <SpineButton
                label={item.trashed ? '恢复照片' : '移入回收站'}
                shortcut={item.trashed ? undefined : 'Del'}
                showTooltip={visible}
                danger={!item.trashed}
                onClick={onTrashOrRestore}
              >
                {item.trashed ? (
                  <RotateCcw className="size-[17px]" />
                ) : (
                  <Trash2 className="size-[17px]" />
                )}
              </SpineButton>
            </>
          )}
        </>
      )}
    </nav>
  )
}
