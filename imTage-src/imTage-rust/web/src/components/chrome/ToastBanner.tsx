import { AnimatePresence, m } from 'motion/react'
import { Spring } from '@/lib/spring'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

export interface ToastState {
  id: number
  message: string
  undoLabel?: string
  onUndo?: () => void
}

export function ToastBanner({
  toast,
  tone = 'light',
  shiftLeft = 0,
  onDismiss,
}: {
  toast: ToastState | null
  tone?: 'light' | 'dark'
  shiftLeft?: number
  onDismiss: () => void
}) {
  const isDark = tone === 'dark'
  const densityHudOpen = useAppStore((s) => s.densityHudCols !== null)
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)

  const positionStyle = isDark
    ? {
        left: 'calc(50% - var(--im-viewer-inspector-w, 0px) / 2)',
        bottom: 'calc(64px + var(--im-viewer-filmstrip-open, 0) * 32px)',
      }
    : {
        left: shiftLeft > 0 ? `calc(50% - ${shiftLeft}px)` : '50%',
        bottom: densityHudOpen
          ? '108px'
          : 'calc(64px + var(--im-density-hud-open, 0) * 44px)',
      }

  return (
    <AnimatePresence>
      {toast && (
        <m.div
          key="im-toast-banner"
          role="status"
          aria-live="polite"
          data-toast="true"
          data-toast-id={toast.id}
          initial={reduceMotion ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 12, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }}
          transition={reduceMotion ? { duration: 0 } : Spring.presets.snappy}
          style={positionStyle}
          className={cn(
            'fixed z-[65] flex -translate-x-1/2 items-center gap-3 rounded-xl px-3.5 py-2 text-xs font-medium',
            !reduceMotion && 'transition-[left,bottom] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)]',
            isDark ? 'glass-viewer text-white/92' : 'glass-panel text-slate-900'
          )}
        >
          <span className="max-w-[380px] truncate">{toast.message}</span>
          {toast.onUndo && (
            <button
              type="button"
              onClick={() => {
                toast.onUndo?.()
                onDismiss()
              }}
              className={cn(
                'rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors',
                isDark
                  ? 'bg-white/[0.14] text-white hover:bg-white/[0.24]'
                  : 'bg-slate-900/[0.09] text-slate-900 hover:bg-slate-900/[0.16]'
              )}
            >
              {toast.undoLabel || '撤销'}
            </button>
          )}
        </m.div>
      )}
    </AnimatePresence>
  )
}
