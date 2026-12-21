import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import {
  BadgeGlass,
  ButtonGlass,
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
  InputGlass,
} from '@/components/glass'
import { onlineApi } from '@/lib/api/online'
import type { OnlineConfig } from '@/lib/api/types'
import { desktopWindow } from '@/lib/ipc'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const ROUTES: Array<['' | 'direct' | 'custom' | 'nosni', string]> = [
  ['', '跟随系统'],
  ['direct', '直连'],
  ['custom', '自定义代理'],
  ['nosni', '无代理直连（HTTP/3 + 免 SNI）'],
]

export function AccountNetworkTab({
  cfg,
  onCfgChange,
  onSay,
}: {
  cfg: OnlineConfig
  onCfgChange: (next: OnlineConfig) => void
  onSay: (msg: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [danUser, setDanUser] = useState(cfg.danbooruUser || '')
  const [danKey, setDanKey] = useState('')
  const [proxyInput, setProxyInput] = useState(cfg.proxy || '')
  const [mirrorInput, setMirrorInput] = useState(cfg.mirror || '')

  useEffect(() => {
    const onAuth = (e: Event) => {
      const detail = (e as CustomEvent).detail || {}
      if (detail.ok) {
        onlineApi.getConfig().then(onCfgChange).catch(() => {})
        onSay(detail.webSession ? 'Pixiv 登录及网页会话已保存' : 'Pixiv 登录成功')
      } else if (detail.error) {
        onSay(String(detail.error))
      }
    }
    window.addEventListener('imtage-online-auth', onAuth)
    return () => window.removeEventListener('imtage-online-auth', onAuth)
  }, [onCfgChange, onSay])

  const save = async (patch: Record<string, unknown>, msg: string) => {
    setBusy(true)
    try {
      const next = await onlineApi.saveConfig(patch)
      onCfgChange(next)
      onSay(msg)
    } catch (err) {
      onSay((err as Error).message || '保存失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-5">
      <SettingsGroup title="Pixiv 账号">
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              <span>Pixiv 登录状态</span>
              {cfg.pixiv ? (
                <BadgeGlass variant="success">{cfg.pixivUser || '已登录'}</BadgeGlass>
              ) : (
                <BadgeGlass variant="secondary">未登录</BadgeGlass>
              )}
              {cfg.pixivWeb && <BadgeGlass variant="info">网页会话有效</BadgeGlass>}
            </span>
          }
          detail="登录后可使用推荐、最新、搜索、画师作品及收藏双向同步"
          control={
            <div className="flex items-center gap-1.5">
              {cfg.pixiv && (
                <ButtonGlass
                  variant="destructive"
                  size="xs"
                  disabled={busy}
                  onClick={() => void save({ clearPixiv: true }, '已退出 Pixiv 登录')}
                >
                  退出登录
                </ButtonGlass>
              )}
              <ButtonGlass
                variant="default"
                size="xs"
                disabled={busy}
                onClick={async () => {
                  try {
                    await onlineApi.startSession(true)
                  } catch {
                    // continue
                  }
                  desktopWindow.onlineLogin()
                  onSay('正在打开 Pixiv 登录窗口…')
                }}
              >
                {cfg.pixiv ? '重新登录' : '登录 Pixiv'}
              </ButtonGlass>
            </div>
          }
        />
      </SettingsGroup>

      <SettingsGroup title="Danbooru 凭据（可选）">
        <div className="space-y-2.5 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-800">用户名与 API Key</span>
            <BadgeGlass variant={cfg.danbooru ? 'success' : 'secondary'}>
              {cfg.danbooru ? '已配置' : '未配置'}
            </BadgeGlass>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <InputGlass
              value={danUser}
              onChange={(e) => setDanUser(e.target.value)}
              placeholder="Danbooru 用户名"
              className="py-1.5 text-xs"
            />
            <InputGlass
              type="password"
              value={danKey}
              onChange={(e) => setDanKey(e.target.value)}
              placeholder="API Key（留空不改）"
              className="py-1.5 text-xs"
            />
          </div>
          <div className="flex justify-end gap-1.5">
            {cfg.danbooru && (
              <ButtonGlass
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void save({ clearDanbooru: true }, '已清除 Danbooru 凭据')}
              >
                清除
              </ButtonGlass>
            )}
            <ButtonGlass
              variant="secondary"
              size="xs"
              disabled={busy || (!danUser.trim() && !danKey.trim())}
              onClick={() =>
                void save(
                  { danbooruUser: danUser.trim(), ...(danKey.trim() ? { danbooruKey: danKey.trim() } : {}) },
                  '已保存 Danbooru 凭据'
                ).then(() => setDanKey(''))
              }
            >
              保存凭据
            </ButtonGlass>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title="网络路由与代理">
        <SettingsRow
          label="访问路由方式"
          detail="遇到连接受限时可尝试切换「无代理直连（HTTP/3 + 免 SNI）」或配置自定义代理"
          control={
            <DropdownMenuGlass>
              <DropdownMenuGlassTrigger asChild>
                <button
                  type="button"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-900/[0.12] bg-white/75 px-3 text-xs text-slate-800 hover:bg-white"
                >
                  <span>{ROUTES.find(([k]) => k === (cfg.route || ''))?.[1] || '跟随系统'}</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                {ROUTES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={val || 'sys'}
                    checked={(cfg.route || '') === val}
                    onSelect={() => void save({ route: val }, `路由已切换：${label}`)}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        {cfg.route === 'custom' && (
          <SettingsRow
            label="自定义代理地址"
            detail="支持 http:// 或 socks5:// 代理地址"
          >
            <div className="mt-2 flex gap-2">
              <InputGlass
                value={proxyInput}
                onChange={(e) => setProxyInput(e.target.value)}
                placeholder="http://127.0.0.1:7890"
                containerClassName="flex-1"
                className="py-1.5 font-mono text-xs"
              />
              <ButtonGlass
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void save({ proxy: proxyInput.trim() }, '已保存代理地址')}
              >
                保存
              </ButtonGlass>
            </div>
          </SettingsRow>
        )}

        <SettingsRow
          label="Pixiv 图片镜像域名（可选）"
          detail="仅替换 pximg.net 图片拉取域名，留空使用默认"
        >
          <div className="mt-2 flex gap-2">
            <InputGlass
              value={mirrorInput}
              onChange={(e) => setMirrorInput(e.target.value)}
              placeholder="例如 i.pixiv.re"
              containerClassName="flex-1"
              className="py-1.5 font-mono text-xs"
            />
            <ButtonGlass
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void save({ mirror: mirrorInput.trim() }, '已保存图片镜像设置')}
            >
              保存
            </ButtonGlass>
          </div>
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
