import { useCallback, useMemo, useRef, useState } from 'react'
import { onlineApi } from '@/lib/api/online'
import type { GlobalExclusionRule, OnlineConfig, TagChip } from '@/lib/api/types'
import { normTagKey } from '@/lib/utils'

type Tag = TagChip & { category?: string }
export type OnlineTagActions = ReturnType<typeof useOnlineTags>

const EMPTY_BOOKMARKS: NonNullable<OnlineConfig['bookmarkedTags']> = []
const EMPTY_EXCLUDED: NonNullable<OnlineConfig['excludedTags']> = []
const EMPTY_EXCLUDED_RULES: GlobalExclusionRule[] = []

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
  const excludedRules = cfg.excludedTagRules ?? EMPTY_EXCLUDED_RULES

  const isBookmarked = useCallback(
    (tag: Tag) => {
      const cid = tag.cid?.trim()
      return bookmarked.some(
        (b) =>
          (cid && b.cid && b.cid === cid) ||
          normTagKey(b.id) === normTagKey(tag.id) ||
          normTagKey(b.raw) === normTagKey(tag.raw || tag.id)
      )
    },
    [bookmarked]
  )

  const excludedRuleFor = useCallback(
    (tag: Tag): GlobalExclusionRule | undefined => {
      const cid = tag.cid?.trim()
      return excludedRules.find(
        (r) =>
          (cid && r.cid && r.cid === cid) ||
          [tag.id, tag.raw, tag.name].some(
            (key) => key && r.raw && normTagKey(key) === normTagKey(r.raw)
          )
      )
    },
    [excludedRules]
  )

  const excludedTerm = useCallback(
    (tag: Tag) => {
      const rule = excludedRuleFor(tag)
      if (rule) return rule.cid || rule.raw
      return excludedTags.find((term) =>
        [tag.cid, tag.id, tag.raw, tag.name].some(
          (key) => key && normTagKey(key) === normTagKey(term)
        )
      )
    },
    [excludedRuleFor, excludedTags]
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
    ({ id, cid, raw, name, site, siteScope, qualifier, category }: Tag) => {
      const tag = {
        id: cid || id.replace(/ /g, '_'),
        cid: cid || '',
        raw: raw || id,
        name,
        site: site || '',
        siteScope: siteScope ?? null,
        qualifier: qualifier || '',
        category: category || '',
      }
      return save(
        { toggleBookmarkedTag: tag },
        `${isBookmarked(tag) ? '已取消收藏' : '已收藏'}标签「${name}」`
      )
    },
    [isBookmarked, save]
  )

  const toggleGlobalExclude = useCallback(
    (tag: Tag, opts?: { includeHyponyms?: boolean; siteScope?: string | null }) => {
      const existingRule = excludedRuleFor(tag)
      if (existingRule) {
        return save(
          { removeExcludedRule: existingRule },
          `已取消全局屏蔽「${tag.name}」`
        )
      }
      const legacyTerm = excludedTags.find((term) =>
        [tag.id, tag.raw, tag.name].some((key) => key && normTagKey(key) === normTagKey(term))
      )
      if (legacyTerm) {
        return save({ removeExcludedTag: legacyTerm }, `已取消全局屏蔽「${tag.name}」`)
      }
      if (tag.cid) {
        const rule: GlobalExclusionRule = {
          cid: tag.cid,
          raw: tag.raw || tag.id,
          name: tag.name || tag.raw || tag.id,
          siteScope: opts?.siteScope ?? null,
          includeHyponyms: Boolean(opts?.includeHyponyms),
        }
        return save(
          { addExcludedRule: rule },
          `已全局屏蔽「${tag.name}」${rule.includeHyponyms ? '（含下位标签）' : ''}`
        )
      }
      return save({ addExcludedTag: tag.raw || tag.id }, `已全局屏蔽「${tag.name}」`)
    },
    [excludedRuleFor, excludedTags, save]
  )

  const expandRuleScopeToAllSites = useCallback(
    (rule: GlobalExclusionRule) => {
      const nextRules = excludedRules.map((r) =>
        r.cid === rule.cid && r.raw === rule.raw && r.siteScope === rule.siteScope
          ? { ...r, siteScope: null }
          : r
      )
      return save(
        { excludedTagRules: nextRules },
        `已将全局屏蔽「${rule.name || rule.raw}」扩展到全部已选图源`
      )
    },
    [excludedRules, save]
  )

  return useMemo(
    () => ({
      bookmarked,
      excludedRules,
      isBookmarked,
      excludedRuleFor,
      excludedTerm,
      busy,
      toggleBookmark,
      toggleGlobalExclude,
      expandRuleScopeToAllSites,
    }),
    [
      bookmarked,
      excludedRules,
      isBookmarked,
      excludedRuleFor,
      excludedTerm,
      busy,
      toggleBookmark,
      toggleGlobalExclude,
      expandRuleScopeToAllSites,
    ]
  )
}
