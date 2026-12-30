import * as React from 'react'
import { flushSync } from 'react-dom'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { DensityPreset } from '@/lib/api/types'
import { clamp } from '@/lib/utils'
import {
  anchoredScrollTop,
  layoutMasonry,
  masonryTransition,
  visibleMasonryBoxes,
  type MasonryAnchor,
  type MasonryBox,
  type MasonryMeasurable,
  type WallSnapshot,
} from './masonryLayout'

export type { MasonryBox, MasonryMeasurable } from './masonryLayout'

export interface ScrollToKeyOptions {
  onlyIfOffscreen?: boolean
}

export interface VirtualMasonryHandle {
  scrollToKey: (key: string, opts?: ScrollToKeyOptions) => boolean
  getColumnCount: () => number
}

export interface VirtualMasonryProps<T extends MasonryMeasurable> {
  items: T[]
  scrollerRef: React.RefObject<HTMLDivElement | null>
  density: DensityPreset
  customColumns: number | null
  onColumnsChange: (cols: number) => void
  onEndReached?: () => void
  hasMore?: boolean
  loadingMore?: boolean
  renderItem: (box: MasonryBox<T>) => React.ReactNode
  gutter?: number
  insetX?: number
  insetRight?: number
  paddingTop?: number
  paddingBottom?: number
  extraTopOffset?: number
  wallId?: string
  scopeKey?: string
  scopeScrollTop?: number
  revealOnMount?: boolean
  animateScopeSwap?: boolean
  keepFirstScreen?: boolean
}

const TARGET_WIDTH: Record<DensityPreset, number> = {
  large: 340,
  standard: 245,
  small: 170,
}

const LAYOUT_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
const WALL_SETTLE_MS = 120
const PANEL_OPEN_FLIP_MS = 300
const PANEL_CLOSE_FLIP_MS = 250
const PREPEND_ANIM_MS = 220
const DELETE_ANIM_MS = 200
const COLD_MOUNT_SUPPRESS_MS = 800

function dismissFloatingTooltips() {
  if (typeof document === 'undefined') return
  document.dispatchEvent(new CustomEvent('tooltip.open'))
  const active = document.activeElement
  if (active instanceof HTMLButtonElement && !active.closest('aside, [role="dialog"]')) {
    active.blur()
  }
}

export function computeMasonryColumns(
  containerWidth: number,
  density: DensityPreset,
  customCols: number | null,
  gutter: number
): number {
  if (customCols !== null && Number.isInteger(customCols)) {
    return clamp(customCols, 1, 12)
  }
  const target = TARGET_WIDTH[density] || 245
  return clamp(Math.round((containerWidth + gutter) / (target + gutter)), 2, 10)
}

function isReducedMotion(): boolean {
  return (
    document.documentElement.dataset.reduce === 'true' ||
    (typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  )
}

// Scrolling usually changes only the leading and trailing rows. Reuse mounted
// tiles, including their event handlers and DOM refs, while the box is unchanged.
function MasonryTileInner<T extends MasonryMeasurable>({
  box, inert, nodes, renderItem,
}: {
  box: MasonryBox<T>
  inert: boolean
  nodes: React.RefObject<Map<string, HTMLDivElement>>
  renderItem: VirtualMasonryProps<T>['renderItem']
}) {
  const key = box.item.key
  return (
    <div
      data-masonry-key={key}
      inert={inert || undefined}
      ref={(node) => {
        if (node) nodes.current.set(key, node)
        else nodes.current.delete(key)
      }}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: box.w,
        height: box.h,
        transformOrigin: '0 0',
        transform: `translate3d(${box.x}px, ${box.y}px, 0)`,
      }}
    >
      {renderItem(box)}
    </div>
  )
}

const MasonryTile = React.memo(MasonryTileInner) as typeof MasonryTileInner

