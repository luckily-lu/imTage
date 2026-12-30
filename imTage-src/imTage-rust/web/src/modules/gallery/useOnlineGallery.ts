import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { originalUrl, previewUrl, thumbUrl } from '@/lib/api/local'
import {
  type LocalArtworkStatusEntry,
  getCachedOnlineDetail,
  getWorkAuthor,
  getWorkPageCount,
  normRatings,
  ONLINE_SITES,
  onlineApi,
  resolveOnlineWorkDetail,
} from '@/lib/api/online'
import type {
  OnlineConfig,
  OnlineQueryExpr,
  OnlineSite,
  OnlineSiteFeedStatusKind,
  OnlineSiteStatusEntry,
  OnlineWork,
  TagChip,
} from '@/lib/api/types'
import { OnlineRelatedIndex } from '@/modules/search/onlineRelatedTags'
import { normTagKey, randomKey } from '@/lib/utils'
import { resolveOnlineBadges } from '@/lib/onlineMotion'
import { useAppStore } from '@/store/appStore'
import { useDownloadQueue } from './useDownloadQueue'
import { markLocalDirtyFromOnline } from './useLocalGallery'

const ALL_SITES: OnlineSite[] = ['pixiv', 'danbooru', 'yandere', 'safebooru']
const ONLINE_FEED_LIMIT = 30

interface SiteFeedBucket {
  site: OnlineSite
  page: number
  cursor: string | number | null
  done: boolean
  status: OnlineSiteFeedStatusKind
  reason?: string
  missingCids?: string[]
  executedBranches?: string[]
  incompletePending?: number
  failStreak?: number
  nextRetryAt?: number
  error?: string
}

function buildOnlineQueryExpr(
  groups: Array<{ items: TagChip[] }>,
  excluded: TagChip[],
  rawQuery: string,
  applyTagFilters: boolean
): OnlineQueryExpr | undefined {
  const toRef = (t: TagChip) => ({
    cid: t.cid || (t.id?.startsWith('c_') ? t.id : undefined),
    id: t.id,
    raw: t.raw || t.id,
    name: t.name,
    siteScope: t.siteScope ?? null,
    originSite: t.originSite || t.site || null,
    originRaw: t.originRaw || t.raw || null,
    includeHyponyms: Boolean(t.includeHyponyms),
  })
  const requiredGroups = applyTagFilters
    ? groups
        .filter((g) => g.items.length > 0)
        .map((g) => ({ items: g.items.map(toRef) }))
    : []
  const excludedRefs = applyTagFilters ? excluded.map(toRef) : []
  const freeTerms = rawQuery
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (requiredGroups.length === 0 && excludedRefs.length === 0 && freeTerms.length === 0) {
    return undefined
  }
  return {
    requiredGroups,
    excluded: excludedRefs,
    freeTerms,
  }
}

function toSiteStatusEntries(buckets: SiteFeedBucket[]): OnlineSiteStatusEntry[] {
  return buckets.map((b) => ({
    site: b.site,
    status: b.status,
    reason: b.reason || b.error,
    missingCids: b.missingCids,
    executedBranches: b.executedBranches,
    incompletePending: b.incompletePending,
    nextRetryAt: b.nextRetryAt ?? null,
  }))
}

interface OnlineScopeCacheEntry {
  items: OnlineWork[]
  buckets: SiteFeedBucket[]
  hasMore: boolean
  canDeepScanMore: boolean
  clientFilteredSites: OnlineSite[]
  seed: string
  period: string
  viewGroupKey: string
  configKey: string
}

const MAX_ONLINE_SCOPE_CACHE = 16

interface BatchBucket {
  site: OnlineSite
  items: OnlineWork[]
}

function workUid(w: { site: string; remote: string }): string {
  return `${w.site}-${w.remote}`
}

function archiveFields(st: LocalArtworkStatusEntry | null): Partial<OnlineWork> {
  const savedPages = st?.saved || []
  return {
    saved: savedPages.length > 0,
    favorite: Boolean(st?.favorite),
    partialFavorite: Boolean(st?.partialFavorite),
    savedPages,
    localWorkId: st?.workId,
    localPhotoId: st?.id,
  }
}

function workTimestamp(w: OnlineWork): number {
  if (typeof w.time === 'number') return w.time
  if (typeof w.createdAt === 'number') return w.createdAt
  return Date.parse(String(w.createdAt || '')) || 0
}

function workScore(w: OnlineWork): number {
  return w.recScore ?? w.popularity ?? w.score ?? 0
}

/**
 * Merges ONLY a single newly-fetched batch across active sites.
 * Never re-sorts already displayed items on the wall.
 */
export function mergeFeedBatch(batches: BatchBucket[], mode: string): OnlineWork[] {
  const seen = new Set<string>()
  const out: OnlineWork[] = []

  if (mode === 'discover') {
    const nonEmpty = batches
      .map((b) => ({
        site: b.site,
        list: [...b.items].sort((a, c) => workScore(c) - workScore(a)),
        idx: 0,
      }))
      .filter((h) => h.list.length > 0)

    let lastSite = ''
    let runLen = 0
    while (true) {
      let best: (typeof nonEmpty)[number] | null = null
      let bestScore = -Infinity
      for (const h of nonEmpty) {
        while (h.idx < h.list.length && seen.has(workUid(h.list[h.idx]))) {
          h.idx += 1
        }
        if (h.idx >= h.list.length) continue
        const w = h.list[h.idx]
        const penalty = h.site === lastSite && runLen >= 2 ? 1e9 : 0
        const sc = workScore(w) - penalty
        if (sc > bestScore) {
          bestScore = sc
          best = h
        }
      }
      if (!best) break
      const w = best.list[best.idx++]
      const k = workUid(w)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(w)
        if (best.site === lastSite) runLen += 1
        else {
          lastSite = best.site
          runLen = 1
        }
      }
    }
    return out
  }

  if (mode === 'latest') {
    const flat = batches.flatMap((b) => b.items)
    flat.sort((a, b) => workTimestamp(b) - workTimestamp(a))
    for (const w of flat) {
      const k = workUid(w)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(w)
      }
    }
    return out
  }

  // Interleave for rank / search within this newly fetched batch
  const maxLen = Math.max(0, ...batches.map((b) => b.items.length))
  for (let i = 0; i < maxLen; i++) {
    for (const b of batches) {
      const w = b.items[i]
      if (!w) continue
      const k = workUid(w)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(w)
      }
    }
  }
  return out
}

function stableConfigKey(c: OnlineConfig): string {
  return JSON.stringify(c)
}

function mergeRefreshedItem(existing: OnlineWork, incoming: OnlineWork): OnlineWork {
  return {
    ...existing,
    ...incoming,
    // Keep richer metadata & local status intact
    tags: incoming.tags?.length ? incoming.tags : existing.tags,
    siteTags: incoming.siteTags?.length ? incoming.siteTags : existing.siteTags,
    pages: incoming.pages?.length ? incoming.pages : existing.pages,
    gore: Boolean(existing.gore || incoming.gore),
    ai: Boolean(existing.ai || incoming.ai),
    saved: incoming.saved ?? existing.saved,
    favorite: incoming.favorite ?? existing.favorite,
    partialFavorite: incoming.partialFavorite ?? existing.partialFavorite,
    savedPages: incoming.savedPages ?? existing.savedPages,
    localWorkId: incoming.localWorkId ?? existing.localWorkId,
    localPhotoId: incoming.localPhotoId ?? existing.localPhotoId,
  }
}

export type OnlineLoadingKind = 'idle' | 'cold' | 'period' | 'filter' | 'refresh'

