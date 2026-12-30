import { useEffect, useState } from 'react'
import { ChevronDown, Info, X } from 'lucide-react'
import { PopoverGlass, PopoverGlassContent, PopoverGlassTrigger } from '@/components/glass'
import { ONLINE_SITES } from '@/lib/api/online'
import type { OnlineSite, OnlineSiteStatusEntry } from '@/lib/api/types'
import { isRetryable, statusText } from '@/modules/gallery/onlineFeed'

function noticeKind(s: OnlineSiteStatusEntry) {
  if (s.status === 'cooling') return '冷却'
  if (s.status === 'error') return '请求失败'
  if (s.status === 'restricted') return '受限'
  if (s.status === 'conflict') return '条件冲突'
  if (s.status === 'missing_mapping') return '缺少标签'
  if (s.status === 'duplicate_cursor_paused') return '分页重复'
  if (s.status === 'scan_paused') return '搜索暂停'
  if (s.coverageReason) return '部分匹配'
  return ''
}

// Keep this component mounted across tabs. Mutes expire with this window and
// are scoped to one cause on one site, so an unrelated outage still surfaces.
export function SourceNotices({ entries, scope, onRetry, busy }: {
  entries: OnlineSiteStatusEntry[]
  scope?: string
  onRetry?: (site: OnlineSite) => void
  busy?: boolean
}) {
  const [dismissed, setDismissed] = useState<string[]>([])
  const [muted, setMuted] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    setDismissed([])
    setOpen(false)
  }, [scope])
  const notices = entries.flatMap((entry) => {
    const kind = noticeKind(entry)
    const key = entry.site + '/' + kind
    if (!kind || dismissed.includes(key) || muted.includes(key)) return []
    return [{ entry, kind, key }]
  })
  useEffect(() => {
    if (!notices.length) setOpen(false)
  }, [notices.length])
  if (!notices.length) return null
  const first = notices[0]
  const summary = notices.length > 1 ? `图源提示 ${notices.length}` : `${ONLINE_SITES[first.entry.site]} ${first.kind}`
  return (
    <div data-no-drag="true" className="flex shrink-0 items-center gap-0.5 text-[11px] text-slate-600">
      <PopoverGlass open={open} onOpenChange={setOpen}>
        <PopoverGlassTrigger asChild>
          <button type="button" aria-label={summary} data-source-notices=""
            className="flex h-6 items-center gap-1 rounded-md px-1.5 hover:bg-slate-900/6">
            <Info className="size-3.5 text-sky-700" />
            <span className="max-[1080px]:hidden">{summary}</span>
            <ChevronDown className="size-3" />
          </button>
        </PopoverGlassTrigger>
        <PopoverGlassContent align="start" collisionPadding={12} aria-label="图源提示"
          className="max-h-[min(70vh,480px)] w-[316px] divide-y divide-slate-900/10 overflow-y-auto py-1">
          {notices.map(({ entry, key, kind }) => (
            <section key={key} data-site-status={entry.site} className="space-y-1 py-2">
              <div className="flex items-center justify-between text-xs font-semibold">
                {ONLINE_SITES[entry.site]} · {kind}
                <button type="button" aria-label={`关闭 ${ONLINE_SITES[entry.site]} 提示`}
                  onClick={() => setDismissed((list) => [...list, key])}
                  className="rounded p-1 text-slate-500 hover:bg-slate-900/10"><X className="size-3" /></button>
              </div>
              <p className="text-xs leading-5 break-words text-slate-600">{statusText(entry)}</p>
              {entry.reason && entry.coverageReason && (
                <p className="text-xs text-slate-500">{entry.coverageReason}</p>
              )}
              <div className="flex items-center gap-3 text-[11px]">
                {isRetryable(entry) && onRetry && (
                  <button type="button" className="py-1 font-medium text-sky-700 hover:underline disabled:opacity-50"
                    disabled={busy} onClick={() => onRetry(entry.site)}>
                    {entry.status === 'scan_paused' ? '从这里继续' : '重试此图源'}
                  </button>
                )}
                <button type="button" className="py-1 text-slate-500 hover:text-slate-900 hover:underline"
                  onClick={() => setMuted((list) => [...list, key])}>此次启动不再提示</button>
              </div>
            </section>
          ))}
        </PopoverGlassContent>
      </PopoverGlass>
      <button type="button" aria-label="关闭当前图源提示"
        onClick={() => setDismissed((list) => [...list, ...notices.map((n) => n.key)])}
        className="rounded p-1 text-slate-400 hover:bg-slate-900/6 hover:text-slate-700">
        <X className="size-3" />
      </button>
    </div>
  )
}
