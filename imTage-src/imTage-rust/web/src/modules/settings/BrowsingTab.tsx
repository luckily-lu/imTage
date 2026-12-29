import {
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
  SwitchGlass,
  TooltipGlass,
} from '@/components/glass'
import { ChevronDown, X } from 'lucide-react'
import { onlineApi } from '@/lib/api/online'
import type { DensityPreset, OnlineConfig } from '@/lib/api/types'
import { useAppStore } from '@/store/appStore'
import { SettingsGroup, SettingsRow } from './SettingsPrimitives'

const DENSITY_LABELS: Record<DensityPreset, string> = {
  large: '大',
  standard: '标准',
  small: '小',
}

export function BrowsingTab({
  onlineCfg,
  onOnlineCfgChange,
  onSay,
}: {
  onlineCfg: OnlineConfig
  onOnlineCfgChange: (cfg: OnlineConfig) => void
  onSay: (msg: string) => void
}) {
  const prefs = useAppStore((s) => s.prefs)
  const updatePref = useAppStore((s) => s.updatePref)
  const localGlobalExclude = useAppStore((s) => s.localGlobalExclude)
  const removeLocalGlobalExclude = useAppStore((s) => s.removeLocalGlobalExclude)

  return (
    <div className="space-y-5">
      <SettingsGroup title="外观与浏览">
        <SettingsRow
          label="幻灯片播放间隔"
          detail="大图看图器进入幻灯片模式后自动切换下一张的时间"
          control={
            <DropdownMenuGlass>
              <DropdownMenuGlassTrigger asChild>
                <button
                  type="button"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-900/[0.12] bg-white/75 px-3 text-xs text-slate-800 hover:bg-white"
                >
                  <span>{prefs.seconds} 秒</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                {([3, 5, 10] as const).map((sec) => (
                  <DropdownMenuGlassItem
                    key={sec}
                    checked={prefs.seconds === sec}
                    onSelect={() => updatePref('seconds', sec)}
                  >
                    {sec} 秒
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        <SettingsRow
          label="默认缩略图大小"
          detail="未通过 Ctrl+滚轮 固定列数时，瀑布流采用的默认卡片密度"
          control={
            <DropdownMenuGlass>
              <DropdownMenuGlassTrigger asChild>
                <button
                  type="button"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-900/[0.12] bg-white/75 px-3 text-xs text-slate-800 hover:bg-white"
                >
                  <span>{DENSITY_LABELS[prefs.density]}</span>
                  <ChevronDown className="size-3.5 text-slate-500" />
                </button>
              </DropdownMenuGlassTrigger>
              <DropdownMenuGlassContent align="end">
                {(['large', 'standard', 'small'] as DensityPreset[]).map((d) => (
                  <DropdownMenuGlassItem
                    key={d}
                    checked={prefs.density === d}
                    onSelect={() => {
                      updatePref('columns', null)
                      updatePref('density', d)
                    }}
                  >
                    {DENSITY_LABELS[d]}
                  </DropdownMenuGlassItem>
                ))}
              </DropdownMenuGlassContent>
            </DropdownMenuGlass>
          }
        />

        <SettingsRow
          label="减少动态效果"
          detail="关闭或减弱共享元素飞入、弹簧过渡与滑块动画"
          control={
            <SwitchGlass
              checked={prefs.reduceMotion}
              onCheckedChange={(v) => updatePref('reduceMotion', v)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title="在线浏览动画">
        <SettingsRow
          label="卡片悬停播放动图预览"
          detail="鼠标停留在动态作品上时自动预览 GIF / WebM / Pixiv 动图"
          control={
            <SwitchGlass
              checked={onlineCfg.hoverMotion !== false}
              onCheckedChange={async (v) => {
                try {
                  const next = await onlineApi.saveConfig({ hoverMotion: v })
                  onOnlineCfgChange(next)
                  onSay(v ? '已开启在线悬停动图预览' : '已关闭在线悬停动图预览')
                } catch (err) {
                  onSay((err as Error).message || '保存失败')
                }
              }}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title={`本地全局排除标签 (${localGlobalExclude.length})`}>
        <div className="p-4">
          {localGlobalExclude.length === 0 ? (
            <div className="text-xs text-slate-500">
              暂无本地全局排除标签；可在看图器标签栏中右键任意标签进行全局排除
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {localGlobalExclude.map((tag) => (
                <span
                  key={tag.id}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-700"
                >
                  <span>{tag.name}</span>
                  <TooltipGlass side="top" content={`取消全局排除「${tag.name}」`}>
                    <button
                      type="button"
                      aria-label={`取消排除 ${tag.name}`}
                      onClick={() => {
                        removeLocalGlobalExclude(tag.id)
                        onSay(`已取消本地全局排除「${tag.name}」`)
                      }}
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