function VirtualMasonryInner<T extends MasonryMeasurable>(
  {
    items,
    scrollerRef,
    density,
    customColumns,
    onColumnsChange,
    onEndReached,
    hasMore = false,
    loadingMore = false,
    renderItem,
    gutter = 6,
    insetX = 12,
    insetRight,
    paddingTop = 58,
    paddingBottom = 76,
    extraTopOffset = 0,
    wallId = 'wall',
    scopeKey = '',
    scopeScrollTop = 0,
    revealOnMount = false,
    animateScopeSwap = false,
    keepFirstScreen = false,
  }: VirtualMasonryProps<T>,
  ref: React.Ref<VirtualMasonryHandle>
) {
  const containerRef = useRef<HTMLDivElement>(null)
  const wallRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState(() =>
    scrollerRef.current?.clientWidth ||
    (typeof window !== 'undefined' ? window.innerWidth : 1120)
  )
  const [domOffsetTop, setDomOffsetTop] = useState(0)
  const [viewport, setViewport] = useState(() => ({
    scrollTop: scrollerRef.current?.scrollTop || 0,
    height:
      scrollerRef.current?.clientHeight ||
      (typeof window !== 'undefined' ? window.innerHeight : 800),
  }))
  const wheelAccRef = useRef(0)
  const wheelResetRef = useRef(0)

  const tileNodesRef = useRef(new Map<string, HTMLDivElement>())
  // The wall itself uses null, distinct from all tile keys.
  const activeAnimsRef = useRef(new Map<string | null, Animation>())
  const pendingAnchorRef = useRef<MasonryAnchor | null>(null)
  const lastCommitRef = useRef<WallSnapshot | null>(null)
  const lastEndReachedHeightRef = useRef(-1)
  const mountedAtRef = useRef(0)
  const dimsRef = useRef({ width: containerWidth, height: viewport.height, offsetTop: domOffsetTop })
  dimsRef.current = { width: containerWidth, height: viewport.height, offsetTop: domOffsetTop }

  const cancelAllAnims = useCallback(() => {
    for (const anim of activeAnimsRef.current.values()) anim.cancel()
    activeAnimsRef.current.clear()
  }, [])

  const trackAnim = useCallback((key: string | null, anim: Animation) => {
    const active = activeAnimsRef.current
    active.get(key)?.cancel()
    active.set(key, anim)
    anim.onfinish = anim.oncancel = () => {
      if (active.get(key) === anim) active.delete(key)
    }
  }, [])

  useEffect(() => cancelAllAnims, [cancelAllAnims])

  // Measure the wall before paint. The parent scroller ref is attached later,
  // so subscribe to it in a passive effect and remeasure on that first mount.
  const syncGeometry = useCallback((resize: boolean) => {
    const el = containerRef.current
    const scroller = scrollerRef.current
    const width = el?.clientWidth || scroller?.clientWidth || window.innerWidth
    const offsetTop = el?.offsetTop || 0
    const height = scroller?.clientHeight || window.innerHeight || 800
    const scrollTop = scroller?.scrollTop ?? 0
    const prev = dimsRef.current
    if (resize && prev.width === width && prev.height === height && prev.offsetTop === offsetTop) return
    const commit = () => {
      if (width > 0) setContainerWidth(width)
      setDomOffsetTop(offsetTop)
      setViewport((vp) => vp.scrollTop === scrollTop && vp.height === height ? vp : { scrollTop, height })
    }
    // Keep resize in sync with Win32 WM_SIZE to avoid an empty frame on maximize.
    if (resize) flushSync(commit)
    else commit()
  }, [scrollerRef])

  useLayoutEffect(() => {
    syncGeometry(false)
  }, [syncGeometry, paddingTop, extraTopOffset])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    let raf = 0
    let syncedTop = scroller.scrollTop
    const syncImmediate = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      syncedTop = scroller.scrollTop
      syncGeometry(false)
    }
    const onResize = () => syncGeometry(true)
    const onScroll = (e: Event) => {
      // Parent layout effects can dispatch synthetic scrolls. They are already
      // synchronous. Only a trusted jump beyond overscan needs flushSync.
      if (!e.isTrusted) syncImmediate()
      else if (Math.abs(scroller.scrollTop - syncedTop) > scroller.clientHeight * 0.55) {
        flushSync(syncImmediate)
      } else if (!raf) raf = requestAnimationFrame(syncImmediate)
    }
    const ro = new ResizeObserver(onResize)
    ro.observe(scroller)
    if (containerRef.current) ro.observe(containerRef.current)
    window.addEventListener('resize', onResize)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    syncImmediate()
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', onResize)
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [scrollerRef, syncGeometry])

  const effectiveInsetRight = insetRight ?? insetX
  const innerWidth = Math.max(200, containerWidth - insetX - effectiveInsetRight)
  const colCount = useMemo(
    () => computeMasonryColumns(innerWidth, density, customColumns, gutter),
    [innerWidth, density, customColumns, gutter]
  )

  // Ctrl + Wheel column density adjustment with pointer-anchored FLIP snapshot
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      dismissFloatingTooltips()
      let dy = e.deltaY
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 20
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= (scroller.clientHeight || 800) * 0.4
      if (!dy) return
      if ((wheelAccRef.current > 0 && dy < 0) || (wheelAccRef.current < 0 && dy > 0)) {
        wheelAccRef.current = 0
      }
      wheelAccRef.current += dy
      window.clearTimeout(wheelResetRef.current)
      wheelResetRef.current = window.setTimeout(() => {
        wheelAccRef.current = 0
      }, 220)
      if (Math.abs(wheelAccRef.current) < 48) return
      const step = wheelAccRef.current > 0 ? 1 : -1
      wheelAccRef.current = 0
      const next = clamp(colCount + step, 1, 12)
      if (next === colCount) {
        onColumnsChange(next)
        return
      }

      // Pick the card directly under the mouse cursor (or nearest card center if cursor is over a gutter)
      let bestKey = ''
      let bestRect: DOMRect | null = null
      let bestDist = Infinity
      for (const [key, el] of tileNodesRef.current) {
        if (!el.isConnected) continue
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        const inside =
          e.clientX >= rect.left &&
          e.clientX <= rect.left + rect.width &&
          e.clientY >= rect.top &&
          e.clientY <= rect.top + rect.height
        if (inside) {
          bestKey = key
          bestRect = rect
          break
        }
        const cx = rect.left + rect.width * 0.5
        const cy = rect.top + rect.height * 0.5
        const dist = Math.hypot(e.clientX - cx, e.clientY - cy)
        if (dist < bestDist) {
          bestDist = dist
          bestKey = key
          bestRect = rect
        }
      }
      if (bestKey && bestRect) {
        const scrollerRect = scroller.getBoundingClientRect()
        pendingAnchorRef.current = {
          key: bestKey,
          relYInBox: clamp((e.clientY - bestRect.top) / Math.max(1, bestRect.height), 0, 1),
          viewportY: e.clientY - scrollerRect.top,
        }
      }

      onColumnsChange(next)
    }
    scroller.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.clearTimeout(wheelResetRef.current)
      scroller.removeEventListener('wheel', onWheel)
    }
  }, [scrollerRef, colCount, onColumnsChange])

  const layout = useMemo(
    () => layoutMasonry(items, innerWidth, colCount, gutter, insetX),
    [items, innerWidth, colCount, gutter, insetX]
  )
  const transitionFor = useCallback((scrollTop: number, height: number) => masonryTransition(
    lastCommitRef.current, layout, scopeKey, containerWidth, colCount, insetX, effectiveInsetRight,
    scrollTop, height, pendingAnchorRef.current
  ), [layout, scopeKey, containerWidth, colCount, insetX, effectiveInsetRight])

  // Mount the destination before paint. Commit uses the same anchor rules with
  // fresh DOM measurements in case the scroll area changed during the render.
  const topPadding = paddingTop + extraTopOffset
  const predictedScrollTop = anchoredScrollTop(
    transitionFor(viewport.scrollTop, viewport.height), layout, viewport.scrollTop,
    viewport.height, domOffsetTop + topPadding, paddingBottom, scopeScrollTop
  )

  useLayoutEffect(() => {
    const prev = lastCommitRef.current
    const scroller = scrollerRef.current
    const topOffset = (containerRef.current?.offsetTop ?? domOffsetTop) + topPadding
    const oldTop = scroller?.scrollTop ?? 0
    const viewH = scroller?.clientHeight || 800
    const transition = transitionFor(oldTop, viewH)
    const { kind } = transition
    const top = anchoredScrollTop(transition, layout, oldTop, viewH, topOffset, paddingBottom, scopeScrollTop)
    if (kind === 'scope' || kind === 'panel' || kind === 'columns') pendingAnchorRef.current = null
    if (scroller && (kind === 'scope' || (kind === 'mount' && scopeScrollTop > 0) || Math.abs(top - oldTop) >= 1)) {
      scroller.scrollTop = top
      setViewport((v) => v.scrollTop === top && v.height === viewH ? v : { scrollTop: top, height: viewH })
    }
    lastCommitRef.current = {
      layout, colCount, containerWidth, insetRight: effectiveInsetRight,
      scrollTop: scroller?.scrollTop ?? 0, topOffset, scopeKey,
    }

    if (kind === 'none') return
    if (kind === 'mount') mountedAtRef.current = performance.now()
    const reduced = isReducedMotion()
    if (kind === 'prepend' || kind === 'delete') {
      if (reduced || performance.now() - mountedAtRef.current < COLD_MOUNT_SUPPRESS_MS) return
    }
    if (kind !== 'append' && kind !== 'mount') cancelAllAnims()
    if (reduced || kind === 'resize' || (kind === 'mount' && !revealOnMount) ||
        (kind === 'scope' && !animateScopeSwap)) return

    const opening = prev && effectiveInsetRight > prev.insetRight
    const panelDuration = opening ? PANEL_OPEN_FLIP_MS : PANEL_CLOSE_FLIP_MS
    // Across columns, animate the wall as one unit. Individual cards would
    // collide on the way to their new slots. Window resizes snap immediately.
    if (prev && (kind === 'columns' || (kind === 'panel' && prev.colCount !== colCount))) {
      const wall = wallRef.current
      const panel = kind === 'panel'
      if (!wall || prev.containerWidth !== containerWidth || (panel && !items.length)) return
      const originY = Math.max(0, Math.round(top - topOffset + viewH * (panel ? 0.45 : 0.5)))
      wall.style.transformOrigin = `50% ${originY}px`
      const frames = panel ? [
        { transform: `translate3d(${opening ? 14 : -14}px, 0, 0) scale(0.994)` },
        { transform: 'translate3d(0, 0, 0) scale(1)' },
      ] : [
        { opacity: 0.94, transform: `scale(${colCount > prev.colCount ? 1.012 : 0.992})` },
        { opacity: 1, transform: 'scale(1)' },
      ]
      trackAnim(null, wall.animate(frames, {
        duration: panel ? Math.min(240, panelDuration) : WALL_SETTLE_MS,
        easing: LAYOUT_EASE,
      }))
      return
    }

    let freshIndex = 0
    const minY = top - topOffset - (kind === 'panel' ? 120 : kind === 'mount' ? 60 : 80)
    const maxY = top - topOffset + viewH + (kind === 'panel' ? 140 : 80)
    for (const [key, el] of tileNodesRef.current) {
      if (!el.isConnected) continue
      const box = layout.byKey.get(key)
      if (!box) continue
      const { x, y, h, col, row } = box
      const old = prev?.layout.byKey.get(key)
      const position = `translate3d(${x}px, ${y}px, 0)`
      const enter = (dy: number, duration: number, opacity: number, scale = 1, delay = 0) => {
        trackAnim(key, el.animate([
          { opacity, transform: `translate3d(${x}px, ${y + dy}px, 0) scale(${scale})` },
          { opacity: 1, transform: `${position} scale(1)` },
        ], { duration, delay, easing: LAYOUT_EASE, fill: delay ? 'backwards' : 'none' }))
      }

      if (kind === 'append') {
        if (!old) enter(6, 130, 0.88)
      } else if (kind === 'scope') {
        if (y <= viewH + 80) enter(5, 220, 1, 0.995, Math.min((col + row) * 16, 90))
      } else if (y + h >= minY && y <= maxY) {
        if (kind === 'mount') {
          enter(8, 260, 0.22, 0.988, Math.min((col + row) * 24, 145))
        } else if (old && prev) {
          const dx = old.x - x
          const fromTop = kind === 'delete' ? prev.scrollTop : oldTop
          const dy = prev.topOffset + old.y - fromTop - (topOffset + y - top)
          if (kind === 'panel') {
            const sx = old.w / Math.max(1, box.w)
            const sy = old.h / Math.max(1, h)
            if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5 &&
                Math.abs(sx - 1) <= 0.008 && Math.abs(sy - 1) <= 0.008) continue
            trackAnim(key, el.animate([
              { transform: `translate3d(${old.x}px, ${y + dy}px, 0) scale(${sx}, ${sy})` },
              { transform: `${position} scale(1, 1)` },
            ], { duration: panelDuration, easing: LAYOUT_EASE }))
          } else if (Math.abs(dx) < 2 && Math.abs(dy) > 0.5) {
            // A prepend or deletion can wrap cards into another column. Glide
            // only the ones staying in the same column.
            trackAnim(key, el.animate([
              { transform: `translate3d(${x}px, ${y + dy}px, 0)` },
              { transform: position },
            ], { duration: kind === 'prepend' ? PREPEND_ANIM_MS : DELETE_ANIM_MS, easing: LAYOUT_EASE }))
          }
        } else if (kind === 'prepend') {
          enter(-10, 240, 0, 0.97, Math.min(freshIndex++ * 16, 80))
        } else if (kind === 'delete') {
          enter(8, 150, 0.9)
        }
      }
    }
  }, [
    transitionFor, layout, containerWidth, effectiveInsetRight, colCount, scopeKey, scopeScrollTop, items.length,
    domOffsetTop, topPadding, paddingBottom, scrollerRef, cancelAllAnims, trackAnim,
    revealOnMount, animateScopeSwap,
  ])

  // Infinite load-more when approaching bottom (with polite backoff when height did not grow)
  useEffect(() => {
    if (!hasMore || loadingMore || !onEndReached) return
    const scroller = scrollerRef.current
    if (!scroller) return
    const remaining =
      layout.totalHeight + domOffsetTop + paddingTop + extraTopOffset - (viewport.scrollTop + viewport.height)
    if (remaining < viewport.height * 3.5) {
      const heightUnchanged = lastEndReachedHeightRef.current === layout.totalHeight
      const delayMs = heightUnchanged ? 340 : 60
      const timer = window.setTimeout(() => {
        lastEndReachedHeightRef.current = layout.totalHeight
        onEndReached()
      }, delayMs)
      return () => window.clearTimeout(timer)
    }
  }, [
    hasMore,
    loadingMore,
    onEndReached,
    layout.totalHeight,
    domOffsetTop,
    paddingTop,
    extraTopOffset,
    viewport.scrollTop,
    viewport.height,
    scrollerRef,
  ])

  const scrollToKey = useCallback(
    (key: string, opts?: ScrollToKeyOptions) => {
      const box = layout.byKey.get(key)
      const scroller = scrollerRef.current
      if (!box || !scroller) return false
      const measuredOffset = containerRef.current?.offsetTop ?? domOffsetTop
      const topY = measuredOffset + paddingTop + extraTopOffset + box.y
      const bottomY = topY + box.h
      const viewH = scroller.clientHeight || 800

      if (opts?.onlyIfOffscreen) {
        const overlap =
          Math.min(bottomY, scroller.scrollTop + viewH) - Math.max(topY, scroller.scrollTop)
        const minVisible = Math.min(box.h * 0.2, 36)
        if (overlap >= minVisible && tileNodesRef.current.has(key)) {
          return false
        }
        const nextTop = Math.max(0, Math.round(topY - viewH * 0.3))
        if (Math.abs(nextTop - scroller.scrollTop) < 1) return false
        scroller.scrollTop = nextTop
        setViewport({ scrollTop: nextTop, height: viewH })
        return true
      }

      const viewTop = scroller.scrollTop + 60
      const viewBottom = scroller.scrollTop + viewH - 72
      if (topY < viewTop || bottomY > viewBottom) {
        const nextTop = Math.max(0, Math.round(topY - viewH * 0.35))
        if (Math.abs(nextTop - scroller.scrollTop) < 1) return false
        scroller.scrollTop = nextTop
        setViewport({ scrollTop: nextTop, height: viewH })
        return true
      }
      return false
    },
    [layout.byKey, scrollerRef, domOffsetTop, paddingTop, extraTopOffset]
  )

  useImperativeHandle(
    ref,
    () => ({
      scrollToKey,
      getColumnCount: () => colCount,
    }),
    [scrollToKey, colCount]
  )

  const overscan = Math.max(960, viewport.height * 1.6)
  const localScrollTop = Math.max(0, predictedScrollTop - domOffsetTop - paddingTop - extraTopOffset)
  const minY = localScrollTop - overscan
  const maxY = localScrollTop + viewport.height + overscan

  const visibleBoxes = useMemo(
    () => visibleMasonryBoxes(layout, minY, maxY, keepFirstScreen, viewport.height),
    [layout, minY, maxY, keepFirstScreen, viewport.height]
  )

  return (
    <div
      ref={containerRef}
      style={{ paddingTop, paddingBottom }}
      className="relative w-full"
    >
      <div
        id={wallId}
        ref={wallRef}
        data-masonry-cols={colCount}
        aria-label="照片墙"
        onPointerEnter={dismissFloatingTooltips}
        className="relative z-0 w-full"
        style={{ height: layout.totalHeight }}
      >
        {visibleBoxes.map((box) => (
          <MasonryTile
            key={box.item.key}
            box={box}
            inert={box.y + box.h < minY}
            nodes={tileNodesRef}
            renderItem={renderItem}
          />
        ))}
      </div>
    </div>
  )
}

export const VirtualMasonry = React.forwardRef(VirtualMasonryInner) as <
  T extends MasonryMeasurable,
>(
  props: VirtualMasonryProps<T> & { ref?: React.Ref<VirtualMasonryHandle> }
) => React.ReactElement
