import { apiPost } from './client'
import { invalidateOnlineTagSessionCache } from '@/modules/search/onlineTagSessionCache'
import type {
  DownloadTask,
  OnlineConfig,
  OnlineQueryExpr,
  OnlineSite,
  OnlineSiteFeedStatusKind,
  OnlineSort,
  OnlineTagItem,
  OnlineWork,
  RankPeriod,
  RatingTier,
  TagCover,
} from './types'

export const ONLINE_SITES: Record<OnlineSite, string> = {
  pixiv: 'Pixiv',
  danbooru: 'Danbooru',
  yandere: 'Yande.re',
  safebooru: 'Safebooru',
}

export const ONLINE_SITE_DESCRIPTIONS: Record<OnlineSite, string> = {
  pixiv: '可浏览公开榜单；登录后可看推荐、最新和画师作品，也可搜索',
  danbooru: '热门插画，支持多标签搜索与评分排序',
  yandere: '高分辨率插画，支持标签检索与榜单',
  safebooru: '仅全年龄作品，支持多标签搜索',
}

export const RATING_TIERS: Array<[RatingTier, string]> = [
  ['general', '全年龄'],
  ['r18', '成人（R-18）'],
  ['r18g', '血腥（R-18G）'],
]

export const PIXIV_POPULAR_ORDER_CHOICES = [
  ['popular_desc', '综合人气'],
  ['popular_male_desc', '男性向热门'],
  ['popular_female_desc', '女性向热门'],
] as const

export const PIXIV_MIN_BOOKMARKS_CHOICES = [
  [0, '不限收藏'],
  [100, '100+ 收藏'],
  [500, '500+ 收藏'],
  [1000, '1,000+ 收藏'],
  [5000, '5,000+ 收藏'],
  [10000, '10,000+ 收藏'],
] as const

export const PIXIV_SEARCH_DURATION_CHOICES = [
  ['', '全部时间'],
  ['within_last_day', '近 1 天'],
  ['within_last_week', '近 1 周'],
  ['within_last_month', '近 1 个月'],
  ['within_last_half_year', '近半年'],
  ['within_last_year', '近 1 年'],
] as const

export const RATING_ORDER: RatingTier[] = ['general', 'r18', 'r18g']

export function normRatings(cfg?: OnlineConfig | null): RatingTier[] {
  if (Array.isArray(cfg?.ratings) && cfg.ratings.length > 0) {
    const set = new Set<RatingTier>()
    for (const raw of cfg.ratings as string[]) {
      if (raw === 'general') set.add('general')
      else if (raw === 'sensitive' || raw === 'questionable' || raw === 'r18') set.add('r18')
      else if (raw === 'r18g') set.add('r18g')
    }
    if (set.size > 0) return RATING_ORDER.filter((x) => set.has(x))
  }
  const legacy = cfg?.rating
  if (legacy === 'strict' || legacy === 'nonExplicit' || legacy === 'general') return ['general']
  if (legacy === 'adult') return ['r18', 'r18g']
  return [...RATING_ORDER]
}

export function onlineMediaUrl(key?: string | null): string {
  if (!key) return ''
  if (
    key.startsWith('/') ||
    key.startsWith('http://') ||
    key.startsWith('https://') ||
    key.startsWith('blob:') ||
    key.startsWith('data:')
  ) {
    return key
  }
  return `/desktop/online/media/${key}`
}

export function onlineMotionUrl(key?: string | null): string {
  return key ? `/desktop/online/motion/${key}` : ''
}

export function onlineUgoiraUrl(remote: string): string {
  return `/desktop/online/ugoira/${encodeURIComponent(remote)}`
}

export function getWorkPageCount(work?: OnlineWork | null): number {
  if (!work) return 1
  return Math.max(
    1,
    Number(work.total) || 0,
    Number(work.pageCount) || 0,
    work.pages?.length || 0
  )
}

export function getWorkAuthor(work?: OnlineWork | null): string {
  if (!work) return ''
  return (work.author || work.artist || '').trim()
}

