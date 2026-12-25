import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { cn } from '@/lib/utils'

export const TooltipGlassProvider = TooltipPrimitive.Provider

export interface TooltipGlassProps {
  content: React.ReactNode
  shortcut?: string
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  tone?: 'light' | 'dark'
  delayDuration?: number
  disabled?: boolean
  children: React.ReactElement
}

export function TooltipGlass({
  content,
  shortcut,
  side = 'bottom',
  align = 'center',
  tone = 'light',
  delayDuration = 380,
  disabled = false,
  children,
}: TooltipGlassProps) {
  if (!content) return children
  const isDark = tone === 'dark'
  return (
    <TooltipPrimitive.Root
      delayDuration={delayDuration}
      open={disabled ? false : undefined}
    >
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={8}
          className={cn(
            'z-[80] flex max-w-[340px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-[11px] font-medium backdrop-blur-2xl pointer-events-none select-none',
            isDark
              ? 'bg-[rgb(30_33_42_/_0.82)] text-white/95 border border-white/[0.16] shadow-[0_8px_24px_rgba(0,0,0,0.42)]'
              : 'bg-[rgb(255_255_255_/_0.86)] text-slate-800 border border-slate-900/[0.10] shadow-[0_8px_24px_rgba(15,23,42,0.12)]'
          )}
        >
          <span className="truncate">{content}</span>
          {shortcut && (
            <kbd
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-normal',
                isDark ? 'bg-white/[0.12] text-white/70' : 'bg-slate-900/[0.07] text-slate-500'
              )}
            >
              {shortcut}
            </kbd>
          )}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
