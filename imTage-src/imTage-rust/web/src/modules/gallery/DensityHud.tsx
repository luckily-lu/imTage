import { useLayoutEffect } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { LayoutGrid } from 'lucide-react'
import { Spring } from '@/lib/spring'

export function DensityHud({
  columns,
  shiftLeft = 0,
}: {
  columns: number | null
  shiftLeft?: number
}) {
  useLayoutEffect(() => {
    document.documentElement.style.setProperty(
      '--im-density-hud-open',
      columns !== null ? '1' : '0'
    )
    return () => {
      document.documentElement.style.setProperty('--im-density-hud-open', '0')
    }
  }, [columns])

  return (
    <AnimatePresence>
      {columns !== null && (
        <m.div
          key="density-hud"
          aria-hidden="true"
          initial={{ opacity: 0, scale: 0.94, y: 6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.94, y: 4 }}
          transition={Spring.presets.snappy}
          style={{ left: shiftLeft > 0 ? `calc(50% - ${shiftLeft}px)` : '50%' }}
          className="glass-panel pointer-events-none fixed bottom-[64px] z-[65] flex -translate-x-1/2 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium tabular-nums text-slate-900"
        >
          <LayoutGrid className="size-3.5 text-slate-500" />
          <span>{columns} 列</span>
        </m.div>
      )}
    </AnimatePresence>
  )
}
