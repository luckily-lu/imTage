import { AnimatePresence, m } from 'motion/react'
import { Spring } from '@/lib/spring'

export interface ToastState {
  id: number
  message: string
  undoLabel?: string
  onUndo?: () => void
}

export function ToastBanner({ toast, onDismiss }: { toast: ToastState | null; onDismiss: () => void }) {
  return (
    <AnimatePresence>
      {toast && (
        <m.div
          key={toast.id}
          role="status"
          aria-live="polite"
          initial={{ opacity: 0, y: 12, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.96 }}
          transition={Spring.presets.snappy}
          className="glass-panel fixed bottom-[64px] left-1/2 z-[65] flex -translate-x-1/2 items-center gap-3 rounded-xl px-3.5 py-2 text-xs font-medium text-slate-900"
        >
          <span className="max-w-[380px] truncate">{toast.message}</span>
          {toast.onUndo && (
            <button
              type="button"
              onClick={() => {
                toast.onUndo?.()
                onDismiss()
              }}
              className="rounded-lg bg-slate-900/[0.09] px-2.5 py-1 text-[11px] font-semibold text-slate-900 transition-colors hover:bg-slate-900/[0.16]"
            >
              {toast.undoLabel || '撤销'}
            </button>
          )}
        </m.div>
      )}
    </AnimatePresence>
  )
}
