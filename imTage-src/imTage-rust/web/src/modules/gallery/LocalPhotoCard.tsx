import { memo, useEffect, useRef, useState } from 'react'
import { Check, Layers, Loader2, Play } from 'lucide-react'
import type { LocalPhoto } from '@/lib/api/types'
import { cn } from '@/lib/utils'

export interface LocalPhotoCardProps {
  photo: LocalPhoto
  selectMode: boolean
  selected: boolean
  hoverMotionEnabled?: boolean
  onOpen: (photo: LocalPhoto, triggerEl: HTMLElement | null) => void
  onToggleSelect: (photo: LocalPhoto, shiftKey: boolean) => void
  onContextMenu: (e: React.MouseEvent, photo: LocalPhoto) => void
}

/**
 * Local gallery card:
 * Strict pure-image aesthetic — instant pure-CSS subtle zoom on hover,
 * quiet top-left multi-page / animated GIF badge, and hover GIF playback when enabled.
 */
export const LocalPhotoCard = memo(function LocalPhotoCard({
  photo,
  selectMode,
  selected,
  hoverMotionEnabled = true,
  onOpen,
  onToggleSelect,
  onContextMenu,
}: LocalPhotoCardProps) {
  const triggerRef = useRef<HTMLDivElement>(null)
  const gifImgRef = useRef<HTMLImageElement>(null)
  const hoverTimerRef = useRef<number>(0)
  const [playingGif, setPlayingGif] = useState(false)
  const [gifReady, setGifReady] = useState(false)

  const pageCount = Number(photo.pageCount) || 1
  const isLocalAnimated = Boolean(photo.animated || photo.format?.toLowerCase() === 'gif')

  useEffect(() => {
    if (!playingGif) return
    const img = gifImgRef.current
    if (img && img.complete && img.naturalWidth > 0) {
      setGifReady(true)
    }
  }, [playingGif, photo.originalSrc])

  useEffect(() => {
    setPlayingGif(false)
    setGifReady(false)
  }, [photo.id])

  useEffect(() => {
    return () => window.clearTimeout(hoverTimerRef.current)
  }, [])

  const handlePointerEnter = () => {
    if (!hoverMotionEnabled || !isLocalAnimated || selectMode) return
    window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = window.setTimeout(() => {
      setPlayingGif(true)
    }, 160)
  }

  const handlePointerLeave = () => {
    window.clearTimeout(hoverTimerRef.current)
    setPlayingGif(false)
    setGifReady(false)
  }

  return (
    <div
      ref={triggerRef}
      data-photo-tile="true"
      data-viewer-trigger-id={photo.id}
      role="button"
      tabIndex={0}
      aria-label={photo.title}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onClick={(e) => {
        if (selectMode || e.ctrlKey || e.metaKey || e.shiftKey) {
          e.preventDefault()
          onToggleSelect(photo, e.shiftKey)
          return
        }
        onOpen(photo, triggerRef.current)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (selectMode) onToggleSelect(photo, e.shiftKey)
          else onOpen(photo, triggerRef.current)
        }
      }}
      onContextMenu={(e) => onContextMenu(e, photo)}
      className={cn(
        'group relative size-full cursor-pointer overflow-hidden rounded-[6px] bg-slate-900/[0.05] shadow-[0_1px_3px_rgba(15,23,42,0.06)] transition-[box-shadow,transform] duration-180 ease-out',
        selected && 'scale-[0.975] ring-2 ring-slate-900 ring-offset-2 ring-offset-[#f5f6f9]'
      )}
    >
      <img
        src={photo.src}
        alt={photo.title}
        decoding="sync"
        draggable={false}
        className="size-full object-cover transition-transform duration-300 ease-out will-change-transform group-hover:scale-[1.045]"
      />

      {/* Local Animated Image Hover Playback Overlay (GIF / APNG / Animated WebP) */}
      {isLocalAnimated && playingGif && (
        <img
          ref={gifImgRef}
          src={photo.originalSrc}
          alt=""
          draggable={false}
          onLoad={() => setGifReady(true)}
          onError={() => {
            setPlayingGif(false)
            setGifReady(false)
          }}
          className={cn(
            'pointer-events-none absolute inset-0 size-full object-cover transition-all duration-300 ease-out will-change-transform group-hover:scale-[1.045]',
            gifReady ? 'opacity-100' : 'opacity-0'
          )}
        />
      )}

      {/* Quiet Top-Left Indicator for Multi-Page or Animated Image */}
      {!selectMode && (isLocalAnimated || pageCount > 1) && (
        <span
          aria-hidden="true"
          data-badge={isLocalAnimated ? 'motion' : 'pages'}
          className={cn(
            'glass-badge pointer-events-none absolute top-2 left-2 z-10 inline-flex h-[19px] items-center gap-1 rounded-[5px] px-1.5 text-[10px] font-semibold tabular-nums text-white/95 shadow-[0_1px_4px_rgba(0,0,0,0.22)] transition-opacity duration-180',
            isLocalAnimated && gifReady && 'opacity-0'
          )}
        >
          {isLocalAnimated ? (
            <>
              {playingGif && !gifReady ? (
                <Loader2 className="size-2.5 animate-spin" />
              ) : (
                <Play className="size-2.5 fill-current" />
              )}
              <span>动图</span>
            </>
          ) : (
            <>
              <Layers className="size-2.5 shrink-0 opacity-90" />
              <span>{pageCount}P</span>
            </>
          )}
        </span>
      )}

      {/* Selection checkbox only when in batch select mode */}
      {selectMode && (
        <span
          aria-hidden="true"
          className={cn(
            'absolute top-2 right-2 flex size-5 items-center justify-center rounded-md border transition-[transform,background-color,border-color,color] duration-150 ease-out',
            selected
              ? 'scale-100 border-slate-900 bg-slate-900 text-white'
              : 'scale-95 border-white/75 bg-slate-900/35 text-transparent backdrop-blur-sm'
          )}
        >
          <Check className="size-3.5 stroke-[2.8]" />
        </span>
      )}
    </div>
  )
})