export function getWorkArtistId(work?: OnlineWork | null): number {
  if (!work) return 0
  const n = Number(work.artistId)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function getWorkMotionHandle(work?: OnlineWork | null): string {
  if (!work) return ''
  return (work.motion || work.motionKey || '').trim()
}

export function getWorkThumbSrc(work?: OnlineWork | null): string {
  if (!work) return ''
  if (work.localThumbUrl) return work.localThumbUrl
  return onlineMediaUrl(work.thumb || work.pages?.[0]?.preview || work.preview || work.sample)
}

export function getWorkThumbFallbackSrc(work?: OnlineWork | null): string {
  if (!work || work.localThumbUrl) return ''
  return onlineMediaUrl(work.thumbFallback)
}

export function getWorkPageUrls(
  work: OnlineWork,
  pageIdx = 0
): { thumb: string; preview: string; original: string; width: number; height: number } {
  const pg = work.pages?.[pageIdx] || work.pages?.[0]
  if (work.localThumbUrl && !pg?.preview && !pg?.original) {
    return {
      thumb: work.localThumbUrl,
      preview: work.localPreviewUrl || work.localThumbUrl,
      original: work.localOriginalUrl || work.localPreviewUrl || work.localThumbUrl,
      width: work.width,
      height: work.height,
    }
  }
  const thumb = onlineMediaUrl(pg?.thumb || pg?.preview || work.thumb || work.preview || work.sample)
  const preview = onlineMediaUrl(pg?.preview || pg?.sample || work.preview || work.sample || work.thumb)
  const original = onlineMediaUrl(
    pg?.original || pg?.hd || pg?.preview || pg?.sample || work.original || work.sample || work.preview || work.thumb
  )
  return {
    thumb,
    preview: preview || thumb,
    original: original || preview || thumb,
    width: (pg?.width && pg.width > 0 ? pg.width : work.width) || 1,
    height: (pg?.height && pg.height > 0 ? pg.height : work.height) || 1,
  }
}

const RATING_SEVERITY: Record<string, number> = {
  '': 0,
  unknown: 0,
  general: 1,
  g: 1,
  safe: 1,
  sensitive: 4,
  questionable: 4,
  q: 4,
  explicit: 4,
  e: 4,
  r18: 4,
}

const BADGE_SEVERITY: Record<string, number> = {
  '': 0,
  questionable: 1,
  R18: 2,
  R18G: 3,
}

function mergeMonotonicRating(prevRating?: string, fullRating?: string): string | undefined {
  const p = String(prevRating || '').trim().toLowerCase()
  const f = String(fullRating || '').trim().toLowerCase()
  const ps = RATING_SEVERITY[p] ?? 0
  const fs = RATING_SEVERITY[f] ?? 0
  if (fs > ps) return fullRating
  if (ps > fs) return prevRating
  return fullRating || prevRating
}

function mergeMonotonicBadge(prevBadge?: string, fullBadge?: string): string | undefined {
  const ps = BADGE_SEVERITY[String(prevBadge || '')] ?? 0
  const fs = BADGE_SEVERITY[String(fullBadge || '')] ?? 0
  if (fs > ps) return fullBadge
  if (ps > fs) return prevBadge
  return fullBadge || prevBadge
}

/**
 * Safely merges `/desktop/online/detail` onto an existing feed `OnlineWork`.
 * Critical: Public Pixiv `/ajax/illust/{id}/pages` detail returns `tags: []`,
 * empty `author`, placeholder `#id` title, and `width: 0`. Never overwrite
 * rich feed metadata or tags with empty/placeholder detail values!
 */
export function mergeOnlineWorkDetail(
  prev: OnlineWork | null | undefined,
  full: OnlineWork
): OnlineWork {
  if (!prev) return full
  if (prev.site !== full.site || prev.remote !== full.remote) return prev
  const hasPrevTitle = Boolean(prev.title && !prev.title.startsWith('#'))
  const isPlaceholderTitle = Boolean(full.title && full.title === `#${full.remote}`)
  const mergedTags =
    Array.isArray(full.tags) && full.tags.length > 0
      ? full.tags
      : Array.isArray(prev.tags) && prev.tags.length > 0
        ? prev.tags
        : full.tags || prev.tags || []

  const prevAuthor = getWorkAuthor(prev)
  const fullAuthor = getWorkAuthor(full)
  const mergedAuthor = fullAuthor || prevAuthor
  const mergedArtistId = getWorkArtistId(full) || getWorkArtistId(prev)
  const mergedTotal = Math.max(getWorkPageCount(prev), getWorkPageCount(full))

  return {
    ...prev,
    ...full,
    title: hasPrevTitle && isPlaceholderTitle ? prev.title : full.title || prev.title,
    author: mergedAuthor || undefined,
    artist: mergedAuthor || undefined,
    artistId: mergedArtistId > 0 ? String(mergedArtistId) : prev.artistId,
    artistTag: full.artistTag || prev.artistTag,
    parentId: full.parentId || prev.parentId,
    hasChildren: Boolean(full.hasChildren || prev.hasChildren),
    width: prev.width > 1 ? prev.width : full.width,
    height: prev.height > 1 ? prev.height : full.height,
    // Keep the already-rendered feed thumbnail URL locked on detail hydration so
    // preview cards never swap aspect/crop renditions (e.g. Pixiv small vs master1200).
    thumb: prev.thumb || full.thumb,
    thumbFallback: prev.thumb ? prev.thumbFallback || full.thumbFallback : full.thumbFallback || prev.thumbFallback,
    total: mergedTotal,
    pageCount: mergedTotal,
    pages: Array.isArray(full.pages) && full.pages.length > 0 ? full.pages : prev.pages,
    tags: mergedTags,
    siteTags: full.siteTags?.length ? full.siteTags : prev.siteTags,
    animated: Boolean(full.animated || prev.animated),
    motion: full.motion || prev.motion,
    motionKind: full.motionKind || prev.motionKind,
    rating: mergeMonotonicRating(prev.rating, full.rating),
    contentBadge: mergeMonotonicBadge(prev.contentBadge, full.contentBadge),
    gore: Boolean(full.gore || prev.gore),
    ai: Boolean(full.ai || prev.ai),
    popularity: Math.max(Number(full.popularity) || 0, Number(prev.popularity) || 0) || undefined,
    time: Number(full.time) || Number(prev.time) || undefined,
    // Always preserve local archive status overlay
    saved: prev.saved ?? full.saved,
    savedPages: prev.savedPages ?? full.savedPages,
    favorite: prev.favorite ?? full.favorite,
    partialFavorite: prev.partialFavorite ?? full.partialFavorite,
    localWorkId: prev.localWorkId ?? full.localWorkId,
    localPhotoId: prev.localPhotoId ?? full.localPhotoId,
    localThumbUrl: prev.localThumbUrl ?? full.localThumbUrl,
    localPreviewUrl: prev.localPreviewUrl ?? full.localPreviewUrl,
    localOriginalUrl: prev.localOriginalUrl ?? full.localOriginalUrl,
  }
}

export function onlineCall<T>(op: string, data: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  return apiPost<T>(`/desktop/online/${op}`, data, { signal })
}

type OnlineDetailListener = (work: OnlineWork) => void

const ONLINE_DETAIL_CACHE_MAX = 80
const onlineDetailCache = new Map<string, OnlineWork>()
const inflightDetailMap = new Map<string, Promise<OnlineWork>>()
const onlineDetailListeners = new Map<string, Set<OnlineDetailListener>>()
const rememberedWorkPages = new Map<string, number>()
const rememberedPageListeners = new Map<string, Set<(pageIdx: number) => void>>()

export function onlineWorkCacheKey(site: string, remote: string): string {
  return `${site}-${remote}`
}

export function getCachedOnlineDetail(site: string, remote: string): OnlineWork | undefined {
  return onlineDetailCache.get(onlineWorkCacheKey(site, remote))
}

function notifyOnlineDetail(key: string, work: OnlineWork): void {
  const listeners = onlineDetailListeners.get(key)
  if (!listeners || listeners.size === 0) return
  for (const fn of listeners) {
    try {
      fn(work)
    } catch {
      // keep individual subscriber failures isolated
    }
  }
}

export function storeOnlineWorkDetail(work: OnlineWork): OnlineWork {
  const key = onlineWorkCacheKey(work.site, work.remote)
  const existing = onlineDetailCache.get(key)
  const merged = existing ? mergeOnlineWorkDetail(existing, work) : work
  onlineDetailCache.delete(key)
  onlineDetailCache.set(key, merged)
  if (onlineDetailCache.size > ONLINE_DETAIL_CACHE_MAX) {
    const oldest = onlineDetailCache.keys().next().value
    if (oldest) onlineDetailCache.delete(oldest)
  }
  notifyOnlineDetail(key, merged)
  return merged
}

export function subscribeOnlineDetail(
  site: string,
  remote: string,
  listener: OnlineDetailListener
): () => void {
  const key = onlineWorkCacheKey(site, remote)
  let set = onlineDetailListeners.get(key)
  if (!set) {
    set = new Set()
    onlineDetailListeners.set(key, set)
  }
  set.add(listener)
  return () => {
    const cur = onlineDetailListeners.get(key)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) onlineDetailListeners.delete(key)
  }
}

