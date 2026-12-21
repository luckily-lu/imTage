import { useEffect, useRef, useState } from 'react'
import { clamp, cn } from '@/lib/utils'

export interface FloatingScrollbarProps {
  scrollerRef: React.RefObject<HTMLElement | null>
  contentVersion?: number | string
  hidden?: boolean
}

export function FloatingScrollbar({ scrollerRef, contentVersion, hidden }: FloatingScrollbarProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState<{ thumbH: number; thumbY: number; scrollable: boolean }>({
    thumbH: 40,
    thumbY: 0,
    scrollable: false,
  })
  const [active, setActive] = useState(false)
  const [dragging, setDragging] = useState(false)
  const idleTimerRef = useRef<number>(0)
  const dragRef = useRef<{ pointerId: number; startY: number; startScroll: number } | null>(null)

  useEffect(() => {
    const scroller = scrollerRef.current
    const track = trackRef.current
    if (!scroller || !track) return

    let raf = 0
    const sync = () => {
      raf = 0
      const sH = scroller.clientHeight
      const maxScroll = Math.max(0, scroller.scrollHeight - sH)
      const trackH = track.clientHeight
      if (maxScroll <= 8 || trackH <= 0) {
        setMetrics((prev) => (prev.scrollable ? { thumbH: 40, thumbY: 0, scrollable: false } : prev))
        return
      }
      const thumbH = Math.max(36, Math.min(trackH, Math.round(trackH * (sH / scroller.scrollHeight))))
      const travel = Math.max(0, trackH - thumbH)
      const thumbY = travel ? Math.round((scroller.scrollTop / maxScroll) * travel) : 0
      setMetrics({ thumbH, thumbY, scrollable: true })
    }

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync)
    }

    const onScroll = () => {
      schedule()
      setActive(true)
      window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = window.setTimeout(() => setActive(false), 1200)
    }

    const ro = new ResizeObserver(schedule)
    ro.observe(scroller)
    ro.observe(track)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    sync()

    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.clearTimeout(idleTimerRef.current)
      ro.disconnect()
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [scrollerRef, contentVersion])

  if (!metrics.scrollable) {
    return <div ref={trackRef} aria-hidden="true" className="pointer-events-none fixed top-14 right-0.5 bottom-4 w-3" />
  }

  const computeScrollFromClientY = (clientY: number) => {
    const scroller = scrollerRef.current
    const track = trackRef.current
    if (!scroller || !track) return 0
    const rect = track.getBoundingClientRect()
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const travel = Math.max(1, rect.height - metrics.thumbH)
    return clamp((clientY - rect.top - metrics.thumbH / 2) / travel, 0, 1) * maxScroll
  }

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      data-floating-scrollbar="true"
      className={cn(
        'fixed top-14 right-0.5 bottom-4 z-20 w-3 transition-opacity duration-220 ease-out',
        hidden
          ? 'pointer-events-none opacity-0'
          : active || dragging
            ? 'opacity-100'
            : 'opacity-30 hover:opacity-100'
      )}
      onPointerDown={(e) => {
        if (e.button !== 0 || !scrollerRef.current) return
        e.preventDefault()
        const target = e.target as HTMLElement
        if (!target.dataset.sbThumb) {
          scrollerRef.current.scrollTop = computeScrollFromClientY(e.clientY)
        }
        dragRef.current = {
          pointerId: e.pointerId,
          startY: e.clientY,
          startScroll: scrollerRef.current.scrollTop,
        }
        setDragging(true)
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current
        const scroller = scrollerRef.current
        const track = trackRef.current
        if (!drag || drag.pointerId !== e.pointerId || !scroller || !track) return
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        const travel = Math.max(1, track.clientHeight - metrics.thumbH)
        scroller.scrollTop = clamp(
          drag.startScroll + ((e.clientY - drag.startY) / travel) * maxScroll,
          0,
          maxScroll
        )
      }}
      onPointerUp={(e) => {
        if (dragRef.current?.pointerId === e.pointerId) {
          dragRef.current = null
          setDragging(false)
        }
      }}
      onPointerCancel={() => {
        dragRef.current = null
        setDragging(false)
      }}
    >
      <div
        data-sb-thumb="true"
        className={cn(
          'mx-auto rounded-full bg-slate-900/25 transition-[width,background-color] duration-150',
          dragging ? 'w-2 bg-slate-900/55' : 'w-1.5 hover:w-2 hover:bg-slate-900/42'
        )}
        style={{
          height: metrics.thumbH,
          transform: `translate3d(0, ${metrics.thumbY}px, 0)`,
        }}
      />
    </div>
  )
}
