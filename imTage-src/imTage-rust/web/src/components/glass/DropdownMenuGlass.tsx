import * as React from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { Check, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

export const DropdownMenuGlass = DropdownMenuPrimitive.Root
export const DropdownMenuGlassTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuGlassGroup = DropdownMenuPrimitive.Group
export const DropdownMenuGlassSub = DropdownMenuPrimitive.Sub
export const DropdownMenuGlassRadioGroup = DropdownMenuPrimitive.RadioGroup

export const DropdownMenuGlassContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(({ className, sideOffset = 8, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-[60] min-w-[180px] overflow-hidden rounded-xl p-1.5 glass-panel text-slate-900',
        'data-[state=open]:animate-in data-[state=closed]:animate-out',
        'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
        'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
        className
      )}
      {...props}
    />
  </DropdownMenuPrimitive.Portal>
))
DropdownMenuGlassContent.displayName = 'DropdownMenuGlassContent'

export const DropdownMenuGlassSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.SubContent
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-[65] min-w-[160px] overflow-hidden rounded-xl p-1.5 glass-panel text-slate-900',
        className
      )}
      {...props}
    />
  </DropdownMenuPrimitive.Portal>
))
DropdownMenuGlassSubContent.displayName = 'DropdownMenuGlassSubContent'

export const DropdownMenuGlassSubTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubTrigger
    ref={ref}
    className={cn(
      'flex w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium',
      'text-slate-800 outline-none transition-colors duration-150',
      'data-[highlighted]:bg-slate-900/[0.08] data-[state=open]:bg-slate-900/[0.08]',
      className
    )}
    {...props}
  >
    {children}
    <ChevronRight className="ml-auto size-3.5 text-slate-400" />
  </DropdownMenuPrimitive.SubTrigger>
))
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
>(({ className, variant = 'default', checked, shortcut, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Item
    ref={ref}
    className={cn(
      'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium',
      'outline-none transition-colors duration-150 data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
      variant === 'destructive'
        ? 'text-rose-600 data-[highlighted]:bg-rose-500/12 data-[highlighted]:text-rose-700'
        : 'text-slate-800 data-[highlighted]:bg-slate-900/[0.08] data-[highlighted]:text-slate-950',
      className
    )}
    {...props}
  >
    {children}
    {shortcut && (
      <span className="ml-auto pl-4 text-[11px] font-normal text-slate-400">{shortcut}</span>
    )}
    {checked !== undefined && (
      <span className={cn('ml-auto flex size-4 items-center justify-center', shortcut && 'ml-1')}>
        {checked && <Check className="size-3.5 text-slate-900" />}
      </span>
    )}
  </DropdownMenuPrimitive.Item>
))
DropdownMenuGlassItem.displayName = 'DropdownMenuGlassItem'

export const DropdownMenuGlassLabel = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn('px-2.5 py-1 text-[11px] font-medium text-slate-500', className)}
    {...props}
  />
))
DropdownMenuGlassLabel.displayName = 'DropdownMenuGlassLabel'

export const DropdownMenuGlassSeparator = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator
    ref={ref}
    className={cn('my-1 h-px bg-slate-900/[0.08]', className)}
    {...props}
  />
))
DropdownMenuGlassSeparator.displayName = 'DropdownMenuGlassSeparator'
