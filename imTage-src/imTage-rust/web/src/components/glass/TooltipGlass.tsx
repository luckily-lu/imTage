import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { cn } from '@/lib/utils'

export type TooltipTone = 'light' | 'dark'

const TooltipToneContext = React.createContext<TooltipTone>('light')

export function TooltipGlassToneProvider({
  tone,
  children,
}: {
  tone: TooltipTone
  children: React.ReactNode
}) {
  return <TooltipToneContext.Provider value={tone}>{children}</TooltipToneContext.Provider>
}

export const TooltipGlassProvider = TooltipPrimitive.Provider

export interface TooltipGlassProps {
  content: React.ReactNode
  hint?: React.ReactNode
  shortcut?: string
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  tone?: TooltipTone
  delayDuration?: number
  disabled?: boolean
  onlyWhenTruncated?: boolean
  className?: string
  children: React.ReactElement
}

export function TooltipGlass({
  content,
  hint,
  shortcut,
  side = 'bottom',
  align = 'center',
  sideOffset = 8,
  tone,
  delayDuration = 360,
  disabled = false,
  onlyWhenTruncated = false,
  className,
  children,
}: TooltipGlassProps) {
  const inheritedTone = React.useContext(TooltipToneContext)
  const resolvedTone = tone ?? inheritedTone
  const [open, setOpen] = React.useState(false)
  const triggerElRef = React.useRef<HTMLElement | null>(null)

  const hasContent = Boolean(content) && !disabled

  React.useEffect(() => {
    if (!hasContent) setOpen(false)
  }, [hasContent])

  if (!hasContent) return children

  const isDark = resolvedTone === 'dark'

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setOpen(false)
      return
    }
    if (onlyWhenTruncated) {
      const el = triggerElRef.current
      if (el && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1) {
        setOpen(false)
        return
      }
    }
    setOpen(true)
  }

  return (
    <TooltipPrimitive.Root
      open={onlyWhenTruncated ? open : undefined}
      onOpenChange={onlyWhenTruncated ? handleOpenChange : undefined}
      delayDuration={delayDuration}
    >
      <TooltipPrimitive.Trigger
        asChild
        ref={onlyWhenTruncated ? (node) => { triggerElRef.current = node as HTMLElement | null } : undefined}
      >
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={10}
          className={cn(
            'im-tooltip-content z-[95] pointer-events-none select-none',
            'max-w-[320px] rounded-[9px] px-2.5 py-1.5 text-[11.5px] leading-[16px] font-medium',
            isDark ? 'im-tooltip-dark rounded-[10px]' : 'im-tooltip-light',
            className
          )}
        >
          <div className="flex items-center gap-2">
            <span className="min-w-0 break-words">{content}</span>
            {shortcut && (
              <kbd
                className={cn(
                  'shrink-0 rounded-[5px] border px-1.5 py-[1px] font-sans text-[10px] leading-[14px] font-medium',
                  isDark
                    ? 'border-white/[0.12] bg-white/[0.10] text-white/75'
                    : 'border-slate-900/[0.08] bg-slate-900/[0.055] text-slate-500'
                )}
              >
                {shortcut}
              </kbd>
            )}
          </div>
          {hint && (
            <div
              className={cn(
                'mt-0.5 text-[10.5px] leading-[14px] font-normal',
                isDark ? 'text-white/68' : 'text-slate-500'
              )}
            >
              {hint}
            </div>
          )}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