export function rememberWorkPage(workKey: string, pageIdx: number): void {
  if (!workKey) return
  const next = Math.max(0, pageIdx)
  const prev = rememberedWorkPages.get(workKey)
  rememberedWorkPages.set(workKey, next)
  if (rememberedWorkPages.size > 400) {
    const oldest = rememberedWorkPages.keys().next().value
    if (oldest) rememberedWorkPages.delete(oldest)
  }
  if (prev !== next) {
    const listeners = rememberedPageListeners.get(workKey)
    if (listeners && listeners.size > 0) {
      for (const fn of listeners) {
        try {
          fn(next)
        } catch {
          // isolate subscriber error
        }
      }
    }
  }
}

export function getRememberedWorkPage(workKey: string): number {
  return rememberedWorkPages.get(workKey) ?? 0
}

export function subscribeRememberedWorkPage(
  workKey: string,
  listener: (pageIdx: number) => void
): () => void {
  if (!workKey) return () => {}
  let set = rememberedPageListeners.get(workKey)
  if (!set) {
    set = new Set()
    rememberedPageListeners.set(workKey, set)
  }
  set.add(listener)
  return () => {
    const cur = rememberedPageListeners.get(workKey)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) rememberedPageListeners.delete(workKey)
  }
}

/**
 * Shared cached & in-flight deduplicated `/desktop/online/detail` resolver.
 * Used by OnlineWorkCard (hover prefetch & right-click page turn), PhotoViewer, and downloads.
 */
