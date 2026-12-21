import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

const buttonGlassVariants = cva(
  [
    'inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-medium',
    'transition-[background-color,color,border-color,opacity,transform] duration-150',
    'active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 select-none',
  ].join(' '),
  {
    variants: {
      variant: {
        default:
          'bg-slate-900 text-white hover:bg-slate-800 shadow-[0_2px_10px_rgba(15,23,42,0.18)] dark:bg-white/92 dark:text-[#14161c] dark:hover:bg-white',
        secondary:
          'bg-slate-900/[0.06] text-slate-800 border border-slate-900/[0.11] hover:bg-slate-900/[0.11] hover:border-slate-900/[0.18] dark:bg-white/[0.10] dark:text-white/92 dark:border-white/[0.15] dark:hover:bg-white/[0.17]',
        ghost:
          'bg-transparent text-slate-600 hover:bg-slate-900/[0.07] hover:text-slate-950 dark:text-white/72 dark:hover:bg-white/[0.10] dark:hover:text-white',
        outline:
          'bg-transparent text-slate-800 border border-slate-900/[0.16] hover:bg-slate-900/[0.06] hover:border-slate-900/[0.26] dark:text-white/85 dark:border-white/[0.18] dark:hover:bg-white/[0.08]',
        destructive:
          'bg-[var(--status-danger-bg)] text-[var(--status-danger-text)] border border-[var(--status-danger-border)] hover:bg-rose-500/20',
        success:
          'bg-[var(--status-success-bg)] text-[var(--status-success-text)] border border-[var(--status-success-border)] hover:bg-emerald-500/20',
      },
      size: {
        xs: 'h-7 px-2.5 text-xs rounded-lg',
        sm: 'h-8 px-3 text-xs rounded-lg',
        default: 'h-9 px-3.5 text-sm rounded-lg',
        lg: 'h-10 px-4 text-sm rounded-xl',
        icon: 'size-8 rounded-lg',
        'icon-sm': 'size-7 rounded-lg',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'sm',
    },
  }
)

export interface ButtonGlassProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonGlassVariants> {
  asChild?: boolean
  loading?: boolean
}

export const ButtonGlass = React.forwardRef<HTMLButtonElement, ButtonGlassProps>(
  ({ className, variant, size, asChild = false, loading = false, disabled, children, type = 'button', ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        disabled={disabled || loading}
        className={cn(buttonGlassVariants({ variant, size }), className)}
        {...props}
      >
        {asChild ? (
          children
        ) : (
          <>
            {loading && <Loader2 className="size-3.5 animate-spin shrink-0" />}
            {children}
          </>
        )}
      </Comp>
    )
  }
)
ButtonGlass.displayName = 'ButtonGlass'
