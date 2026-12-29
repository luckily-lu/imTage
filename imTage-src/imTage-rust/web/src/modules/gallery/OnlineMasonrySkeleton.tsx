import * as React from 'react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DensityPreset } from '@/lib/api/types'
import { computeMasonryColumns } from './VirtualMasonry'

export interface OnlineMasonrySkeletonProps {
  scrollerRef: React.RefObject<HTMLDivElement | null>
  density: DensityPreset
  customColumns: number | null
  gutter?: number
  insetX?: number
  insetRight?: number
  paddingTop?: number
  paddingBottom?: number
}

// Balanced art aspect ratios (height / width) producing tight staggered waterfall columns
const SKELETON_RATIOS = [
  1.32, 1.56, 1.18, 1.44, 1.24,
  1.50, 1.20, 1.38, 1.30, 1.54,
  1.22, 1.42, 1.28, 1.52, 1.16,
  1.36, 1.46, 1.26, 1.40, 1.34,
]

interface SkeletonBox {
  key: number
  x: number
  y: number
  w: number
  h: number
  col: number
  row: number
}

/**
 * True shortest-column waterfall skeleton that shares VirtualMasonry's exact column
 * geometry (colCount, gutter, insetX, 6px radius, --im-bg canvas) and uses calm
 * diagonal wave breathing so skeleton -> photo transitions never jump columns or flash.
 */
export function OnlineMasonrySkeleton({
  scrollerRef,
  density,
  customColumns,
  gutter = 6,
  insetX = 12,
  insetRight,
  paddingTop = 58,
  paddingBottom = 76,
}: OnlineMasonrySkeletonProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [dims, setDims] = useState(() => ({
    width:
      scrollerRef.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : 1120),
    height:
      scrollerRef.current?.clientHeight ||
      (typeof window !== 'undefined' ? window.innerHeight : 800),
  }))

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const sync = () => {
      const scroller = scrollerRef.current
      const nextW = el.clientWidth || scroller?.clientWidth || window.innerWidth
      const nextH = scroller?.clientHeight || window.innerHeight || 800
      setDims((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      )
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    if (scrollerRef.current) ro.observe(scrollerRef.current)
    window.addEventListener('resize', sync)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [scrollerRef])

  const effectiveInsetRight = insetRight ?? insetX
  const innerWidth = Math.max(200, dims.width - insetX - effectiveInsetRight)
  const colCount = useMemo(
    () => computeMasonryColumns(innerWidth, density, customColumns, gutter),
    [innerWidth, density, customColumns, gutter]
  )

  const layout = useMemo(() => {
    const colWidth = (innerWidth - gutter * (colCount - 1)) / colCount
    const colHeights = new Array<number>(colCount).fill(0)
    const colRows = new Array<number>(colCount).fill(0)
    const targetHeight = Math.max(dims.height, 720) + 160
    const maxTiles = Math.min(96, colCount * 10)
    const boxes: SkeletonBox[] = []

    for (let i = 0; i < maxTiles; i++) {
      let shortest = 0
      for (let c = 1; c < colCount; c++) {
        if (colHeights[c] < colHeights[shortest]) shortest = c
      }
      if (colHeights[shortest] >= targetHeight && i >= colCount * 2) break

      const ratio = SKELETON_RATIOS[i % SKELETON_RATIOS.length]
      const h = Math.max(84, Math.round(colWidth * ratio))
      const x = insetX + shortest * (colWidth + gutter)
      const y = colHeights[shortest]
      const row = colRows[shortest]
      boxes.push({ key: i, x, y, w: colWidth, h, col: shortest, row })
      colHeights[shortest] = y + h + gutter
      colRows[shortest] = row + 1
    }

    const totalHeight = Math.max(dims.height - paddingTop, ...colHeights)
    return { boxes, totalHeight }
  }, [innerWidth, colCount, gutter, insetX, dims.height, paddingTop])

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      data-online-skeleton="true"
      data-skeleton-cols={colCount}
      style={{ paddingTop, paddingBottom }}
      className="pointer-events-none relative min-h-full w-full bg-[var(--im-bg)]"
    >
      <div className="relative w-full" style={{ height: layout.totalHeight }}>
        {layout.boxes.map((box) => (
          <div
            key={box.key}
            data-skeleton-tile="true"
            className="im-skel-wave absolute top-0 left-0 rounded-[6px]"
            style={
              {
                width: box.w,
                height: box.h,
                transform: `translate3d(${box.x}px, ${box.y}px, 0)`,
                // Negative phase offset so the diagonal wave is already alive on frame 0
                '--im-skel-delay': `${(box.col + box.row) * 110 - 960}ms`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>
    </div>
  )
}
