import { useState } from 'react'
import { Copy, ExternalLink } from 'lucide-react'
import { BadgeGlass, ButtonGlass, ProgressGlass, SwitchGlass } from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { AdminStatus } from '@/lib/api/types'
import { fmtBytes, fmtNum, fmtPath } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

export function StorageShareTab({
  status,
  busy,
  onRun,
  onSay,
}: {
  status: AdminStatus | null
  busy: boolean
  onRun: (work: () => Promise<void>, refreshAfter?: boolean) => Promise<void>
  onSay: (msg: string) => void
}) {
  const bumpLocalRefresh = useAppStore((s) => s.bumpLocalRefresh)
  const [confirmMissing, setConfirmMissing] = useState(false)
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  const [pairCode, setPairCode] = useState<{ code: string; url?: string } | null>(null)
  const [revokeId, setRevokeId] = useState<string | null>(null)

  if (!status) {
    return (
      <SettingsGroup title="存储与共享">
        <SettingsRow label="正在读取主机状态…" />
      </SettingsGroup>
    )
  }

  const reclaimable = Number(status.missingReclaimableCount ?? status.missingCount) || 0
  const reclaimBytes = Number(status.missingReclaimableBytes) || 0
  const prog = status.missingCleanup
  const cleaning = Boolean(prog?.running)
  const cacheTotal = (status.thumbBytes || 0) + (status.previewBytes || 0)

  return (
    <div className="space-y-5">
      <SettingsGroup title="本地数据与缩略图缓存">
        <SettingsRow
          label="图库数据目录"
          detail={<span className="font-mono">{fmtPath(status.dataDir) || '默认程序数据目录'}</span>}
          control={
            <ButtonGlass
              variant="secondary"
              size="xs"
              onClick={() =>
                void onRun(async () => {
                  await adminApi.openFolder({ target: 'dataDir' })
                }, false)
              }
            >
              <ExternalLink className="size-3.5" />
              <span>打开目录</span>
            </ButtonGlass>
          }
        />

        <SettingsRow
          label="缩略图与高清预览缓存"
          detail={`当前占用 ${fmtBytes(cacheTotal)}（缩略图 ${fmtBytes(status.thumbBytes)} · 高清预览 ${fmtBytes(status.previewBytes)}）`}
          control={
            confirmClearAll ? (
              <div className="flex items-center gap-1.5">
                <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmClearAll(false)}>
                  取消
                </ButtonGlass>
                <ButtonGlass
                  variant="destructive"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      const res = await adminApi.clearThumbs()
                      setConfirmClearAll(false)
                      onSay(`已清空缓存，释放 ${fmtBytes(res.reclaimedBytes)}`)
                      bumpLocalRefresh()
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
                disabled={busy || Boolean(status.activeScans) || cacheTotal === 0}
                onClick={() => setConfirmClearAll(true)}
              >
                清空缓存…
              </ButtonGlass>
            )
          }
        />

        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              <span>清理缺失原图的缩略图</span>
              {cleaning && <BadgeGlass variant="info">清理中</BadgeGlass>}
            </span>
          }
          detail={
            cleaning
              ? `正在整理缩略图卷 ${fmtNum(prog?.processedPacks)} / ${fmtNum(prog?.totalPacks)} · 已释放 ${fmtBytes(prog?.reclaimedBytes)}`
              : reclaimable > 0
                ? `发现 ${fmtNum(reclaimable)} 张缺失原图的残留缓存（约 ${fmtBytes(reclaimBytes)}），清理会保留收藏与标签`
                : '当前没有缺失原图的残留缓存'
          }
          control={
            cleaning ? (
              <ButtonGlass variant="secondary" size="xs" disabled>
                清理中…
              </ButtonGlass>
            ) : confirmMissing ? (
              <div className="flex items-center gap-1.5">
                <ButtonGlass variant="ghost" size="xs" onClick={() => setConfirmMissing(false)}>
                  取消
                </ButtonGlass>
                <ButtonGlass
                  variant="destructive"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      setConfirmMissing(false)
                      const res = await adminApi.clearMissingThumbs()
                      onSay(
                        `已清理 ${fmtNum(res.clearedThumbs)} 张缩略图与 ${fmtNum(res.clearedPreviews)} 个预览，释放 ${fmtBytes(res.reclaimedBytes)}`
                      )
                      bumpLocalRefresh()
                    })
                  }
                >
                  确认清理
                </ButtonGlass>
              </div>
            ) : (
              <ButtonGlass
                variant="secondary"
                size="xs"
                disabled={busy || !reclaimable || Boolean(status.activeScans)}
                onClick={() => setConfirmMissing(true)}
              >
                清理…
              </ButtonGlass>
            )
          }
        >
          {cleaning && (
            <div className="mt-2">
              <ProgressGlass
                value={
                  prog?.totalPacks
                    ? Math.round(((prog.processedPacks || 0) / prog.totalPacks) * 100)
                    : 0
                }
                indeterminate={!prog?.totalPacks}
              />
            </div>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="后台驻留与局域网共享">
        <SettingsRow
          label="关闭窗口后保持后台运行"
          detail="最小化到系统托盘继续执行扫描、打标与局域网访问"
          control={
            <SwitchGlass
              checked={Boolean(status.keepRunning)}
              onCheckedChange={(v) =>
                void onRun(async () => {
                  await adminApi.updateSettings({ keepRunning: v })
                  onSay(v ? '关闭窗口后将驻留托盘' : '关闭窗口时将直接退出')
                })
              }
            />
          }
        />

        <SettingsRow
          label="局域网共享（供 Android 客户端访问）"
          detail="开启后同一局域网设备可通过配对码安全浏览图库"
          control={
            <SwitchGlass
              checked={Boolean(status.lanEnabled)}
              onCheckedChange={(v) =>
                void onRun(async () => {
                  await adminApi.updateSettings({ lanEnabled: v })
                  onSay(v ? '已开启局域网共享' : '已关闭局域网共享')
                })
              }
            />
          }
        />

        {status.lanEnabled && (
          <>
            {status.lanUrls && status.lanUrls.length > 0 && (
              <SettingsRow
                label="局域网访问地址"
                detail={<span className="font-mono">{status.lanUrls.join('  ·  ')}</span>}
                control={
                  <ButtonGlass
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      navigator.clipboard?.writeText(status.lanUrls![0]).catch(() => {})
                      onSay('已复制局域网地址')
                    }}
                  >
                    <Copy className="size-3.5" />
                    <span>复制</span>
                  </ButtonGlass>
                }
              />
            )}

            <SettingsRow
              label="设备配对码"
              detail={
                pairCode ? (
                  <span className="font-mono text-sm font-semibold tracking-widest text-slate-900">
                    {pairCode.code}
                  </span>
                ) : (
                  '在手机端输入一次性配对码建立受信任连接'
                )
              }
              control={
                <ButtonGlass
                  variant="default"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void onRun(async () => {
                      const res = await adminApi.generatePairCode()
                      setPairCode({ code: res.code, url: res.url })
                      onSay('已生成新配对码')
                    }, false)
                  }
                >
                  生成配对码
                </ButtonGlass>
              }
            />

            {(status.devices || []).map((dev) => (
              <SettingsRow
                key={dev.id}
                label={dev.name || dev.id}
                detail={`设备 ID: ${dev.id}`}
                control={
                  revokeId === dev.id ? (
                    <div className="flex items-center gap-1.5">
                      <ButtonGlass variant="ghost" size="xs" onClick={() => setRevokeId(null)}>
                        取消
                      </ButtonGlass>
                      <ButtonGlass
                        variant="destructive"
                        size="xs"
                        onClick={() =>
                          void onRun(async () => {
                            await adminApi.revokeDevice(dev.id)
                            setRevokeId(null)
                            onSay('已撤销设备访问权限')
                          })
                        }
                      >
                        确认撤销
                      </ButtonGlass>
                    </div>
                  ) : (
                    <ButtonGlass variant="secondary" size="xs" onClick={() => setRevokeId(dev.id)}>
                      撤销
                    </ButtonGlass>
                  )
                }
              />
            ))}
          </>
        )}
      </SettingsGroup>
    </div>
  )
}
