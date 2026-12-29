import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ExternalLink,
  EyeOff,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import {
  AlertGlass,
  ButtonGlass,
  SwitchGlass,
  TooltipGlass,
} from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { TaggingStatus } from '@/lib/api/types'
import { cn, fmtDuration, fmtNum, fmtPath } from '@/lib/utils'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

type FolderFilter = 'all' | 'attention' | 'done'

function formatBackendLabel(raw?: string): string {
  const k = String(raw || '').trim().toLowerCase()
  if (!k) return ''
  if (k.startsWith('tensorrt')) return 'TensorRT'
  if (k.startsWith('directml')) return 'DirectML'
  if (k.startsWith('cuda')) return 'CUDA'
  if (k === 'cpu') return 'CPU'
  return String(raw || '').trim()
}

function formatTagErrorReason(raw?: string): string {
  const msg = String(raw || '').trim()
  if (!msg) return '未知推理错误'
  const cleaned = msg
    .replace(/^CL\s*推理失败[:：]\s*/i, '')
    .replace(/\\\\\?\\UNC\\/g, '\\\\')
    .replace(/\\\\\?\\/g, '')
  if (cleaned.startsWith('推理前原图不可用或已变更')) {
    return '原图不可用或已变更'
  }
  const low = cleaned.toLowerCase()
  if (low.includes('truncated_jpeg') || low.includes('unexpected eof')) {
    return '图片文件截断，无法完整解码（truncated_jpeg）'
  }
  if (low === 'decode_error' || low.includes('invalid image')) {
    return `图像解码失败（${cleaned}）`
  }
  return cleaned
}

/** Floor to 0.1% when incomplete so 767,846 / 767,847 never misleads as 100.0%. */
function formatTaggingPct(tagged: number, total: number): string {
  if (total <= 0) return '0%'
  if (tagged >= total) return '100%'
  const floored = Math.floor((tagged / total) * 1000) / 10
  return `${Math.min(99.9, floored).toFixed(1)}%`
}

