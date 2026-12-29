import type { OnlineTagItem, TagCover } from '@/lib/api/types'

export interface OnlineTagCatalogSnapshot {
  items: OnlineTagItem[]
  page: number
  hasMore: boolean
  error: string
}

export type ResolvedCoverResult = TagCover | 'missing'

const MAX_CATALOG_KEYS = 64
const MAX_COVER_KEYS = 6000

const catalogCache = new Map<string, OnlineTagCatalogSnapshot>()
const coverCache = new Map<string, ResolvedCoverResult>()
let sessionEpoch = 0
const listeners = new Set<() => void>()

function normCoverTagId(tagId: string): string {
  return tagId.trim().toLowerCase().replace(/\s+/g, '_')
}

export function getOnlineTagSessionEpoch(): number {
  return sessionEpoch
}

export function subscribeOnlineTagSessionReset(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function getCachedOnlineTagCatalog(key: string): OnlineTagCatalogSnapshot | undefined {
  return catalogCache.get(key)
}

export function setCachedOnlineTagCatalog(key: string, snap: OnlineTagCatalogSnapshot): void {
  catalogCache.delete(key)
  catalogCache.set(key, snap)
  if (catalogCache.size > MAX_CATALOG_KEYS) {
    const oldest = catalogCache.keys().next().value
    if (oldest) catalogCache.delete(oldest)
  }
}

/**
 * Session-locked cover lookup keyed by (contentScopeKey, normalized tagId) so
 * the same tag ALWAYS displays the exact same cover across All/Categories,
 * site views, tag selection toggles, and panel open/close cycles.
 */
export function getCachedOnlineTagCover(
  scopeKey: string,
  tagSite: string | undefined,
  tagId: string
): ResolvedCoverResult | undefined {
  const normId = normCoverTagId(tagId)
  return (
    coverCache.get(`${scopeKey}|${normId}`) ??
    coverCache.get(`${scopeKey}|${tagSite || ''}|${normId}`)
  )
}

export function setCachedOnlineTagCover(
  scopeKey: string,
  tagSite: string | undefined,
  tagId: string,
  value: ResolvedCoverResult,
  { overwriteExisting = false }: { overwriteExisting?: boolean } = {}
): void {
  const normId = normCoverTagId(tagId)
  if (!normId) return
  const primaryKey = `${scopeKey}|${normId}`
  const existing = coverCache.get(primaryKey)
  // Never downgrade or overwrite an already-locked valid cover during the session
  if (!overwriteExisting && existing && existing !== 'missing') {
    return
  }
  coverCache.delete(primaryKey)
  coverCache.set(primaryKey, value)
  if (tagSite) {
    const siteKey = `${scopeKey}|${tagSite}|${normId}`
    coverCache.delete(siteKey)
    coverCache.set(siteKey, value)
  }
  while (coverCache.size > MAX_COVER_KEYS) {
    const oldest = coverCache.keys().next().value
    if (oldest) coverCache.delete(oldest)
    else break
  }
}

/**
 * Clears session-cached online tag lists and cover resolutions.
 * Only called on explicit user refresh or content/route/account config changes,
 * never on drawer open/close or tab switching.
 */
export function invalidateOnlineTagSessionCache(): void {
  catalogCache.clear()
  coverCache.clear()
  sessionEpoch += 1
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // isolate subscriber error
    }
  }
}