export async function resolveOnlineWorkDetail(
  work: OnlineWork,
  signal?: AbortSignal
): Promise<OnlineWork> {
  const key = onlineWorkCacheKey(work.site, work.remote)
  const total = getWorkPageCount(work)
  const cached = onlineDetailCache.get(key)
  if (
    cached &&
    Array.isArray(cached.pages) &&
    cached.pages.length >= total &&
    (cached.animated || Boolean(cached.pages[0]?.original))
  ) {
    return mergeOnlineWorkDetail(work, cached)
  }

  let prom = inflightDetailMap.get(key)
  if (!prom) {
    prom = onlineApi
      .detail(work.site, work.remote)
      .then((full) => {
        const detail = mergeOnlineWorkDetail(work, full)
        return inflightDetailMap.get(key) === prom ? storeOnlineWorkDetail(detail) : detail
      })
      .finally(() => {
        if (inflightDetailMap.get(key) === prom) inflightDetailMap.delete(key)
      })
    inflightDetailMap.set(key, prom)
  }

  const resolved = await prom
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return mergeOnlineWorkDetail(work, resolved)
}

export interface LocalArtworkStatusEntry {
  id?: string
  version?: number
  workId?: number
  favorite?: boolean
  partialFavorite?: boolean
  saved?: number[]
}

export interface OnlineDownloadTask extends Omit<DownloadTask, 'done' | 'failed'> {
  page?: number
  done?: number
  failed?: number
  selected?: boolean
  unfetchable?: boolean
  existing?: string | null
  workId?: number | null
}

