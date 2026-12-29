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

export interface MasonryMeasurable {
  key: string
  width: number
  height: number
}

export interface MasonryBox<T extends MasonryMeasurable> {
  item: T
  index: number
  x: number
  y: number
  w: number
  h: number
  col: number
  row: number
}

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
  revealOnMount?: boolean
  animateScopeSwap?: boolean
  keepFirstScreen?: boolean
}

interface RectSnapshot {
  left: number
  top: number
  width: number
  height: number
}

interface PendingAnchor {
  key: string
  relYInBox: number
  viewportY: number
}

interface CommitSnapshot<T extends MasonryMeasurable> {
  byKey: Map<string, MasonryBox<T>>
  orderedKeys: string[]
  colCount: number
  containerWidth: number
  insetRight: number
  scrollTop: number
  topOffset: number
  firstKey: string | null
  keySet: Set<string>
  scopeKey: string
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

  // Live tile DOM nodes & FLIP animation registries
  const tileNodesRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const activeAnimsRef = useRef<Map<string, Animation>>(new Map())
  const wallAnimRef = useRef<Animation | null>(null)
  const pendingAnchorRef = useRef<PendingAnchor | null>(null)
  const lastCommitRef = useRef<CommitSnapshot<T> | null>(null)
  const lastEndReachedHeightRef = useRef(-1)
  const mountedAtRef = useRef<number>(performance.now())
  const dimsRef = useRef({
    width: containerWidth,
    height: viewport.height,
    offsetTop: domOffsetTop,
  })
  dimsRef.current = {
    width: containerWidth,
    height: viewport.height,
    offsetTop: domOffsetTop,
  }

  const cancelAllAnims = useCallback(() => {
    if (wallAnimRef.current) {
      try {
        wallAnimRef.current.cancel()
      } catch {
        // ignore
      }
      wallAnimRef.current = null
    }
    for (const anim of activeAnimsRef.current.values()) {
      try {
        anim.cancel()
      } catch {
        // ignore
      }
    }
    activeAnimsRef.current.clear()
  }, [])

  const trackAnim = useCallback((key: string, anim: Animation) => {
    const prev = activeAnimsRef.current.get(key)
    if (prev) {
      try {
        prev.cancel()
      } catch {
        // ignore
      }
    }
    activeAnimsRef.current.set(key, anim)
    const cleanup = () => {
      if (activeAnimsRef.current.get(key) === anim) {
        activeAnimsRef.current.delete(key)
      }
    }
    anim.onfinish = cleanup
    anim.oncancel = cleanup
  }, [])

