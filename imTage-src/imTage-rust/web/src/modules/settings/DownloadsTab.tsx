import { BadgeGlass, ButtonGlass, ProgressGlass } from '@/components/glass'
import {
  isBusyDownloadState,
  ONLINE_SITES,
  onlineApi,
  onlineMediaUrl,
  type OnlineDownloadTask,
} from '@/lib/api/online'
import type { OnlineSite } from '@/lib/api/types'
import { fmtNum } from '@/lib/utils'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const STATE_LABEL: Record<
  string,
  { label: string; tone: 'secondary' | 'info' | 'success' | 'warning' | 'destructive' }
> = {
  waiting: { label: '排队中', tone: 'secondary' },
  downloading: { label: '下载中', tone: 'info' },
  verifying: { label: '校验中', tone: 'info' },
  importing: { label: '入库中', tone: 'info' },
  paused: { label: '已暂停', tone: 'warning' },
  done: { label: '已完成', tone: 'success' },
  skipped: { label: '已跳过', tone: 'secondary' },
  failed: { label: '失败', tone: 'destructive' },
  duplicate: { label: '已存在', tone: 'warning' },
  trash: { label: '在回收站', tone: 'warning' },
  // Legacy fallbacks
  queued: { label: '排队中', tone: 'secondary' },
  running: { label: '下载中', tone: 'info' },
  completed: { label: '已完成', tone: 'success' },
  partial: { label: '部分完成', tone: 'warning' },
  cancelled: { label: '已跳过', tone: 'secondary' },
}

function getTaskProgress(t: OnlineDownloadTask): { pageText: string; pct: number } {
  const total = Math.max(1, Number(t.total) || 1)
  if (typeof t.done === 'number' && Number.isFinite(t.done)) {
    const done = Math.min(total, Math.max(0, Math.floor(t.done)))
    return {
      pageText: `${done}/${total} 页`,
      pct: Math.round((done / total) * 100),
    }
  }
  const pageIdx =
    typeof t.page === 'number' && Number.isFinite(t.page) ? Math.max(0, Math.floor(t.page)) : 0
  const pageNum = Math.min(total, pageIdx + 1)
  const isComplete = t.state === 'done' || t.state === 'completed'
  const pageText =
    total > 1 ? `第 ${pageNum}/${total} 页` : `${isComplete ? 1 : 0}/1 页`

  let pct = 0
  if (isComplete) pct = 100
  else if (t.state === 'importing') pct = 90
  else if (t.state === 'verifying') pct = 75
  else if (t.state === 'downloading' || t.state === 'running') pct = 45
  else if (t.state === 'paused') pct = 25
  else if (t.state === 'waiting' || t.state === 'queued') pct = 10

  return { pageText, pct }
}

export function DownloadsTab({
  tasks,
  onReload,
  onSay,
}: {
  tasks: OnlineDownloadTask[]
  onReload: () => Promise<void>
  onSay: (msg: string) => void
}) {
  const act = async (fn: () => Promise<unknown>, msg?: string) => {
    try {
      await fn()
      if (msg) onSay(msg)
      await onReload()
    } catch (err) {
      onSay((err as Error).message || '操作失败')
    }
  }

  const hasBusy = tasks.some((t) => isBusyDownloadState(t.state))
  const hasPaused = tasks.some((t) => t.state === 'paused')
  const hasFailed = tasks.some((t) => t.state === 'failed' || t.state === 'partial')
  const hasCompleted = tasks.some(
    (t) =>
      t.state === 'done' ||
      t.state === 'completed' ||
      t.state === 'skipped' ||
      t.state === 'cancelled'
  )
  const hasIssues = tasks.some((t) => t.state === 'duplicate' || Boolean(t.unfetchable))

  return (
    <div className="space-y-5">
      <SettingsGroup
        title={`下载队列 (${fmtNum(tasks.length)})`}
        action={
          <div className="flex items-center gap-1.5">
            {hasBusy && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => void act(() => onlineApi.controlDownload('pause'), '已全部暂停')}
              >
                全部暂停
              </ButtonGlass>
            )}
            {hasPaused && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => void act(() => onlineApi.controlDownload('resume'), '已继续下载')}
              >
                全部继续
              </ButtonGlass>
            )}
            {hasFailed && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => void act(() => onlineApi.retryFailedDownloads(), '已重新排队失败任务')}
              >
                重试失败
              </ButtonGlass>
            )}
            {(hasCompleted || hasIssues) && (
              <ButtonGlass
                variant="ghost"
                size="xs"
                onClick={() =>
                  void act(async () => {
                    if (hasCompleted) await onlineApi.clearCompletedDownloads()
                    if (hasIssues) await onlineApi.clearDownloadIssues()
                  }, '已清理已完成与异常记录')
                }
              >
                清理记录
              </ButtonGlass>
            )}
          </div>
        }
      >
        {tasks.length === 0 ? (
          <SettingsRow
            label="当前没有下载任务"
            detail="在线浏览时点击保存或收藏会自动将作品加入下载并归档到 imTageOL"
          />
        ) : (
          tasks.map((t) => {
            const meta = STATE_LABEL[t.state] || { label: t.state, tone: 'secondary' as const }
            const { pageText, pct } = getTaskProgress(t)
            const busy = isBusyDownloadState(t.state)
            const canSkip =
              busy || t.state === 'paused' || t.state === 'failed' || t.state === 'partial'
            return (
              <SettingsRow
                key={t.id}
                label={
                  <div className="flex items-center gap-2.5">
                    {t.thumb && (
                      <img
                        src={onlineMediaUrl(t.thumb)}
                        alt=""
                        className="size-9 shrink-0 rounded-lg object-cover"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate">
                          {t.title || `${ONLINE_SITES[t.site as OnlineSite] || t.site} #${t.remote}`}
                        </span>
                        <BadgeGlass variant={meta.tone}>{meta.label}</BadgeGlass>
                      </div>
                      <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                        {ONLINE_SITES[t.site as OnlineSite] || t.site} · {pageText}
                        {t.error ? ` · ${t.error}` : ''}
                      </div>
                    </div>
                  </div>
                }
                control={
                  <div className="flex items-center gap-1">
                    {busy ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('pause', t.id))}
                      >
                        暂停
                      </ButtonGlass>
                    ) : t.state === 'paused' ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('resume', t.id))}
                      >
                        继续
                      </ButtonGlass>
                    ) : t.state === 'failed' || t.state === 'partial' ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('retry', t.id))}
                      >
                        重试
                      </ButtonGlass>
                    ) : t.state === 'duplicate' ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('force', t.id), '已重新加入强制保存')}
                      >
                        仍要保存
                      </ButtonGlass>
                    ) : t.state === 'trash' ? (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('redownload', t.id), '已加入重新下载')}
                      >
                        重新下载
                      </ButtonGlass>
                    ) : null}
                    {canSkip && (
                      <ButtonGlass
                        variant="ghost"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('skip', t.id))}
                      >
                        {busy ? '取消' : '跳过'}
                      </ButtonGlass>
                    )}
                  </div>
                }
              >
                {(busy || t.state === 'paused') && (
                  <div className="mt-2">
                    <ProgressGlass value={pct} />
                  </div>
                )}
              </SettingsRow>
            )
          })
        )}
      </SettingsGroup>
    </div>
  )
}