export function isBusyDownloadState(state?: string): boolean {
  return (
    state === 'waiting' ||
    state === 'downloading' ||
    state === 'verifying' ||
    state === 'importing' ||
    state === 'running' ||
    state === 'queued'
  )
}

export type DownloadControlAction =
  | 'pause'
  | 'resume'
  | 'skip'
  | 'retry'
  | 'force'
  | 'redownload'

export const onlineApi = {
  getConfig: () => onlineCall<OnlineConfig>('config', {}),
  saveConfig: async (patch: Record<string, unknown>) => {
    const next = await onlineCall<OnlineConfig>('config', { ...patch, save: true })
    // Engine::update drops media handles on changes to routing or content
    // settings. Never let cached detail overwrite fresh page URLs afterwards.
    const light = [
      'hoverMotion',
      'pixivPremium',
      'pixivPopularOrder',
      'pixivMinBookmarks',
      'pixivSearchDuration',
      'excludedTags',
      'excludedTagRules',
      'addExcludedTag',
      'removeExcludedTag',
      'addExcludedRule',
      'removeExcludedRule',
      'toggleBookmarkedTag',
    ]
    if (Object.keys(patch).some((key) => !light.includes(key))) {
      onlineDetailCache.clear()
      inflightDetailMap.clear()
      invalidateOnlineTagSessionCache()
      window.dispatchEvent(new Event('imtage-online-media-reset'))
    } else if ('pixivPremium' in patch) {
      invalidateOnlineTagSessionCache()
    }
    return next
  },
  pickRoot: () => onlineCall<OnlineConfig & { cancelled?: boolean }>('config', { pick: true }),
  startSession: (consent = true) => onlineCall<OnlineConfig>('session/start', { consent }),
  cancelSession: () => onlineCall<Record<string, unknown>>('session/cancel', {}),
  feed: (params: {
    site: string
    mode: string
    sort?: OnlineSort
    page?: number
    period?: RankPeriod
    q?: string
    expr?: OnlineQueryExpr
    artistId?: number
    artistTag?: string
    relatedRemote?: string
    parentId?: number
    hasChildren?: boolean
    relatedTags?: string[]
    cursor?: string | number | null
    seed?: string
    limit?: number
  }, signal?: AbortSignal) =>
    onlineCall<{
      items?: OnlineWork[]
      more?: boolean
      public?: boolean
      unsupported?: boolean
      nextPage?: number
      nextCursor?: string | number | null
      scannedPages?: number
      clientFiltered?: boolean
      serverTagLimit?: number
      siteStatus?: OnlineSiteFeedStatusKind
      siteReason?: string
      matchedGroups?: number
      totalGroups?: number
      coverageReason?: string
      filteredBy?: string[]
      conflicts?: string[]
      missingCids?: string[]
      executedBranches?: string[]
      incompletePending?: number
      catalogRevision?: number
      exprFingerprint?: string
      nextRetryAt?: number | null
      done?: boolean
      error?: string
    }>('feed', params as Record<string, unknown>, signal),
  detail: (site: OnlineSite, remote: string, signal?: AbortSignal) =>
    onlineCall<OnlineWork>('detail', { site, remote }, signal),
  suggest: (
    q: string,
    opts?: { category?: string; site?: string; sites?: string[]; limit?: number },
    signal?: AbortSignal
  ) =>
    onlineCall<OnlineTagItem[]>(
      'suggest',
      { q, ...(opts || {}) },
      signal
    ),
  tagsResolve: (
    items: Array<{ cid?: string; id?: string; raw?: string; name?: string; site?: string }>,
    includeHyponyms = false,
    signal?: AbortSignal
  ) =>
    onlineCall<{
      resolved: Array<{
        input: Record<string, unknown>
        matches: OnlineTagItem[]
        hyponyms?: OnlineTagItem[]
      }>
      catalogRevision: number
      baseRevision?: string
    }>('tags/resolve', { items, includeHyponyms }, signal),
  tagsVerify: (
    cid: string,
    site: OnlineSite,
    opts?: { candidates?: string[]; forceRefresh?: boolean },
    signal?: AbortSignal
  ) =>
    onlineCall<{
      cid: string
      site: string
      checked: number
      verifiedTerms: string[]
      catalogRevision: number
      errors: string[]
    }>('tags/verify', { cid, site, ...(opts || {}) }, signal),
  mappingStatus: (site: OnlineSite, missingCids: string[], signal?: AbortSignal) =>
    onlineCall<{ pending: boolean; resolved: boolean }>('tags/status', { site, missingCids }, signal),
  tagsStatus: (signal?: AbortSignal) =>
    onlineCall<{
      loaded: boolean
      catalogRevision: number
      baseRevision: string
      visibility: string
      integrity: Record<string, unknown>
      completionQueue: Record<string, unknown>
      siteCooling: Record<string, number>
    }>('tags/status', {}, signal),
  tags: (params: {
    site?: string
    category?: string
    q?: string
    sort?: 'count' | 'name'
    page?: number
    limit?: number
    forceRefresh?: boolean
    contextTags?: string[]
  }, signal?: AbortSignal) =>
    onlineCall<{
      items?: OnlineTagItem[]
      more?: boolean
      catalogRevision?: number
      errors?: Array<{ site: string; error: string }>
    }>('tags', params as Record<string, unknown>, signal),
  refreshTags: () => onlineCall<{ ok: boolean; catalogRevision?: number }>('tags/refresh', {}),
  tagCovers: (
    items: Array<OnlineTagItem & { key: string }>,
    site: string,
    signal?: AbortSignal,
    exprFingerprint?: string
  ) =>
    onlineCall<{ covers: Record<string, TagCover>; misses?: string[] }>(
      'tags/covers',
      { items, site, ...(exprFingerprint ? { exprFingerprint } : {}) },
      signal
    ),
  tasteEvent: (payload: Record<string, unknown>) =>
    onlineCall<{ ok: boolean }>('taste/event', payload),
  pixivBookmark: (remote: string, value: boolean) =>
    onlineCall<{ ok: boolean }>('pixiv/bookmark', { remote, value }),
  refreshPixivProfile: () => onlineCall<OnlineConfig>('pixiv/refresh-profile', {}),
  listDownloads: async (): Promise<{ tasks: OnlineDownloadTask[] }> => {
    const res = await onlineCall<{ tasks?: OnlineDownloadTask[]; items?: OnlineDownloadTask[] }>(
      'downloads/list',
      {}
    )
    const tasks = Array.isArray(res?.tasks)
      ? res.tasks
      : Array.isArray(res?.items)
        ? res.items
        : []
    return { tasks }
  },
  submitDownload: (payload: {
    work: OnlineWork
    pages: number[]
    heart?: boolean
    redownload?: boolean
    selected?: boolean
  }) => onlineCall<{ ok?: boolean; id?: string }>('downloads/submit', payload as Record<string, unknown>),
  heartDownload: (site: OnlineSite, remote: string, value: boolean) =>
    onlineCall<{ ok?: boolean }>('downloads/heart', { site, remote, value }),
  setArchivedFavorite: (site: OnlineSite, remote: string, value: boolean) =>
    apiPost<{ changed: boolean }>('/v1/admin/artwork', { op: 'sync_favorite', site, remote, value }),
  controlDownload: (action: DownloadControlAction, id?: string) =>
    onlineCall<Record<string, unknown>>(`downloads/${action}`, id ? { id } : {}),
  clearCompletedDownloads: () => onlineCall<{ ok?: boolean }>('downloads/clear', {}),
  retryFailedDownloads: () => onlineCall<{ ok?: boolean; retried?: number }>('downloads/retry-failed', {}),
  clearDownloadIssues: () =>
    onlineCall<{
      ok?: boolean
      cleared?: number
      duplicates?: number
      unfetchable?: number
      keptRetryable?: number
    }>('downloads/clear-issues', {}),
  localArtworkStatus: (keys: Array<{ site: string; remote: string }>) =>
    apiPost<Array<LocalArtworkStatusEntry | null>>('/v1/admin/artwork', { op: 'status', keys }),
  localOnlineFavorites: (site?: string, q?: string) =>
    apiPost<{ items?: Record<string, unknown>[] }>('/v1/admin/artwork', {
      op: 'favorites',
      site: site || '',
      q: q || '',
    }),
}
