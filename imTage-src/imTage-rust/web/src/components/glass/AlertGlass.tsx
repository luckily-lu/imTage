import * as React from 'react'
import { cn } from '@/lib/utils'

export interface AlertGlassProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: 'default' | 'info' | 'success' | 'warning' | 'destructive'
}

const alertVariants: Record<NonNullable<AlertGlassProps['variant']>, string> = {
  default: 'bg-slate-900/[0.04] border-slate-900/[0.10] text-slate-700',
  info: 'bg-[var(--status-info-bg)] border-[var(--status-info-border)] text-[var(--status-info-text)]',
  success: 'bg-[var(--status-success-bg)] border-[var(--status-success-border)] text-[var(--status-success-text)]',
  warning: 'bg-[var(--status-warning-bg)] border-[var(--status-warning-border)] text-[var(--status-warning-text)]',
  destructive: 'bg-[var(--status-danger-bg)] border-[var(--status-danger-border)] text-[var(--status-danger-text)]',
}

export function AlertGlass({ variant = 'default', className, ...props }: AlertGlassProps) {
  return (
    <div
      role="alert"
      className={cn('rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed', alertVariants[variant], className)}
      {...props}
    />
  )
}

export function SeparatorGlass({
  orientation = 'horizontal',
  className,
}: {
  orientation?: 'horizontal' | 'vertical'
  className?: string
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'shrink-0 bg-slate-900/[0.10]',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-4 w-px',
        className
      )}
    />
  )
}
