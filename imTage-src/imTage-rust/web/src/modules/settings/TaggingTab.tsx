import { useState } from 'react'
import { AlertGlass, BadgeGlass, ButtonGlass, ProgressGlass } from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { TaggingStatus } from '@/lib/api/types'
import { fmtDuration, fmtNum } from '@/lib/utils'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const STATE_META: Record<string, { text: string; tone: 'secondary' | 'info' | 'warning' | 'destructive' | 'success' }> = {
  idle: { text: '空闲', tone: 'secondary' },
  loading_model: { text: '加载模型', tone: 'info' },
  running: { text: '标注中', tone: 'info' },
  stopping: { text: '正在停止', tone: 'warning' },
  paused: { text: '已暂停', tone: 'warning' },
  error: { text: '推理异常', tone: 'destructive' },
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
  const [confirmRetag, setConfirmRetag] = useState<string | null>(null)

  if (!tagging) {
    return (
      <SettingsGroup title="AI 标签标注">
        <SettingsRow label="正在读取标注引擎状态…" />
      </SettingsGroup>
    )
  }

  const tot = tagging.totals
  const pct = tot.total > 0 ? Math.min(100, (tot.tagged / tot.total) * 100) : 0
  const failPct = tot.total > 0 ? Math.min(100 - pct, (tot.failed / tot.total) * 100) : 0
  const allDone = tagging.state === 'idle' && tot.total > 0 && tot.pending === 0 && tot.failed === 0
  const meta = allDone
    ? { text: '全部完成', tone: 'success' as const }
    : STATE_META[tagging.state] || { text: tagging.state, tone: 'secondary' as const }
  const activeRun = tagging.state === 'loading_model' || tagging.state === 'running'

  return (
    <div className="space-y-5">
      <SettingsGroup title="全局标注进度">
        <div className="space-y-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900">CL Tagger v2 后台标注</span>
              <BadgeGlass variant={meta.tone}>{meta.text}</BadgeGlass>
            </div>
            {tagging.scopeLabel && (activeRun || tagging.state === 'stopping') && (
              <span className="text-xs text-slate-500">范围：{tagging.scopeLabel}</span>
            )}
          </div>

          <div className="flex items-baseline justify-between tabular-nums">
            <span className="text-2xl font-semibold text-slate-900">
              {tot.total > 0 ? `${pct.toFixed(1)}%` : '0%'}
            </span>
            <span className="text-xs text-slate-500">
              {fmtNum(tot.tagged)} / {fmtNum(tot.total)} 张已标注
            </span>
          </div>

          <ProgressGlass value={pct} failValue={failPct} size="md" />

          <div className="grid grid-cols-4 gap-2 pt-1">
            {[
              ['待标注', fmtNum(tot.pending)],
              ['标注失败', fmtNum(tot.failed)],
              ['实时速率', tagging.session.ratePerSec ? `${tagging.session.ratePerSec.toFixed(2)} 张/秒` : '—'],
              [
                '预计剩余',
                tagging.session.etaSeconds != null
                  ? fmtDuration(tagging.session.etaSeconds)
                  : tagging.state === 'loading_model'
                    ? '加载模型…'
                    : '—',
              ],
            ].map(([label, val]) => (
              <div key={label} className="rounded-xl border border-slate-900/[0.08] bg-slate-900/[0.03] px-3 py-2">
                <div className="text-[11px] text-slate-500">{label}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-slate-900">{val}</div>
              </div>
            ))}
          </div>

          {tagging.current && (
            <div className="truncate font-mono text-[11px] text-slate-500">
              正在处理：{tagging.current.folder ? `${tagging.current.folder} / ` : ''}
              {tagging.current.name}
            </div>
          )}

          {tagging.lastError && <AlertGlass variant="destructive">推理异常：{tagging.lastError}</AlertGlass>}
          {!tagging.clReady && (
            <AlertGlass variant="warning">
              {tagging.clDetails?.model === false
                ? '缺少打标模型文件。如需自动打标，请安装含模型的完整版；浏览与手动整理不受影响。'
                : tagging.clDetails?.consent === false
                  ? '尚未启用已有模型许可，请在安装程序中选择当前目录并确认模型许可。'
                  : '缺少推理程序或 GPU 运行库，无法启动自动打标；浏览与手动整理不受影响。'}
            </AlertGlass>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {activeRun ? (
              <ButtonGlass
                variant="secondary"
                size="xs"
                disabled={busy}
                onClick={() => void onRun(async () => { await adminApi.pauseTagging() })}
              >
                暂停标注
              </ButtonGlass>
            ) : tagging.state === 'stopping' ? (
              <ButtonGlass variant="secondary" size="xs" disabled>
                正在停止（等待当前图片完成）…
              </ButtonGlass>
            ) : tot.pending > 0 ? (
              <ButtonGlass
                variant="default"
                size="xs"
                disabled={busy || !tagging.clReady}
                onClick={() =>
                  void onRun(async () => {
                    await adminApi.startTagging({ scope: 'all' })
                  })
                }
              >
                {tagging.userPaused ? '继续标注' : '开始标注全部待处理'}
              </ButtonGlass>
            ) : null}

            {tot.failed > 0 && tagging.state !== 'stopping' && (
              <ButtonGlass
                variant="secondary"
                size="xs"
                disabled={busy || !tagging.clReady}
                onClick={() =>
                  void onRun(async () => {
                    await adminApi.retryFailedTagging()
                  })
                }
              >
                重试失败 ({fmtNum(tot.failed)})
              </ButtonGlass>
            )}

            {tot.total > 0 && !activeRun && tagging.state !== 'stopping' && (
              confirmRetag === 'all' ? (
                <div className="flex items-center gap-1.5">
                  <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmRetag(null)}>
                    取消
                  </ButtonGlass>
                  <ButtonGlass
                    variant="destructive"
                    size="xs"
                    disabled={busy || !tagging.clReady}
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
                  disabled={busy || !tagging.clReady}
                  onClick={() => setConfirmRetag('all')}
                >
                  全部重标…
                </ButtonGlass>
              )
            )}
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title={`按文件夹管理 (${fmtNum(tagging.sources.length)})`}>
        {tagging.sources.length === 0 ? (
          <SettingsRow label="尚未导入文件夹" />
        ) : (
          tagging.sources.map((s) => {
            const spct = s.total > 0 ? Math.min(100, (s.tagged / s.total) * 100) : 0
            const sfail = s.total > 0 ? Math.min(100 - spct, (s.failed / s.total) * 100) : 0
            return (
              <SettingsRow
                key={s.id}
                label={
                  <span className="inline-flex items-center gap-1.5">
                    <span>{s.label}</span>
                    <BadgeGlass variant="secondary">{s.autoTag ? '自动' : '手动'}</BadgeGlass>
                  </span>
                }
                control={
                  <div className="flex items-center gap-1.5">
                    {s.pending > 0 && (
                      <ButtonGlass
                        variant="secondary"
                        size="xs"
                        disabled={busy || !tagging.clReady}
                        onClick={() =>
                          void onRun(async () => {
                            await adminApi.startTagging({ sourceId: s.id })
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
                          })
                        }
                      >
                        重试
                      </ButtonGlass>
                    )}
                    {s.total > 0 &&
                      (confirmRetag === s.id ? (
                        <>
                          <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmRetag(null)}>
                            取消
                          </ButtonGlass>
                          <ButtonGlass
                            variant="destructive"
                            size="xs"
                            onClick={() =>
                              void onRun(async () => {
                                setConfirmRetag(null)
                                await adminApi.retag({ sourceId: s.id, confirmed: true })
                                onSay(`已开始重标「${s.label}」`)
                              })
                            }
                          >
                            确认重标
                          </ButtonGlass>
                        </>
                      ) : (
                        <ButtonGlass
                          variant="secondary"
                          size="xs"
                          disabled={busy || !tagging.clReady}
                          onClick={() => setConfirmRetag(s.id)}
                        >
                          重标…
                        </ButtonGlass>
                      ))}
                  </div>
                }
              >
                <div className="mt-2 space-y-1">
                  <ProgressGlass value={spct} failValue={sfail} />
                  <div className="text-[11px] tabular-nums text-slate-500">
                    {fmtNum(s.tagged)} / {fmtNum(s.total)}（{spct.toFixed(1)}%）
                    {s.pending ? ` · 待标 ${fmtNum(s.pending)}` : ''}
                    {s.failed ? ` · 失败 ${fmtNum(s.failed)}` : ''}
                  </div>
                </div>
              </SettingsRow>
            )
          })
        )}
      </SettingsGroup>
    </div>
  )
}
