import { useState } from 'react'
import { normRatings, onlineApi } from '@/lib/api/online'
import type { OnlineConfig, RatingTier } from '@/lib/api/types'
import { useAppStore } from '@/store/appStore'

export const AI_CHOICES = [
  ['', '全部显示'],
  ['exclude', '隐藏 AI 作品'],
  ['only', '只看 AI 作品'],
] as const

export function useOnlineSettings(
  cfg: OnlineConfig,
  onCfgChange: (next: OnlineConfig) => void,
  onSay: (message: string) => void
) {
  const bumpOnlineRefresh = useAppStore((s) => s.bumpOnlineRefresh)
  const [busy, setBusy] = useState(false)
  const currentRatings = normRatings(cfg)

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

  const toggleRating = (tier: RatingTier) => {
    const has = currentRatings.includes(tier)
    if (has && currentRatings.length <= 1) {
      onSay('至少保留一个分级选项')
      return
    }
    const next = has ? currentRatings.filter((t) => t !== tier) : [...currentRatings, tier]
    void patch({ ratings: next }, '已更新内容分级')
  }

  return { busy, patch, currentRatings, toggleRating }
}
