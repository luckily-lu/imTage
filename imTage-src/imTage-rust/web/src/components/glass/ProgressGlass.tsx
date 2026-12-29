import { cn } from '@/lib/utils'

export interface ProgressGlassProps {
  value: number
  failValue?: number
  indeterminate?: boolean
  tone?: 'info' | 'success'
  size?: 'sm' | 'md'
  className?: string
}

export function ProgressGlass({
  value,
  failValue = 0,
  indeterminate = false,
  tone = 'info',
  size = 'sm',
  className,
}: ProgressGlassProps) {
  const clamped = Math.min(100, Math.max(0, value))
  const clampedFail = Math.min(100 - clamped, Math.max(0, failValue))
  return (
    <div
      className={cn(
        'relative w-full overflow-hidden rounded-full bg-slate-900/[0.08]',
        size === 'md' ? 'h-2' : 'h-1.5',
        className
      )}
    >
      {indeterminate ? (
        <div className="h-full w-1/3 rounded-full bg-slate-700/70 animate-[pulse_1.2s_ease-in-out_infinite]" />
      ) : (
        <div className="flex h-full w-full">
          <div
            className={cn(
              'h-full transition-[width,background-color] duration-300 ease-out',
              tone === 'success' ? 'bg-[var(--status-success)]' : 'bg-[var(--status-info)]'
            )}
            style={{ width: `${clamped}%` }}
          />
          {clampedFail > 0 && (
            <div
              className="h-full bg-[var(--status-danger)] transition-[width] duration-300 ease-out"
              style={{ width: `${clampedFail}%` }}
            />
          )}
        </div>
      )}
    </div>
  )
}