  const captureLiveTileRects = useCallback((): Map<string, RectSnapshot> => {
    const map = new Map<string, RectSnapshot>()
    for (const [key, el] of tileNodesRef.current.entries()) {
      if (!el.isConnected) continue
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        map.set(key, { left: r.left, top: r.top, width: r.width, height: r.height })
      }
    }
    return map
  }, [])

  useEffect(() => () => cancelAllAnims(), [cancelAllAnims])

  // Track container width, viewport height & vertical offset synchronously via flushSync
  // on window.resize & ResizeObserver so masonry recomputes columns in the exact same
  // paint frame as Win32 WM_SIZE (eliminating L-06 maximize white void & restore clipping).
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return

    const syncGeometry = (synchronous: boolean) => {
      const scroller = scrollerRef.current
      const nextW = el.clientWidth || scroller?.clientWidth || window.innerWidth
      const nextOff = el.offsetTop || 0
      const nextH = scroller?.clientHeight || window.innerHeight || 800
      const nextTop = scroller?.scrollTop ?? 0
      const prev = dimsRef.current
      if (
        nextW === prev.width &&
        nextOff === prev.offsetTop &&
        nextH === prev.height &&
        synchronous
      ) {
        return
      }
      const commit = () => {
        if (nextW > 0) setContainerWidth((w) => (w === nextW ? w : nextW))
        setDomOffsetTop((off) => (off === nextOff ? off : nextOff))
        setViewport((vp) =>
          vp.scrollTop === nextTop && vp.height === nextH
            ? vp
            : { scrollTop: nextTop, height: nextH }
        )
      }
      if (synchronous) {
        flushSync(commit)
      } else {
        commit()
      }
    }

    syncGeometry(false)
    const onExternalResize = () => syncGeometry(true)
    const ro = new ResizeObserver(onExternalResize)
    ro.observe(el)
    window.addEventListener('resize', onExternalResize)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onExternalResize)
    }
  }, [scrollerRef, paddingTop, extraTopOffset])

  // The parent <main> ref is attached after its children's layout effects.
  // Subscribe after all refs are committed, including on a cold first mount.
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    let raf = 0
    let syncedTop = scroller.scrollTop
    const syncImmediate = () => {
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
      const nextTop = scroller.scrollTop
      syncedTop = nextTop
      const nextH = scroller.clientHeight || window.innerHeight || 800
      setViewport((prev) =>
        prev.scrollTop === nextTop && prev.height === nextH
          ? prev
          : { scrollTop: nextTop, height: nextH }
      )
      const el = containerRef.current
      if (el) {
        const nextW = el.clientWidth || scroller.clientWidth || window.innerWidth
        if (nextW > 0) setContainerWidth((prev) => (prev === nextW ? prev : nextW))
        const off = el.offsetTop || 0
        setDomOffsetTop((prev) => (prev === off ? prev : off))
      }
    }
    const onResizeFlush = () => {
      const el = containerRef.current
      const nextW = el?.clientWidth || scroller.clientWidth || window.innerWidth
      const nextH = scroller.clientHeight || window.innerHeight || 800
      const nextOff = el?.offsetTop || 0
      const prev = dimsRef.current
      if (nextW === prev.width && nextH === prev.height && nextOff === prev.offsetTop) return
      flushSync(syncImmediate)
    }
    const onScroll = (e: Event) => {
      // A scrollbar jump or fast drag can cross the overscan in one event.
      // Commit it before paint. Only invoke flushSync on trusted browser events;
      // synthetic scroll events dispatched from a parent useLayoutEffect already
      // flush synchronously before paint via plain setState (no React warning).
      if (Math.abs(scroller.scrollTop - syncedTop) > scroller.clientHeight * 0.55) {
        if (e.isTrusted) flushSync(syncImmediate)
        else syncImmediate()
      } else if (!raf) {
        if (e.isTrusted) raf = requestAnimationFrame(syncImmediate)
        else syncImmediate()
      }
    }
    const ro = new ResizeObserver(onResizeFlush)
    ro.observe(scroller)
    window.addEventListener('resize', onResizeFlush)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    syncImmediate()
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', onResizeFlush)
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [scrollerRef])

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
      const liveRects = captureLiveTileRects()
      let bestKey = ''
      let bestRect: RectSnapshot | null = null
      let bestDist = Infinity
      for (const [key, rect] of liveRects.entries()) {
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
  }, [scrollerRef, colCount, onColumnsChange, captureLiveTileRects])

  // Deterministic shortest-column masonry layout (zero reflow on image load)
  const layout = useMemo(() => {
    const colWidth = (innerWidth - gutter * (colCount - 1)) / colCount
    const colHeights = new Array<number>(colCount).fill(0)
    const colRows = new Array<number>(colCount).fill(0)
    const boxes: MasonryBox<T>[] = new Array(items.length)
    const byKey = new Map<string, MasonryBox<T>>()

    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      let shortest = 0
      for (let c = 1; c < colCount; c++) {
        if (colHeights[c] < colHeights[shortest]) shortest = c
      }
      const rawRatio = item.width > 0 && item.height > 0 ? item.height / item.width : 1
      // Guard ultra-extreme aspect ratios so one 20:1 strip never breaks layout
      const ratio = clamp(rawRatio, 0.28, 3.2)
      const h = Math.max(48, Math.round(colWidth * ratio))
      const x = insetX + shortest * (colWidth + gutter)
      const y = colHeights[shortest]
      const row = colRows[shortest]
      const box: MasonryBox<T> = { item, index: i, x, y, w: colWidth, h, col: shortest, row }
      boxes[i] = box
      byKey.set(item.key, box)
      colHeights[shortest] = y + h + gutter
      colRows[shortest] = row + 1
    }

    const totalHeight = Math.max(0, ...colHeights)
    return { boxes, byKey, totalHeight }
  }, [items, innerWidth, colCount, gutter, insetX])

  // Predict compensated scrollTop during render so virtualized visibleBoxes ALREADY mount
  // the exact target viewport window on the first frame (even at very deep scroll depths!)
  const predictedScrollTop = useMemo(() => {
    const prev = lastCommitRef.current
    const scroller = scrollerRef.current
    if (!prev || !scroller) return viewport.scrollTop
    if (prev.scopeKey !== scopeKey) return 0
    const curScrollTop = scroller.scrollTop
    const viewH = scroller.clientHeight || viewport.height || 800
    const topOffset = domOffsetTop + paddingTop + extraTopOffset

    const isSidePanelToggle = prev.insetRight !== effectiveInsetRight
    if (prev.colCount !== colCount || isSidePanelToggle) {
      let anchor = pendingAnchorRef.current
      if (!anchor && curScrollTop <= 12) {
        return 0
      }
      if (!anchor) {
        const prevInnerW = Math.max(200, prev.containerWidth - insetX - prev.insetRight)
        const targetX = insetX + prevInnerW * 0.5
        const targetY = curScrollTop + viewH * 0.36
        let bestBox: MasonryBox<T> | null = null
        let bestDist = Infinity
        for (const box of prev.byKey.values()) {
          if (!layout.byKey.has(box.item.key)) continue
          const d = Math.hypot(
            box.x + box.w * 0.5 - targetX,
            prev.topOffset + box.y + box.h * 0.5 - targetY
          )
          if (d < bestDist) {
            bestDist = d
            bestBox = box
          }
        }
        if (bestBox) {
          anchor = {
            key: bestBox.item.key,
            relYInBox: 0.5,
            viewportY: prev.topOffset + bestBox.y + bestBox.h * 0.5 - curScrollTop,
          }
        }
      }
      if (anchor) {
        const nextBox = layout.byKey.get(anchor.key)
        if (nextBox) {
          const maxScroll = Math.max(
            0,
            layout.totalHeight + topOffset + paddingBottom - viewH
          )
          return clamp(
            Math.round(topOffset + nextBox.y + nextBox.h * anchor.relYInBox - anchor.viewportY),
            0,
            maxScroll
          )
        }
      }
    }

    const firstKey = items[0]?.key ?? null
    if (
      prev.colCount === colCount &&
      prev.firstKey !== null &&
      firstKey !== null &&
      firstKey !== prev.firstKey &&
      layout.byKey.has(prev.firstKey) &&
      curScrollTop > 80
    ) {
      let anchorOld: MasonryBox<T> | null = null
      for (const box of prev.byKey.values()) {
        if (!layout.byKey.has(box.item.key)) continue
        if (prev.topOffset + box.y + box.h >= curScrollTop + 60) {
          if (!anchorOld || box.y < anchorOld.y) anchorOld = box
        }
      }
      if (anchorOld) {
        const anchorNew = layout.byKey.get(anchorOld.item.key)
        if (anchorNew) {
          const deltaY = topOffset + anchorNew.y - (prev.topOffset + anchorOld.y)
          const maxScroll = Math.max(
            0,
            layout.totalHeight + topOffset + paddingBottom - viewH
          )
          return clamp(Math.round(curScrollTop + deltaY), 0, maxScroll)
        }
      }
    }

    return viewport.scrollTop
  }, [
    layout,
    colCount,
    scopeKey,
    items,
    containerWidth,
    insetX,
    effectiveInsetRight,
    domOffsetTop,
    paddingTop,
    paddingBottom,
    extraTopOffset,
    scrollerRef,
    viewport.scrollTop,
    viewport.height,
  ])

  // Synchronized scroll anchoring + GPU FLIP layout transitions (column change, top prepend, tail append, scope switch)
  useLayoutEffect(() => {
    const prev = lastCommitRef.current
    const measuredOffset = containerRef.current?.offsetTop ?? domOffsetTop
    const topOffset = measuredOffset + paddingTop + extraTopOffset
    const scroller = scrollerRef.current
    const reduced = isReducedMotion()
    const firstKey = items[0]?.key ?? null
    const orderedKeys = items.map((it) => it.key)
    const nextKeySet = new Set(orderedKeys)

    const saveCommit = () => {
      lastCommitRef.current = {
        byKey: layout.byKey,
        orderedKeys,
        colCount,
        containerWidth,
        insetRight: effectiveInsetRight,
        scrollTop: scroller?.scrollTop ?? 0,
        topOffset,
        firstKey,
        keySet: nextKeySet,
        scopeKey,
      }
    }

    if (!prev) {
      mountedAtRef.current = performance.now()
      if (revealOnMount && !reduced && items.length > 0) {
        const curScrollTop = scroller?.scrollTop ?? 0
        const viewH = scroller?.clientHeight || 800
        const visMinY = curScrollTop - topOffset - 60
        const visMaxY = curScrollTop - topOffset + viewH + 80
        for (const [key, el] of tileNodesRef.current.entries()) {
          if (!el.isConnected) continue
          const box = layout.byKey.get(key)
          if (!box || box.y + box.h < visMinY || box.y > visMaxY) continue
          const delay = Math.min((box.col + box.row) * 24, 145)
          const anim = el.animate(
            [
              {
                opacity: 0.22,
                transform: `translate3d(${box.x}px, ${box.y + 8}px, 0) scale(0.988)`,
              },
              {
                opacity: 1,
                transform: `translate3d(${box.x}px, ${box.y}px, 0) scale(1)`,
              },
            ],
            { duration: 260, delay, easing: LAYOUT_EASE, fill: 'backwards' }
          )
          trackAnim(key, anim)
        }
      }
      saveCommit()
      return
    }

    // 1. Scope switched (tab / search / filter / sort changed): reset cleanly without blinding white opacity drop
    if (prev.scopeKey !== scopeKey) {
      cancelAllAnims()
      pendingAnchorRef.current = null
      // The new result starts at the filter chips, even after a deep scroll.
      if (scroller) {
        scroller.scrollTop = 0
        setViewport((v) => v.scrollTop ? { ...v, scrollTop: 0 } : v)
      }
      // Never restart a wall-wide fade when the search scope changes under the drawer.
      // For explicit online period/filter swaps outside the drawer, the alabaster yield veil
      // already lifts smoothly (0.18 -> 0) to handle the brightness reveal; keep tiles at
      // opacity: 1 and run a pure GPU transform settle so brightness never double-dips.
      if (animateScopeSwap && !reduced && items.length > 0) {
        const viewH = scroller?.clientHeight || 800
        const visMaxY = viewH + 80
        for (const [key, el] of tileNodesRef.current.entries()) {
          if (!el.isConnected) continue
          const box = layout.byKey.get(key)
          if (!box || box.y > visMaxY) continue
          const delay = Math.min((box.col + box.row) * 16, 90)
          const anim = el.animate(
            [
              {
                transform: `translate3d(${box.x}px, ${box.y + 5}px, 0) scale(0.995)`,
              },
              {
                transform: `translate3d(${box.x}px, ${box.y}px, 0) scale(1)`,
              },
            ],
            { duration: 220, delay, easing: LAYOUT_EASE, fill: 'backwards' }
          )
          trackAnim(key, anim)
        }
      }
      saveCommit()
      return
    }

    const isContainerResize = prev.containerWidth !== containerWidth
    const isSidePanelToggle = prev.insetRight !== effectiveInsetRight && !isContainerResize

    // 2a. Right-side Tag Panel expanded or collapsed:
    // Anchor the focal photo vertically (whether column count changed OR stayed equal!)
    // and run synchronized GPU FLIP + graceful spatial settle matching the Tag Panel's curve.
    if (isSidePanelToggle) {
      pendingAnchorRef.current = null
      const oldScrollTop = scroller?.scrollTop ?? 0
      const viewH = scroller?.clientHeight || 800
      const isOpening = effectiveInsetRight > prev.insetRight

      let targetScrollTop = oldScrollTop
      if (scroller && oldScrollTop > 12) {
        const prevInnerW = Math.max(200, prev.containerWidth - insetX - prev.insetRight)
        const targetX = insetX + prevInnerW * 0.5
        const targetY = oldScrollTop + viewH * 0.36
        let bestBox: MasonryBox<T> | null = null
        let bestDist = Infinity
        for (const box of prev.byKey.values()) {
          if (!layout.byKey.has(box.item.key)) continue
          const cx = box.x + box.w * 0.5
          const cy = prev.topOffset + box.y + box.h * 0.5
          const d = Math.hypot(cx - targetX, cy - targetY)
          if (d < bestDist) {
            bestDist = d
            bestBox = box
          }
        }
        if (bestBox) {
          const nextAnchorBox = layout.byKey.get(bestBox.item.key)
          if (nextAnchorBox) {
            const oldViewportY = prev.topOffset + bestBox.y + bestBox.h * 0.5 - oldScrollTop
            const maxScroll = Math.max(
              0,
              layout.totalHeight + topOffset + paddingBottom - viewH
            )
            targetScrollTop = clamp(
              Math.round(topOffset + nextAnchorBox.y + nextAnchorBox.h * 0.5 - oldViewportY),
              0,
              maxScroll
            )
          }
        }
      }

      if (scroller && Math.abs(targetScrollTop - oldScrollTop) >= 1) {
        scroller.scrollTop = targetScrollTop
        setViewport({ scrollTop: targetScrollTop, height: viewH })
      }

      cancelAllAnims()
      if (!reduced && items.length > 0) {
        const duration = isOpening ? PANEL_OPEN_FLIP_MS : PANEL_CLOSE_FLIP_MS
        if (prev.colCount !== colCount) {
          // When column count changes (e.g. 5 -> 4 or 4 -> 5), per-tile cross-column FLIP
          // vacates empty white pockets and piles wrapped cards onto sliding neighbors.
          // Use a calm wall-level horizontal glide/scale settle synced with the Tag Panel curve!
          const wall = wallRef.current
          if (wall) {
            const originY = Math.max(0, Math.round(targetScrollTop - topOffset + viewH * 0.45))
            wall.style.transformOrigin = `50% ${originY}px`
            const shiftX = isOpening ? 14 : -14
            const anim = wall.animate(
              [
                { transform: `translate3d(${shiftX}px, 0, 0) scale(0.994)` },
                { transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
              { duration: Math.min(240, duration), easing: LAYOUT_EASE }
            )
            wallAnimRef.current = anim
            const clear = () => {
              if (wallAnimRef.current === anim) wallAnimRef.current = null
            }
            anim.onfinish = clear
            anim.oncancel = clear
          }
        } else {
          // Same column count: every tile stays in its exact column -> pure accordion GPU FLIP (0 holes, 0 overlaps!).
          const visMinY = targetScrollTop - topOffset - 120
          const visMaxY = targetScrollTop - topOffset + viewH + 140
          for (const [key, el] of tileNodesRef.current.entries()) {
            if (!el.isConnected) continue
            const newBox = layout.byKey.get(key)
            if (!newBox || newBox.y + newBox.h < visMinY || newBox.y > visMaxY) continue
            const oldBox = prev.byKey.get(key)
            if (oldBox) {
              const dx = oldBox.x - newBox.x
              const dy =
                prev.topOffset + oldBox.y - oldScrollTop - (topOffset + newBox.y - targetScrollTop)
              const sx = oldBox.w / Math.max(1, newBox.w)
              const sy = oldBox.h / Math.max(1, newBox.h)
              if (
                Math.abs(dx) > 0.5 ||
                Math.abs(dy) > 0.5 ||
                Math.abs(sx - 1) > 0.008 ||
                Math.abs(sy - 1) > 0.008
              ) {
                const anim = el.animate(
                  [
                    {
                      transform: `translate3d(${newBox.x + dx}px, ${newBox.y + dy}px, 0) scale(${sx}, ${sy})`,
                    },
                    {
                      transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0) scale(1, 1)`,
                    },
                  ],
                  { duration, easing: LAYOUT_EASE }
                )
                trackAnim(key, anim)
              }
            }
          }
        }
      }

      saveCommit()
      return
    }

    // 2b. Column count changed (Ctrl+Wheel / Density preset / Window Maximize & Restore)
    if (prev.colCount !== colCount) {
      let anchor = pendingAnchorRef.current
      pendingAnchorRef.current = null

      const oldScrollTop = scroller?.scrollTop ?? 0
      const viewH = scroller?.clientHeight || 800

      if (!anchor && scroller && oldScrollTop > 8) {
        // Fallback viewport-center anchor for TopBar / Settings density preset & window resize
        const targetX = prev.containerWidth * 0.5
        const targetY = oldScrollTop + viewH * 0.4
        let bestBox: MasonryBox<T> | null = null
        let bestDist = Infinity
        for (const box of prev.byKey.values()) {
          if (!layout.byKey.has(box.item.key)) continue
          const cx = box.x + box.w * 0.5
          const cy = prev.topOffset + box.y + box.h * 0.5
          const d = Math.hypot(cx - targetX, cy - targetY)
          if (d < bestDist) {
            bestDist = d
            bestBox = box
          }
        }
        if (bestBox) {
          anchor = {
            key: bestBox.item.key,
            relYInBox: 0.5,
            viewportY: prev.topOffset + bestBox.y + bestBox.h * 0.5 - oldScrollTop,
          }
        }
      }

      let targetScrollTop = oldScrollTop
      if (scroller && anchor) {
        const nextAnchorBox = layout.byKey.get(anchor.key)
        if (nextAnchorBox) {
          const maxScroll = Math.max(
            0,
            layout.totalHeight + topOffset + paddingBottom - viewH
          )
          targetScrollTop = clamp(
            Math.round(
              topOffset + nextAnchorBox.y + nextAnchorBox.h * anchor.relYInBox - anchor.viewportY
            ),
            0,
            maxScroll
          )
        }
      }

      const scrollDelta = targetScrollTop - oldScrollTop
      if (scroller && Math.abs(scrollDelta) >= 1) {
        scroller.scrollTop = targetScrollTop
        setViewport({ scrollTop: targetScrollTop, height: viewH })
      }

      // On window resize/maximize/restore, commit immediately (L-06).
      // On user Ctrl+Wheel / density change, disable per-tile cross-column FLIP
      // completely (which vacated #f5f6f9 holes and piled cards diagonally in L-16)
      // and run a single calm wall-level unified settle centered on the viewport.
      cancelAllAnims()
      const wall = wallRef.current
      if (!reduced && !isContainerResize && wall) {
        const originY = Math.max(0, Math.round(targetScrollTop - topOffset + viewH * 0.5))
        wall.style.transformOrigin = `50% ${originY}px`
        const startScale = colCount > prev.colCount ? 1.012 : 0.992
        const anim = wall.animate(
          [
            { opacity: 0.94, transform: `scale(${startScale})` },
            { opacity: 1, transform: 'scale(1)' },
          ],
          { duration: WALL_SETTLE_MS, easing: LAYOUT_EASE }
        )
        wallAnimRef.current = anim
        const clear = () => {
          if (wallAnimRef.current === anim) wallAnimRef.current = null
        }
        anim.onfinish = clear
        anim.oncancel = clear
      }

      saveCommit()
      return
    }

    // Same colCount during window width change (custom columns): drop any stale FLIP transform cleanly.
    if (isContainerResize) {
      cancelAllAnims()
      saveCommit()
      return
    }

    const isColdMountWindow = performance.now() - mountedAtRef.current < COLD_MOUNT_SUPPRESS_MS

    // 3. Same columns & scope: detect genuine top prepend (relative order of existing head items preserved!)
    const prevFirstIdx = prev.firstKey ? orderedKeys.indexOf(prev.firstKey) : -1
    const isGenuineOrderPreserved =
      prevFirstIdx > 0 &&
      prevFirstIdx <= 64 &&
      prev.orderedKeys
        .slice(1, Math.min(4, prev.orderedKeys.length))
        .every((k, offset) => orderedKeys[prevFirstIdx + 1 + offset] === k)
    const isTopPrepend =
      prev.firstKey !== null &&
      firstKey !== null &&
      firstKey !== prev.firstKey &&
      isGenuineOrderPreserved

    if (isTopPrepend) {
      const oldScrollTop = scroller?.scrollTop ?? 0
      const viewH = scroller?.clientHeight || 800
      let targetScrollTop = oldScrollTop

      if (scroller && oldScrollTop > 80) {
        // Keep the top-most visible previously rendered item pinned at its viewport Y (zero jump)
        let anchorOld: MasonryBox<T> | null = null
        for (const box of prev.byKey.values()) {
          if (!layout.byKey.has(box.item.key)) continue
          const boxBottom = prev.topOffset + box.y + box.h
          if (boxBottom >= oldScrollTop + 60) {
            if (!anchorOld || box.y < anchorOld.y) {
              anchorOld = box
            }
          }
        }
        if (anchorOld) {
          const anchorNew = layout.byKey.get(anchorOld.item.key)
          if (anchorNew) {
            const deltaY = topOffset + anchorNew.y - (prev.topOffset + anchorOld.y)
            const maxScroll = Math.max(
              0,
              layout.totalHeight + topOffset + paddingBottom - viewH
            )
            targetScrollTop = clamp(Math.round(oldScrollTop + deltaY), 0, maxScroll)
          }
        }
      }

      const scrollDelta = targetScrollTop - oldScrollTop
      if (scroller && Math.abs(scrollDelta) >= 1) {
        scroller.scrollTop = targetScrollTop
        setViewport({ scrollTop: targetScrollTop, height: viewH })
      }

      // Suppress prepend FLIP during cold mount / mode-switch remount so returning Online -> Local
      // never animates chaotic cross-column card collisions (O-08).
      if (!reduced && !isColdMountWindow) {
        cancelAllAnims()
        const visMinY = targetScrollTop - topOffset - 80
        const visMaxY = targetScrollTop - topOffset + viewH + 80
        let freshIdx = 0
        for (const [key, el] of tileNodesRef.current.entries()) {
          if (!el.isConnected) continue
          const newBox = layout.byKey.get(key)
          if (!newBox) continue
          if (newBox.y + newBox.h < visMinY || newBox.y > visMaxY) continue
          const oldBox = prev.byKey.get(key)
          if (oldBox) {
            const rawDx = oldBox.x - newBox.x
            const rawDy =
              prev.topOffset + oldBox.y - oldScrollTop - (topOffset + newBox.y - targetScrollTop)
            // Only glide pure vertical same-column shifts; cross-column wraps settle immediately
            // in their final slot so prepends never collide diagonally or open white column voids.
            if (Math.abs(rawDx) < 2 && Math.abs(rawDy) > 0.5) {
              const anim = el.animate(
                [
                  { transform: `translate3d(${newBox.x}px, ${newBox.y + rawDy}px, 0)` },
                  { transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0)` },
                ],
                { duration: PREPEND_ANIM_MS, easing: LAYOUT_EASE }
              )
              trackAnim(key, anim)
            }
          } else if (!prev.keySet.has(key)) {
            const delay = Math.min(freshIdx * 16, 80)
            freshIdx += 1
            const anim = el.animate(
              [
                {
                  opacity: 0,
                  transform: `translate3d(${newBox.x}px, ${newBox.y - 10}px, 0) scale(0.97)`,
                },
                {
                  opacity: 1,
                  transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0) scale(1)`,
                },
              ],
              { duration: 240, delay, easing: LAYOUT_EASE, fill: 'backwards' }
            )
            trackAnim(key, anim)
          }
        }
      }

      saveCommit()
      return
    }

    // 4. Item deletion / removal reflow within the same scope & column count (L-18-3):
    // ONLY animate pure vertical same-column slides (|dx| < 2); tiles switching columns stay
    // immediately in their final non-overlapping slot at opacity: 1 so deletions never leave
    // an empty white column void or semi-transparent cross-column overlap (A28 f0012).
    if (
      !reduced &&
      !isColdMountWindow &&
      items.length > 0 &&
      items.length < prev.keySet.size
    ) {
      cancelAllAnims()
      const curScrollTop = scroller?.scrollTop ?? 0
      const viewH = scroller?.clientHeight || 800
      const visMinY = curScrollTop - topOffset - 80
      const visMaxY = curScrollTop - topOffset + viewH + 80
      for (const [key, el] of tileNodesRef.current.entries()) {
        if (!el.isConnected) continue
        const newBox = layout.byKey.get(key)
        if (!newBox) continue
        if (newBox.y + newBox.h < visMinY || newBox.y > visMaxY) continue
        const oldBox = prev.byKey.get(key)
        if (oldBox) {
          const rawDx = oldBox.x - newBox.x
          const rawDy =
            prev.topOffset + oldBox.y - prev.scrollTop - (topOffset + newBox.y - curScrollTop)
          if (Math.abs(rawDx) < 2 && Math.abs(rawDy) > 0.5) {
            const anim = el.animate(
              [
                { transform: `translate3d(${newBox.x}px, ${newBox.y + rawDy}px, 0)` },
                { transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0)` },
              ],
              { duration: DELETE_ANIM_MS, easing: LAYOUT_EASE }
            )
            trackAnim(key, anim)
          }
        } else {
          const anim = el.animate(
            [
              {
                opacity: 0.9,
                transform: `translate3d(${newBox.x}px, ${newBox.y + 8}px, 0)`,
              },
              {
                opacity: 1,
                transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0)`,
              },
            ],
            { duration: 150, easing: LAYOUT_EASE }
          )
          trackAnim(key, anim)
        }
      }
      saveCommit()
      return
    }

    // 5. Tail append (infinite scroll loadMore): existing tiles stay 100% still; new tiles settle crisply without blank gap
    if (!reduced && prev.keySet.size > 0 && items.length > prev.keySet.size) {
      for (const [key, el] of tileNodesRef.current.entries()) {
        if (!el.isConnected || prev.keySet.has(key)) continue
        const newBox = layout.byKey.get(key)
        if (!newBox) continue
        const anim = el.animate(
          [
            {
              opacity: 0.88,
              transform: `translate3d(${newBox.x}px, ${newBox.y + 6}px, 0)`,
            },
            {
              opacity: 1,
              transform: `translate3d(${newBox.x}px, ${newBox.y}px, 0)`,
            },
          ],
          { duration: 130, easing: LAYOUT_EASE }
        )
        trackAnim(key, anim)
      }
    }

    saveCommit()
  }, [
    layout,
    colCount,
    scopeKey,
    items,
    containerWidth,
    insetX,
    effectiveInsetRight,
    domOffsetTop,
    paddingTop,
    paddingBottom,
    extraTopOffset,
    scrollerRef,
    cancelAllAnims,
    trackAnim,
    revealOnMount,
    animateScopeSwap,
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

  // Virtual window filter (uses predictedScrollTop & domOffsetTop so deep-scroll & filterbar mount tiles immediately!)
  const overscan = Math.max(960, viewport.height * 1.6)
  const localScrollTop = Math.max(0, predictedScrollTop - domOffsetTop - paddingTop - extraTopOffset)
  const minY = localScrollTop - overscan
  const maxY = localScrollTop + viewport.height + overscan

  const visibleBoxes = useMemo(() => {
    const out: MasonryBox<T>[] = []
    for (let i = 0; i < layout.boxes.length; i++) {
      const b = layout.boxes[i]
      // During a long return-to-top animation, keep the destination thumbnails
      // mounted instead of queuing them behind all the intermediate screens.
      const retained = keepFirstScreen && i < 24 && b.y < viewport.height
      if (retained || (b.y + b.h >= minY && b.y <= maxY)) {
        out.push(b)
      }
    }
    return out
  }, [layout.boxes, minY, maxY, keepFirstScreen, viewport.height])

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
          <div
            key={box.item.key}
            data-masonry-key={box.item.key}
            inert={box.y + box.h < minY || undefined}
            ref={(node) => {
              if (node) tileNodesRef.current.set(box.item.key, node)
              else tileNodesRef.current.delete(box.item.key)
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
