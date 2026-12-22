import { useState } from 'react'
import { onlineApi } from '@/lib/api/online'
import type { OnlineConfig, TagChip } from '@/lib/api/types'
import { normTagKey } from '@/lib/utils'

type Tag = TagChip & { category?: string }
export type OnlineTagActions = ReturnType<typeof useOnlineTags>

export function useOnlineTags(
  cfg: OnlineConfig,
  onChange: (cfg: OnlineConfig) => void,
  notify: (message: string) => void
) {
  const [busy, setBusy] = useState(false)
  const bookmarked = cfg.bookmarkedTags || []
  const isBookmarked = (tag: Tag) => bookmarked.some((b) =>
    normTagKey(b.id) === normTagKey(tag.id) || normTagKey(b.raw) === normTagKey(tag.raw || tag.id)
  )
  const excludedTerm = (tag: Tag) => (cfg.excludedTags || []).find((term) =>
    [tag.id, tag.raw, tag.name].some((key) => key && normTagKey(key) === normTagKey(term))
  )
  const save = async (patch: Record<string, unknown>, message: string) => {
    if (busy) return
    setBusy(true)
    try {
      onChange(await onlineApi.saveConfig(patch))
      notify(message)
    } catch (err) {
      notify((err as Error).message || '更新在线标签失败')
    } finally {
      setBusy(false)
    }
  }
  const toggleBookmark = ({ id, raw, name, site, category }: Tag) => {
    const tag = { id: id.replace(/ /g, '_'), raw: raw || id, name, site, category }
    return save({ toggleBookmarkedTag: tag }, `${isBookmarked(tag) ? '已取消收藏' : '已收藏'}标签「${name}」`)
  }
  const toggleGlobalExclude = (tag: Tag) => {
    const term = excludedTerm(tag)
    return save(
      term ? { removeExcludedTag: term } : { addExcludedTag: tag.raw || tag.id },
      `${term ? '已取消全局屏蔽' : '已全局屏蔽'}「${tag.name}」`
    )
  }
  return { bookmarked, isBookmarked, excludedTerm, busy, toggleBookmark, toggleGlobalExclude }
}
