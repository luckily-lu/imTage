import { useEffect, useRef } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { ViewerItem } from '@/lib/api/types'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { RetryThumbnail } from '@/modules/gallery/RetryThumbnail'

export interface ViewerFilmstripProps {
  open: boolean
  items: ViewerItem[]
  currentIndex: number
  inspectorOpen: boolean
  onSelect: (index: number) => void
}

export function ViewerFilmstrip({
  open,
  items,
  currentIndex,
  inspectorOpen,
  onSelect,
}: ViewerFilmstripProps) {
  const stripRef = useRef<HTMLDivElement>(null)
  const start = Math.max(0, currentIndex - 20)
  const end = Math.min(items.length, currentIndex + 21)
  const slice = items.slice(start, end)

  useEffect(() => {
    if (!open || !stripRef.current) return
    const activeEl = stripRef.current.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [open, currentIndex])

  useEffect(() => {
    const strip = stripRef.current
    if (!open || !strip) return
    const scroll = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      event.preventDefault()
      event.stopPropagation()
      strip.scrollLeft += event.deltaY
    }
    strip.addEventListener('wheel', scroll, { passive: false })
    return () => strip.removeEventListener('wheel', scroll)
  }, [open])

  return (
    <AnimatePresence>
      {open && (
        <div
          key="viewer-filmstrip"
          aria-label="缩略图导航条"
          className="av-film-wrap pointer-events-none fixed bottom-4 z-30 flex justify-center transition-[right] duration-300"
          style={{
            left: 72,
            right: inspectorOpen ? 344 : 72,
          }}
        >
          <m.div
            ref={stripRef}
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            transition={Spring.presets.snappy}
            className="glass-viewer viewer-accent-surface scrollbar-hide pointer-events-auto flex max-w-full items-center gap-1.5 overflow-x-auto rounded-xl p-1.5"
          >
            {slice.map((item, offset) => {
              const idx = start + offset
              const active = idx === currentIndex
              return (
                <RetryThumbnail
                  key={item.key}
                  src={item.thumbSrc}
                  alt={item.title}
                  lazy
                  button={{
                    'data-active': active,
                    'aria-label': item.title,
                    title: `${idx + 1} · ${item.title}`,
                    onClick: () => onSelect(idx),
                    className: cn(
                      'relative h-12 shrink-0 overflow-hidden rounded-lg transition-all duration-150',
                      active
                        ? 'w-14 ring-2 ring-white/95 opacity-100 scale-[1.03]'
                        : 'w-11 opacity-60 hover:opacity-95'
                    ),
                  }}
                />
              )
            })}
          </m.div>
        </div>
      )}
    </AnimatePresence>
  )
}
