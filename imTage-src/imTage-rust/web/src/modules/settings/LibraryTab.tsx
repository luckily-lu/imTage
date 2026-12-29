import { useMemo, useState } from 'react'
import { ChevronDown, ExternalLink, Folder, Pencil, Plus, Search, Tags, Trash2, X } from 'lucide-react'
import {
  ButtonGlass,
  InputGlass,
  ProgressGlass,
  SwitchGlass,
  TooltipGlass,
} from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { AdminTasksResponse, ScanTask } from '@/lib/api/types'
import { cn, fmtNum, fmtPath } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const ACTIVE_STATES = new Set(['queued', 'counting', 'running'])
const SCAN_LABELS: Record<string, string> = {
  queued: '等待中',
  counting: '统计文件',
  running: '扫描中',
  completed: '已完成',
  partial: '部分完成',
  cancelled: '已取消',
  interrupted: '已中断',
  failed: '失败',
}

function scanProgress(task: ScanTask) {
  const total = Number(task.total) || 0
  const scanned = Number(task.scanned) || 0
  if (task.phase === 'counting' || (task.state === 'running' && total === 0 && scanned === 0)) {
    return {
      indeterminate: true,
      pct: 0,
      text: total > 0 ? `正在统计文件… 已发现 ${fmtNum(total)} 张图片` : '准备扫描…',
    }
  }
  const pct = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 100
  const parts = [
    `${fmtNum(scanned)} / ${fmtNum(total)}`,
    `新增 ${fmtNum(task.imported)}`,
    task.restored ? `唤醒 ${fmtNum(task.restored)}` : '',
    `缩略图 ${fmtNum(task.thumbs)}`,
    `跳过 ${fmtNum(task.skipped)}`,
    task.failed ? `失败 ${fmtNum(task.failed)}` : '',
  ].filter(Boolean)
  return { indeterminate: false, pct, text: parts.join(' · ') }
}

