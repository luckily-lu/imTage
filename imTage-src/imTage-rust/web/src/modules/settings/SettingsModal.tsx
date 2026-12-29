import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, LayoutGroup, m } from 'motion/react'
import {
  Download,
  Folder,
  Globe,
  HardDrive,
  Info,
  KeyRound,
  SlidersHorizontal,
  Tags,
} from 'lucide-react'
import { ModalGlassContent, ModalGlassRoot, ModalGlassTitle } from '@/components/glass'
import { adminApi } from '@/lib/api/admin'
import { isBusyDownloadState, onlineApi, type OnlineDownloadTask } from '@/lib/api/online'
import type {
  AdminStatus,
  AdminTasksResponse,
  OnlineConfig,
  TaggingStatus,
} from '@/lib/api/types'
import { useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { AboutTab } from './AboutTab'
import { AccountNetworkTab } from './AccountNetworkTab'
import { BrowsingTab } from './BrowsingTab'
import { DownloadsTab } from './DownloadsTab'
import { LibraryTab } from './LibraryTab'
import { OnlineSourcesTab } from './OnlineSourcesTab'
import { StorageShareTab } from './StorageShareTab'
import { TaggingTab } from './TaggingTab'

type TabId =
  | 'browsing'
  | 'library'
  | 'tagging'
  | 'storage'
  | 'online'
  | 'network'
  | 'downloads'
  | 'about'

const NAV_GROUPS: Array<{
  section: string
  items: Array<{ id: TabId; title: string; sub: string; icon: React.ComponentType<{ className?: string }> }>
}> = [
  {
    section: '通用',
    items: [
      { id: 'browsing', title: '通用与浏览', sub: '幻灯片、默认密度与动效设置', icon: SlidersHorizontal },
    ],
  },
  {
    section: '本地图库',
    items: [
      { id: 'library', title: '文件夹与导入', sub: '管理本地图库文件夹与扫描任务', icon: Folder },
      { id: 'tagging', title: 'AI 标签标注', sub: '管理 CL Tagger v2 后台推理与进度', icon: Tags },
      { id: 'storage', title: '存储与共享', sub: '缓存清理、托盘驻留与局域网配对', icon: HardDrive },
    ],
  },
  {
    section: '在线图库',
    items: [
      { id: 'online', title: '图源与筛选', sub: '选择图源站点、分级与全局排除标签', icon: Globe },
      { id: 'network', title: '账号与网络', sub: 'Pixiv 登录、代理与免 SNI 路由', icon: KeyRound },
      { id: 'downloads', title: '下载管理', sub: '查看进度，处理暂停或失败的下载', icon: Download },
    ],
  },
  {
    section: '系统',
    items: [{ id: 'about', title: '关于与更新', sub: '版本信息、开源源站与模型许可', icon: Info }],
  },
]

const ALL_TABS = NAV_GROUPS.flatMap((g) => g.items)

export function SettingsModal({
  onlineCfg,
  onlineStarted = false,
  onOnlineCfgChange,
}: {
  onlineCfg: OnlineConfig
  onlineStarted?: boolean
  onOnlineCfgChange: (cfg: OnlineConfig) => void
}) {
  const settings = useAppStore((s) => s.settings)
  const closeSettings = useAppStore((s) => s.closeSettings)
  const pendingDrop = useAppStore((s) => s.pendingDrop)
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)
  const dragHandlers = useWindowDragHandlers()

  const [activeTab, setActiveTab] = useState<TabId>('browsing')
  const [status, setStatus] = useState<AdminStatus | null>(null)
  const [tasks, setTasks] = useState<AdminTasksResponse | null>(null)
  const [tagging, setTagging] = useState<TaggingStatus | null>(null)
  const [downloads, setDownloads] = useState<OnlineDownloadTask[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const lastOnlineCfgJsonRef = useRef('')

  useEffect(() => {
    lastOnlineCfgJsonRef.current = JSON.stringify(onlineCfg)
  }, [onlineCfg])

  useEffect(() => {
    if (!settings.open) return
    if (pendingDrop) {
      setActiveTab('library')
    } else if (settings.initialTab && ALL_TABS.some((t) => t.id === settings.initialTab)) {
      setActiveTab(settings.initialTab as TabId)
    }
  }, [settings.open, settings.initialTab, pendingDrop])

  const say = useCallback((msg: string) => {
    setNotice(msg)
  }, [])

  useEffect(() => {
    if (!notice) return
    const t = window.setTimeout(() => setNotice(''), 3200)
    return () => window.clearTimeout(t)
  }, [notice])

  const reloadAll = useCallback(async () => {
    const [st, tk, tg, cfg, dl] = await Promise.all([
      adminApi.getStatus().catch(() => null),
      adminApi.getTasks().catch(() => null),
      adminApi.getTagging().catch(() => null),
      onlineApi.getConfig().catch(() => null),
      onlineStarted
        ? onlineApi.listDownloads().catch(() => ({ tasks: [] as OnlineDownloadTask[] }))
        : Promise.resolve({ tasks: [] as OnlineDownloadTask[] }),
    ])
    if (st) setStatus(st)
    if (tk) setTasks(tk)
    if (tg) setTagging(tg)
    if (cfg) {
      const nextJson = JSON.stringify(cfg)
      if (nextJson !== lastOnlineCfgJsonRef.current) {
        lastOnlineCfgJsonRef.current = nextJson
        onOnlineCfgChange(cfg)
      }
    }
    if (dl?.tasks) setDownloads(dl.tasks)
  }, [onlineStarted, onOnlineCfgChange])

  // Initial load + adaptive polling while modal is open
  useEffect(() => {
    if (!settings.open) return
    void reloadAll()
    const timer = window.setInterval(() => {
      void reloadAll()
    }, 1800)
    return () => window.clearInterval(timer)
  }, [settings.open, reloadAll])

  const runAction = useCallback(
    async (work: () => Promise<void>, refreshAfter = true) => {
      if (busy) return
      setBusy(true)
      try {
        await work()
      } catch (err) {
        say((err as Error).message || '操作失败')
      } finally {
        setBusy(false)
        if (refreshAfter) await reloadAll()
      }
    },
    [busy, reloadAll, say]
  )

  const currentMeta = ALL_TABS.find((t) => t.id === activeTab) || ALL_TABS[0]
  const libActive = Boolean(status?.activeScans)
  const tagActive = ['loading_model', 'running', 'stopping'].includes(tagging?.state || '')
  const dlActive = downloads.some((d) => isBusyDownloadState(d.state))

  return (
    <ModalGlassRoot open={settings.open} onOpenChange={(open) => !open && closeSettings()}>
      <ModalGlassContent className="flex h-[min(680px,calc(100vh-48px))] w-[min(920px,calc(100vw-40px))] overflow-hidden p-0">
        {/* Left Sidebar Navigation */}
        <aside className="im-scroll flex w-[212px] shrink-0 flex-col border-r border-slate-900/[0.08] bg-white/26 p-3.5 overflow-y-auto">
          <ModalGlassTitle className="px-2 pb-3 text-base font-semibold tracking-tight text-slate-900">
            设置
          </ModalGlassTitle>

          <LayoutGroup id="im-settings-nav">
            <div className="space-y-4">
              {NAV_GROUPS.map((group) => (
                <div key={group.section} className="space-y-0.5">
                  <div className="px-2.5 pb-1 text-[10px] font-semibold tracking-wider text-slate-700/80 uppercase [text-shadow:0_1px_4px_rgba(255,255,255,0.5)]">
                    {group.section}
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const active = activeTab === item.id
                    const hasDot =
                      (item.id === 'library' && libActive) ||
                      (item.id === 'tagging' && tagActive) ||
                      (item.id === 'downloads' && dlActive)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setActiveTab(item.id)}
                        className={cn(
                          'relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors duration-150 active:scale-[0.985]',
                          active
                            ? 'text-slate-950'
                            : 'text-slate-700 hover:bg-white/44 hover:text-slate-950'
                        )}
                      >
                        {active && (
                          <m.span
                            layoutId="im-settings-active-pill"
                            transition={
                              reduceMotion
                                ? { duration: 0 }
                                : { type: 'spring', stiffness: 460, damping: 34, mass: 0.82 }
                            }
                            className="absolute inset-0 rounded-lg bg-white/84 shadow-[0_2px_8px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.9)] ring-1 ring-slate-900/[0.08]"
                          />
                        )}
                        <Icon className="relative z-10 size-4 shrink-0 opacity-80" />
                        <span className="relative z-10 truncate">{item.title}</span>
                        {hasDot && (
                          <span className="relative z-10 ml-auto size-1.5 shrink-0 rounded-full bg-[var(--status-info)] animate-pulse" />
                        )}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
          </LayoutGroup>
        </aside>

        {/* Right Pane: Header + Scrollable Content */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          <header
            className="shrink-0 border-b border-slate-900/[0.08] px-6 py-4 pr-14"
            {...dragHandlers}
          >
            <m.div
              key={activeTab}
              initial={reduceMotion ? false : { opacity: 0.45, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }
              }
            >
              <h3 className="text-base font-semibold text-slate-950 [text-shadow:0_1px_6px_rgba(255,255,255,0.55)]">
                {currentMeta.title}
              </h3>
              <p className="mt-0.5 text-xs text-slate-700/90 [text-shadow:0_1px_4px_rgba(255,255,255,0.45)]">
                {currentMeta.sub}
              </p>
            </m.div>
          </header>

          <div className="im-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <m.div
              key={activeTab}
              initial={reduceMotion ? false : { opacity: 0.48, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { duration: 0.17, ease: [0.22, 1, 0.36, 1] }
              }
            >
              {activeTab === 'browsing' && (
                <BrowsingTab
                  onlineCfg={onlineCfg}
                  onOnlineCfgChange={onOnlineCfgChange}
                  onSay={say}
                />
              )}
              {activeTab === 'library' && (
                <LibraryTab tasks={tasks} busy={busy} onRun={runAction} onSay={say} />
              )}
              {activeTab === 'tagging' && (
                <TaggingTab tagging={tagging} busy={busy} onRun={runAction} onSay={say} />
              )}
              {activeTab === 'storage' && (
                <StorageShareTab status={status} busy={busy} onRun={runAction} onSay={say} />
              )}
              {activeTab === 'online' && (
                <OnlineSourcesTab
                  cfg={onlineCfg}
                  onCfgChange={onOnlineCfgChange}
                  onSay={say}
                />
              )}
              {activeTab === 'network' && (
                <AccountNetworkTab
                  cfg={onlineCfg}
                  onCfgChange={onOnlineCfgChange}
                  onSay={say}
                />
              )}
              {activeTab === 'downloads' && (
                <DownloadsTab tasks={downloads} onReload={reloadAll} onSay={say} />
              )}
              {activeTab === 'about' && <AboutTab onSay={say} />}
            </m.div>
          </div>

          {/* Inline Settings Feedback Toast */}
          <AnimatePresence>
            {notice && (
              <m.div
                key={notice}
                role="status"
                initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.97 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="glass-panel pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-xl px-3.5 py-2 text-xs font-medium text-slate-900"
              >
                {notice}
              </m.div>
            )}
          </AnimatePresence>
        </div>
      </ModalGlassContent>
    </ModalGlassRoot>
  )
}
