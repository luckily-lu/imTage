import { useEffect, useRef, useState } from 'react'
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

type RouteValue = '' | 'direct' | 'custom' | 'nosni'

const ROUTES: Array<[RouteValue, string]> = [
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
  const [draftRoute, setDraftRoute] = useState<RouteValue>(cfg.route || '')
  const [proxyInput, setProxyInput] = useState(cfg.proxy || '')
  const [mirrorInput, setMirrorInput] = useState(cfg.mirror || '')
  const prevCfgRouteRef = useRef<RouteValue>(cfg.route || '')
  const prevCfgMirrorRef = useRef<string>(cfg.mirror || '')
  const prevCfgDanUserRef = useRef<string>(cfg.danbooruUser || '')

  // Sync draft route only when backend route genuinely changes (so 1.8s polling never clears an unsaved 'custom' draft)
  useEffect(() => {
    const serverRoute: RouteValue = cfg.route || ''
    if (serverRoute !== prevCfgRouteRef.current) {
      prevCfgRouteRef.current = serverRoute
      setDraftRoute(serverRoute)
    }
  }, [cfg.route])

  useEffect(() => {
    const serverMirror = cfg.mirror || ''
    if (serverMirror !== prevCfgMirrorRef.current) {
      prevCfgMirrorRef.current = serverMirror
      setMirrorInput(serverMirror)
    }
  }, [cfg.mirror])

  useEffect(() => {
    const serverDanUser = cfg.danbooruUser || ''
    if (serverDanUser !== prevCfgDanUserRef.current) {
      prevCfgDanUserRef.current = serverDanUser
      setDanUser(serverDanUser)
    }
  }, [cfg.danbooruUser])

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

  const save = async (patch: Record<string, unknown>, msg: string): Promise<boolean> => {
    setBusy(true)
    try {
      const next = await onlineApi.saveConfig(patch)
      onCfgChange(next)
      onSay(msg)
      return true
    } catch (err) {
      onSay((err as Error).message || '保存失败')
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleSelectRoute = (val: RouteValue, label: string) => {
    if (val === 'custom') {
      setDraftRoute('custom')
      if (cfg.proxySet) {
        void save({ route: 'custom' }, `路由已切换：${label}`)
      }
      return
    }
    setDraftRoute(val)
    void save({ route: val }, `路由已切换：${label}`).then((ok) => {
      if (!ok) setDraftRoute(cfg.route || '')
    })
  }

  const handleSaveProxy = async () => {
    const trimmed = proxyInput.trim()
    const url = URL.parse(trimmed)
    if (!url?.hostname || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
      onSay('请输入有效的代理地址，例如 http://127.0.0.1:7890')
      return
    }
    const ok = await save({ route: 'custom', proxy: trimmed }, '已保存并启用自定义代理')
    if (ok) {
      prevCfgRouteRef.current = 'custom'
      setDraftRoute('custom')
    }
  }

  const handleSaveDanbooru = async () => {
    const login = danUser.trim()
    const key = danKey.trim()
    if (!cfg.danbooru && !key) {
      onSay('请填写 Danbooru API Key')
      return
    }
    const patch: Record<string, unknown> = {}
    if (login) patch.login = login
    if (key) patch.key = key
    const ok = await save(patch, '已保存 Danbooru 凭据')
    if (ok) setDanKey('')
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
                onClick={() =>
                  void save({ clearDan: true }, '已清除 Danbooru 凭据').then((ok) => {
                    if (ok) {
                      setDanUser('')
                      setDanKey('')
                    }
                  })
                }
              >
                清除
              </ButtonGlass>
            )}
            <ButtonGlass
              variant="secondary"
              size="xs"
              disabled={busy || (!danUser.trim() && !danKey.trim())}
              onClick={() => void handleSaveDanbooru()}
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
                  <span>{ROUTES.find(([k]) => k === draftRoute)?.[1] || '跟随系统'}</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                {ROUTES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={val || 'sys'}
                    checked={draftRoute === val}
                    onSelect={() => handleSelectRoute(val, label)}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        {draftRoute === 'custom' && (
          <SettingsRow
            label={
              <span className="inline-flex items-center gap-2">
                <span>自定义代理地址</span>
                {cfg.proxySet ? (
                  <BadgeGlass variant="success">已配置</BadgeGlass>
                ) : (
                  <BadgeGlass variant="warning">待保存</BadgeGlass>
                )}
              </span>
            }
            detail="支持 http:// 或 socks5:// 代理地址；填写并点击保存后立即启用"
          >
            <div className="mt-2 flex gap-2">
              <InputGlass
                value={proxyInput}
                onChange={(e) => setProxyInput(e.target.value)}
                placeholder="http://127.0.0.1:7890"
                containerClassName="flex-1"
                className="py-1.5 font-mono text-xs"
              />
              {cfg.proxySet && (
                <ButtonGlass
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void save({ clearProxy: true }, '已清除自定义代理').then((ok) => {
                      if (ok) {
                        prevCfgRouteRef.current = ''
                        setDraftRoute('')
                        setProxyInput('')
                      }
                    })
                  }
                >
                  清除
                </ButtonGlass>
              )}
              <ButtonGlass
                variant="secondary"
                size="sm"
                disabled={busy || !proxyInput.trim()}
                onClick={() => void handleSaveProxy()}
              >
                保存
              </ButtonGlass>
            </div>
          </SettingsRow>
        )}

        <SettingsRow
          label="Pixiv 图片镜像域名（可选）"
          detail="仅替换 pximg.net 图片拉取域名，需填写完整 https:// 地址，留空使用默认"
        >
          <div className="mt-2 flex gap-2">
            <InputGlass
              value={mirrorInput}
              onChange={(e) => setMirrorInput(e.target.value)}
              placeholder="例如 https://i.pixiv.re"
              containerClassName="flex-1"
              className="py-1.5 font-mono text-xs"
            />
            <ButtonGlass
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                const mirror = mirrorInput.trim()
                if (mirror && URL.parse(mirror)?.protocol !== 'https:') {
                  onSay('请输入完整的 HTTPS 镜像地址，或留空恢复默认')
                  return
                }
                void save({ mirror }, '已保存图片镜像设置')
              }}
            >
              保存
            </ButtonGlass>
          </div>
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
