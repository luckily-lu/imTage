import { BadgeGlass, ButtonGlass, ProgressGlass } from '@/components/glass'
import { ONLINE_SITES, onlineApi, onlineMediaUrl } from '@/lib/api/online'
import type { DownloadTask, OnlineSite } from '@/lib/api/types'
import { fmtNum } from '@/lib/utils'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const STATE_LABEL: Record<string, { label: string; tone: 'secondary' | 'info' | 'success' | 'warning' | 'destructive' }> = {
  queued: { label: '排队中', tone: 'secondary' },
  running: { label: '下载中', tone: 'info' },
  paused: { label: '已暂停', tone: 'warning' },
  completed: { label: '已完成', tone: 'success' },
  partial: { label: '部分完成', tone: 'warning' },
  failed: { label: '失败', tone: 'destructive' },
  cancelled: { label: '已取消', tone: 'secondary' },
}

export function DownloadsTab({
  tasks,
  onReload,
  onSay,
}: {
  tasks: DownloadTask[]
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

  const hasFailed = tasks.some((t) => t.state === 'failed' || t.state === 'partial')
  const hasRunning = tasks.some((t) => t.state === 'running' || t.state === 'queued')
  const hasPaused = tasks.some((t) => t.state === 'paused')

  return (
    <div className="space-y-5">
      <SettingsGroup
        title={`下载队列 (${fmtNum(tasks.length)})`}
        action={
          <div className="flex items-center gap-1.5">
            {hasRunning && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => void act(() => onlineApi.controlDownload('pause-all'), '已全部暂停')}
              >
                全部暂停
              </ButtonGlass>
            )}
            {hasPaused && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                onClick={() => void act(() => onlineApi.controlDownload('resume-all'), '已继续下载')}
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
            {tasks.length > 0 && (
              <ButtonGlass
                variant="ghost"
                size="xs"
                onClick={() => void act(() => onlineApi.clearDownloadIssues(), '已清理异常与已完成记录')}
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
            const pct = t.total > 0 ? Math.round((t.done / t.total) * 100) : 0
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
                        <span className="truncate">{t.title || `${ONLINE_SITES[t.site as OnlineSite] || t.site} #${t.remote}`}</span>
                        <BadgeGlass variant={meta.tone}>{meta.label}</BadgeGlass>
                      </div>
                      <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                        {ONLINE_SITES[t.site as OnlineSite] || t.site} · {t.done}/{t.total} 页
                        {t.error ? ` · ${t.error}` : ''}
                      </div>
                    </div>
                  </div>
                }
                control={
                  <div className="flex items-center gap-1">
                    {t.state === 'running' || t.state === 'queued' ? (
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
                    ) : null}
                    {t.state !== 'completed' && (
                      <ButtonGlass
                        variant="ghost"
                        size="xs"
                        onClick={() => void act(() => onlineApi.controlDownload('cancel', t.id))}
                      >
                        取消
                      </ButtonGlass>
                    )}
                  </div>
                }
              >
                {(t.state === 'running' || t.state === 'queued' || t.state === 'paused') && (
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