export function LibraryTab({
  tasks,
  busy,
  onRun,
  onSay,
}: {
  tasks: AdminTasksResponse | null
  busy: boolean
  onRun: (work: () => Promise<void>, refreshAfter?: boolean) => Promise<void>
  onSay: (msg: string) => void
}) {
  const pendingDrop = useAppStore((s) => s.pendingDrop)
  const setPendingDrop = useAppStore((s) => s.setPendingDrop)
  const bumpLocalRefresh = useAppStore((s) => s.bumpLocalRefresh)

  const [autoTag, setAutoTag] = useState(true)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [confirmClearHistory, setConfirmClearHistory] = useState(false)
  const [confirmPurge, setConfirmPurge] = useState(false)

  const items = tasks?.items || []
  const sources = tasks?.sources || []
  const archived = tasks?.archived
  const activeTasks = items.filter((t) => ACTIVE_STATES.has(t.state))
  const historyTasks = items.filter((t) => !ACTIVE_STATES.has(t.state))

  const visibleSources = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? sources.filter(
          (s) =>
            s.label.toLowerCase().includes(q) || (s.path || '').toLowerCase().includes(q)
        )
      : sources
    // Surface offline or actively scanning directories first
    return filtered.slice().sort((a, b) => {
      const rank = (s: (typeof sources)[number]) => (!s.online ? 0 : s.scanning ? 1 : 2)
      return rank(a) - rank(b)
    })
  }, [sources, query])

  const toggleExpand = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <div className="space-y-5">
      {/* 1. Import New Folder */}
      <SettingsGroup title="导入新文件夹">
        {pendingDrop ? (
          <SettingsRow
            label="已拖入本地文件夹"
            detail={<span className="font-mono break-all">{fmtPath(pendingDrop.path)}</span>}
            control={
              <div className="flex items-center gap-1.5">
                <ButtonGlass variant="ghost" size="xs" onClick={() => setPendingDrop(null)}>
                  取消
                </ButtonGlass>
                <ButtonGlass
                  variant="default"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      await adminApi.importDrop(pendingDrop.id, autoTag)
                      setPendingDrop(null)
                      onSay('已加入扫描队列')
                      bumpLocalRefresh()
                    })
                  }
                >
                  开始导入
                </ButtonGlass>
              </div>
            }
          />
        ) : (
          <SettingsRow
            label="选择本地图片目录"
            detail="也可直接将文件夹拖入本窗口；支持 PNG / JPEG / WebP，移出后重导自动唤醒"
            control={
              <ButtonGlass
                variant="default"
                size="xs"
                disabled={busy}
                onClick={() =>
                  void onRun(async () => {
                    const res = await adminApi.importFolder(autoTag)
                    if (!res.cancelled) {
                      onSay('已加入扫描队列')
                      bumpLocalRefresh()
                    }
                  })
                }
              >
                <Plus className="size-3.5" />
                <span>选择文件夹…</span>
              </ButtonGlass>
            }
          />
        )}

        <SettingsRow
          label="新导入目录自动加入标签标注"
          detail="扫描入库后自动使用本地模型生成标签"
          control={<SwitchGlass checked={autoTag} onCheckedChange={setAutoTag} />}
        />
      </SettingsGroup>

      {/* 2. Active Scans (only rendered while scanning) */}
      {activeTasks.length > 0 && (
        <SettingsGroup title={`正在扫描 (${fmtNum(activeTasks.length)})`}>
          {activeTasks.map((task) => {
            const p = scanProgress(task)
            const phaseLabel = SCAN_LABELS[task.phase || task.state] || '扫描中'
            return (
              <div key={task.id} className="space-y-2 px-4 py-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full bg-sky-500 animate-pulse" />
                    <span className="truncate text-[13px] font-medium text-slate-950">
                      {task.label || fmtPath(task.path)}
                    </span>
                    <span className="shrink-0 text-xs font-medium text-sky-700 tabular-nums">
                      {phaseLabel}
                      {!p.indeterminate ? ` · ${p.pct}%` : ''}
                    </span>
                  </div>
                  <ButtonGlass
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    onClick={() =>
                      void onRun(async () => {
                        await adminApi.cancelTask({ taskId: task.id })
                        onSay('正在取消扫描…')
                      })
                    }
                  >
                    取消
                  </ButtonGlass>
                </div>
                <ProgressGlass value={p.pct} indeterminate={p.indeterminate} />
                <div className="text-xs tabular-nums text-slate-500">{p.text}</div>
              </div>
            )
          })}
        </SettingsGroup>
      )}

      {/* 3. Imported Directories (Pure Native Expandable Rows — zero badge spam) */}
      <SettingsGroup
        title={`已导入目录 (${fmtNum(sources.length)})`}
        action={
          sources.length > 0 ? (
            <div className="flex items-center gap-2">
              {sources.length >= 6 && (
                <div className="flex h-7 w-[176px] items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-white/70 px-2.5">
                  <Search className="size-3.5 shrink-0 text-slate-400" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="筛选目录…"
                    aria-label="筛选已导入目录"
                    className="min-w-0 flex-1 bg-transparent text-xs text-slate-900 placeholder:text-slate-400 outline-none"
                  />
                  {query && (
                    <TooltipGlass side="top" content="清空筛选">
                      <button
                        type="button"
                        aria-label="清空目录筛选"
                        onClick={() => setQuery('')}
                        className="flex size-4 items-center justify-center rounded-full text-slate-400 hover:text-slate-700"
                      >
                        <X className="size-3" />
                      </button>
                    </TooltipGlass>
                  )}
                </div>
              )}
              {sources.length > 1 && (
                <ButtonGlass
                  variant="secondary"
                  size="xs"
                  disabled={busy || sources.every((s) => s.scanning || !s.online)}
                  onClick={() =>
                    void onRun(async () => {
                      const res = await adminApi.rescanAll()
                      onSay(
                        res.queued
                          ? `已为 ${res.queued} 个目录加入扫描队列`
                          : '所有在线目录均已在扫描或不可达'
                      )
                      bumpLocalRefresh()
                    })
                  }
                >
                  全部重扫
                </ButtonGlass>
              )}
            </div>
          ) : undefined
        }
      >
        {sources.length === 0 ? (
          <SettingsRow
            label="尚未导入目录"
            detail="导入后可在此重新扫描、切换自动标注、重命名、更换路径或移出图库"
          />
        ) : visibleSources.length === 0 ? (
          <SettingsRow
            label="没有匹配的目录"
            control={
              <ButtonGlass variant="ghost" size="xs" onClick={() => setQuery('')}>
                重置筛选
              </ButtonGlass>
            }
          />
        ) : (
          visibleSources.map((s) => {
            const isExpanded = Boolean(expanded[s.id])
            const pathText = fmtPath(s.path)
            const extraStats = [
              `已标 ${fmtNum(s.taggedCount)}`,
              s.pendingTagCount ? `待标 ${fmtNum(s.pendingTagCount)}` : '',
              s.failedTagCount ? `失败 ${fmtNum(s.failedTagCount)}` : '',
              s.ignoredTagCount ? `已忽略 ${fmtNum(s.ignoredTagCount)}` : '',
              s.trashCount ? `回收站 ${fmtNum(s.trashCount)}` : '',
            ]
              .filter(Boolean)
              .join(' · ')

            return (
              <div key={s.id}>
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
                          s.scanning
                            ? 'bg-sky-500 animate-pulse'
                            : !s.online
                              ? 'bg-rose-500'
                              : 'bg-emerald-500'
                        )}
                      />
                      <TooltipGlass side="top" align="start" onlyWhenTruncated content={s.label}>
                        <span className="truncate text-[13px] font-medium text-slate-950">
                          {s.label}
                        </span>
                      </TooltipGlass>
                      {!s.online && (
                        <span className="shrink-0 text-xs font-medium text-rose-600">
                          目录不可达
                        </span>
                      )}
                      {s.scanning && (
                        <span className="shrink-0 text-xs font-medium text-sky-700">扫描中</span>
                      )}
                    </div>
                    <TooltipGlass side="bottom" align="start" onlyWhenTruncated content={pathText}>
                      <div className="mt-0.5 truncate pl-4 text-xs tabular-nums text-slate-500">
                        <span>{fmtNum(s.photoCount)} 张照片</span>
                        <span> · {s.autoTag ? '自动标注' : '手动标注'}</span>
                        {s.failedTagCount ? (
                          <span className="text-rose-600"> · 失败 {fmtNum(s.failedTagCount)}</span>
                        ) : null}
                        <span> · </span>
                        <span className="font-mono">{pathText}</span>
                      </div>
                    </TooltipGlass>
                  </div>

                  <div
                    className="flex shrink-0 items-center gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {s.scanning ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            await adminApi.cancelTask({ sourceId: s.id })
                            onSay('已请求取消扫描')
                          })
                        }
                      >
                        取消扫描
                      </ButtonGlass>
                    ) : !s.online ? (
                      <ButtonGlass
                        variant="destructive"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            const res = await adminApi.relocateSource(s.id)
                            if (!res.cancelled) {
                              onSay(
                                res.unchanged ? '文件夹路径未变化' : '已重绑路径并开始校验扫描'
                              )
                              bumpLocalRefresh()
                            }
                          })
                        }
                      >
                        重绑路径…
                      </ButtonGlass>
                    ) : (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            await adminApi.rescanSource(s.id, s.autoTag)
                            onSay(`已将「${s.label}」加入扫描队列`)
                            bumpLocalRefresh()
                          })
                        }
                      >
                        重扫
                      </ButtonGlass>
                    )}

                    <TooltipGlass side="top" content={isExpanded ? '收起管理项' : '展开管理项'}>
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
                    <div className="space-y-1">
                      <div className="font-mono break-all text-slate-700">{pathText}</div>
                      {extraStats && (
                        <div className="tabular-nums text-slate-500">{extraStats}</div>
                      )}
                    </div>

                    {renaming?.id === s.id ? (
                      <form
                        className="flex items-center gap-2 pt-0.5"
                        onSubmit={(e) => {
                          e.preventDefault()
                          const label = renaming.value.trim()
                          if (!label) return
                          setRenaming(null)
                          void onRun(async () => {
                            await adminApi.updateSource({ sourceId: s.id, label })
                            onSay('已更新目录显示名称')
                            bumpLocalRefresh()
                          })
                        }}
                      >
                        <InputGlass
                          value={renaming.value}
                          onChange={(e) => setRenaming({ id: s.id, value: e.target.value })}
                          containerClassName="flex-1"
                          className="py-1 text-xs"
                          autoFocus
                        />
                        <ButtonGlass type="submit" variant="default" size="xs">
                          保存
                        </ButtonGlass>
                        <ButtonGlass variant="ghost" size="xs" onClick={() => setRenaming(null)}>
                          取消
                        </ButtonGlass>
                      </form>
                    ) : confirmRemoveId === s.id ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-800">
                        <span className="min-w-0 flex-1 leading-relaxed">
                          移出后仅从图库隐藏，绝不删除硬盘原图；收藏与标签会封存保留，重导自动唤醒。
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <ButtonGlass
                            variant="ghost"
                            size="xs"
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            保留
                          </ButtonGlass>
                          <ButtonGlass
                            variant="destructive"
                            size="xs"
                            disabled={busy}
                            onClick={() =>
                              void onRun(async () => {
                                await adminApi.removeSource(s.id)
                                setConfirmRemoveId(null)
                                onSay('已移出目录（硬盘原图已保留）')
                                bumpLocalRefresh()
                              })
                            }
                          >
                            确认移出
                          </ButtonGlass>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={busy}
                            onClick={() =>
                              void onRun(async () => {
                                await adminApi.updateSource({
                                  sourceId: s.id,
                                  autoTag: !s.autoTag,
                                })
                                onSay(s.autoTag ? '已改为手动标注' : '已开启自动标注')
                              })
                            }
                          >
                            <Tags className="size-3.5" />
                            <span>{s.autoTag ? '改为手动标注' : '开启自动标注'}</span>
                          </ButtonGlass>
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={!s.online}
                            onClick={() =>
                              void onRun(async () => {
                                await adminApi.openFolder({ sourceId: s.id })
                              }, false)
                            }
                          >
                            <ExternalLink className="size-3.5" />
                            <span>打开位置</span>
                          </ButtonGlass>
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            onClick={() => {
                              setConfirmRemoveId(null)
                              setRenaming({ id: s.id, value: s.label })
                            }}
                          >
                            <Pencil className="size-3.5" />
                            <span>重命名</span>
                          </ButtonGlass>
                          <ButtonGlass
                            variant="secondary"
                            size="xs"
                            disabled={busy}
                            onClick={() =>
                              void onRun(async () => {
                                const res = await adminApi.relocateSource(s.id)
                                if (!res.cancelled) {
                                  onSay(
                                    res.unchanged ? '文件夹路径未变化' : '已重绑路径并开始校验扫描'
                                  )
                                  bumpLocalRefresh()
                                }
                              })
                            }
                          >
                            <Folder className="size-3.5" />
                            <span>更换路径…</span>
                          </ButtonGlass>
                        </div>

                        <ButtonGlass
                          variant="ghost"
                          size="xs"
                          className="text-rose-700 hover:bg-rose-500/12 hover:text-rose-800"
                          onClick={() => {
                            setRenaming(null)
                            setConfirmRemoveId(s.id)
                          }}
                        >
                          <Trash2 className="size-3.5" />
                          <span>移出图库…</span>
                        </ButtonGlass>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </SettingsGroup>

      {/* 4. Quiet Maintenance Section: Scan History & Archived Cache */}
      {(historyTasks.length > 0 || (archived && archived.photoCount > 0)) && (
        <SettingsGroup title="记录与缓存">
          {historyTasks.length > 0 && (
            <div>
              <SettingsRow
                label={`最近扫描记录 (${fmtNum(historyTasks.length)})`}
                detail={(() => {
                  const latest = historyTasks[0]
                  return `最近一次：${latest.label || fmtPath(latest.path)} · 新增 ${fmtNum(latest.imported)} · 跳过 ${fmtNum(latest.skipped)}${latest.failed ? ` · 失败 ${fmtNum(latest.failed)}` : ''}`
                })()}
                control={
                  confirmClearHistory ? (
                    <div className="flex items-center gap-1.5">
                      <ButtonGlass
                        variant="ghost"
                        size="xs"
                        onClick={() => setConfirmClearHistory(false)}
                      >
                        取消
                      </ButtonGlass>
                      <ButtonGlass
                        variant="destructive"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            const res = await adminApi.clearTaskHistory()
                            setConfirmClearHistory(false)
                            setHistoryOpen(false)
                            onSay(`已清空 ${fmtNum(res.cleared)} 条记录`)
                          })
                        }
                      >
                        确认清空
                      </ButtonGlass>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => setHistoryOpen((v) => !v)}
                      >
                        <span>{historyOpen ? '收起' : '查看记录'}</span>
                      </ButtonGlass>
                      <ButtonGlass
                        variant="ghost"
                        size="xs"
                        onClick={() => setConfirmClearHistory(true)}
                      >
                        清空…
                      </ButtonGlass>
                    </div>
                  )
                }
              />

              {historyOpen && (
                <div className="divide-y divide-slate-900/[0.06] border-t border-slate-900/[0.06] bg-slate-900/[0.025] px-4">
                  {historyTasks.slice(0, 8).map((task) => {
                    const summary = [
                      `扫描 ${fmtNum(task.scanned)}`,
                      `新增 ${fmtNum(task.imported)}`,
                      task.restored ? `唤醒 ${fmtNum(task.restored)}` : '',
                      `缩略图 ${fmtNum(task.thumbs)}`,
                      `跳过 ${fmtNum(task.skipped)}`,
                      task.failed ? `失败 ${fmtNum(task.failed)}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    const toneCls =
                      task.state === 'completed'
                        ? 'text-emerald-700'
                        : task.state === 'cancelled'
                          ? 'text-slate-500'
                          : 'text-rose-700'
                    return (
                      <div
                        key={task.id}
                        className="flex items-center justify-between gap-3 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-slate-900">
                            {task.label || fmtPath(task.path)}
                          </div>
                          <div className="mt-0.5 truncate tabular-nums text-slate-500">
                            {summary}
                            {task.error ? ` · ${task.error}` : ''}
                          </div>
                        </div>
                        <span className={cn('shrink-0 font-medium', toneCls)}>
                          {SCAN_LABELS[task.state] || task.state}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {archived && archived.photoCount > 0 && (
            <SettingsRow
              label={`归档封存索引 (${fmtNum(archived.photoCount)} 张)`}
              detail={`已标 ${fmtNum(archived.taggedCount)} · 收藏 ${fmtNum(archived.favoriteCount)} · 曾移出目录的索引缓存，重导自动唤醒；清理不删原图`}
              control={
                confirmPurge ? (
                  <div className="flex items-center gap-1.5">
                    <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmPurge(false)}>
                      保留
                    </ButtonGlass>
                    <ButtonGlass
                      variant="destructive"
                      size="xs"
                      disabled={busy}
                      onClick={() =>
                        void onRun(async () => {
                          const res = await adminApi.purgeArchived()
                          setConfirmPurge(false)
                          onSay(`已清理 ${fmtNum(res.purged)} 条归档索引（未删除硬盘原图）`)
                        })
                      }
                    >
                      确认清理
                    </ButtonGlass>
                  </div>
                ) : (
                  <ButtonGlass variant="secondary" size="xs" onClick={() => setConfirmPurge(true)}>
                    清理…
                  </ButtonGlass>
                )
              }
            />
          )}
        </SettingsGroup>
      )}
    </div>
  )
}
