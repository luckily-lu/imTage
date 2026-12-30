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

export interface MasonryLayout<T extends MasonryMeasurable> {
  boxes: MasonryBox<T>[]
  byKey: Map<string, MasonryBox<T>>
  totalHeight: number
  maxHeight: number
}

export function layoutMasonry<T extends MasonryMeasurable>(
  items: T[],
  innerWidth: number,
  colCount: number,
  gutter: number,
  insetX: number
): MasonryLayout<T> {
  const colWidth = (innerWidth - gutter * (colCount - 1)) / colCount
  const colHeights = new Array<number>(colCount).fill(0)
  const colRows = new Array<number>(colCount).fill(0)
  const boxes: MasonryBox<T>[] = new Array(items.length)
  let maxHeight = 0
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
    maxHeight = Math.max(maxHeight, h)
    boxes[i] = box
    byKey.set(item.key, box)
    colHeights[shortest] = y + h + gutter
    colRows[shortest] = row + 1
  }

  return { boxes, byKey, maxHeight, totalHeight: Math.max(0, ...colHeights) }
}

// Each tile extends the shortest column, so tops are ordered even though bottoms
// are not. A tile starting before minY - maxHeight cannot intersect the window.
function firstTopAtLeast(boxes: MasonryBox<MasonryMeasurable>[], y: number) {
  let lo = 0
  let hi = boxes.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (boxes[mid].y < y) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function visibleMasonryBoxes<T extends MasonryMeasurable>(
  { boxes, maxHeight }: MasonryLayout<T>,
  minY: number,
  maxY: number,
  keepFirstScreen: boolean,
  viewH: number
): MasonryBox<T>[] {
  const out: MasonryBox<T>[] = []
  let i = 0
  // Keep the destination mounted during a long animated return to the top.
  if (keepFirstScreen) {
    while (i < 24 && i < boxes.length && boxes[i].y < viewH) out.push(boxes[i++])
  }
  i = Math.max(i, firstTopAtLeast(boxes, minY - maxHeight))
  for (; i < boxes.length && boxes[i].y <= maxY; i++) {
    if (boxes[i].y + boxes[i].h >= minY) out.push(boxes[i])
  }
  return out
}

export interface MasonryAnchor {
  key: string
  relYInBox: number
  viewportY: number
}

export interface WallSnapshot {
  layout: MasonryLayout<MasonryMeasurable>
  colCount: number
  containerWidth: number
  insetRight: number
  scrollTop: number
  topOffset: number
  scopeKey: string
}

// Expand from the target until even the nearest possible center lies farther
// away than the best candidate. Preserve source order when distances tie.
function nearestAnchor(
  prev: WallSnapshot,
  next: MasonryLayout<MasonryMeasurable>,
  scrollTop: number,
  x: number,
  y: number
): MasonryAnchor | null {
  const { boxes, maxHeight } = prev.layout
  const start = firstTopAtLeast(boxes, y - prev.topOffset - maxHeight / 2)
  let distance = Infinity
  let index = -1
  const visit = (i: number) => {
    const b = boxes[i]
    if (!next.byKey.has(b.item.key)) return
    const d = Math.hypot(b.x + b.w / 2 - x, prev.topOffset + b.y + b.h / 2 - y)
    if (d < distance || (d === distance && i < index)) {
      distance = d
      index = i
    }
  }
  for (let i = start; i < boxes.length && prev.topOffset + boxes[i].y <= y + distance; i++) {
    visit(i)
  }
  for (let i = start - 1; i >= 0 && prev.topOffset + boxes[i].y + maxHeight / 2 >= y - distance; i--) {
    visit(i)
  }
  const b = boxes[index]
  return b ? {
    key: b.item.key,
    relYInBox: 0.5,
    viewportY: prev.topOffset + b.y + b.h / 2 - scrollTop,
  } : null
}

type Transition = {
  kind: 'mount' | 'scope' | 'panel' | 'columns' | 'resize' | 'prepend' | 'delete' | 'append' | 'none'
  anchor?: MasonryAnchor | null
}

export function masonryTransition(
  prev: WallSnapshot | null,
  next: MasonryLayout<MasonryMeasurable>,
  scopeKey: string,
  containerWidth: number,
  colCount: number,
  insetX: number,
  insetRight: number,
  scrollTop: number,
  viewH: number,
  pointer: MasonryAnchor | null
): Transition {
  if (!prev) return { kind: 'mount' }
  if (prev.scopeKey !== scopeKey) return { kind: 'scope' }
  const resized = prev.containerWidth !== containerWidth
  if (!resized && prev.insetRight !== insetRight) {
    const center = insetX + Math.max(200, prev.containerWidth - insetX - prev.insetRight) / 2
    return {
      kind: 'panel',
      anchor: scrollTop > 12
        ? nearestAnchor(prev, next, scrollTop, center, scrollTop + viewH * 0.36)
        : null,
    }
  }
  if (prev.colCount !== colCount) {
    return {
      kind: 'columns',
      anchor: pointer ?? (scrollTop > 8
        ? nearestAnchor(prev, next, scrollTop, prev.containerWidth / 2, scrollTop + viewH * 0.4)
        : null),
    }
  }
  if (resized) return { kind: 'resize' }

  // A refresh may reorder items. Only pin on a genuine prepend that preserves
  // the old head, and anchor to the first surviving tile crossing the toolbar.
  const { boxes, maxHeight } = prev.layout
  const firstKey = boxes[0]?.item.key
  const offset = firstKey ? next.byKey.get(firstKey)?.index : undefined
  if (offset && offset <= 64 &&
      boxes.slice(1, 4).every((b, i) => b.item.key === next.boxes[offset + 1 + i]?.item.key)) {
    if (scrollTop > 80) {
      const threshold = scrollTop + 60 - prev.topOffset
      for (let i = firstTopAtLeast(boxes, threshold - maxHeight); i < boxes.length; i++) {
        const { item, y, h } = boxes[i]
        if (y + h >= threshold && next.byKey.has(item.key)) {
          return { kind: 'prepend', anchor: {
            key: item.key, relYInBox: 0, viewportY: prev.topOffset + y - scrollTop,
          } }
        }
      }
    }
    return { kind: 'prepend' }
  }
  if (next.boxes.length && next.boxes.length < prev.layout.byKey.size) return { kind: 'delete' }
  if (prev.layout.byKey.size && next.boxes.length > prev.layout.byKey.size) return { kind: 'append' }
  return { kind: 'none' }
}

export function anchoredScrollTop(
  { kind, anchor }: Transition,
  layout: MasonryLayout<MasonryMeasurable>,
  scrollTop: number,
  viewH: number,
  topOffset: number,
  paddingBottom: number,
  scopeTop = 0
) {
  if (kind === 'scope' || (kind === 'mount' && scopeTop > 0)) {
    if (scopeTop <= 0) return 0
    const maxScroll = Math.max(0, layout.totalHeight + topOffset + paddingBottom - viewH)
    return clamp(Math.round(scopeTop), 0, maxScroll)
  }
  if (!anchor) return scrollTop
  const box = layout.byKey.get(anchor.key)
  if (!box) return scrollTop
  const maxScroll = Math.max(0, layout.totalHeight + topOffset + paddingBottom - viewH)
  return clamp(Math.round(topOffset + box.y + box.h * anchor.relYInBox - anchor.viewportY), 0, maxScroll)
}
