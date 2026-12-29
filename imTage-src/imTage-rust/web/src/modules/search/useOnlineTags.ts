import { useCallback, useMemo, useRef, useState } from 'react'
import { onlineApi } from '@/lib/api/online'
import type { OnlineConfig, TagChip } from '@/lib/api/types'
import { normTagKey } from '@/lib/utils'

type Tag = TagChip & { category?: string }
export type OnlineTagActions = ReturnType<typeof useOnlineTags>

const EMPTY_BOOKMARKS: NonNullable<OnlineConfig['bookmarkedTags']> = []
const EMPTY_EXCLUDED: NonNullable<OnlineConfig['excludedTags']> = []

export function useOnlineTags(
  cfg: OnlineConfig,
  onChange: (cfg: OnlineConfig) => void,
  notify: (message: string) => void
) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const onChangeRef = useRef(onChange)
  const notifyRef = useRef(notify)
  onChangeRef.current = onChange
  notifyRef.current = notify

  const bookmarked = cfg.bookmarkedTags ?? EMPTY_BOOKMARKS
  const excludedTags = cfg.excludedTags ?? EMPTY_EXCLUDED

  const isBookmarked = useCallback(
    (tag: Tag) =>
      bookmarked.some(
        (b) =>
          normTagKey(b.id) === normTagKey(tag.id) ||
          normTagKey(b.raw) === normTagKey(tag.raw || tag.id)
      ),
    [bookmarked]
  )

  const excludedTerm = useCallback(
    (tag: Tag) =>
      excludedTags.find((term) =>
        [tag.id, tag.raw, tag.name].some((key) => key && normTagKey(key) === normTagKey(term))
      ),
    [excludedTags]
  )

  const save = useCallback(async (patch: Record<string, unknown>, message: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      onChangeRef.current(await onlineApi.saveConfig(patch))
      notifyRef.current(message)
    } catch (err) {
      notifyRef.current((err as Error).message || '更新在线标签失败')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [])

  const toggleBookmark = useCallback(
    ({ id, raw, name, site, category }: Tag) => {
      const tag = { id: id.replace(/ /g, '_'), raw: raw || id, name, site, category }
      return save(
        { toggleBookmarkedTag: tag },
        `${isBookmarked(tag) ? '已取消收藏' : '已收藏'}标签「${name}」`
      )
    },
    [isBookmarked, save]
  )

  const toggleGlobalExclude = useCallback(
    (tag: Tag) => {
      const term = excludedTerm(tag)
      return save(
        term ? { removeExcludedTag: term } : { addExcludedTag: tag.raw || tag.id },
        `${term ? '已取消全局屏蔽' : '已全局屏蔽'}「${tag.name}」`
      )
    },
    [excludedTerm, save]
  )

  return useMemo(
    () => ({
      bookmarked,
      isBookmarked,
      excludedTerm,
      busy,
      toggleBookmark,
      toggleGlobalExclude,
    }),
    [bookmarked, isBookmarked, excludedTerm, busy, toggleBookmark, toggleGlobalExclude]
  )
}
