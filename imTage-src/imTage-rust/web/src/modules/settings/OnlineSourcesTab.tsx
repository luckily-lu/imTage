import { useState } from 'react'
import { ChevronDown, Folder, Plus, X } from 'lucide-react'
import {
  ButtonGlass,
  CheckboxGlass,
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
  InputGlass,
  SwitchGlass,
} from '@/components/glass'
import {
  ONLINE_SITES,
  ONLINE_SITE_DESCRIPTIONS,
  RATING_TIERS,
  normRatings,
  onlineApi,
} from '@/lib/api/online'
import type { OnlineConfig, OnlineSite, RatingTier } from '@/lib/api/types'
import { fmtPath } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const AI_CHOICES: Array<['' | 'exclude' | 'only', string]> = [
  ['', '全部显示'],
  ['exclude', '隐藏 AI 作品'],
  ['only', '只看 AI 作品'],
]

export function OnlineSourcesTab({
  cfg,
  onCfgChange,
  onSay,
}: {
  cfg: OnlineConfig
  onCfgChange: (next: OnlineConfig) => void
  onSay: (msg: string) => void
}) {
  const bumpOnlineRefresh = useAppStore((s) => s.bumpOnlineRefresh)
  const [excludeInput, setExcludeInput] = useState('')
  const [busy, setBusy] = useState(false)

  const disabledSet = new Set(cfg.disabled || [])
  const currentRatings = normRatings(cfg)
  const excludedTags = cfg.excludedTags || []

  const patch = async (changes: Record<string, unknown>, msg?: string) => {
    setBusy(true)
    try {
      const next = await onlineApi.saveConfig(changes)
      onCfgChange(next)
      bumpOnlineRefresh()
      if (msg) onSay(msg)
    } catch (err) {
      onSay((err as Error).message || '保存设置失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleSite = (site: OnlineSite, enabled: boolean) => {
    const nextDisabled = enabled
      ? (cfg.disabled || []).filter((s) => s !== site)
      : [...new Set([...(cfg.disabled || []), site])]
    void patch({ disabled: nextDisabled }, enabled ? `已启用 ${ONLINE_SITES[site]}` : `已停用 ${ONLINE_SITES[site]}`)
  }

  const toggleRating = (tier: RatingTier) => {
    const has = currentRatings.includes(tier)
    if (has && currentRatings.length <= 1) {
      onSay('至少保留一个分级选项')
      return
    }
    const next = has ? currentRatings.filter((t) => t !== tier) : [...currentRatings, tier]
    void patch({ ratings: next }, '已更新内容分级')
  }

  const addExcluded = async (e: React.FormEvent) => {
    e.preventDefault()
    const term = excludeInput.trim()
    if (!term) return
    setExcludeInput('')
    await patch({ addExcludedTag: term }, `已添加全局排除「${term}」`)
  }

  return (
    <div className="space-y-5">
      <SettingsGroup title="图源开关">
        {(Object.keys(ONLINE_SITES) as OnlineSite[]).map((site) => {
          const enabled = !disabledSet.has(site)
          return (
            <SettingsRow
              key={site}
              label={ONLINE_SITES[site]}
              detail={ONLINE_SITE_DESCRIPTIONS[site]}
              control={
                <SwitchGlass
                  disabled={busy}
                  checked={enabled}
                  onCheckedChange={(v) => toggleSite(site, v)}
                />
              }
            />
          )
        })}
      </SettingsGroup>

      <SettingsGroup title="内容筛选与清晰度">
        <SettingsRow
          label="显示内容分级"
          detail="自由组合想要浏览的分级；部分站点 R-18 发现需同时登录账号"
        >
          <div className="mt-2.5 flex flex-wrap gap-3">
            {RATING_TIERS.map(([tier, label]) => (
              <label key={tier} className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-800">
                <CheckboxGlass
                  checked={currentRatings.includes(tier)}
                  onCheckedChange={() => toggleRating(tier)}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </SettingsRow>

        <SettingsRow
          label="AI 生成作品过滤"
          detail="根据站点标注的 AI 标识过滤作品"
          control={
            <DropdownMenuGlass>
              <DropdownMenuGlassTrigger asChild>
                <button
                  type="button"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-900/[0.12] bg-white/75 px-3 text-xs text-slate-800 hover:bg-white"
                >
                  <span>{AI_CHOICES.find(([k]) => k === (cfg.ai || ''))?.[1] || '全部显示'}</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                {AI_CHOICES.map(([val, label]) => (
                  <DropdownMenuGlassItem
                    key={val || 'all'}
                    checked={(cfg.ai || '') === val}
                    onSelect={() => void patch({ ai: val }, `AI 过滤：${label}`)}
                  >
                    {label}
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        <SettingsRow
          label="瀑布流缩略图清晰度"
          detail="高清更清晰，标准更省流量和带宽"
          control={
            <DropdownMenuGlass>
              <DropdownMenuGlassTrigger asChild>
                <button
                  type="button"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-900/[0.12] bg-white/75 px-3 text-xs text-slate-800 hover:bg-white"
                >
                  <span>{cfg.thumbQuality === 'standard' ? '标准' : '高清'}</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                <DropdownMenuGlassItem
                  checked={cfg.thumbQuality !== 'standard'}
                  onSelect={() => void patch({ thumbQuality: 'hd' }, '已切换为高清缩略图')}
                >
                  高清
                </DropdownMenuGlassItem>
                <DropdownMenuGlassItem
                  checked={cfg.thumbQuality === 'standard'}
                  onSelect={() => void patch({ thumbQuality: 'standard' }, '已切换为标准缩略图')}
                >
                  标准
                </DropdownMenuGlassItem>
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        <SettingsRow
          label="在线保存目录（imTageOL）"
          detail={<span className="font-mono">{fmtPath(cfg.root || cfg.defaultRoot) || '尚未设置'}</span>}
          control={
            <ButtonGlass
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={async () => {
                try {
                  const res = await onlineApi.pickRoot()
                  if (!res.cancelled) {
                    onCfgChange(res)
                    onSay('已更新在线保存目录')
                  }
                } catch (err) {
                  onSay((err as Error).message || '选择目录失败')
                }
              }}
            >
              <Folder className="size-3.5" />
              <span>更改目录…</span>
            </ButtonGlass>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={`全局排除标签 (${excludedTags.length})`}>
        <div className="space-y-3 p-4">
          <form onSubmit={addExcluded} className="flex gap-2">
            <InputGlass
              value={excludeInput}
              onChange={(e) => setExcludeInput(e.target.value)}
              placeholder="输入要全局隐藏的标签名，回车添加"
              containerClassName="flex-1"
              className="py-1.5 text-xs"
            />
            <ButtonGlass type="submit" variant="secondary" size="sm" disabled={!excludeInput.trim() || busy}>
              <Plus className="size-3.5" />
              <span>添加</span>
            </ButtonGlass>
          </form>

          {excludedTags.length === 0 ? (
            <div className="text-xs text-slate-500">暂无全局排除标签</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {excludedTags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-700"
                >
                  <span>{tag}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${tag}`}
                    onClick={() => void patch({ removeExcludedTag: tag }, `已移除排除「${tag}」`)}
                    className="text-rose-500 hover:text-rose-800"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </SettingsGroup>
    </div>
  )
}
