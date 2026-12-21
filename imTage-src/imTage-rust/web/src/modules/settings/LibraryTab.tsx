import { useState } from 'react'
import { ExternalLink, Folder, MoreHorizontal, Pencil, Tags, Trash2 } from 'lucide-react'
import {
  BadgeGlass,
  ButtonGlass,
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassSeparator,
  DropdownMenuGlassTrigger,
  InputGlass,
  ProgressGlass,
  SwitchGlass,
} from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { AdminTasksResponse, ScanTask } from '@/lib/api/types'
import { fmtNum, fmtPath } from '@/lib/utils'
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
    `${fmtNum(scanned)} / ${fmtNum(total)}（${pct}%）`,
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
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [confirmClearHistory, setConfirmClearHistory] = useState(false)
  const [confirmPurge, setConfirmPurge] = useState(false)

  const items = tasks?.items || []
  const sources = tasks?.sources || []
  const archived = tasks?.archived
  const activeTasks = items.filter((t) => ACTIVE_STATES.has(t.state))
  const historyTasks = items.filter((t) => !ACTIVE_STATES.has(t.state))

  return (
    <div className="space-y-5">
      <SettingsGroup title="导入新文件夹">
        <SettingsRow
          label="自动加入 AI 标签标注"
          detail="扫描到新图后自动调用本地 CL Tagger v2 模型生成标签"
          control={<SwitchGlass checked={autoTag} onCheckedChange={setAutoTag} />}
        />

        {pendingDrop ? (
          <SettingsRow
            label="拖入的文件夹"
            detail={<span className="font-mono">{fmtPath(pendingDrop.path)}</span>}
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
            label="选择本地图片文件夹"
            detail="包含子文件夹中的静态 PNG / JPEG / WebP；移出后重导会自动唤醒已有缓存"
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
                选择文件夹…
              </ButtonGlass>
            }
          />
        )}
      </SettingsGroup>

      {activeTasks.length > 0 && (
        <SettingsGroup title="正在扫描">
          {activeTasks.map((task) => {
            const p = scanProgress(task)
            return (
              <SettingsRow
                key={task.id}
                label={
                  <span className="inline-flex items-center gap-2">
                    <span>{task.label || fmtPath(task.path)}</span>
                    <BadgeGlass variant="info">
                      {SCAN_LABELS[task.phase || task.state] || '扫描中'}
                    </BadgeGlass>
                  </span>
                }
                control={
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
                }
              >
                <div className="mt-2.5 space-y-1.5">
                  <ProgressGlass value={p.pct} indeterminate={p.indeterminate} />
                  <div className="text-[11px] tabular-nums text-slate-500">{p.text}</div>
                </div>
              </SettingsRow>
            )
          })}
        </SettingsGroup>
      )}

      <SettingsGroup
        title={`已导入文件夹 (${fmtNum(sources.length)})`}
        action={
          sources.length > 1 ? (
            <ButtonGlass
              variant="secondary"
              size="xs"
              disabled={busy || sources.every((s) => s.scanning || !s.online)}
              onClick={() =>
                void onRun(async () => {
                  const res = await adminApi.rescanAll()
                  onSay(
                    res.queued
                      ? `已为 ${res.queued} 个文件夹加入扫描队列`
                      : '所有在线文件夹均已在扫描或不可达'
                  )
                  bumpLocalRefresh()
                })
              }
            >
              全部重扫
            </ButtonGlass>
          ) : undefined
        }
      >
        {sources.length === 0 ? (
          <SettingsRow
            label="尚未导入文件夹"
            detail="导入后可在此重新扫描、重命名、更换路径或移出图库"
          />
        ) : (
          sources.map((s) => {
            const stats = [
              `${fmtNum(s.photoCount)} 张照片`,
              `已标 ${fmtNum(s.taggedCount)}`,
              s.pendingTagCount ? `待标 ${fmtNum(s.pendingTagCount)}` : '',
              s.failedTagCount ? `失败 ${fmtNum(s.failedTagCount)}` : '',
              s.trashCount ? `回收站 ${fmtNum(s.trashCount)}` : '',
            ]
              .filter(Boolean)
              .join(' · ')

            return (
              <SettingsRow
                key={s.id}
                label={
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span>{s.label}</span>
                    {s.scanning ? (
                      <BadgeGlass variant="info">扫描中</BadgeGlass>
                    ) : !s.online ? (
                      <BadgeGlass variant="destructive">目录不可达</BadgeGlass>
                    ) : (
                      <BadgeGlass variant="success">在线</BadgeGlass>
                    )}
                    <BadgeGlass variant="secondary">
                      {s.autoTag ? '自动标注' : '手动标注'}
                    </BadgeGlass>
                  </span>
                }
                detail={
                  <div className="space-y-0.5">
                    <div className="truncate font-mono text-[11px] text-slate-500">
                      {fmtPath(s.path)}
                    </div>
                    <div className="tabular-nums text-[11px] text-slate-600">{stats}</div>
                  </div>
                }
                control={
                  <div className="flex items-center gap-1.5">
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
                    ) : (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        disabled={busy || !s.online}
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

                    <DropdownMenuGlass>
                      <DropdownMenuGlassTrigger asChild>
                        <ButtonGlass variant="ghost" size="icon-sm" aria-label="管理文件夹">
                          <MoreHorizontal className="size-4" />
                        </ButtonGlass>
                      </DropdownMenuGlassTrigger>
                      <DropdownMenuGlassContent align="end">
                        <DropdownMenuGlassItem
                          onSelect={() =>
                            void onRun(async () => {
                              await adminApi.openFolder({ sourceId: s.id })
                            }, false)
                          }
                        >
                          <ExternalLink className="size-3.5" />
                          <span>在资源管理器打开</span>
                        </DropdownMenuGlassItem>
                        <DropdownMenuGlassItem
                          onSelect={() => {
                            setConfirmRemoveId(null)
                            setRenaming({ id: s.id, value: s.label })
                          }}
                        >
                          <Pencil className="size-3.5" />
                          <span>重命名显示名称</span>
                        </DropdownMenuGlassItem>
                        <DropdownMenuGlassItem
                          onSelect={() =>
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
                          <span>更改文件夹路径…</span>
                        </DropdownMenuGlassItem>
                        <DropdownMenuGlassItem
                          onSelect={() =>
                            void onRun(async () => {
                              await adminApi.updateSource({ sourceId: s.id, autoTag: !s.autoTag })
                              onSay(s.autoTag ? '已关闭该目录自动标注' : '已开启自动标注')
                            })
                          }
                        >
                          <Tags className="size-3.5" />
                          <span>{s.autoTag ? '关闭自动标注' : '开启自动标注'}</span>
                        </DropdownMenuGlassItem>
                        <DropdownMenuGlassSeparator />
                        <DropdownMenuGlassItem
                          variant="destructive"
                          onSelect={() => {
                            setRenaming(null)
                            setConfirmRemoveId(s.id)
                          }}
                        >
                          <Trash2 className="size-3.5" />
                          <span>移出图库…</span>
                        </DropdownMenuGlassItem>
                      </DropdownMenuGlassContent>
                    </DropdownMenuGlass>
                  </div>
                }
              >
                {renaming?.id === s.id && (
                  <form
                    className="mt-2.5 flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const label = renaming.value.trim()
                      if (!label) return
                      setRenaming(null)
                      void onRun(async () => {
                        await adminApi.updateSource({ sourceId: s.id, label })
                        onSay('已更新文件夹显示名称')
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
                )}

                {confirmRemoveId === s.id && (
                  <div className="mt-2.5 flex items-center justify-between gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-700">
                    <span>
                      移出后图库将隐藏此文件夹，绝不删除硬盘原图；收藏与标签会封存保留，重导自动唤醒。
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
                        onClick={() =>
                          void onRun(async () => {
                            await adminApi.removeSource(s.id)
                            setConfirmRemoveId(null)
                            onSay('已移出文件夹（硬盘原图已保留）')
                            bumpLocalRefresh()
                          })
                        }
                      >
                        确认移出
                      </ButtonGlass>
                    </div>
                  </div>
                )}
              </SettingsRow>
            )
          })
        )}
      </SettingsGroup>

      <SettingsGroup
        title={`最近扫描记录 (${fmtNum(historyTasks.length)})`}
        action={
          historyTasks.length > 0 ? (
            confirmClearHistory ? (
              <div className="flex items-center gap-1.5">
                <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmClearHistory(false)}>
                  取消
                </ButtonGlass>
                <ButtonGlass
                  variant="destructive"
                  size="xs"
                  onClick={() =>
                    void onRun(async () => {
                      const res = await adminApi.clearTaskHistory()
                      setConfirmClearHistory(false)
                      onSay(`已清空 ${fmtNum(res.cleared)} 条记录`)
                    })
                  }
                >
                  确认清空
                </ButtonGlass>
              </div>
            ) : (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => setConfirmClearHistory(true)}
              >
                清空记录…
              </ButtonGlass>
            )
          ) : undefined
        }
      >
        {historyTasks.length === 0 ? (
          <SettingsRow label="尚无扫描历史" />
        ) : (
          historyTasks.slice(0, 8).map((task) => {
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
            const tone =
              task.state === 'completed'
                ? 'success'
                : task.state === 'cancelled'
                  ? 'secondary'
                  : 'destructive'
            return (
              <SettingsRow
                key={task.id}
                label={task.label || fmtPath(task.path)}
                detail={
                  <span className="tabular-nums">
                    {summary}
                    {task.error ? ` · ${task.error}` : ''}
                  </span>
                }
                control={<BadgeGlass variant={tone}>{SCAN_LABELS[task.state] || task.state}</BadgeGlass>}
              />
            )
          })
        )}
      </SettingsGroup>

      {archived && archived.photoCount > 0 && (
        <SettingsGroup title="归档索引缓存">
          <SettingsRow
            label={`已封存 ${fmtNum(archived.photoCount)} 张照片索引（已标 ${fmtNum(archived.taggedCount)} · 收藏 ${fmtNum(archived.favoriteCount)}）`}
            detail="原图仍在磁盘，重新导入原目录将自动唤醒；仅在确认不再需要时清理。"
            control={
              confirmPurge ? (
                <div className="flex items-center gap-1.5">
                  <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmPurge(false)}>
                    保留
                  </ButtonGlass>
                  <ButtonGlass
                    variant="destructive"
                    size="xs"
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
                  清理归档缓存…
                </ButtonGlass>
              )
            }
          />
        </SettingsGroup>
      )}
    </div>
  )
}
