import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { clamp, cn } from '@/lib/utils'

export interface FloatingScrollbarProps {
  scrollerRef: React.RefObject<HTMLElement | null>
  contentVersion?: number | string
  rightShift?: number
  reduceMotion?: boolean
  hidden?: boolean
}

interface ScrollbarMetrics {
  thumbH: number
  thumbY: number
  scrollable: boolean
}

export function FloatingScrollbar({
  scrollerRef,
  contentVersion,
  rightShift = 0,
  reduceMotion = false,
  hidden,
}: FloatingScrollbarProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState<ScrollbarMetrics>({
    thumbH: 40,
    thumbY: 0,
    scrollable: false,
  })
  const metricsRef = useRef<ScrollbarMetrics>(metrics)
  metricsRef.current = metrics

  const [active, setActive] = useState(false)
  const [dragging, setDragging] = useState(false)
  const idleTimerRef = useRef<number>(0)
  const lastScrollTopRef = useRef(0)
  const dragRef = useRef<{ pointerId: number; startY: number; startScroll: number } | null>(null)

  const computeMetrics = useCallback((overrideScrollTop?: number): ScrollbarMetrics | null => {
    const scroller = scrollerRef.current
    const track = trackRef.current
    if (!scroller || !track) return null
    const sH = scroller.clientHeight
    const maxScroll = Math.max(0, scroller.scrollHeight - sH)
    const trackH = track.clientHeight
    if (maxScroll <= 8 || trackH <= 0) {
      return { thumbH: 40, thumbY: 0, scrollable: false }
    }
    const thumbH = Math.max(36, Math.min(trackH, Math.round(trackH * (sH / scroller.scrollHeight))))
    const travel = Math.max(0, trackH - thumbH)
    const scrollTop = clamp(overrideScrollTop ?? scroller.scrollTop, 0, maxScroll)
    const thumbY = travel ? Math.round((scrollTop / maxScroll) * travel) : 0
    return { thumbH, thumbY, scrollable: true }
  }, [scrollerRef])

  const applyThumbDom = useCallback((next: ScrollbarMetrics) => {
    const thumb = thumbRef.current
    if (!thumb || !next.scrollable) return
    thumb.style.height = `${next.thumbH}px`
    thumb.style.transform = `translate3d(0, ${next.thumbY}px, 0)`
  }, [])

  const commitMetrics = useCallback(
    (next: ScrollbarMetrics, synchronous: boolean) => {
      applyThumbDom(next)
      const prev = metricsRef.current
      if (
        prev.thumbH === next.thumbH &&
        prev.thumbY === next.thumbY &&
        prev.scrollable === next.scrollable
      ) {
        return
      }
      metricsRef.current = next
      if (synchronous) {
        flushSync(() => setMetrics(next))
      } else {
        setMetrics(next)
      }
    },
    [applyThumbDom]
  )

  useEffect(() => {
    const scroller = scrollerRef.current
    const track = trackRef.current
    if (!scroller || !track) return

    let raf = 0
    const sync = (synchronous = false) => {
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
      const next = computeMetrics()
      if (!next) return
      lastScrollTopRef.current = scroller.scrollTop
      commitMetrics(next, synchronous)
    }

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(() => sync(false))
    }

    const onScroll = (e: Event) => {
      const next = computeMetrics()
      const delta = Math.abs(scroller.scrollTop - lastScrollTopRef.current)
      const isJump = delta > (scroller.clientHeight || 800) * 0.5 || Boolean(dragRef.current)
      lastScrollTopRef.current = scroller.scrollTop
      if (next) {
        // Always position the thumb DOM node synchronously so it never trails scrollTop by 1 frame.
        applyThumbDom(next)
        if (isJump || !e.isTrusted) {
          if (raf) {
            cancelAnimationFrame(raf)
            raf = 0
          }
          // Only call flushSync on trusted browser scroll events; synthetic scroll events
          // dispatched inside a parent useLayoutEffect already commit synchronously before paint.
          commitMetrics(next, e.isTrusted)
        } else {
          schedule()
        }
      }
      setActive(true)
      window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = window.setTimeout(() => setActive(false), 750)
    }

    const ro = new ResizeObserver(schedule)
    ro.observe(scroller)
    ro.observe(track)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    sync(false)

    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.clearTimeout(idleTimerRef.current)
      ro.disconnect()
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [scrollerRef, contentVersion, computeMetrics, applyThumbDom, commitMetrics])

  if (!metrics.scrollable) {
    return <div ref={trackRef} aria-hidden="true" className="pointer-events-none fixed top-14 right-0.5 bottom-4 w-3" />
  }

  const computeScrollFromClientY = (clientY: number) => {
    const scroller = scrollerRef.current
    const track = trackRef.current
    if (!scroller || !track) return 0
    const rect = track.getBoundingClientRect()
    const sH = scroller.clientHeight
    const maxScroll = Math.max(0, scroller.scrollHeight - sH)
    const thumbH = Math.max(36, Math.min(rect.height, Math.round(rect.height * (sH / Math.max(1, scroller.scrollHeight)))))
    const travel = Math.max(1, rect.height - thumbH)
    return clamp((clientY - rect.top - thumbH / 2) / travel, 0, 1) * maxScroll
  }

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      data-floating-scrollbar="true"
      style={{
        transform: rightShift > 0 ? `translate3d(-${rightShift}px, 0, 0)` : 'translate3d(0, 0, 0)',
      }}
      className={cn(
        'group/sb fixed top-14 right-0.5 bottom-4 z-20 w-3 will-change-transform',
        reduceMotion
          ? 'transition-opacity duration-0'
          : rightShift > 0
            ? 'transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]'
            : 'transition-[opacity,transform] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]',
        hidden
          ? 'pointer-events-none opacity-0'
          : dragging
            ? 'opacity-95'
            : active
              ? 'opacity-65 hover:opacity-95'
              : 'opacity-[0.14] hover:opacity-90'
      )}
      onPointerDown={(e) => {
        const scroller = scrollerRef.current
        if (e.button !== 0 || !scroller) return
        e.preventDefault()
        const target = e.target as HTMLElement
        let nextScroll = scroller.scrollTop
        if (!target.dataset.sbThumb) {
          nextScroll = computeScrollFromClientY(e.clientY)
          scroller.scrollTop = nextScroll
          lastScrollTopRef.current = nextScroll
        }
        const nextMetrics = computeMetrics(nextScroll)
        dragRef.current = {
          pointerId: e.pointerId,
          startY: e.clientY,
          startScroll: scroller.scrollTop,
        }
        // Synchronously commit thumbY + dragging state in the exact same paint frame as scrollTop (L-15).
        if (nextMetrics) applyThumbDom(nextMetrics)
        flushSync(() => {
          if (nextMetrics) {
            metricsRef.current = nextMetrics
            setMetrics(nextMetrics)
          }
          setActive(true)
          setDragging(true)
        })
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current
        const scroller = scrollerRef.current
        const track = trackRef.current
        if (!drag || drag.pointerId !== e.pointerId || !scroller || !track) return
        const sH = scroller.clientHeight
        const maxScroll = Math.max(0, scroller.scrollHeight - sH)
        const trackH = track.clientHeight
        const thumbH = Math.max(36, Math.min(trackH, Math.round(trackH * (sH / Math.max(1, scroller.scrollHeight)))))
        const travel = Math.max(1, trackH - thumbH)
        const nextScroll = clamp(
          drag.startScroll + ((e.clientY - drag.startY) / travel) * maxScroll,
          0,
          maxScroll
        )
        scroller.scrollTop = nextScroll
        lastScrollTopRef.current = nextScroll
        const nextMetrics = computeMetrics(nextScroll)
        if (nextMetrics) commitMetrics(nextMetrics, true)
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
        ref={thumbRef}
        data-sb-thumb="true"
        className={cn(
          'mx-auto rounded-full transition-[width,background-color] duration-150',
          dragging
            ? 'w-[5px] bg-slate-900/42'
            : active
              ? 'w-[3.5px] bg-slate-900/22 group-hover/sb:w-[5px] group-hover/sb:bg-slate-900/36'
              : 'w-[3px] bg-slate-900/18 group-hover/sb:w-[5px] group-hover/sb:bg-slate-900/36'
        )}
        style={{
          height: metrics.thumbH,
          transform: `translate3d(0, ${metrics.thumbY}px, 0)`,
        }}
      />
    </div>
  )
}
