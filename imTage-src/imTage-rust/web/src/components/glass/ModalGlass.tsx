import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ButtonGlass } from './ButtonGlass'
import { TooltipGlass } from './TooltipGlass'

export const ModalGlassRoot = DialogPrimitive.Root
export const ModalGlassTitle = DialogPrimitive.Title
export const ModalGlassDescription = DialogPrimitive.Description

export const ModalGlassContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    showCloseButton?: boolean
    overlayClassName?: string
  }
>(({ className, overlayClassName, showCloseButton = true, children, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay
      className={cn(
        'im-radix-overlay fixed inset-0 z-50',
        overlayClassName
      )}
    />
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4">
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'im-radix-modal pointer-events-auto relative',
          'glass-modal rounded-2xl text-slate-900 outline-none',
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <TooltipGlass side="bottom" align="end" content="关闭" shortcut="Esc">
            <DialogPrimitive.Close
              aria-label="关闭"
              className={cn(
                'absolute top-3.5 right-3.5 flex size-8 items-center justify-center rounded-full',
                'bg-white/55 text-slate-600 border border-slate-900/[0.08] shadow-[0_1px_3px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.85)]',
                'transition-[background-color,color,transform,box-shadow] duration-150 hover:bg-white/85 hover:text-slate-950 active:scale-95'
              )}
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </TooltipGlass>
        )}
      </DialogPrimitive.Content>
    </div>
  </DialogPrimitive.Portal>
))
ModalGlassContent.displayName = 'ModalGlassContent'

export interface ConfirmDialogGlassProps {
  open: boolean
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialogGlass({
  open,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = true,
  onConfirm,
  onCancel,
}: ConfirmDialogGlassProps) {
  const snapshotRef = React.useRef({
    title,
    description,
    confirmLabel,
    cancelLabel,
    destructive,
  })
  if (open) {
    snapshotRef.current = { title, description, confirmLabel, cancelLabel, destructive }
  }
  const shown = open
    ? { title, description, confirmLabel, cancelLabel, destructive }
    : snapshotRef.current

  return (
    <ModalGlassRoot open={open} onOpenChange={(next) => !next && onCancel()}>
      <ModalGlassContent showCloseButton={false} className="w-[min(420px,calc(100vw-32px))] p-5">
        <ModalGlassTitle className="text-base font-semibold text-slate-900">
          {shown.title}
        </ModalGlassTitle>
        <ModalGlassDescription className="mt-2 text-xs leading-relaxed text-slate-600">
          {shown.description}
        </ModalGlassDescription>
        <div className="mt-5 flex justify-end gap-2">
          <ButtonGlass variant="ghost" size="sm" onClick={onCancel}>
            {shown.cancelLabel}
          </ButtonGlass>
          <ButtonGlass
            variant={shown.destructive ? 'destructive' : 'default'}
            size="sm"
            onClick={onConfirm}
          >
            {shown.confirmLabel}
          </ButtonGlass>
        </div>
      </ModalGlassContent>
    </ModalGlassRoot>
  )
}
