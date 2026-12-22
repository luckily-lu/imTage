import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { cn } from '@/lib/utils'

export const PopoverGlass = PopoverPrimitive.Root
export const PopoverGlassTrigger = PopoverPrimitive.Trigger

export const PopoverGlassContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    tone?: 'light' | 'dark'
  }
>(({ className, align = 'end', sideOffset = 8, tone = 'light', ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        'im-radix-pop z-[70] rounded-xl p-3 outline-none',
        tone === 'dark' ? 'glass-viewer text-white/92' : 'glass-panel text-slate-900',
        className
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
))
PopoverGlassContent.displayName = 'PopoverGlassContent'
