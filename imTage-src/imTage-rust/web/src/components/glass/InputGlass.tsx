import * as React from 'react'
import { cn } from '@/lib/utils'

export interface InputGlassProps extends React.InputHTMLAttributes<HTMLInputElement> {
  icon?: React.ReactNode
  trailing?: React.ReactNode
  containerClassName?: string
}

export const InputGlass = React.forwardRef<HTMLInputElement, InputGlassProps>(
  ({ className, containerClassName, icon, trailing, ...props }, ref) => {
    return (
      <div
        className={cn(
          'relative flex items-center rounded-lg border border-slate-900/[0.10] bg-white/64',
          'transition-colors duration-150 focus-within:border-slate-900/[0.26] focus-within:bg-white/86',
          containerClassName
        )}
      >
        {icon && (
          <span className="pointer-events-none pl-2.5 text-slate-500 flex items-center shrink-0">
            {icon}
          </span>
        )}
        <input
          ref={ref}
          className={cn(
            'w-full bg-transparent px-3 py-1.5 text-sm text-slate-950 placeholder:text-slate-500',
            'outline-none disabled:opacity-40',
            icon && 'pl-2',
            trailing && 'pr-2',
            className
          )}
          {...props}
        />
        {trailing && <div className="pr-1.5 flex items-center shrink-0">{trailing}</div>}
      </div>
    )
  }
)
InputGlass.displayName = 'InputGlass'
