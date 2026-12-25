import * as React from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { Check, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

export const DropdownMenuGlass = DropdownMenuPrimitive.Root
export const DropdownMenuGlassTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuGlassGroup = DropdownMenuPrimitive.Group
export const DropdownMenuGlassSub = DropdownMenuPrimitive.Sub
export const DropdownMenuGlassRadioGroup = DropdownMenuPrimitive.RadioGroup

export type DropdownMenuTone = 'light' | 'dark'
const DropdownToneContext = React.createContext<DropdownMenuTone>('light')

export interface DropdownMenuGlassContentProps
  extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> {
  tone?: DropdownMenuTone
}

export const DropdownMenuGlassContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Content>,
  DropdownMenuGlassContentProps
>(({ className, sideOffset = 8, tone = 'light', children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'im-radix-pop z-[60] min-w-[180px] overflow-hidden rounded-xl p-1.5',
        tone === 'dark'
          ? 'glass-viewer text-white/92 border-white/[0.15] [background:linear-gradient(180deg,rgb(255_255_255_/_0.09)_0%,rgb(255_255_255_/_0.03)_100%),rgb(26_28_34_/_0.86)] shadow-[0_14px_38px_rgba(0,0,0,0.52)]'
          : 'glass-panel text-slate-900',
        className
      )}
      {...props}
    >
      <DropdownToneContext.Provider value={tone}>{children}</DropdownToneContext.Provider>
    </DropdownMenuPrimitive.Content>
  </DropdownMenuPrimitive.Portal>
))
DropdownMenuGlassContent.displayName = 'DropdownMenuGlassContent'

export interface DropdownMenuGlassSubContentProps
  extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> {
  tone?: DropdownMenuTone
}

export const DropdownMenuGlassSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  DropdownMenuGlassSubContentProps
>(({ className, sideOffset = 6, tone, children, ...props }, ref) => {
  const inheritedTone = React.useContext(DropdownToneContext)
  const resolvedTone = tone ?? inheritedTone
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        ref={ref}
        sideOffset={sideOffset}
        className={cn(
          'im-radix-pop z-[65] min-w-[160px] overflow-hidden rounded-xl p-1.5',
          resolvedTone === 'dark'
            ? 'glass-viewer text-white/92 border-white/[0.15] [background:linear-gradient(180deg,rgb(255_255_255_/_0.09)_0%,rgb(255_255_255_/_0.03)_100%),rgb(26_28_34_/_0.86)] shadow-[0_14px_38px_rgba(0,0,0,0.52)]'
            : 'glass-panel text-slate-900',
          className
        )}
        {...props}
      >
        <DropdownToneContext.Provider value={resolvedTone}>{children}</DropdownToneContext.Provider>
      </DropdownMenuPrimitive.SubContent>
    </DropdownMenuPrimitive.Portal>
  )
})
DropdownMenuGlassSubContent.displayName = 'DropdownMenuGlassSubContent'

export const DropdownMenuGlassSubTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger>
>(({ className, children, ...props }, ref) => {
  const isDark = React.useContext(DropdownToneContext) === 'dark'
  return (
    <DropdownMenuPrimitive.SubTrigger
      ref={ref}
      className={cn(
        'flex w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium',
        'outline-none transition-colors duration-150',
        isDark
          ? 'text-white/90 data-[highlighted]:bg-white/[0.12] data-[highlighted]:text-white data-[state=open]:bg-white/[0.12]'
          : 'text-slate-800 data-[highlighted]:bg-slate-900/[0.08] data-[state=open]:bg-slate-900/[0.08]',
        className
      )}
      {...props}
    >
      {children}
      <ChevronRight className={cn('ml-auto size-3.5', isDark ? 'text-white/50' : 'text-slate-400')} />
    </DropdownMenuPrimitive.SubTrigger>
  )
})
DropdownMenuGlassSubTrigger.displayName = 'DropdownMenuGlassSubTrigger'

export interface DropdownMenuGlassItemProps
  extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> {
  variant?: 'default' | 'destructive'
  checked?: boolean
  shortcut?: string
}

export const DropdownMenuGlassItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Item>,
  DropdownMenuGlassItemProps
>(({ className, variant = 'default', checked, shortcut, children, ...props }, ref) => {
  const isDark = React.useContext(DropdownToneContext) === 'dark'
  return (
    <DropdownMenuPrimitive.Item
      ref={ref}
      className={cn(
        'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium',
        'outline-none transition-colors duration-150 data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
        variant === 'destructive'
          ? isDark
            ? 'text-rose-300 data-[highlighted]:bg-rose-500/20 data-[highlighted]:text-rose-200'
            : 'text-rose-600 data-[highlighted]:bg-rose-500/12 data-[highlighted]:text-rose-700'
          : isDark
            ? 'text-white/90 data-[highlighted]:bg-white/[0.12] data-[highlighted]:text-white'
            : 'text-slate-800 data-[highlighted]:bg-slate-900/[0.08] data-[highlighted]:text-slate-950',
        className
      )}
      {...props}
    >
      {children}
      {shortcut && (
        <span
          className={cn(
            'ml-auto pl-4 text-[11px] font-normal',
            isDark ? 'text-white/48' : 'text-slate-400'
          )}
        >
          {shortcut}
        </span>
      )}
      {checked !== undefined && (
        <span className={cn('ml-auto flex size-4 items-center justify-center', shortcut && 'ml-1')}>
          {checked && <Check className={cn('size-3.5', isDark ? 'text-white' : 'text-slate-900')} />}
        </span>
      )}
    </DropdownMenuPrimitive.Item>
  )
})
DropdownMenuGlassItem.displayName = 'DropdownMenuGlassItem'

export const DropdownMenuGlassLabel = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label>
>(({ className, ...props }, ref) => {
  const isDark = React.useContext(DropdownToneContext) === 'dark'
  return (
    <DropdownMenuPrimitive.Label
      ref={ref}
      className={cn(
        'px-2.5 py-1 text-[11px] font-medium',
        isDark ? 'text-white/55' : 'text-slate-500',
        className
      )}
      {...props}
    />
  )
})
DropdownMenuGlassLabel.displayName = 'DropdownMenuGlassLabel'

export const DropdownMenuGlassSeparator = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => {
  const isDark = React.useContext(DropdownToneContext) === 'dark'
  return (
    <DropdownMenuPrimitive.Separator
      ref={ref}
      className={cn('my-1 h-px', isDark ? 'bg-white/[0.10]' : 'bg-slate-900/[0.08]', className)}
      {...props}
    />
  )
})
DropdownMenuGlassSeparator.displayName = 'DropdownMenuGlassSeparator'