export function TaggingTab({
  tagging,
  busy,
  onRun,
  onSay,
}: {
  tagging: TaggingStatus | null
  busy: boolean
  onRun: (work: () => Promise<void>, refreshAfter?: boolean) => Promise<void>
  onSay: (msg: string) => void
}) {
  const [folderFilter, setFolderFilter] = useState<FolderFilter>('all')
  const [folderQuery, setFolderQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [errorsExpanded, setErrorsExpanded] = useState<boolean | null>(null)
  const [ignoredExpanded, setIgnoredExpanded] = useState(false)
  const [confirmRetag, setConfirmRetag] = useState<string | null>(null)

  const sources = tagging?.sources ?? []
  const recentErrors = tagging?.recentErrors ?? []
  const ignoredItems = tagging?.ignoredItems ?? []

  const filterCounts = useMemo(() => {
    let attention = 0
    let done = 0
    for (const s of sources) {
      if (s.pending > 0 || s.failed > 0) attention++
      else if (s.total > 0) done++
    }
    return { all: sources.length, attention, done }
  }, [sources])

  const visibleSources = useMemo(() => {
    const q = folderQuery.trim().toLowerCase()
    const filtered = sources.filter((s) => {
      if (folderFilter === 'attention' && s.pending <= 0 && s.failed <= 0) return false
      if (folderFilter === 'done' && (s.pending > 0 || s.failed > 0 || s.total <= 0)) return false
      if (q && !s.label.toLowerCase().includes(q) && !(s.path || '').toLowerCase().includes(q)) {
        return false
      }
      return true
    })
    return filtered.slice().sort((a, b) => {
      const rank = (s: (typeof sources)[number]) =>
        s.failed > 0 ? 0 : s.pending > 0 ? 1 : s.total > 0 ? 2 : 3
      const diff = rank(a) - rank(b)
      if (diff !== 0) return diff
      if (a.failed !== b.failed) return b.failed - a.failed
      if (a.pending !== b.pending) return b.pending - a.pending
      return 0
    })
  }, [sources, folderFilter, folderQuery])

  if (!tagging) {
    return (
      <SettingsGroup title="总体进度">
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2 text-slate-600">
              <Loader2 className="size-3.5 animate-spin text-slate-400" />
              <span>正在读取标注状态…</span>
            </span>
          }
        />
      </SettingsGroup>
    )
  }

  const tot = tagging.totals
  const ignoredCount = tot.ignored ?? 0
  const effectiveTotal = Math.max(0, tot.total - ignoredCount)
  const okPct =
    effectiveTotal > 0
      ? Math.min(100, (tot.tagged / effectiveTotal) * 100)
      : tot.total > 0 && tot.pending === 0 && tot.failed === 0
        ? 100
        : 0
  const visPendPct =
    effectiveTotal > 0 && tot.pending > 0
      ? Math.max(1.2, Math.min(100, (tot.pending / effectiveTotal) * 100))
      : 0
  const visFailPct =
    effectiveTotal > 0 && tot.failed > 0
      ? Math.max(1.0, Math.min(100, (tot.failed / effectiveTotal) * 100))
      : 0
  const displayOkPct = Math.max(0, Math.min(okPct, 100 - visPendPct - visFailPct))

  const allDone = tagging.state === 'idle' && tot.total > 0 && tot.pending === 0 && tot.failed === 0
  const activeRun = tagging.state === 'loading_model' || tagging.state === 'running'
  const stopping = tagging.state === 'stopping'
  const backendName = formatBackendLabel(tagging.clDetails?.backend)
  const pctText = formatTaggingPct(tot.tagged, effectiveTotal)

  const headline =
    tagging.state === 'loading_model'
      ? '正在加载本地标注模型…'
      : tagging.state === 'running'
        ? `正在后台标注${tagging.session.ratePerSec ? ` · ${tagging.session.ratePerSec.toFixed(1)} 张/秒` : ''}${tagging.session.etaSeconds != null ? `（剩余 ${fmtDuration(tagging.session.etaSeconds)}）` : ''}`
        : stopping
          ? '正在停止后台标注…'
          : tagging.state === 'paused'
            ? `已暂停，已完成 ${pctText}（剩余 ${fmtNum(tot.pending)} 张待标注）`
            : allDone
              ? tot.tagged === 0 && ignoredCount > 0
                ? `已忽略 ${fmtNum(ignoredCount)} 张失败照片`
                : '全部照片已完成标注'
              : tot.total === 0
                ? '尚未导入可标注的照片'
                : tot.pending > 0 && tot.failed > 0
                  ? `已完成 ${pctText}，还有 ${fmtNum(tot.pending)} 张待标注、${fmtNum(tot.failed)} 张失败`
                  : tot.pending > 0
                    ? `已完成 ${pctText}，还有 ${fmtNum(tot.pending)} 张待标注`
                    : `已完成 ${pctText}，有 ${fmtNum(tot.failed)} 张标注失败`

  const showErrors = tot.failed > 0 || recentErrors.length > 0
  const showIgnored = ignoredCount > 0 || ignoredItems.length > 0
  const isErrorsOpen = errorsExpanded ?? recentErrors.length <= 4

  const toggleExpand = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <div className="space-y-5">
      {/* 1. Overall Progress (Natural-Language Summary + Semantic Segmented Bar + Integrated Errors) */}
      <SettingsGroup title="总体进度">
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-slate-950">{headline}</div>
              <div className="mt-0.5 text-xs tabular-nums text-slate-600">
                本地模型 CL Tagger v2{backendName ? `（${backendName}）` : ''} · 已标注{' '}
                {fmtNum(tot.tagged)} / {fmtNum(effectiveTotal)} 张
                {ignoredCount > 0 && (
                  <span className="text-slate-500"> · 已忽略 {fmtNum(ignoredCount)} 张</span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeRun ? (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.pauseTagging()
                      onSay('已暂停后台标注')
                    })
                  }
                >
                  <Pause className="size-3.5" />
                  <span>暂停</span>
                </ButtonGlass>
              ) : stopping ? (
                <ButtonGlass variant="secondary" size="xs" disabled loading>
                  正在停止…
                </ButtonGlass>
              ) : tot.pending > 0 ? (
                <ButtonGlass
                  variant="default"
                  size="xs"
                  disabled={busy || !tagging.clReady}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.startTagging({ scope: 'all' })
                      onSay('已开始标注全部待处理照片')
                    })
                  }
                >
                  <Play className="size-3.5 fill-current" />
                  <span>{tagging.userPaused ? '继续标注' : '开始标注'}</span>
                </ButtonGlass>
              ) : tot.failed > 0 ? (
                <ButtonGlass
                  variant="default"
                  size="xs"
                  disabled={busy || !tagging.clReady}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.retryFailedTagging()
                      onSay('已将失败项重新加入标注队列')
                    })
                  }
                >
                  <RotateCcw className="size-3.5" />
                  <span>重试失败 ({fmtNum(tot.failed)})</span>
                </ButtonGlass>
              ) : null}

              {tot.pending > 0 && tot.failed > 0 && !activeRun && !stopping && (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={busy || !tagging.clReady}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.retryFailedTagging()
                      onSay('已将失败项重新加入标注队列')
                    })
                  }
                >
                  <RotateCcw className="size-3.5" />
                  <span>重试失败 ({fmtNum(tot.failed)})</span>
                </ButtonGlass>
              )}
            </div>
          </div>

          {tot.total > 0 && (
            <div className="space-y-1.5">
              <div
                className="flex h-2 gap-0.5 overflow-hidden rounded-full bg-slate-900/[0.08]"
                role="progressbar"
                aria-valuenow={Math.round(okPct)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                {displayOkPct > 0 && (
                  <div
                    className="h-full bg-emerald-500 transition-[width] duration-300"
                    style={{ width: `${displayOkPct}%` }}
                  />
                )}
                {visPendPct > 0 && (
                  <div
                    className="h-full bg-sky-500 transition-[width] duration-300"
                    style={{ width: `${visPendPct}%` }}
                  />
                )}
                {visFailPct > 0 && (
                  <div
                    className="h-full bg-rose-500 transition-[width] duration-300"
                    style={{ width: `${visFailPct}%` }}
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums text-slate-600">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-emerald-500" />
                  已标注 {fmtNum(tot.tagged)}
                </span>
                {tot.pending > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-sky-500" />
                    待标注 {fmtNum(tot.pending)}
                  </span>
                )}
                {tot.failed > 0 && (
                  <span className="inline-flex items-center gap-1.5 font-medium text-rose-700">
                    <span className="size-2 rounded-full bg-rose-500" />
                    失败 {fmtNum(tot.failed)}
                  </span>
                )}
                {ignoredCount > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-slate-500">
                    <span className="size-2 rounded-full bg-slate-400" />
                    已忽略 {fmtNum(ignoredCount)}
                  </span>
                )}
              </div>
            </div>
          )}

          {tagging.lastError && (
            <AlertGlass variant="destructive">推理异常：{tagging.lastError}</AlertGlass>
          )}
          {!tagging.clReady && (
            <AlertGlass variant="warning">
              {tagging.clDetails?.model === false
                ? '缺少打标模型文件。如需自动标注，请安装含模型的完整版；浏览与手动整理不受影响。'
                : tagging.clDetails?.consent === false
                  ? '尚未启用已有模型许可，请在安装程序中选择当前目录并确认模型许可。'
                  : '缺少推理程序或 GPU 运行库，无法启动自动标注；浏览与手动整理不受影响。'}
            </AlertGlass>
          )}
        </div>

        {/* Live Processing Strip (only rendered during active inference) */}
        {tagging.current && (activeRun || stopping) && (
          <div className="flex items-center justify-between gap-3 bg-sky-500/[0.05] px-4 py-2.5 text-xs text-sky-900">
            <div className="flex min-w-0 items-center gap-2">
              <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-600" />
              <TooltipGlass
                side="top"
                align="start"
                onlyWhenTruncated
                content={`${tagging.current.folder ? `${tagging.current.folder} / ` : ''}${tagging.current.name}`}
              >
                <span className="truncate">
                  正在处理：
                  <span className="font-mono">
                    {tagging.current.folder ? `${tagging.current.folder} / ` : ''}
                    {tagging.current.name}
                  </span>
                </span>
              </TooltipGlass>
            </div>
            {typeof tagging.session.done === 'number' && tagging.session.done > 0 && (
              <span className="shrink-0 tabular-nums text-sky-700">
                本轮已完成 {fmtNum(tagging.session.done)}
              </span>
            )}
          </div>
        )}

        {/* Integrated Failure Diagnostics (zero duplicate card or duplicate retry button) */}
        {showErrors && (
          <div className="bg-rose-500/[0.04] px-4 py-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-rose-800">
                <AlertTriangle className="size-3.5 shrink-0 text-rose-600" />
                <span>失败明细 ({fmtNum(Math.max(tot.failed, recentErrors.length))})</span>
              </span>
              <div className="flex items-center gap-2">
                {(tot.failed > 1 || (tot.failed > 0 && recentErrors.length === 0)) && (
                  <ButtonGlass
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() =>
                      void onRun(async () => {
                        await adminApi.ignoreFailedTagging()
                        onSay(`已忽略全部 ${fmtNum(tot.failed)} 项标注失败`)
                      })
                    }
                  >
                    <EyeOff className="size-3.5" />
                    <span>全部忽略</span>
                  </ButtonGlass>
                )}
                {recentErrors.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setErrorsExpanded(!isErrorsOpen)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-rose-700 hover:text-rose-950"
                  >
                    <span>{isErrorsOpen ? '收起' : '展开全部'}</span>
                    <ChevronDown
                      className={cn(
                        'size-3.5 transition-transform duration-150',
                        isErrorsOpen && 'rotate-180'
                      )}
                    />
                  </button>
                )}
              </div>
            </div>

            {isErrorsOpen && (
              <div className="im-scroll mt-2.5 max-h-[180px] space-y-2.5 overflow-y-auto">
                {recentErrors.length === 0 ? (
                  <div className="text-xs text-slate-600">
                    当前有 {fmtNum(tot.failed)} 张照片标注失败，可点击上方「重试失败」重新推理，或点击「全部忽略」。
                  </div>
                ) : (
                  recentErrors.map((err, idx) => {
                    const reason = formatTagErrorReason(err.error || err.message)
                    const pathText = fmtPath(err.path)
                    return (
                      <div
                        key={err.id || `${err.path || err.name}-${idx}`}
                        className="flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-slate-900">
                            <span>{err.name || pathText || '未命名图片'}</span>
                            <span className="ml-2 font-normal text-rose-700">{reason}</span>
                          </div>
                          {pathText && (
                            <TooltipGlass side="bottom" align="start" onlyWhenTruncated content={pathText}>
                              <div className="mt-0.5 truncate font-mono text-slate-500">
                                {pathText}
                              </div>
                            </TooltipGlass>
                          )}
                        </div>
                        {err.id && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ButtonGlass
                              variant="secondary"
                              size="xs"
                              onClick={() =>
                                void onRun(async () => {
                                  await adminApi.openFolder({ photoId: String(err.id) })
                                }, false)
                              }
                            >
                              <ExternalLink className="size-3.5" />
                              <span>定位文件</span>
                            </ButtonGlass>
                            <TooltipGlass
                              side="top"
                              content="忽略此标注失败（不再提示，日后可随时恢复）"
                            >
                              <ButtonGlass
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() =>
                                  void onRun(async () => {
                                    await adminApi.ignoreFailedTagging({ photoId: String(err.id) })
                                    onSay(`已忽略「${err.name || '该照片'}」的标注失败`)
                                  })
                                }
                              >
                                <EyeOff className="size-3.5" />
                                <span>忽略</span>
                              </ButtonGlass>
                            </TooltipGlass>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            )}
          </div>
        )}

        {/* Quiet Collapsible Ignored Failures Drawer (collapsed by default so ignored items stay out of sight) */}
        {showIgnored && (
          <div className="bg-slate-900/[0.02] px-4 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <button
                type="button"
                aria-expanded={ignoredExpanded}
                onClick={() => setIgnoredExpanded((v) => !v)}
                className="inline-flex items-center gap-1.5 font-medium text-slate-600 transition-colors hover:text-slate-950"
              >
                <EyeOff className="size-3.5 shrink-0 text-slate-400" />
                <span>已忽略的失败项 ({fmtNum(Math.max(ignoredCount, ignoredItems.length))})</span>
                <ChevronDown
                  className={cn(
                    'size-3.5 text-slate-400 transition-transform duration-150',
                    ignoredExpanded && 'rotate-180 text-slate-700'
                  )}
                />
              </button>
              {ignoredExpanded && (
                <ButtonGlass
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.restoreIgnoredTagging({ retry: tagging.clReady })
                      onSay(
                        tagging.clReady
                          ? '已恢复全部忽略项并加入标注队列'
                          : '已取消忽略，恢复至失败列表'
                      )
                    })
                  }
                >
                  <RotateCcw className="size-3.5" />
                  <span>{tagging.clReady ? '全部恢复重试' : '全部取消忽略'}</span>
                </ButtonGlass>
              )}
            </div>

            {ignoredExpanded && (
              <div className="im-scroll mt-2.5 max-h-[160px] space-y-2.5 overflow-y-auto">
                {ignoredItems.length === 0 ? (
                  <div className="text-xs text-slate-500">
                    当前已忽略 {fmtNum(ignoredCount)} 项失败记录，点击右侧按钮可恢复。
                  </div>
                ) : (
                  ignoredItems.map((item, idx) => {
                    const reason = formatTagErrorReason(item.error || item.message)
                    const pathText = fmtPath(item.path)
                    return (
                      <div
                        key={item.id || `${item.path || item.name}-${idx}`}
                        className="flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-slate-700">
                            <span>{item.name || pathText || '未命名图片'}</span>
                            <span className="ml-2 font-normal text-slate-500">{reason}</span>
                          </div>
                          {pathText && (
                            <TooltipGlass side="bottom" align="start" onlyWhenTruncated content={pathText}>
                              <div className="mt-0.5 truncate font-mono text-slate-400">
                                {pathText}
                              </div>
                            </TooltipGlass>
                          )}
                        </div>
                        {item.id && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ButtonGlass
                              variant="secondary"
                              size="xs"
                              onClick={() =>
                                void onRun(async () => {
                                  await adminApi.openFolder({ photoId: String(item.id) })
                                }, false)
                              }
                            >
                              <ExternalLink className="size-3.5" />
                              <span>定位文件</span>
                            </ButtonGlass>
                            <ButtonGlass
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() =>
                                void onRun(async () => {
                                  await adminApi.restoreIgnoredTagging({
                                    photoId: String(item.id),
                                    retry: tagging.clReady,
                                  })
                                  onSay(
                                    tagging.clReady
                                      ? `已恢复「${item.name || '该照片'}」并加入标注队列`
                                      : `已取消忽略「${item.name || '该照片'}」`
                                  )
                                })
                              }
                            >
                              <RotateCcw className="size-3.5" />
                              <span>{tagging.clReady ? '恢复重试' : '取消忽略'}</span>
                            </ButtonGlass>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            )}
          </div>
        )}
      </SettingsGroup>

      {/* 2. Per-Folder Tagging Policy & Progress (Single-Source Segmented Filter) */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          {sources.length > 0 ? (
            <div className="inline-flex items-center rounded-xl bg-slate-900/[0.06] p-0.5 text-xs">
              {(
                [
                  ['all', '全部目录', filterCounts.all],
                  ['attention', '需处理', filterCounts.attention],
                  ['done', '已完成', filterCounts.done],
                ] as Array<[FolderFilter, string, number]>
              )
                .filter(([key, , count]) => key === 'all' || count > 0 || folderFilter === key)
                .map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFolderFilter(key)}
                    className={cn(
                      'inline-flex h-6 items-center gap-1 rounded-[9px] px-2.5 font-medium transition-colors',
                      folderFilter === key
                        ? 'bg-white text-slate-950 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-950'
                    )}
                  >
                    <span>{label}</span>
                    <span className="tabular-nums opacity-70">{fmtNum(count)}</span>
                  </button>
                ))}
            </div>
          ) : (
            <h4 className="text-xs font-semibold tracking-wide text-slate-700">按目录管理</h4>
          )}

          {sources.length >= 6 && (
            <div className="flex h-7 w-[180px] items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-white/70 px-2.5">
              <Search className="size-3.5 shrink-0 text-slate-400" />
              <input
                type="text"
                value={folderQuery}
                onChange={(e) => setFolderQuery(e.target.value)}
                placeholder="筛选目录…"
                aria-label="筛选标注目录"
                className="min-w-0 flex-1 bg-transparent text-xs text-slate-900 placeholder:text-slate-400 outline-none"
              />
              {folderQuery && (
                <TooltipGlass side="top" content="清空筛选">
                  <button
                    type="button"
                    aria-label="清空目录筛选"
                    onClick={() => setFolderQuery('')}
                    className="flex size-4 items-center justify-center rounded-full text-slate-400 hover:text-slate-700"
                  >
                    <X className="size-3" />
                  </button>
                </TooltipGlass>
              )}
            </div>
          )}
        </div>

        <div className="glass-card divide-y divide-slate-900/[0.07] overflow-hidden rounded-2xl">
          {sources.length === 0 ? (
            <SettingsRow
              label="尚未导入目录"
              detail="前往「文件夹与导入」添加本地图片目录后，即可在此按目录管理标签标注"
            />
          ) : visibleSources.length === 0 ? (
            <SettingsRow
              label="没有符合条件的目录"
              control={
                <ButtonGlass
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setFolderFilter('all')
                    setFolderQuery('')
                  }}
                >
                  重置筛选
                </ButtonGlass>
              }
            />
          ) : (
            visibleSources.map((s) => {
              const isComplete = s.total > 0 && s.pending === 0 && s.failed === 0
              const sIgnored = s.ignored ?? 0
              const sEffectiveTotal = Math.max(0, s.total - sIgnored)
              const isCurrentSource = Boolean(
                activeRun && tagging.current?.sourceId && tagging.current.sourceId === s.id
              )
              const isExpanded = Boolean(expanded[s.id])
              const pathText = fmtPath(s.path)

              return (
                <div key={s.id} className={cn(isCurrentSource && 'bg-sky-500/[0.04]')}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(s.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        toggleExpand(s.id)
                      }
                    }}
                    className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-white/45"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            'size-2 shrink-0 rounded-full',
                            isCurrentSource
                              ? 'bg-sky-500 animate-pulse'
                              : isComplete
                                ? 'bg-emerald-500'
                                : s.failed > 0
                                  ? 'bg-rose-500'
                                  : 'bg-sky-500'
                          )}
                        />
                        <TooltipGlass
                          side="top"
                          align="start"
                          onlyWhenTruncated
                          content={s.label}
                        >
                          <span className="truncate text-[13px] font-medium text-slate-950">
                            {s.label}
                          </span>
                        </TooltipGlass>
                      </div>
                      <div className="mt-0.5 pl-4 text-xs tabular-nums text-slate-500">
                        {isComplete ? (
                          sIgnored > 0 ? (
                            <span>
                              {s.tagged > 0
                                ? `${fmtNum(s.tagged)} 张已标注 · 已忽略 ${fmtNum(sIgnored)} 张`
                                : `已忽略 ${fmtNum(sIgnored)} 张`}
                            </span>
                          ) : (
                            <span>{fmtNum(s.total)} 张已全部标注</span>
                          )
                        ) : s.total === 0 ? (
                          <span>目录内暂无照片</span>
                        ) : (
                          <span>
                            已标注 {fmtNum(s.tagged)} / {fmtNum(sEffectiveTotal)}
                            {s.pending > 0 && (
                              <span className="text-sky-700"> · 待标 {fmtNum(s.pending)}</span>
                            )}
                            {s.failed > 0 && (
                              <span className="font-medium text-rose-600">
                                {' '}
                                · 失败 {fmtNum(s.failed)}
                              </span>
                            )}
                            {sIgnored > 0 && (
                              <span className="text-slate-400"> · 已忽略 {fmtNum(sIgnored)}</span>
                            )}
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-2.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {s.pending > 0 && (
                        <ButtonGlass
                          variant="default"
                          size="xs"
                          disabled={busy || !tagging.clReady}
                          onClick={() =>
                            void onRun(async () => {
                              await adminApi.startTagging({ sourceId: s.id })
                              onSay(`已开始标注「${s.label}」`)
                            })
                          }
                        >
                          标注
                        </ButtonGlass>
                      )}
                      {s.failed > 0 && (
                        <ButtonGlass
                          variant="secondary"
                          size="xs"
                          disabled={busy || !tagging.clReady}
                          onClick={() =>
                            void onRun(async () => {
                              await adminApi.retryFailedTagging({ sourceId: s.id })
                              onSay(`已重试「${s.label}」的失败项`)
                            })
                          }
                        >
                          重试
                        </ButtonGlass>
                      )}

                      <TooltipGlass
                        side="top"
                        content={s.autoTag ? '已开启新图自动标注' : '当前为手动标注'}
                      >
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
                          <SwitchGlass
                            disabled={busy}
                            checked={Boolean(s.autoTag)}
                            onCheckedChange={(v) =>
                              void onRun(async () => {
                                await adminApi.updateSource({ sourceId: s.id, autoTag: v })
                                onSay(
                                  v
                                    ? `已为「${s.label}」开启自动标注`
                                    : `已将「${s.label}」切换为手动标注`
                                )
                              })
                            }
                          />
                          <span>自动</span>
                        </label>
                      </TooltipGlass>

                      <TooltipGlass side="top" content={isExpanded ? '收起' : '更多目录标注操作'}>
                        <ButtonGlass
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isExpanded ? `收起 ${s.label}` : `展开 ${s.label}`}
                          onClick={() => toggleExpand(s.id)}
                        >
                          <ChevronDown
                            className={cn(
                              'size-4 text-slate-400 transition-transform duration-150',
                              isExpanded && 'rotate-180 text-slate-700'
                            )}
                          />
                        </ButtonGlass>
                      </TooltipGlass>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="space-y-2.5 border-t border-slate-900/[0.06] bg-slate-900/[0.025] px-4 py-3 text-xs">
                      {pathText && <div className="font-mono break-all text-slate-600">{pathText}</div>}

                      {confirmRetag === s.id ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-950">
                          <span>
                            将重新标注「{s.label}」的全部 {fmtNum(s.total)} 张照片，人工标签与屏蔽规则完整保留。
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ButtonGlass
                              variant="ghost"
                              size="xs"
                              onClick={() => setConfirmRetag(null)}
                            >
                              取消
                            </ButtonGlass>
                            <ButtonGlass
                              variant="destructive"
                              size="xs"
                              disabled={busy || !tagging.clReady}
                              onClick={() =>
                                void onRun(async () => {
                                  setConfirmRetag(null)
                                  await adminApi.retag({ sourceId: s.id, confirmed: true })
                                  onSay(`已将「${s.label}」加入重新标注队列`)
                                })
                              }
                            >
                              确认重标
                            </ButtonGlass>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              void onRun(async () => {
                                await adminApi.openFolder({ sourceId: s.id })
                              }, false)
                            }
                          >
                            <ExternalLink className="size-3.5" />
                            <span>打开目录</span>
                          </ButtonGlass>
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={busy || !tagging.clReady || s.total === 0}
                            onClick={() => setConfirmRetag(s.id)}
                          >
                            <RefreshCw className="size-3.5" />
                            <span>重标此目录…</span>
                          </ButtonGlass>
                          {s.failed > 0 && (
                            <ButtonGlass
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() =>
                                void onRun(async () => {
                                  await adminApi.ignoreFailedTagging({ sourceId: s.id })
                                  onSay(`已忽略「${s.label}」的 ${fmtNum(s.failed)} 项标注失败`)
                                })
                              }
                            >
                              <EyeOff className="size-3.5" />
                              <span>忽略失败 ({fmtNum(s.failed)})</span>
                            </ButtonGlass>
                          )}
                          {sIgnored > 0 && (
                            <ButtonGlass
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() =>
                                void onRun(async () => {
                                  await adminApi.restoreIgnoredTagging({
                                    sourceId: s.id,
                                    retry: tagging.clReady,
                                  })
                                  onSay(
                                    tagging.clReady
                                      ? `已恢复「${s.label}」的 ${fmtNum(sIgnored)} 项忽略记录并重试`
                                      : `已取消「${s.label}」的 ${fmtNum(sIgnored)} 项忽略记录`
                                  )
                                })
                              }
                            >
                              <RotateCcw className="size-3.5" />
                              <span>
                                {tagging.clReady
                                  ? `恢复已忽略 (${fmtNum(sIgnored)})`
                                  : `取消忽略 (${fmtNum(sIgnored)})`}
                              </span>
                            </ButtonGlass>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </section>

      {/* 3. Quiet Maintenance Operation */}
      {tot.total > 0 && (
        <SettingsGroup title="维护操作">
          <SettingsRow
            label="全部重新标注"
            detail={`重新推理图库全部 ${fmtNum(effectiveTotal)} 张照片的标签，人工添加与屏蔽的标签完整保留${ignoredCount > 0 ? '（已忽略项保持忽略）' : ''}`}
            control={
              confirmRetag === 'all' ? (
                <div className="flex items-center gap-1.5">
                  <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmRetag(null)}>
                    取消
                  </ButtonGlass>
                  <ButtonGlass
                    variant="destructive"
                    size="xs"
                    disabled={busy || !tagging.clReady || activeRun || stopping}
                    onClick={() =>
                      void onRun(async () => {
                        setConfirmRetag(null)
                        await adminApi.retag({ confirmed: true })
                        onSay('已加入全部重标队列（人工添加与屏蔽将完整保留）')
                      })
                    }
                  >
                    确认全部重标
                  </ButtonGlass>
                </div>
              ) : (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={busy || !tagging.clReady || activeRun || stopping}
                  onClick={() => setConfirmRetag('all')}
                >
                  全部重标…
                </ButtonGlass>
              )
            }
          />
        </SettingsGroup>
      )}
    </div>
  )
}
