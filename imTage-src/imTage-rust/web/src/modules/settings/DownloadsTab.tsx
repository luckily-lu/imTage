import { useMemo, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  CopyCheck,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import {
  ButtonGlass,
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassSeparator,
  DropdownMenuGlassTrigger,
  TooltipGlass,
} from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import {
  isBusyDownloadState,
  ONLINE_SITES,
  onlineApi,
  type OnlineDownloadTask,
} from '@/lib/api/online'
import type { OnlineConfig, OnlineSite } from '@/lib/api/types'
import { cn, fmtNum, fmtPath } from '@/lib/utils'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

type QueueFilter = 'all' | 'active' | 'attention' | 'done'

function isDoneState(state: string): boolean {
  return state === 'done' || state === 'completed' || state === 'skipped' || state === 'cancelled'
}

function isFailedState(state: string): boolean {
  return state === 'failed' || state === 'partial'
}

function getTaskPageNum(t: OnlineDownloadTask): number {
  return typeof t.page === 'number' && Number.isFinite(t.page)
    ? Math.max(0, Math.floor(t.page)) + 1
    : 1
}

function getTaskPct(t: OnlineDownloadTask): number {
  const total = Math.max(1, Number(t.total) || 1)
  if (typeof t.done === 'number' && Number.isFinite(t.done)) {
    const done = Math.min(total, Math.max(0, Math.floor(t.done)))
    return Math.round((done / total) * 100)
  }
  if (t.state === 'done' || t.state === 'completed') return 100
  if (t.state === 'importing') return 90
  if (t.state === 'verifying') return 75
  if (t.state === 'downloading' || t.state === 'running') return 45
  if (t.state === 'paused') return 25
  if (t.state === 'waiting' || t.state === 'queued') return 10
  return 0
}

function pageStatusMeta(state: string): { text: string; cls: string; dot: string } {
  switch (state) {
    case 'downloading':
    case 'running':
      return { text: '下载中', cls: 'text-sky-700', dot: 'bg-sky-500 animate-pulse' }
    case 'verifying':
      return { text: '校验中', cls: 'text-sky-700', dot: 'bg-sky-500 animate-pulse' }
    case 'importing':
      return { text: '入库中', cls: 'text-sky-700', dot: 'bg-sky-500 animate-pulse' }
    case 'waiting':
    case 'queued':
      return { text: '排队中', cls: 'text-slate-500', dot: 'bg-slate-400' }
    case 'paused':
      return { text: '已暂停', cls: 'text-amber-700', dot: 'bg-amber-500' }
    case 'failed':
    case 'partial':
      return { text: '下载失败', cls: 'text-rose-700', dot: 'bg-rose-500' }
    case 'duplicate':
      return { text: '本地已存在', cls: 'text-amber-700', dot: 'bg-amber-500' }
    case 'trash':
      return { text: '在回收站', cls: 'text-amber-700', dot: 'bg-amber-500' }
    case 'skipped':
    case 'cancelled':
      return { text: '已跳过', cls: 'text-slate-500', dot: 'bg-slate-400' }
    default:
      return { text: '已完成', cls: 'text-emerald-700', dot: 'bg-emerald-500' }
  }
}

interface WorkDownloadGroup {
  key: string
  site: string
  remote: string
  title: string
  tasks: OnlineDownloadTask[]
  counts: {
    busy: number
    paused: number
    failed: number
    duplicate: number
    trash: number
    done: number
    skipped: number
  }
  errors: string[]
  priority: number
}

function buildWorkGroups(tasks: OnlineDownloadTask[]): WorkDownloadGroup[] {
  const map = new Map<string, WorkDownloadGroup>()
  for (const t of tasks) {
    const key = `${t.site}:${t.remote}`
    let g = map.get(key)
    if (!g) {
      g = {
        key,
        site: t.site,
        remote: t.remote,
        title: t.title || `${ONLINE_SITES[t.site as OnlineSite] || t.site} #${t.remote}`,
        tasks: [],
        counts: { busy: 0, paused: 0, failed: 0, duplicate: 0, trash: 0, done: 0, skipped: 0 },
        errors: [],
        priority: 4,
      }
      map.set(key, g)
    }
    g.tasks.push(t)

    if (isBusyDownloadState(t.state)) g.counts.busy++
    else if (t.state === 'paused') g.counts.paused++
    else if (isFailedState(t.state)) g.counts.failed++
    else if (t.state === 'duplicate') g.counts.duplicate++
    else if (t.state === 'trash') g.counts.trash++
    else if (t.state === 'done' || t.state === 'completed') g.counts.done++
    else if (t.state === 'skipped' || t.state === 'cancelled') g.counts.skipped++

    if (t.error && !g.errors.includes(t.error)) g.errors.push(t.error)
  }

  const groups = Array.from(map.values())
  for (const g of groups) {
    g.tasks.sort((a, b) => getTaskPageNum(a) - getTaskPageNum(b))
    if (g.counts.busy > 0) g.priority = 0
    else if (g.counts.failed > 0) g.priority = 1
    else if (g.counts.paused > 0) g.priority = 2
    else if (g.counts.duplicate > 0 || g.counts.trash > 0) g.priority = 3
    else g.priority = 4
  }
  groups.sort((a, b) => a.priority - b.priority)
  return groups
}

function summarizeGroupStatus(g: WorkDownloadGroup): { text: string; cls: string; dot: string } {
  const n = g.tasks.length
  if (g.counts.busy > 0) {
    const pct = n === 1 ? getTaskPct(g.tasks[0]) : 0
    return {
      text: n > 1 ? `下载中 ${g.counts.done}/${n}` : pct > 0 ? `下载中 ${pct}%` : '下载中',
      cls: 'text-sky-700',
      dot: 'bg-sky-500 animate-pulse',
    }
  }
  if (g.counts.failed > 0) {
    return {
      text: n > 1 ? `${g.counts.failed} 页失败` : '下载失败',
      cls: 'text-rose-700',
      dot: 'bg-rose-500',
    }
  }
  if (g.counts.paused > 0) {
    return {
      text: n > 1 ? `${g.counts.paused} 页已暂停` : '已暂停',
      cls: 'text-amber-700',
      dot: 'bg-amber-500',
    }
  }
  if (g.counts.duplicate === n) {
    return {
      text: n > 1 ? `${n} 页已存在` : '本地已存在',
      cls: 'text-amber-700',
      dot: 'bg-amber-500',
    }
  }
  if (g.counts.trash === n) {
    return {
      text: n > 1 ? `${n} 页在回收站` : '在回收站',
      cls: 'text-amber-700',
      dot: 'bg-amber-500',
    }
  }
  if (g.counts.duplicate > 0 || g.counts.trash > 0) {
    return {
      text: `${g.counts.duplicate + g.counts.trash} 页待确认`,
      cls: 'text-amber-700',
      dot: 'bg-amber-500',
    }
  }
  if (g.counts.done === n) {
    return {
      text: n > 1 ? `已完成 ${n} 页` : '已完成',
      cls: 'text-emerald-700',
      dot: 'bg-emerald-500',
    }
  }
  if (g.counts.skipped === n) {
    return { text: '已跳过', cls: 'text-slate-500', dot: 'bg-slate-400' }
  }
  return { text: `完成 ${g.counts.done}/${n}`, cls: 'text-slate-600', dot: 'bg-slate-400' }
}

function groupBucket(g: WorkDownloadGroup): Exclude<QueueFilter, 'all'> {
  if (g.counts.busy > 0 || g.counts.paused > 0) return 'active'
  if (g.counts.failed > 0 || g.counts.duplicate > 0 || g.counts.trash > 0) return 'attention'
  return 'done'
}

export function DownloadsTab({
  tasks,
  onlineCfg,
  onOnlineCfgChange,
  onReload,
  onSay,
}: {
  tasks: OnlineDownloadTask[]
  onlineCfg: OnlineConfig
  onOnlineCfgChange: (cfg: OnlineConfig) => void
  onReload: () => Promise<void>
  onSay: (msg: string) => void
}) {
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [workingKey, setWorkingKey] = useState<string | null>(null)

  const act = async (fn: () => Promise<unknown>, msg?: string, lockKey?: string) => {
    if (workingKey) return
    setWorkingKey(lockKey || '__global__')
    try {
      await fn()
      if (msg) onSay(msg)
      await onReload()
    } catch (err) {
      onSay((err as Error).message || '操作失败')
    } finally {
      setWorkingKey(null)
    }
  }

  const stats = useMemo(() => {
    let busy = 0
    let paused = 0
    let failed = 0
    let duplicate = 0
    let trash = 0
    let done = 0
    let skipped = 0
    let clearableIssues = 0
    for (const t of tasks) {
      if (isBusyDownloadState(t.state)) busy++
      else if (t.state === 'paused') paused++
      else if (isFailedState(t.state)) {
        failed++
        if (t.unfetchable) clearableIssues++
      } else if (t.state === 'duplicate') {
        duplicate++
        clearableIssues++
      } else if (t.state === 'trash') trash++
      else if (t.state === 'done' || t.state === 'completed') done++
      else if (t.state === 'skipped' || t.state === 'cancelled') skipped++
    }
    return {
      total: tasks.length,
      busy,
      paused,
      failed,
      duplicate,
      trash,
      completed: done + skipped,
      clearableIssues,
    }
  }, [tasks])

  const allGroups = useMemo(() => buildWorkGroups(tasks), [tasks])

  const groupFilterCounts = useMemo(() => {
    let active = 0
    let attention = 0
    let done = 0
    for (const g of allGroups) {
      const b = groupBucket(g)
      if (b === 'active') active++
      else if (b === 'attention') attention++
      else done++
    }
    return { all: allGroups.length, active, attention, done }
  }, [allGroups])

  const visibleGroups = useMemo(() => {
    if (filter === 'all') return allGroups
    return allGroups.filter((g) => groupBucket(g) === filter)
  }, [allGroups, filter])

  const saveRoot = fmtPath(onlineCfg.root || onlineCfg.defaultRoot)

  const toggleExpand = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const runBatchOnTasks = (
    list: OnlineDownloadTask[],
    action: 'pause' | 'resume' | 'retry' | 'force' | 'skip' | 'redownload',
    msg: string,
    lockKey: string
  ) =>
    void act(
      async () => {
        for (const t of list) {
          await onlineApi.controlDownload(action, t.id)
        }
      },
      msg,
      lockKey
    )

  const renderPageActions = (t: OnlineDownloadTask) => {
    const busy = isBusyDownloadState(t.state)
    const canSkip =
      busy ||
      t.state === 'paused' ||
      isFailedState(t.state) ||
      t.state === 'duplicate' ||
      t.state === 'trash'
    const locked = Boolean(workingKey)

    return (
      <div className="flex shrink-0 items-center gap-1.5">
        {busy ? (
          <ButtonGlass
            variant="secondary"
            size="xs"
            disabled={locked}
            onClick={() => void act(() => onlineApi.controlDownload('pause', t.id), undefined, t.id)}
          >
            暂停
          </ButtonGlass>
        ) : t.state === 'paused' ? (
          <ButtonGlass
            variant="secondary"
            size="xs"
            disabled={locked}
            onClick={() => void act(() => onlineApi.controlDownload('resume', t.id), undefined, t.id)}
          >
            继续
          </ButtonGlass>
        ) : isFailedState(t.state) ? (
          <ButtonGlass
            variant="default"
            size="xs"
            disabled={locked}
            onClick={() =>
              void act(() => onlineApi.controlDownload('retry', t.id), '已重新加入队列', t.id)
            }
          >
            重试
          </ButtonGlass>
        ) : t.state === 'duplicate' ? (
          <ButtonGlass
            variant="secondary"
            size="xs"
            disabled={locked}
            onClick={() =>
              void act(() => onlineApi.controlDownload('force', t.id), '已重新加入强制保存', t.id)
            }
          >
            仍要保存
          </ButtonGlass>
        ) : t.state === 'trash' ? (
          <ButtonGlass
            variant="secondary"
            size="xs"
            disabled={locked}
            onClick={() =>
              void act(() => onlineApi.controlDownload('redownload', t.id), '已加入重新下载', t.id)
            }
          >
            重新下载
          </ButtonGlass>
        ) : null}

        {canSkip && (
          <TooltipGlass side="top" content={busy ? '取消并跳过此页' : '跳过并移出待处理'}>
            <ButtonGlass
              variant="ghost"
              size="icon-sm"
              disabled={locked}
              aria-label={busy ? '取消下载' : '跳过任务'}
              onClick={() => void act(() => onlineApi.controlDownload('skip', t.id), undefined, t.id)}
            >
              <X className="size-3.5" />
            </ButtonGlass>
          </TooltipGlass>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* 1. Save Location (Clean Native Row — zero dashboard clutter) */}
      <SettingsGroup title="保存位置">
        <SettingsRow
          label="在线原图归档目录（imTageOL）"
          detail={
            <TooltipGlass
              side="bottom"
              align="start"
              onlyWhenTruncated
              content={saveRoot || '尚未设置在线保存目录'}
            >
              <span className="block truncate font-mono">
                {saveRoot || '尚未设置（首次保存时选择）'}
              </span>
            </TooltipGlass>
          }
          control={
            <div className="flex items-center gap-1.5">
              <ButtonGlass
                variant="secondary"
                size="xs"
                disabled={Boolean(workingKey) || !saveRoot}
                onClick={() =>
                  void act(
                    () => adminApi.openFolder({ target: 'onlineRoot' }),
                    undefined,
                    'open-online-root'
                  )
                }
              >
                <ExternalLink className="size-3.5" />
                <span>打开</span>
              </ButtonGlass>
              <ButtonGlass
                variant="secondary"
                size="xs"
                disabled={Boolean(workingKey)}
                onClick={async () => {
                  try {
                    const res = await onlineApi.pickRoot()
                    if (!res.cancelled) {
                      onOnlineCfgChange(res)
                      onSay('已更新在线保存目录')
                    }
                  } catch (err) {
                    onSay((err as Error).message || '选择目录失败')
                  }
                }}
              >
                更改…
              </ButtonGlass>
            </div>
          }
        />
      </SettingsGroup>

      {/* 2. Download Queue (Zero empty KPI cards when idle; Clean Single-Source Filter when populated) */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h4 className="shrink-0 text-xs font-semibold tracking-wide text-slate-700">
            {tasks.length > 0
              ? `下载队列 (${fmtNum(allGroups.length)} 件作品 · ${fmtNum(stats.total)} 页)`
              : '下载队列'}
          </h4>
          {tasks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center rounded-xl bg-slate-900/[0.06] p-0.5 text-xs">
                {(
                  [
                    ['all', '全部', groupFilterCounts.all],
                    ['active', '进行中', groupFilterCounts.active],
                    ['attention', '需处理', groupFilterCounts.attention],
                    ['done', '已完成', groupFilterCounts.done],
                  ] as Array<[QueueFilter, string, number]>
                )
                  .filter(([k, , c]) => k === 'all' || c > 0 || filter === k)
                  .map(([k, label, count]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setFilter(k)}
                      className={cn(
                        'inline-flex h-6 items-center gap-1 rounded-[9px] px-2.5 font-medium transition-colors',
                        filter === k
                          ? 'bg-white text-slate-950 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-950'
                      )}
                    >
                      <span>{label}</span>
                      <span className="tabular-nums opacity-70">{fmtNum(count)}</span>
                    </button>
                  ))}
              </div>

              {stats.busy > 0 && (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={Boolean(workingKey)}
                  onClick={() => void act(() => onlineApi.controlDownload('pause'), '已暂停全部下载')}
                >
                  <Pause className="size-3.5" />
                  <span>暂停</span>
                </ButtonGlass>
              )}

              {stats.paused > 0 && (
                <ButtonGlass
                  variant="default"
                  size="xs"
                  disabled={Boolean(workingKey)}
                  onClick={() =>
                    void act(() => onlineApi.controlDownload('resume'), '已继续全部暂停任务')
                  }
                >
                  <Play className="size-3.5 fill-current" />
                  <span>继续</span>
                </ButtonGlass>
              )}

              {stats.failed > 0 && (
                <ButtonGlass
                  variant={stats.paused === 0 && stats.busy === 0 ? 'default' : 'secondary'}
                  size="xs"
                  disabled={Boolean(workingKey)}
                  onClick={() =>
                    void act(() => onlineApi.retryFailedDownloads(), '已重新排队全部失败任务')
                  }
                >
                  <RotateCcw className="size-3.5" />
                  <span>重试失败</span>
                </ButtonGlass>
              )}

              {stats.completed > 0 && stats.clearableIssues > 0 ? (
                <DropdownMenuGlass>
                  <DropdownMenuGlassTrigger asChild>
                    <ButtonGlass variant="secondary" size="xs" disabled={Boolean(workingKey)}>
                      <span>清理</span>
                      <ChevronDown className="size-3 opacity-65" />
                    </ButtonGlass>
                  </DropdownMenuGlassTrigger>
                  <DropdownMenuGlassContent align="end">
                    <DropdownMenuGlassItem
                      onSelect={() =>
                        void act(
                          () => onlineApi.clearCompletedDownloads(),
                          `已清理 ${fmtNum(stats.completed)} 条已完成记录`
                        )
                      }
                    >
                      <CheckCircle2 className="size-3.5 text-emerald-600" />
                      <span>清理已完成 ({fmtNum(stats.completed)})</span>
                    </DropdownMenuGlassItem>
                    <DropdownMenuGlassItem
                      onSelect={() =>
                        void act(
                          () => onlineApi.clearDownloadIssues(),
                          '已清理已存在与不可获取记录'
                        )
                      }
                    >
                      <CopyCheck className="size-3.5 text-amber-600" />
                      <span>清理已存在与不可获取 ({fmtNum(stats.clearableIssues)})</span>
                    </DropdownMenuGlassItem>
                    <DropdownMenuGlassSeparator />
                    <DropdownMenuGlassItem
                      onSelect={() =>
                        void act(async () => {
                          await onlineApi.clearCompletedDownloads()
                          await onlineApi.clearDownloadIssues()
                        }, '已清理全部已完成与异常记录')
                      }
                    >
                      <Trash2 className="size-3.5 text-slate-500" />
                      <span>全部清理 ({fmtNum(stats.completed + stats.clearableIssues)})</span>
                    </DropdownMenuGlassItem>
                  </DropdownMenuGlassContent>
                </DropdownMenuGlass>
              ) : stats.completed > 0 ? (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={Boolean(workingKey)}
                  onClick={() =>
                    void act(
                      () => onlineApi.clearCompletedDownloads(),
                      `已清理 ${fmtNum(stats.completed)} 条已完成记录`
                    )
                  }
                >
                  清理已完成
                </ButtonGlass>
              ) : stats.clearableIssues > 0 ? (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={Boolean(workingKey)}
                  onClick={() =>
                    void act(
                      () => onlineApi.clearDownloadIssues(),
                      '已清理已存在与不可获取记录'
                    )
                  }
                >
                  清理异常
                </ButtonGlass>
              ) : null}
            </div>
          )}
        </div>

        <div className="glass-card divide-y divide-slate-900/[0.07] overflow-hidden rounded-2xl">
        {tasks.length === 0 ? (
          <div className="space-y-1 px-4 py-12 text-center">
            <div className="text-[13.5px] font-medium text-slate-800">当前没有下载任务</div>
            <div className="text-xs text-slate-500">
              在线浏览时保存原图或收藏作品，进度与冲突处理会显示在这里
            </div>
          </div>
        ) : visibleGroups.length === 0 ? (
          <SettingsRow
            label="当前筛选下没有下载记录"
            control={
              <ButtonGlass variant="ghost" size="xs" onClick={() => setFilter('all')}>
                查看全部
              </ButtonGlass>
            }
          />
        ) : (
          visibleGroups.map((g) => {
            const multi = g.tasks.length > 1
            const isExpanded = Boolean(expandedGroups[g.key])
            const statusMeta = summarizeGroupStatus(g)
            const siteLabel = ONLINE_SITES[g.site as OnlineSite] || g.site
            const locked = Boolean(workingKey)
            const failedTasks = g.tasks.filter((t) => isFailedState(t.state))
            const dupTasks = g.tasks.filter((t) => t.state === 'duplicate')
            const trashTasks = g.tasks.filter((t) => t.state === 'trash')
            const busyTasks = g.tasks.filter((t) => isBusyDownloadState(t.state))
            const pausedTasks = g.tasks.filter((t) => t.state === 'paused')

            return (
              <div key={g.key}>
                <div
                  role={multi ? 'button' : undefined}
                  tabIndex={multi ? 0 : undefined}
                  aria-expanded={multi ? isExpanded : undefined}
                  onClick={multi ? () => toggleExpand(g.key) : undefined}
                  onKeyDown={
                    multi
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            toggleExpand(g.key)
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    'flex items-center justify-between gap-4 px-4 py-3 transition-colors',
                    multi && 'cursor-pointer hover:bg-white/45'
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={cn('size-2 shrink-0 rounded-full', statusMeta.dot)} />
                      <TooltipGlass side="top" align="start" onlyWhenTruncated content={g.title}>
                        <span className="truncate text-[13px] font-medium text-slate-950">
                          {g.title}
                        </span>
                      </TooltipGlass>
                    </div>
                    <div className="mt-0.5 truncate pl-4 text-xs text-slate-500">
                      <span>
                        {siteLabel} #{g.remote}
                      </span>
                      <span className="tabular-nums"> · {fmtNum(g.tasks.length)} 页</span>
                      <span> · </span>
                      <span className={cn('font-medium', statusMeta.cls)}>{statusMeta.text}</span>
                      {!multi && g.errors[0] && (
                        <span className="text-rose-600"> · {g.errors[0]}</span>
                      )}
                    </div>
                  </div>

                  <div
                    className="flex shrink-0 items-center gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!multi ? (
                      renderPageActions(g.tasks[0])
                    ) : (
                      <>
                        {failedTasks.length > 0 && (
                          <ButtonGlass
                            variant="default"
                            size="xs"
                            disabled={locked}
                            onClick={() =>
                              runBatchOnTasks(
                                failedTasks,
                                'retry',
                                `已重新排队 ${fmtNum(failedTasks.length)} 页失败任务`,
                                `retry:${g.key}`
                              )
                            }
                          >
                            重试
                          </ButtonGlass>
                        )}
                        {dupTasks.length > 0 && (
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={locked}
                            onClick={() =>
                              runBatchOnTasks(
                                dupTasks,
                                'force',
                                `已将 ${fmtNum(dupTasks.length)} 页加入强制保存`,
                                `force:${g.key}`
                              )
                            }
                          >
                            全部仍要保存
                          </ButtonGlass>
                        )}
                        {trashTasks.length > 0 && (
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={locked}
                            onClick={() =>
                              runBatchOnTasks(
                                trashTasks,
                                'redownload',
                                `已将 ${fmtNum(trashTasks.length)} 页加入重新下载`,
                                `redl:${g.key}`
                              )
                            }
                          >
                            重新下载
                          </ButtonGlass>
                        )}
                        {busyTasks.length > 0 && (
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={locked}
                            onClick={() =>
                              runBatchOnTasks(
                                busyTasks,
                                'pause',
                                '已暂停该作品下载',
                                `pause:${g.key}`
                              )
                            }
                          >
                            暂停
                          </ButtonGlass>
                        )}
                        {pausedTasks.length > 0 && busyTasks.length === 0 && (
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={locked}
                            onClick={() =>
                              runBatchOnTasks(
                                pausedTasks,
                                'resume',
                                '已继续该作品下载',
                                `resume:${g.key}`
                              )
                            }
                          >
                            继续
                          </ButtonGlass>
                        )}

                        <TooltipGlass side="top" content={isExpanded ? '收起逐页详情' : '展开逐页详情'}>
                          <ButtonGlass
                            variant="ghost"
                            size="icon-sm"
                            aria-label={isExpanded ? `收起 ${g.title}` : `展开 ${g.title}`}
                            onClick={() => toggleExpand(g.key)}
                          >
                            <ChevronDown
                              className={cn(
                                'size-4 text-slate-400 transition-transform duration-150',
                                isExpanded && 'rotate-180 text-slate-700'
                              )}
                            />
                          </ButtonGlass>
                        </TooltipGlass>
                      </>
                    )}
                  </div>
                </div>

                {multi && isExpanded && (
                  <div className="divide-y divide-slate-900/[0.05] border-t border-slate-900/[0.06] bg-slate-900/[0.025] px-4 pl-8 text-xs">
                    {g.tasks.map((t) => {
                      const pMeta = pageStatusMeta(t.state)
                      const busy = isBusyDownloadState(t.state)
                      const pct = getTaskPct(t)
                      const isTerminalDone = isDoneState(t.state)
                      return (
                        <div
                          key={t.id}
                          className="flex items-center justify-between gap-3 py-2"
                        >
                          <div className="min-w-0 flex-1 truncate">
                            <span className="mr-2.5 font-mono font-medium text-slate-700">
                              第 {getTaskPageNum(t)} 页
                            </span>
                            <span className={cn('font-medium', pMeta.cls)}>
                              {t.error || pMeta.text}
                              {busy && pct > 0 ? ` (${pct}%)` : ''}
                            </span>
                          </div>
                          {!isTerminalDone ? (
                            renderPageActions(t)
                          ) : (
                            <span className="shrink-0 text-slate-400">—</span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })
        )}
        </div>
      </section>
    </div>
  )
}
