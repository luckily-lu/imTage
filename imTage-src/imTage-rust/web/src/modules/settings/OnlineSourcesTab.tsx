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
  TooltipGlass,
} from '@/components/glass'
import {
  ONLINE_SITES,
  ONLINE_SITE_DESCRIPTIONS,
  RATING_TIERS,
  onlineApi,
} from '@/lib/api/online'
import type { OnlineConfig, OnlineSite } from '@/lib/api/types'
import { fmtPath } from '@/lib/utils'
import { AI_CHOICES, useOnlineSettings } from './useOnlineSettings'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

export function OnlineSourcesTab({
  cfg,
  onCfgChange,
  onSay,
}: {
  cfg: OnlineConfig
  onCfgChange: (next: OnlineConfig) => void
  onSay: (msg: string) => void
}) {
  const { busy, patch, currentRatings, toggleRating } = useOnlineSettings(cfg, onCfgChange, onSay)
  const [excludeInput, setExcludeInput] = useState('')

  const disabledSet = new Set(cfg.disabled || [])
  const excludedTags = cfg.excludedTags || []
  const excludedRules = cfg.excludedTagRules || []
  const totalExcludedCount = excludedTags.length + excludedRules.length

  const toggleSite = (site: OnlineSite, enabled: boolean) => {
    const nextDisabled = enabled
      ? (cfg.disabled || []).filter((s) => s !== site)
      : [...new Set([...(cfg.disabled || []), site])]
    void patch({ disabled: nextDisabled }, enabled ? `已启用 ${ONLINE_SITES[site]}` : `已停用 ${ONLINE_SITES[site]}`)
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
                  disabled={busy}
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
                    disabled={busy}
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

      <SettingsGroup title={`全局排除标签 (${totalExcludedCount})`}>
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

          {totalExcludedCount === 0 ? (
            <div className="text-xs text-slate-500">暂无全局排除标签</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {excludedRules.map((rule) => {
                const ruleKey = `${rule.cid || rule.raw}|${rule.siteScope || 'all'}`
                const scopeLabel = rule.siteScope
                  ? `仅 ${ONLINE_SITES[rule.siteScope as OnlineSite] || rule.siteScope}`
                  : '全站'
                return (
                  <span
                    key={ruleKey}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-700"
                  >
                    <span>{rule.name || rule.raw}</span>
                    <span className="rounded bg-rose-500/15 px-1 text-[10px] text-rose-800/80">
                      {scopeLabel}
                    </span>
                    {rule.includeHyponyms && (
                      <span className="rounded bg-amber-500/15 px-1 text-[10px] text-amber-800">
                        含下位
                      </span>
                    )}
                    {rule.siteScope && (
                      <TooltipGlass side="top" content="扩展到全部已选图源">
                        <button
                          type="button"
                          onClick={() => {
                            const nextRules = excludedRules.map((r) =>
                              r === rule ? { ...r, siteScope: null } : r
                            )
                            void patch(
                              { excludedTagRules: nextRules },
                              `已将「${rule.name || rule.raw}」扩展到全部图源`
                            )
                          }}
                          className="rounded px-1 text-[10px] text-slate-600 underline hover:text-slate-900"
                        >
                          扩全站
                        </button>
                      </TooltipGlass>
                    )}
                    <TooltipGlass
                      side="top"
                      content={rule.includeHyponyms ? '关闭下位标签屏蔽' : '同时屏蔽下位标签'}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const nextRules = excludedRules.map((r) =>
                            r === rule ? { ...r, includeHyponyms: !r.includeHyponyms } : r
                          )
                          void patch(
                            { excludedTagRules: nextRules },
                            `已${rule.includeHyponyms ? '关闭' : '开启'}「${rule.name || rule.raw}」下位屏蔽`
                          )
                        }}
                        className="rounded px-1 text-[10px] text-slate-600 hover:bg-rose-500/15 hover:text-slate-900"
                      >
                        {rule.includeHyponyms ? '仅同义' : '+下位'}
                      </button>
                    </TooltipGlass>
                    <TooltipGlass side="top" content={`移除全局排除「${rule.name || rule.raw}」`}>
                      <button
                        type="button"
                        aria-label={`移除 ${rule.name || rule.raw}`}
                        onClick={() =>
                          void patch(
                            { removeExcludedRule: rule },
                            `已移除排除「${rule.name || rule.raw}」`
                          )
                        }
                        className="text-rose-500 hover:text-rose-800"
                      >
                        <X className="size-3" />
                      </button>
                    </TooltipGlass>
                  </span>
                )
              })}
              {excludedTags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-700"
                >
                  <span>{tag}</span>
                  <TooltipGlass side="top" content={`移除全局排除「${tag}」`}>
                    <button
                      type="button"
                      aria-label={`移除 ${tag}`}
                      onClick={() => void patch({ removeExcludedTag: tag }, `已移除排除「${tag}」`)}
                      className="text-rose-500 hover:text-rose-800"
                    >
                      <X className="size-3" />
                    </button>
                  </TooltipGlass>
                </span>
              ))}
            </div>
          )}
        </div>
      </SettingsGroup>
    </div>
  )
}
