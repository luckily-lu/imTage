import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const badgeGlassVariants = cva(
  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap border',
  {
    variants: {
      variant: {
        default: 'bg-slate-900/[0.06] text-slate-700 border-slate-900/[0.10]',
        secondary: 'bg-slate-900/[0.04] text-slate-500 border-slate-900/[0.08]',
        info: 'bg-[var(--status-info-bg)] text-[var(--status-info-text)] border-[var(--status-info-border)]',
        success: 'bg-[var(--status-success-bg)] text-[var(--status-success-text)] border-[var(--status-success-border)]',
        warning: 'bg-[var(--status-warning-bg)] text-[var(--status-warning-text)] border-[var(--status-warning-border)]',
        destructive: 'bg-[var(--status-danger-bg)] text-[var(--status-danger-text)] border-[var(--status-danger-border)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

export interface BadgeGlassProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeGlassVariants> {}

export function BadgeGlass({ className, variant, ...props }: BadgeGlassProps) {
  return <span className={cn(badgeGlassVariants({ variant }), className)} {...props} />
}