export function useOnlineGallery(enabled: boolean) {
  const onlineTab = useAppStore((s) => s.onlineTab)
  const onlinePeriod = useAppStore((s) => s.onlinePeriod)
  const onlineSort = useAppStore((s) => s.onlineSort)
  const onlineQuery = useAppStore((s) => s.onlineQuery)
  const onlineSiteFilter = useAppStore((s) => s.onlineSiteFilter)
  const setOnlineSiteFilter = useAppStore((s) => s.setOnlineSiteFilter)
  const onlineArtistId = useAppStore((s) => s.onlineArtistId)
  const onlineArtistTag = useAppStore((s) => s.onlineArtistTag)
  const onlineArtistSite = useAppStore((s) => s.onlineArtistSite)
  const onlineRelated = useAppStore((s) => s.onlineRelated)
  const onlineInclude = useAppStore((s) => s.onlineInclude)
  const onlineIncludeGroups = useAppStore((s) => s.onlineIncludeGroups)
  const onlineExclude = useAppStore((s) => s.onlineExclude)
  const onlineHistory = useAppStore((s) => s.onlineHistory)
  const patchOnlineHistory = useAppStore((s) => s.patchOnlineHistory)
  const onlineRefreshTick = useAppStore((s) => s.onlineRefreshTick)
  const showToast = useAppStore((s) => s.showToast)

  const [cfg, setCfgRaw] = useState<OnlineConfig>({})
  const [mediaRevision, setMediaRevision] = useState(0)
  const [started, setStarted] = useState(false)
  const [needsConsent, setNeedsConsent] = useState(false)
  const [items, setItems] = useState<OnlineWork[]>([])
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setDownloadingKeys] = useState<Set<string>>(new Set())
  const [clientFilteredSites, setClientFilteredSites] = useState<OnlineSite[]>([])
  const [siteStatuses, setSiteStatuses] = useState<OnlineSiteStatusEntry[]>([])
  const [exprFingerprint, setExprFingerprint] = useState('')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [canDeepScanMore, setCanDeepScanMore] = useState(false)
  const [settledScopeKey, setSettledScopeKey] = useState<string>('')
  const [itemsScopeKey, setItemsScopeKey] = useState<string>('')
  const [itemsViewGroupKey, setItemsViewGroupKey] = useState<string>('')
  const [itemsPeriod, setItemsPeriod] = useState<string>(onlinePeriod)

  const bucketsRef = useRef<SiteFeedBucket[]>([])
  const seedRef = useRef(randomKey())
  const loadingMoreRef = useRef(false)
  const itemsRef = useRef<OnlineWork[]>([])
  const committedScope = useRef('')
  const requestScope = useRef('')
  const lastRefreshTickRef = useRef(onlineRefreshTick)
  const emptyMoreStreakRef = useRef(0)
  const scopeCacheRef = useRef<Map<string, OnlineScopeCacheEntry>>(new Map())
  itemsRef.current = items

  // Structural equality guard so periodic polling in SettingsModal never triggers spurious reloads
  const setCfg = useCallback(
    (next: OnlineConfig | ((prev: OnlineConfig) => OnlineConfig)) => {
      setCfgRaw((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        if (stableConfigKey(prev) === stableConfigKey(resolved)) return prev
        return resolved
      })
    },
    []
  )

  // Drop results from an obsolete session start, including a late consent prompt.
  useEffect(() => {
    if (started) return
    let current = true
    if (enabled) setError('')
    onlineApi.getConfig()
      .then(async (c) => {
        if (!current) return
        setCfg(c)
        if (!enabled) return
        if (!c.consent) {
          setNeedsConsent(true)
          return
        }
        const activeCfg = await onlineApi.startSession(true)
        if (!current) return
        setCfg(activeCfg)
        setStarted(true)
        setNeedsConsent(false)
      })
      .catch((err) => {
        if (current && enabled) setError((err as Error).message || '无法启动在线引擎')
      })
    return () => { current = false }
  }, [enabled, started, onlineRefreshTick, setCfg])

  const confirmConsent = useCallback(async () => {
    try {
      const next = await onlineApi.startSession(true)
      setCfg(next)
      setStarted(true)
      setNeedsConsent(false)
    } catch (err) {
      showToast((err as Error).message || '无法启用在线模式')
    }
  }, [showToast])

  // Compose structured OnlineQueryExpr + backward-compatible query string strictly for Discover wall
  // (never silently hijacking Rank, Favorites, History, Artist, or Related views, and NEVER reading tagSearchQuery draft!).
  const isDiscoverFilterWall =
    onlineTab === 'discover' && onlineArtistId <= 0 && !onlineArtistTag && !onlineRelated
  const activeQueryExpr = useMemo(
    () => buildOnlineQueryExpr(onlineIncludeGroups, onlineExclude, onlineQuery, isDiscoverFilterWall),
    [onlineIncludeGroups, onlineExclude, onlineQuery, isDiscoverFilterWall]
  )
  const exprScopeKey = useMemo(
    () => (activeQueryExpr ? JSON.stringify(activeQueryExpr) : ''),
    [activeQueryExpr]
  )
  const effectiveQuery = useMemo(() => {
    const parts: string[] = []
    if (onlineQuery.trim()) parts.push(onlineQuery.trim())
    if (isDiscoverFilterWall) {
      for (const inc of onlineInclude) parts.push(inc.raw || inc.id || inc.name)
      for (const exc of onlineExclude) parts.push(`-${exc.raw || exc.id || exc.name}`)
    }
    return parts.join(' ').trim()
  }, [onlineQuery, isDiscoverFilterWall, onlineInclude, onlineExclude])

  const disabledKey = useMemo(
    () => [...(cfg.disabled || [])].sort().join(','),
    [cfg.disabled]
  )

  const activeSites = useMemo(() => {
    const disabled = new Set(disabledKey ? disabledKey.split(',') : [])
    if (onlineRelated) {
      return disabled.has(onlineRelated.site) ? [] : [onlineRelated.site]
    }
    if (onlineArtistId > 0) {
      return disabled.has('pixiv') ? [] : (['pixiv'] as OnlineSite[])
    }
    if (onlineArtistTag && onlineArtistSite) {
      return disabled.has(onlineArtistSite) ? [] : [onlineArtistSite]
    }
    let list = ALL_SITES.filter((s) => !disabled.has(s))
    if (onlineSiteFilter && list.includes(onlineSiteFilter as OnlineSite)) {
      list = [onlineSiteFilter as OnlineSite]
    }
    if (onlineTab === 'rank') {
      list = list.filter((s) => s !== 'safebooru')
    }
    return list
  }, [
    disabledKey,
    onlineSiteFilter,
    onlineTab,
    onlineArtistId,
    onlineArtistTag,
    onlineArtistSite,
    onlineRelated,
  ])

  const activeSitesKey = activeSites.join(',')

  // The engine drops every handle on a route, account or content change,
  // even when the public config (e.g. a replaced proxy) compares equal.
  useEffect(() => {
    const reset = () => setMediaRevision((n) => n + 1)
    window.addEventListener('imtage-online-media-reset', reset)
    return () => window.removeEventListener('imtage-online-media-reset', reset)
  }, [])

  useEffect(() => {
    if (onlineSiteFilter && cfg.disabled?.includes(onlineSiteFilter as OnlineSite)) {
      setOnlineSiteFilter('')
    }
  }, [cfg.disabled, onlineSiteFilter, setOnlineSiteFilter])

  const excludedKey = useMemo(() => {
    const legacy = [...(cfg.excludedTags || [])].map(normTagKey).filter(Boolean).sort()
    const rules = [...(cfg.excludedTagRules || [])]
      .map((r) => `${r.cid || ''}:${normTagKey(r.raw || '')}:${r.siteScope || ''}:${r.includeHyponyms ? 1 : 0}`)
      .sort()
    return [...legacy, ...rules].join('\0')
  }, [cfg.excludedTags, cfg.excludedTagRules])

  const excludedSet = useMemo(() => {
    const s = new Set<string>()
    for (const raw of cfg.excludedTags || []) {
      const k = normTagKey(raw)
      if (k) s.add(k)
    }
    return s
  }, [cfg.excludedTags])

  const excludedRules = useMemo(() => cfg.excludedTagRules || [], [cfg.excludedTagRules])

  const ratingsFilterKey = useMemo(
    () =>
      Array.isArray(cfg.ratings) && cfg.ratings.length > 0
        ? [...cfg.ratings].sort().join(',')
        : cfg.rating || '',
    [cfg.ratings, cfg.rating]
  )

  const relatedKey = onlineRelated ? `${onlineRelated.site}:${onlineRelated.remote}` : ''

  // A source switch changes the set of valid viewer targets. Do not let
  // clicks on the old source race the new feed and replace the open artwork.
  const viewGroupKey = useMemo(
    () =>
      [
        onlineTab,
        exprScopeKey || effectiveQuery,
        onlineArtistId,
        onlineArtistTag,
        relatedKey,
        activeSitesKey,
      ].join('|'),
    [onlineTab, exprScopeKey, effectiveQuery, onlineArtistId, onlineArtistTag, relatedKey, activeSitesKey]
  )

  const pixivPremiumScopeKey = useMemo(
    () =>
      cfg.pixiv && cfg.pixivPremium
        ? `1:${cfg.pixivPopularOrder || 'popular_desc'}:${cfg.pixivMinBookmarks || 0}:${cfg.pixivSearchDuration || ''}`
        : '0',
    [cfg.pixiv, cfg.pixivPremium, cfg.pixivPopularOrder, cfg.pixivMinBookmarks, cfg.pixivSearchDuration]
  )

  const feedScopeKey = useMemo(
    () =>
      [
        onlineTab,
        onlineTab === 'rank' ? onlinePeriod : '',
        onlineSort,
        exprScopeKey || effectiveQuery,
        onlineSiteFilter,
        onlineArtistId,
        onlineArtistTag,
        onlineArtistSite,
        relatedKey,
        activeSitesKey,
        mediaRevision,
        ratingsFilterKey,
        cfg.ai || '',
        cfg.thumbQuality || '',
        cfg.route || '',
        cfg.pixiv ? '1' : '0',
        pixivPremiumScopeKey,
        excludedKey,
      ].join('|'),
    [
      onlineTab,
      onlinePeriod,
      onlineSort,
      exprScopeKey,
      effectiveQuery,
      onlineSiteFilter,
      onlineArtistId,
      onlineArtistTag,
      onlineArtistSite,
      relatedKey,
      activeSitesKey,
      mediaRevision,
      ratingsFilterKey,
      cfg.ai,
      cfg.thumbQuality,
      cfg.route,
      cfg.pixiv,
      pixivPremiumScopeKey,
      excludedKey,
    ]
  )

  const isExcluded = useCallback((work: OnlineWork) => {
    if (!excludedSet.size && excludedRules.length === 0) return false
    const matches = (row: OnlineWork) => {
      const tags = row.tags?.length ? row.tags : row.siteTags || []
      return tags.some((t) => {
        const obj = typeof t === 'string' ? { raw: t, id: t, name: t } : t
        const keys = [obj.raw, obj.id, obj.name]
        if (excludedSet.size > 0 && keys.some((key) => key && excludedSet.has(normTagKey(key)))) {
          return true
        }
        for (const rule of excludedRules) {
          if (rule.siteScope && rule.siteScope !== row.site) continue
          if (rule.cid && obj.cid && rule.cid === obj.cid) return true
          if (rule.raw && keys.some((key) => key && normTagKey(key) === normTagKey(rule.raw))) {
            return true
          }
        }
        return false
      })
    }
    const detail = getCachedOnlineDetail(work.site, work.remote)
    return matches(work) || (!!detail && detail !== work && matches(detail))
  }, [excludedSet, excludedRules])

  const filterExcluded = useCallback(
    (list: OnlineWork[]) => (excludedSet.size || excludedRules.length > 0 ? list.filter((w) => !isExcluded(w)) : list),
    [excludedSet, excludedRules, isExcluded]
  )

  const overlayLocalStatus = useCallback(async (works: OnlineWork[]): Promise<OnlineWork[]> => {
    if (works.length === 0) return works
    try {
      const map = new Map<string, Awaited<ReturnType<typeof onlineApi.localArtworkStatus>>[number]>()
      for (let start = 0; start < works.length; start += 200) {
        const slice = works.slice(start, start + 200)
        const list = await onlineApi.localArtworkStatus(
          slice.map((w) => ({ site: w.site, remote: w.remote }))
        )
        if (!Array.isArray(list)) continue
        slice.forEach((w, idx) => {
          if (list[idx]) map.set(workUid(w), list[idx])
        })
      }
      if (map.size === 0) return works
      return works.map((w) => {
        const st = map.get(workUid(w))
        if (!st) return w
        return { ...w, ...archiveFields(st) }
      })
    } catch {
      return works
    }
  }, [])

  // These snapshots share work identities, not object references. Keep the
  // layout and paging cursor, and replace only the fields owned by the host.
  const applyArchive = useCallback((changes: Map<string, Partial<OnlineWork>>) => {
    const update = (list: OnlineWork[]) => list.map((work) => {
      const patch = changes.get(workUid(work))
      return patch ? { ...work, ...patch } : work
    })
    for (const [k, scope] of scopeCacheRef.current.entries()) {
      const nextItems = update(scope.items)
      scope.items = k.startsWith('favorites|') ? nextItems.filter((w) => w.favorite) : nextItems
    }
    setItems((prev) => {
      const next = update(prev)
      return committedScope.current.startsWith('favorites|')
        ? next.filter((w) => w.favorite)
        : next
    })
    patchOnlineHistory(changes)
  }, [patchOnlineHistory])

  const syncArchive = useCallback(async (keys: Set<string>) => {
    const ids = [...keys]
    for (let i = 0; i < ids.length; i += 200) {
      const slice = ids.slice(i, i + 200)
      const rows = await onlineApi.localArtworkStatus(slice.map((key) => {
        const split = key.indexOf('-')
        return { site: key.slice(0, split), remote: key.slice(split + 1) }
      }))
      applyArchive(new Map(slice.map((key, j) => [key, archiveFields(rows[j])])))
    }
  }, [applyArchive])

  const archiveChanged = useCallback(() => {
    markLocalDirtyFromOnline()
    for (const key of Array.from(scopeCacheRef.current.keys())) {
      if (key.startsWith('favorites|')) scopeCacheRef.current.delete(key)
    }
    const state = useAppStore.getState()
    if (state.mode === 'local') state.bumpLocalRefresh()
    else if (state.onlineTab === 'favorites') state.bumpOnlineRefresh()
  }, [])

  const onSettled = useCallback((keys: Set<string>) => {
    archiveChanged()
    void syncArchive(keys).catch(() => showToast('无法更新入库状态，请刷新列表'))
  }, [archiveChanged, syncArchive, showToast])
  const downloads = useDownloadQueue(started, onSettled)

  // Local favorites and trash can also change while the online wall is away.
  useEffect(() => {
    if (!enabled || !started) return
    const keys = new Set(itemsRef.current.map(workUid))
    for (const w of useAppStore.getState().onlineHistory) keys.add(workUid(w))
    for (const scope of scopeCacheRef.current.values()) {
      for (const w of scope.items) keys.add(workUid(w))
    }
    void syncArchive(keys).catch(() => showToast('无法更新入库状态，请刷新列表'))
  }, [enabled, started, syncArchive, showToast])

  // A retry query parameter cannot restore a handle removed by Engine::update.
  // Only re-resolve failed, mounted history cards, using the normal retry budget.
  const recoverHistoryMedia = useCallback(async (work: OnlineWork) => {
    try {
      const detail = await resolveOnlineWorkDetail({
        site: work.site, remote: work.remote, width: work.width, height: work.height,
      })
      const current = useAppStore.getState().onlineHistory.find((w) => workUid(w) === workUid(work))
      if (!current || current.thumb !== work.thumb) return
      patchOnlineHistory(new Map([[workUid(work), {
        thumb: detail.thumb || detail.pages?.[0]?.thumb || detail.pages?.[0]?.preview,
        thumbFallback: detail.thumbFallback,
        pages: detail.pages,
        preview: detail.preview,
        sample: detail.sample,
        original: detail.original,
        motion: detail.motion,
        motionKey: detail.motionKey,
      }]]))
    } catch {
      // RetryThumbnail retains its backoff and manual retry control.
    }
  }, [patchOnlineHistory])

  // Filter before requesting any expired media from the source.
  const historyItems = useMemo(() => {
    if (onlineTab !== 'history') return []
    const q = onlineQuery.trim().toLowerCase()
    const ratings = normRatings(cfg)
    return filterExcluded(
      onlineHistory.filter((w) => {
        if (cfg.disabled?.includes(w.site)) return false
        const { age, ai } = resolveOnlineBadges(w)
        if (!ratings.includes(age === 'R18G' ? 'r18g' : age === 'R18' ? 'r18' : 'general')) return false
        if ((cfg.ai === 'exclude' && ai) || (cfg.ai === 'only' && !ai)) return false
        if (onlineSiteFilter && w.site !== onlineSiteFilter) return false
        if (q) {
          const hay = [w.title || '', getWorkAuthor(w), w.remote || '', w.site || '']
            .join(' ')
            .toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
    )
  }, [onlineTab, onlineHistory, onlineSiteFilter, onlineQuery, filterExcluded, cfg])

  const contentConfigKey = useMemo(
    () =>
      [
        disabledKey,
        mediaRevision,
        ratingsFilterKey,
        cfg.ai || '',
        cfg.thumbQuality || '',
        cfg.route || '',
        cfg.pixiv ? '1' : '0',
        pixivPremiumScopeKey,
        excludedKey,
      ].join('|'),
    [
      disabledKey,
      mediaRevision,
      ratingsFilterKey,
      cfg.ai,
      cfg.thumbQuality,
      cfg.route,
      cfg.pixiv,
      pixivPremiumScopeKey,
      excludedKey,
    ]
  )

  useEffect(() => {
    scopeCacheRef.current.clear()
  }, [contentConfigKey])

  const saveCurrentScopeSnapshot = useCallback(
    (
      scopeKeyToSave: string,
      list: OnlineWork[],
      buckets: SiteFeedBucket[],
      moreFlag: boolean,
      deepScanFlag: boolean,
      cfSites: OnlineSite[],
      vgKey: string,
      periodVal: string
    ) => {
      if (!scopeKeyToSave || list.length === 0) return
      const map = scopeCacheRef.current
      map.delete(scopeKeyToSave)
      map.set(scopeKeyToSave, {
        items: list,
        buckets: buckets.map((b) => ({ ...b })),
        hasMore: moreFlag,
        canDeepScanMore: deepScanFlag,
        clientFilteredSites: [...cfSites],
        seed: seedRef.current,
        period: periodVal,
        viewGroupKey: vgKey,
        configKey: contentConfigKey,
      })
      while (map.size > MAX_ONLINE_SCOPE_CACHE) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
        else break
      }
    },
    [contentConfigKey]
  )

  // Fetch initial feed, scope change, or background manual refresh
  useEffect(() => {
    // History is a separate in-memory projection. Keep the loaded feed, its
    // scope and pagination together so returning can take the same-scope path.
    if (!enabled || !started || onlineTab === 'history') return
    const ac = new AbortController()
    const isManualRefresh =
      committedScope.current === feedScopeKey &&
      lastRefreshTickRef.current !== onlineRefreshTick &&
      itemsRef.current.length > 0
    const isSameScope = committedScope.current === feedScopeKey && itemsRef.current.length > 0
    requestScope.current = feedScopeKey
    lastRefreshTickRef.current = onlineRefreshTick
    if (isSameScope && !isManualRefresh && onlineTab !== 'favorites') {
      // A cancelled navigation may still have a pending loading flag.
      setLoading(false)
      setRefreshing(false)
      setSettledScopeKey(feedScopeKey)
      setError('')
      return () => ac.abort()
    }

    // Restore previously loaded tab/filter scope instantly from bounded in-memory cache
    // so switching Discover <-> Rank <-> Favorites <-> History never blanks to a cold skeleton!
    if (!isManualRefresh && onlineTab !== 'favorites') {
      const cached = scopeCacheRef.current.get(feedScopeKey)
      if (cached && cached.configKey === contentConfigKey && cached.items.length > 0) {
        emptyMoreStreakRef.current = 0
        seedRef.current = cached.seed
        bucketsRef.current = cached.buckets.map((b) => ({ ...b }))
        committedScope.current = feedScopeKey
        setItems(filterExcluded(cached.items))
        setItemsScopeKey(feedScopeKey)
        setItemsViewGroupKey(cached.viewGroupKey)
        setItemsPeriod(cached.period)
        setSettledScopeKey(feedScopeKey)
        setHasMore(cached.hasMore)
        setCanDeepScanMore(cached.canDeepScanMore)
        setClientFilteredSites(cached.clientFilteredSites)
        setSiteStatuses(toSiteStatusEntries(cached.buckets))
        setError('')
        setLoading(false)
        setRefreshing(false)
        return () => ac.abort()
      }
    }

    emptyMoreStreakRef.current = 0
    setCanDeepScanMore(false)
    if (isManualRefresh) {
      setLoading(false)
      setRefreshing(true)
    } else {
      setRefreshing(false)
      setLoading(true)
    }
    setError('')
    seedRef.current = randomKey()

    if (onlineTab === 'favorites') {
      const cachedFav = !isManualRefresh ? scopeCacheRef.current.get(feedScopeKey) : undefined
      if (cachedFav && cachedFav.configKey === contentConfigKey && cachedFav.items.length > 0) {
        committedScope.current = feedScopeKey
        setItems(filterExcluded(cachedFav.items))
        setItemsScopeKey(feedScopeKey)
        setItemsViewGroupKey(viewGroupKey)
        setSettledScopeKey(feedScopeKey)
        setHasMore(false)
        setLoading(false)
      }
      onlineApi
        .localOnlineFavorites(onlineSiteFilter, effectiveQuery)
        .then((res) => {
          if (ac.signal.aborted) return
          const rows: OnlineWork[] = (res.items || []).map((raw) => {
            const coverId = raw.coverId ? String(raw.coverId) : ''
            const tv = Number(raw.thumbnailVersion) || 0
            const total = Math.max(1, Number(raw.total ?? raw.pageCount) || 1)
            const siteTags = Array.isArray(raw.siteTags)
              ? raw.siteTags.map((x) => String(x)).filter(Boolean)
              : []
            const savedObj =
              raw.saved && typeof raw.saved === 'object'
                ? (raw.saved as Record<string, unknown>)
                : null
            return {
              site: (raw.site as OnlineSite) || 'pixiv',
              remote: String(raw.remote || raw.id || ''),
              title: String(raw.title || raw.name || ''),
              author: raw.author ? String(raw.author) : undefined,
              artist: raw.author ? String(raw.author) : undefined,
              width: Number(raw.width) || 1,
              height: Number(raw.height) || 1,
              rating: raw.rating ? String(raw.rating) : undefined,
              gore: Boolean(raw.gore),
              ai: Boolean(raw.ai),
              total,
              pageCount: total,
              siteTags,
              tags: siteTags,
              localCoverId: coverId || undefined,
              localThumbVersion: tv,
              localThumbUrl: coverId ? thumbUrl(coverId, tv) : undefined,
              localPreviewUrl: coverId ? previewUrl(coverId, tv) : undefined,
              localOriginalUrl: coverId ? originalUrl(coverId, tv) : undefined,
              saved: true,
              favorite: true,
              partialFavorite: Boolean(savedObj?.partialFavorite),
              savedPages: Array.isArray(savedObj?.saved)
                ? (savedObj.saved as number[])
                : undefined,
              localWorkId: raw.workId ? Number(raw.workId) : undefined,
              localPhotoId: savedObj?.id ? String(savedObj.id) : coverId || undefined,
            }
          })
          const filteredRows = filterExcluded(rows)
          committedScope.current = feedScopeKey
          setItems(filteredRows)
          setItemsScopeKey(feedScopeKey)
          setItemsViewGroupKey(viewGroupKey)
          setSettledScopeKey(feedScopeKey)
          setHasMore(false)
          saveCurrentScopeSnapshot(
            feedScopeKey,
            filteredRows,
            [],
            false,
            false,
            [],
            viewGroupKey,
            onlinePeriod
          )
        })
        .catch((err) => {
          if (!ac.signal.aborted) {
            setItems([])
            setHasMore(false)
            committedScope.current = ''
            setError((err as Error).message || '读取在线收藏失败')
            setItemsScopeKey(feedScopeKey)
            setItemsViewGroupKey(viewGroupKey)
            setSettledScopeKey(feedScopeKey)
          }
        })
        .finally(() => {
          if (!ac.signal.aborted) {
            setLoading(false)
            setRefreshing(false)
          }
        })
      return () => ac.abort()
    }

    const mode = onlineRelated
      ? 'related'
      : effectiveQuery || onlineArtistId > 0 || onlineArtistTag
        ? 'search'
        : onlineTab
    const effectiveSort = mode === 'search' ? onlineSort || undefined : undefined
    const sitesSnapshot = activeSites

    ;(async () => {
      const freshBuckets: SiteFeedBucket[] = sitesSnapshot.map((site) => ({
        site,
        page: 1,
        cursor: null,
        done: false,
        status: 'active',
      }))

      const filteredSitesSet = new Set<OnlineSite>()
      const partialReady: BatchBucket[] = []
      let earlyCommitted = false
      let earlyKeys = new Set<string>()
      let earlyTimer = 0
      let earlyCommitPromise: Promise<void> | null = null
      ac.signal.addEventListener(
        'abort',
        () => {
          window.clearTimeout(earlyTimer)
          if (earlyCommitted) loadingMoreRef.current = false
        },
        { once: true }
      )

      const commitEarlyIfReady = () => {
        if (ac.signal.aborted || isManualRefresh || earlyCommitted || partialReady.length === 0) {
          return
        }
        const mergedPartial = mergeFeedBatch(partialReady, mode)
        if (mergedPartial.length === 0) return
        earlyCommitted = true
        loadingMoreRef.current = true
        const snapshotBuckets = freshBuckets.slice()
        earlyCommitPromise = (async () => {
          const overlaid = await overlayLocalStatus(mergedPartial)
          if (ac.signal.aborted) return
          earlyKeys = new Set(overlaid.map(workUid))
          bucketsRef.current = snapshotBuckets
          committedScope.current = feedScopeKey
          setClientFilteredSites(Array.from(filteredSitesSet))
          setItems(overlaid)
          setItemsScopeKey(feedScopeKey)
          setItemsViewGroupKey(viewGroupKey)
          setItemsPeriod(onlinePeriod)
          setSettledScopeKey(feedScopeKey)
          setHasMore(true)
          setLoading(false)
        })()
      }

      const batchResults: BatchBucket[] = await Promise.all(
        freshBuckets.map(async (bucket) => {
          try {
            const res = await onlineApi.feed(
              {
                site: bucket.site,
                mode,
                sort: effectiveSort,
                page: 1,
                limit: ONLINE_FEED_LIMIT,
                period: onlineTab === 'rank' ? onlinePeriod : undefined,
                q: effectiveQuery || undefined,
                expr: activeQueryExpr,
                artistId: onlineArtistId || undefined,
                artistTag: onlineArtistTag || undefined,
                relatedRemote: onlineRelated?.remote || undefined,
                parentId: onlineRelated?.parentId || undefined,
                hasChildren: onlineRelated?.hasChildren || undefined,
                relatedTags: onlineRelated?.relatedTags || undefined,
                seed: seedRef.current,
              },
              ac.signal
            )
            const filtered = filterExcluded(res.items || [])
            bucket.page =
              typeof res.nextPage === 'number' && res.nextPage > 1 ? res.nextPage : 2
            bucket.cursor = res.nextCursor ?? null
            if (res.clientFiltered) filteredSitesSet.add(bucket.site)
            if (res.exprFingerprint) setExprFingerprint(res.exprFingerprint)
            if (typeof res.catalogRevision === 'number' && res.catalogRevision > 0) {
              setCatalogRevision((prev) => Math.max(prev, res.catalogRevision!))
            }
            const canMore = res.more !== undefined ? Boolean(res.more) : Boolean(res.nextCursor)
            bucket.status =
              res.siteStatus ||
              (res.unsupported ? 'restricted' : !canMore ? 'exhausted' : 'active')
            bucket.reason = res.siteReason || undefined
            bucket.missingCids = res.missingCids
            bucket.executedBranches = res.executedBranches
            bucket.incompletePending = res.incompletePending
            bucket.nextRetryAt = res.nextRetryAt ? res.nextRetryAt * 1000 : undefined
            bucket.done = Boolean(
              res.done ||
                res.unsupported ||
                bucket.status === 'conflict' ||
                bucket.status === 'verifying_missing_tag' ||
                bucket.status === 'duplicate_cursor_paused' ||
                (!canMore && bucket.status !== 'cooling')
            )
            bucket.error =
              res.error ||
              res.siteReason ||
              (res.unsupported && bucket.site === 'pixiv' && !cfg.pixiv
                ? '此功能需要登录 Pixiv。未登录时可浏览公开日榜、周榜和月榜，以及全年龄标签搜索。'
                : undefined)
            const result = { site: bucket.site, items: filtered }
            if (!isManualRefresh && freshBuckets.length > 1 && filtered.length > 0 && !earlyCommitted) {
              partialReady.push(result)
              if (!earlyTimer) {
                earlyTimer = window.setTimeout(commitEarlyIfReady, 450)
              }
            }
            return result
          } catch (err) {
            if (!ac.signal.aborted) {
              const msg = (err as Error).message || '请求失败'
              const isCooling = /冷却|429|503/.test(msg)
              bucket.status = isCooling ? 'cooling' : 'error'
              bucket.done = !isCooling
              bucket.nextRetryAt = isCooling ? Date.now() + 8000 : undefined
              bucket.reason = msg
              bucket.error = msg
            }
            return { site: bucket.site, items: [] }
          }
        })
      )
      window.clearTimeout(earlyTimer)
      if (earlyCommitPromise) await earlyCommitPromise
      if (earlyCommitted) loadingMoreRef.current = false
      if (ac.signal.aborted) return
      setClientFilteredSites(Array.from(filteredSitesSet))
      setSiteStatuses(toSiteStatusEntries(freshBuckets))

      const freshBatch = await overlayLocalStatus(mergeFeedBatch(batchResults, mode))
      if (ac.signal.aborted) return

      if (isManualRefresh) {
        // Background manual refresh: never collapse or scramble already displayed items.
        // Preserve relative order of existing items and place brand-new works at the top
        // (VirtualMasonry compensates scroll offset when scrolled down to keep viewport anchored).
        const prevKeys = new Set(itemsRef.current.map(workUid))
        const addedCount = freshBatch.filter((w) => !prevKeys.has(workUid(w))).length
        const failures = freshBuckets.filter((b) => b.error)
        if (!freshBatch.length && failures.length) {
          showToast(failures.map((b) => b.error).join(' · '))
          setRefreshing(false)
          return
        }
        setItems((prev) => {
          const freshByKey = new Map(freshBatch.map((w) => [workUid(w), w]))
          const prevKeys = new Set(prev.map(workUid))
          const freshNew = freshBatch.filter((w) => !prevKeys.has(workUid(w)))
          const updatedPrev = filterExcluded(
            prev.map((old) => {
              const updated = freshByKey.get(workUid(old))
              return updated ? mergeRefreshedItem(old, updated) : old
            })
          )
          const merged = freshNew.length > 0 ? [...freshNew, ...updatedPrev] : updatedPrev
          saveCurrentScopeSnapshot(
            feedScopeKey,
            merged,
            bucketsRef.current,
            bucketsRef.current.some((b) => !b.done),
            false,
            Array.from(filteredSitesSet),
            viewGroupKey,
            onlinePeriod
          )
          return merged
        })

        // Keep deeper pagination progress for chronological/rank/search feeds; reset for discover new seed
        if (mode === 'discover' || bucketsRef.current.length !== freshBuckets.length) {
          bucketsRef.current = freshBuckets
        } else {
          const prevBySite = new Map(bucketsRef.current.map((b) => [b.site, b]))
          bucketsRef.current = freshBuckets.map((fb) => {
            const old = prevBySite.get(fb.site)
            if (old && !old.done && !old.error && old.page > 2) return old
            return fb
          })
        }
        setHasMore(bucketsRef.current.some((b) => !b.done))
        if (addedCount > 0) {
          showToast(`已刷新，新增 ${addedCount} 张作品`)
        } else {
          showToast('已是最新内容')
        }
        setRefreshing(false)
      } else if (earlyCommitted) {
        // Append late-arriving site results strictly to the tail so early-rendered tiles stay 100% still!
        bucketsRef.current = freshBuckets
        const nextMore = freshBuckets.some((b) => !b.done)
        const lateAdditions = freshBatch.filter((w) => !earlyKeys.has(workUid(w)))
        setItems((prev) => {
          const seen = new Set(prev.map(workUid))
          const tail = lateAdditions.filter((w) => !seen.has(workUid(w)))
          const next = tail.length > 0 ? [...prev, ...tail] : prev
          saveCurrentScopeSnapshot(
            feedScopeKey,
            next,
            freshBuckets,
            nextMore,
            false,
            Array.from(filteredSitesSet),
            viewGroupKey,
            onlinePeriod
          )
          return next
        })
        setHasMore(nextMore)
        setLoading(false)
      } else {
        bucketsRef.current = freshBuckets
        committedScope.current = feedScopeKey
        const nextMore = freshBuckets.some((b) => !b.done)
        setItems(freshBatch)
        setItemsScopeKey(feedScopeKey)
        setItemsViewGroupKey(viewGroupKey)
        setItemsPeriod(onlinePeriod)
        setSettledScopeKey(feedScopeKey)
        setHasMore(nextMore)
        saveCurrentScopeSnapshot(
          feedScopeKey,
          freshBatch,
          freshBuckets,
          nextMore,
          false,
          Array.from(filteredSitesSet),
          viewGroupKey,
          onlinePeriod
        )
        if (freshBatch.length === 0) {
          const errs = freshBuckets
            .filter((b) => b.error)
            .map((b) => `${ONLINE_SITES[b.site]}: ${b.error}`)
          if (errs.length > 0) setError(errs.join(' · '))
        }
        setLoading(false)
      }
    })()

    return () => ac.abort()
  }, [
    enabled,
    started,
    onlineTab,
    onlinePeriod,
    onlineSort,
    effectiveQuery,
    activeQueryExpr,
    onlineSiteFilter,
    onlineArtistId,
    onlineArtistTag,
    onlineRelated,
    activeSites,
    feedScopeKey,
    viewGroupKey,
    contentConfigKey,
    onlineRefreshTick,
    filterExcluded,
    overlayLocalStatus,
    saveCurrentScopeSnapshot,
    showToast,
  ])

  const loadMore = useCallback(async (opts?: { force?: boolean }) => {
    if (onlineTab === 'favorites' || onlineTab === 'history' || loadingMoreRef.current) return
    const active = bucketsRef.current.filter((b) => !b.done)
    if (active.length === 0) {
      setHasMore(false)
      setCanDeepScanMore(false)
      return
    }
    if (opts?.force) {
      emptyMoreStreakRef.current = 0
      setCanDeepScanMore(false)
    }
    const reqScope = requestScope.current
    const reqBuckets = bucketsRef.current
    loadingMoreRef.current = true
    setLoadingMore(true)
    const now = Date.now()
    let readyBuckets = opts?.force
      ? active
      : active.filter((b) => !b.nextRetryAt || b.nextRetryAt <= now)
    if (readyBuckets.length === 0) {
      const soonest = Math.min(...active.map((b) => b.nextRetryAt || now))
      const waitMs = Math.max(200, Math.min(1800, soonest - now))
      await new Promise<void>((resolve) => window.setTimeout(resolve, waitMs))
      if (requestScope.current !== reqScope || bucketsRef.current !== reqBuckets) {
        loadingMoreRef.current = false
        setLoadingMore(false)
        return
      }
      const afterWait = Date.now()
      readyBuckets = active.filter((b) => !b.done && (!b.nextRetryAt || b.nextRetryAt <= afterWait))
      if (readyBuckets.length === 0) {
        readyBuckets = active.filter((b) => !b.done)
      }
    }
    const mode = onlineRelated
      ? 'related'
      : effectiveQuery || onlineArtistId > 0 || onlineArtistTag
        ? 'search'
        : onlineTab
    const effectiveSort = mode === 'search' ? onlineSort || undefined : undefined
    try {
      const batchResults: BatchBucket[] = await Promise.all(
        readyBuckets.map(async (bucket) => {
          try {
            const res = await onlineApi.feed({
              site: bucket.site,
              mode,
              sort: effectiveSort,
              page: bucket.page,
              limit: ONLINE_FEED_LIMIT,
              period: onlineTab === 'rank' ? onlinePeriod : undefined,
              q: effectiveQuery || undefined,
              expr: activeQueryExpr,
              artistId: onlineArtistId || undefined,
              artistTag: onlineArtistTag || undefined,
              relatedRemote: onlineRelated?.remote || undefined,
              parentId: onlineRelated?.parentId || undefined,
              hasChildren: onlineRelated?.hasChildren || undefined,
              relatedTags: onlineRelated?.relatedTags || undefined,
              cursor: bucket.cursor ?? undefined,
              seed: seedRef.current,
            })
            const nextItems = filterExcluded(res.items || [])
            bucket.page =
              typeof res.nextPage === 'number' && res.nextPage > bucket.page
                ? res.nextPage
                : bucket.page + 1
            bucket.cursor = res.nextCursor ?? null
            const canMore = res.more !== undefined ? Boolean(res.more) : Boolean(res.nextCursor)
            bucket.failStreak = 0
            bucket.status =
              res.siteStatus ||
              (res.unsupported ? 'restricted' : !canMore ? 'exhausted' : 'active')
            bucket.reason = res.siteReason || undefined
            bucket.incompletePending = res.incompletePending
            bucket.nextRetryAt = res.nextRetryAt ? res.nextRetryAt * 1000 : undefined
            // Never mark a bucket done purely because client-side filters dropped all items on one page;
            // only stop when the upstream source genuinely reports no more pages.
            bucket.done = Boolean(
              res.done ||
                res.unsupported ||
                bucket.status === 'duplicate_cursor_paused' ||
                (!canMore && bucket.status !== 'cooling')
            )
            return { site: bucket.site, items: nextItems }
          } catch (err) {
            const msg = String((err as Error)?.message || '')
            const permanent = /\b(403|404|422)\b/.test(msg)
            bucket.failStreak = (bucket.failStreak || 0) + 1
            bucket.nextRetryAt = Date.now() + Math.min(3200, 1100 * bucket.failStreak)
            if (permanent || bucket.failStreak >= 4) {
              bucket.done = true
            }
            return { site: bucket.site, items: [] }
          }
        })
      )
      if (requestScope.current !== reqScope || bucketsRef.current !== reqBuckets) return
      setSiteStatuses(toSiteStatusEntries(bucketsRef.current))

      // Merge & sort ONLY the newly fetched batch, then append strictly to the tail
      const newBatch = mergeFeedBatch(batchResults, mode)
      const existingKeys = new Set(itemsRef.current.map(workUid))
      const unseenOnly = newBatch.filter((w) => !existingKeys.has(workUid(w)))
      const overlaid = await overlayLocalStatus(unseenOnly)
      if (requestScope.current !== reqScope || bucketsRef.current !== reqBuckets) return
      setSiteStatuses(toSiteStatusEntries(bucketsRef.current))

      if (overlaid.length > 0) {
        emptyMoreStreakRef.current = 0
      } else {
        emptyMoreStreakRef.current += 1
      }
      const anyUpstreamMore = bucketsRef.current.some((b) => !b.done)
      const pausedForEmptyStreak = anyUpstreamMore && emptyMoreStreakRef.current >= 8
      setCanDeepScanMore(pausedForEmptyStreak)
      setHasMore(anyUpstreamMore && !pausedForEmptyStreak)

      if (overlaid.length > 0) {
        setItems((prev) => {
          const seen = new Set(prev.map(workUid))
          const appended = overlaid.filter((m) => !seen.has(workUid(m)))
          const next = appended.length > 0 ? [...prev, ...appended] : prev
          saveCurrentScopeSnapshot(
            reqScope,
            next,
            bucketsRef.current,
            anyUpstreamMore && !pausedForEmptyStreak,
            pausedForEmptyStreak,
            clientFilteredSites,
            viewGroupKey,
            onlinePeriod
          )
          return next
        })
      }
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [
    onlineTab,
    onlinePeriod,
    onlineSort,
    effectiveQuery,
    activeQueryExpr,
    onlineArtistId,
    onlineArtistTag,
    onlineRelated,
    filterExcluded,
    overlayLocalStatus,
    clientFilteredSites,
    viewGroupKey,
    saveCurrentScopeSnapshot,
  ])

  const resolveForDownload = useCallback(async (work: OnlineWork): Promise<OnlineWork> => {
    const total = getWorkPageCount(work)
    const hasAllOriginals =
      Array.isArray(work.pages) &&
      work.pages.length >= total &&
      Boolean(work.pages[0]?.original)
    if (hasAllOriginals) return work
    return resolveOnlineWorkDetail(work)
  }, [])

  const saveWork = useCallback(
    async (work: OnlineWork, pages?: number[]) => {
      if (work.animated) {
        showToast('动态作品暂时只支持预览浏览')
        return
      }
      const key = workUid(work)
      setDownloadingKeys((prev) => new Set(prev).add(key))
      try {
        const resolved = await resolveForDownload(work)
        const total = getWorkPageCount(resolved)
        const targetPages =
          pages && pages.length > 0
            ? pages.filter((p) => p >= 0 && p < total)
            : Array.from({ length: total }, (_, i) => i)
        if (targetPages.length === 0) {
          throw new Error('请选择有效的下载页面')
        }
        await onlineApi.submitDownload({
          work: resolved,
          pages: targetPages,
          heart: false,
          redownload: Boolean(work.saved),
          selected: Boolean(pages && pages.length > 0),
        })
        void downloads.reload(key)
        showToast(
          `已加入下载队列：${resolved.title || `${ONLINE_SITES[work.site]} #${work.remote}`}`
        )
      } catch (err) {
        showToast((err as Error).message || '加入下载失败')
      } finally {
        setDownloadingKeys((prev) => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
      }
    },
    [resolveForDownload, showToast, downloads.reload]
  )

  const changingFavorites = useRef(new Set<string>())
  const toggleFavoriteWork = useCallback(
    async (work: OnlineWork) => {
      const key = workUid(work)
      if (changingFavorites.current.has(key)) return
      const nextFav = !work.favorite
      const remoteBookmark = work.site === 'pixiv' && cfg.pixiv
      changingFavorites.current.add(key)
      try {
        if (work.animated && !work.saved) {
          if (!remoteBookmark) {
            showToast('动态作品仅支持预览，暂不能加入本地收藏')
            return
          }
          await onlineApi.pixivBookmark(work.remote, nextFav)
          applyArchive(new Map([[key, { favorite: nextFav }]]))
          showToast(nextFav ? '已在 Pixiv 收藏' : '已取消 Pixiv 收藏')
          return
        }
        if (nextFav && !work.saved) {
          const resolved = await resolveForDownload(work)
          const pages = Array.from({ length: getWorkPageCount(resolved) }, (_, i) => i)
          await onlineApi.submitDownload({ work: resolved, pages, heart: true })
          void downloads.reload(key)
          showToast('已加入下载队列，入库后将自动收藏')
        } else {
          // downloads/heart only updates queued pages. Already imported pages
          // need the host transaction even when the queue has been cleared.
          await onlineApi.heartDownload(work.site, work.remote, nextFav)
          await onlineApi.setArchivedFavorite(work.site, work.remote, nextFav)
          archiveChanged()
          await syncArchive(new Set([key]))
          showToast(nextFav ? '已收藏' : '已取消收藏')
        }
        if (remoteBookmark) {
          void onlineApi.pixivBookmark(work.remote, nextFav)
            .catch(() => showToast('Pixiv 收藏同步失败，请检查账号与网络'))
        }
      } catch (err) {
        showToast((err as Error).message || '收藏操作失败')
      } finally {
        changingFavorites.current.delete(key)
      }
    },
    [cfg.pixiv, resolveForDownload, showToast, downloads.reload, applyArchive, archiveChanged, syncArchive]
  )

  const isHistoryTab = onlineTab === 'history'
  const isPendingSession = !started && !needsConsent && !error
  // Synchronous in-memory scope cache hit prevents 1-frame skeleton flash and VirtualMasonry unmount on Back / tab switches!
  const cachedScopeHit =
    !isHistoryTab && enabled && started && lastRefreshTickRef.current === onlineRefreshTick
      ? scopeCacheRef.current.get(feedScopeKey)
      : undefined
  const warmScopeHit =
    cachedScopeHit && cachedScopeHit.configKey === contentConfigKey && cachedScopeHit.items.length > 0
      ? cachedScopeHit
      : null
  const useWarmScope = Boolean(warmScopeHit && itemsScopeKey !== feedScopeKey)

  const isCrossTabLoading =
    !isHistoryTab && enabled && started && !useWarmScope && itemsViewGroupKey !== viewGroupKey
  const isScopeTransitioning = isCrossTabLoading
  const effectiveLoading = isHistoryTab
    ? false
    : useWarmScope
      ? false
      : loading ||
        (enabled && isPendingSession) ||
        isCrossTabLoading ||
        (enabled && started && settledScopeKey !== feedScopeKey)

  const loadingKind: OnlineLoadingKind = !enabled || isHistoryTab
    ? 'idle'
    : refreshing
      ? 'refresh'
      : effectiveLoading
        ? isCrossTabLoading || items.length === 0
          ? 'cold'
          : onlineTab === 'rank' && itemsPeriod !== onlinePeriod
            ? 'period'
            : 'filter'
        : 'idle'

  // Recover a single cooling / error / missing-tag site without disturbing normal sites' scroll or items (§5.3 / §8.2 #8)
  const retrySite = useCallback(
    async (targetSite: OnlineSite) => {
      const reqScope = requestScope.current
      const bucket = bucketsRef.current.find((b) => b.site === targetSite)
      if (!bucket) return
      const mode = onlineRelated
        ? 'related'
        : effectiveQuery || onlineArtistId > 0 || onlineArtistTag
          ? 'search'
          : onlineTab
      const effectiveSort = mode === 'search' ? onlineSort || undefined : undefined
      try {
        const res = await onlineApi.feed({
          site: targetSite,
          mode,
          sort: effectiveSort,
          page: bucket.status === 'verifying_missing_tag' ? 1 : bucket.page,
          limit: ONLINE_FEED_LIMIT,
          period: onlineTab === 'rank' ? onlinePeriod : undefined,
          q: effectiveQuery || undefined,
          expr: activeQueryExpr,
          artistId: onlineArtistId || undefined,
          artistTag: onlineArtistTag || undefined,
          cursor: bucket.status === 'verifying_missing_tag' ? undefined : bucket.cursor ?? undefined,
          seed: seedRef.current,
        })
        if (requestScope.current !== reqScope) return
        const filtered = filterExcluded(res.items || [])
        const canMore = res.more !== undefined ? Boolean(res.more) : Boolean(res.nextCursor)
        bucket.page = typeof res.nextPage === 'number' ? res.nextPage : bucket.page + 1
        bucket.cursor = res.nextCursor ?? null
        bucket.status = res.siteStatus || (canMore ? 'active' : 'exhausted')
        bucket.reason = res.siteReason || undefined
        bucket.missingCids = res.missingCids
        bucket.nextRetryAt = res.nextRetryAt ? res.nextRetryAt * 1000 : undefined
        bucket.done = Boolean(res.done || res.unsupported || (!canMore && bucket.status !== 'cooling'))
        bucket.error = res.error
        if (typeof res.catalogRevision === 'number') {
          setCatalogRevision((prev) => Math.max(prev, res.catalogRevision!))
        }
        setSiteStatuses(toSiteStatusEntries(bucketsRef.current))
        setHasMore(bucketsRef.current.some((b) => !b.done))
        if (filtered.length > 0) {
          const existing = new Set(itemsRef.current.map(workUid))
          const fresh = filtered.filter((w) => !existing.has(workUid(w)))
          const overlaid = await overlayLocalStatus(fresh)
          if (requestScope.current !== reqScope) return
          if (overlaid.length > 0) {
            setItems((prev) => {
              const seen = new Set(prev.map(workUid))
              const add = overlaid.filter((w) => !seen.has(workUid(w)))
              return add.length > 0 ? [...prev, ...add] : prev
            })
          }
        }
      } catch (err) {
        bucket.reason = (err as Error).message || '重试失败'
        setSiteStatuses(toSiteStatusEntries(bucketsRef.current))
      }
    },
    [
      onlineRelated,
      effectiveQuery,
      activeQueryExpr,
      onlineArtistId,
      onlineArtistTag,
      onlineTab,
      onlineSort,
      onlinePeriod,
      filterExcluded,
      overlayLocalStatus,
    ]
  )

  // Reactive Stage 3 watcher: when any site is `verifying_missing_tag`, watch `catalogRevision`
  // and automatically re-query ONLY the resolved site without disturbing other sites!
  const verifyingSitesKey = useMemo(
    () =>
      siteStatuses
        .filter((s) => s.status === 'verifying_missing_tag')
        .map((s) => s.site)
        .join(','),
    [siteStatuses]
  )
  useEffect(() => {
    if (!enabled || !started || !verifyingSitesKey) return
    const sitesToWatch = verifyingSitesKey.split(',').filter(Boolean) as OnlineSite[]
    let polls = 0
    const timer = window.setInterval(async () => {
      polls += 1
      if (polls > 8) {
        window.clearInterval(timer)
        return
      }
      try {
        const st = await onlineApi.tagsStatus()
        if (st.catalogRevision > catalogRevision) {
          setCatalogRevision(st.catalogRevision)
          for (const s of sitesToWatch) {
            void retrySite(s)
          }
          window.clearInterval(timer)
        }
      } catch {
        // ignore transient poll error
      }
    }, 1800)
    return () => window.clearInterval(timer)
  }, [enabled, started, verifyingSitesKey, catalogRevision, retrySite])

  const relatedIndexRef = useRef<OnlineRelatedIndex | null>(null)
  if (!relatedIndexRef.current) {
    relatedIndexRef.current = new OnlineRelatedIndex()
  }

  const effectiveItems = isHistoryTab
    ? historyItems
    : useWarmScope
      ? filterExcluded(warmScopeHit!.items)
      : isCrossTabLoading
        ? []
        : items

  useEffect(() => {
    relatedIndexRef.current?.syncWorks(effectiveItems)
  }, [effectiveItems])

  return {
    cfg,
    setCfg,
    isExcluded,
    started,
    needsConsent,
    noRankingSource: activeSites.length === 0,
    confirmConsent,
    items: effectiveItems,
    itemsScopeKey: `online|${isHistoryTab || useWarmScope || isCrossTabLoading ? feedScopeKey : itemsScopeKey || feedScopeKey}`,
    isCrossTabLoading,
    isScopeTransitioning,
    loading: effectiveLoading,
    loadingKind,
    refreshing: isHistoryTab ? false : refreshing,
    loadingMore: isHistoryTab ? false : loadingMore,
    hasMore: isHistoryTab || isCrossTabLoading ? false : useWarmScope ? warmScopeHit!.hasMore : hasMore,
    canDeepScanMore: isHistoryTab || isCrossTabLoading ? false : useWarmScope ? warmScopeHit!.canDeepScanMore : canDeepScanMore,
    clientFilteredSites: useWarmScope ? warmScopeHit!.clientFilteredSites : clientFilteredSites,
    siteStatuses: isHistoryTab ? [] : siteStatuses,
    retrySite,
    exprFingerprint,
    activeQueryExpr,
    relatedIndex: relatedIndexRef.current,
    error: isHistoryTab ? '' : error,
    downloads,
    recoverHistoryMedia,
    downloadingKeys: new Set([...submitting, ...downloads.busyKeys]),
    feedScopeKey,
    loadMore,
    saveWork,
    toggleFavoriteWork,
  }
}
