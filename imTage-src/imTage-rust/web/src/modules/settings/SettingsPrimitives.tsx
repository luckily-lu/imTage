import * as React from 'react'
import { cn } from '@/lib/utils'

export function SettingsGroup({
  title,
  action,
  children,
}: {
  title?: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="space-y-2">
      {(title || action) && (
        <div className="flex items-center justify-between px-1">
          {title && <h4 className="text-xs font-semibold tracking-wide text-slate-700">{title}</h4>}
          {action}
        </div>
      )}
      <div className="glass-card divide-y divide-slate-900/[0.07] overflow-hidden rounded-2xl">
        {children}
      </div>
    </section>
  )
}

export function SettingsRow({
  label,
  detail,
  control,
  children,
  className,
}: {
  label: React.ReactNode
  detail?: React.ReactNode
  control?: React.ReactNode
  children?: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('px-4 py-3', className)}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-slate-950">{label}</div>
          {detail && (
            <div className="mt-0.5 text-[11px] leading-relaxed text-slate-700/90">{detail}</div>
          )}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  )
}
