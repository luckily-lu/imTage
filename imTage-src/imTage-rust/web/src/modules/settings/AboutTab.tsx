import { useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { AlertGlass, BadgeGlass, ButtonGlass } from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import type { UpdateCheckResult } from '@/lib/api/types'
import { getAppVersion } from '@/lib/ipc'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const REPO_URL = 'https://github.com/luckily-lu/imTage'
const MODEL_URL = 'https://huggingface.co/cella110n/cl_tagger_v2'
const MODEL_LICENSE_URL = 'https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md'

export function AboutTab({ onSay }: { onSay: (msg: string) => void }) {
  const version = getAppVersion()
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<UpdateCheckResult | null>(null)
  const [error, setError] = useState('')

  const openExternal = async (url: string) => {
    try {
      await adminApi.openUrl(url)
    } catch (err) {
      onSay((err as Error).message || '无法打开浏览器链接')
    }
  }

  const checkUpdate = async () => {
    setChecking(true)
    setError('')
    setResult(null)
    try {
      const res = await adminApi.checkUpdate()
      setResult(res)
    } catch (err) {
      setError((err as Error).message || '检查更新失败')
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="space-y-5">
      <SettingsGroup title="应用版本">
        <SettingsRow
          label={
            <div className="flex items-center gap-3">
              <img
                src="/assets/app-icon.png"
                alt="imTage"
                className="size-10 rounded-xl shadow-sm ring-1 ring-slate-900/[0.08]"
              />
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">imTage</span>
                  <BadgeGlass>v{version}</BadgeGlass>
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  Windows 本地 AI 标签相册与在线画廊
                </div>
              </div>
            </div>
          }
          control={
            <ButtonGlass variant="secondary" size="xs" loading={checking} disabled={checking} onClick={() => void checkUpdate()}>
              {!checking && <RefreshCw className="size-3.5" />}
              <span>{checking ? '正在检查…' : '检查更新'}</span>
            </ButtonGlass>
          }
        >
          {error && (
            <div className="mt-3">
              <AlertGlass variant="destructive">
                {error}
                <button type="button" className="ml-2 underline" onClick={() => void openExternal(`${REPO_URL}/releases`)}>
                  手动查看发行页
                </button>
              </AlertGlass>
            </div>
          )}
          {result && (
            <div className="mt-3">
              <AlertGlass variant={result.hasUpdate || result.noRelease || result.ahead ? 'info' : 'success'}>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">
                      {result.hasUpdate
                        ? `发现新版本 v${result.latestVersion}`
                        : result.noRelease
                          ? result.message || '暂未获取到远程发行版'
                          : result.ahead
                            ? `当前版本 v${result.currentVersion} 高于已发布版本 v${result.latestVersion}`
                            : `已是最新版本（v${result.currentVersion}）`}
                    </div>
                    {result.hasUpdate && result.notes && (
                      <p className="mt-1 whitespace-pre-line text-[11px] opacity-80">{result.notes}</p>
                    )}
                  </div>
                  {result.releaseUrl && (
                    <ButtonGlass
                      variant="default"
                      size="xs"
                      onClick={() => void openExternal(result.releaseUrl)}
                    >
                      {result.hasUpdate ? '前往下载' : '查看发行页'}
                    </ButtonGlass>
                  )}
                </div>
              </AlertGlass>
            </div>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="开源项目与模型许可">
        <SettingsRow
          label="imTage GitHub 源站"
          detail={REPO_URL}
          control={
            <ButtonGlass variant="secondary" size="xs" onClick={() => void openExternal(REPO_URL)}>
              <ExternalLink className="size-3.5" />
              <span>打开</span>
            </ButtonGlass>
          }
        />
        <SettingsRow
          label="CL Tagger v2 本地打标模型"
          detail="cella110n/cl_tagger_v2 · 完全在本地离线推理"
          control={
            <div className="flex items-center gap-1.5">
              <ButtonGlass variant="ghost" size="xs" onClick={() => void openExternal(MODEL_LICENSE_URL)}>
                许可说明
              </ButtonGlass>
              <ButtonGlass variant="secondary" size="xs" onClick={() => void openExternal(MODEL_URL)}>
                <ExternalLink className="size-3.5" />
                <span>模型页</span>
              </ButtonGlass>
            </div>
          }
        />
      </SettingsGroup>
    </div>
  )
}
