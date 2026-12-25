import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ButtonGlass } from './ButtonGlass'

export const ModalGlassRoot = DialogPrimitive.Root
export const ModalGlassTrigger = DialogPrimitive.Trigger
export const ModalGlassClose = DialogPrimitive.Close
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
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'im-radix-modal fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2',
        'glass-modal rounded-2xl text-slate-900 outline-none',
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close
          aria-label="关闭"
          className={cn(
            'absolute top-3.5 right-3.5 flex size-8 items-center justify-center rounded-lg',
            'bg-slate-900/[0.06] text-slate-600 border border-slate-900/[0.09]',
            'transition-colors duration-150 hover:bg-slate-900/[0.12] hover:text-slate-950'
          )}
        >
          <X className="size-4" />
        </DialogPrimitive.Close>
      )}
    </DialogPrimitive.Content>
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
