import type { OnlineTagItem, TagCover } from '@/lib/api/types'

export interface OnlineTagCatalogSnapshot {
  items: OnlineTagItem[]
  page: number
  hasMore: boolean
  error: string
}

export type ResolvedCoverResult = TagCover | 'missing'

const MAX_CATALOG_KEYS = 48
const MAX_COVER_KEYS = 4000

const catalogCache = new Map<string, OnlineTagCatalogSnapshot>()
const coverCache = new Map<string, ResolvedCoverResult>()
let sessionEpoch = 0
const listeners = new Set<() => void>()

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

export function getCachedOnlineTagCover(
  scopeKey: string,
  tagSite: string | undefined,
  tagId: string
): ResolvedCoverResult | undefined {
  return coverCache.get(`${scopeKey}|${tagSite || ''}|${tagId}`)
}

export function setCachedOnlineTagCover(
  scopeKey: string,
  tagSite: string | undefined,
  tagId: string,
  value: ResolvedCoverResult
): void {
  const k = `${scopeKey}|${tagSite || ''}|${tagId}`
  coverCache.delete(k)
  coverCache.set(k, value)
  if (coverCache.size > MAX_COVER_KEYS) {
    const oldest = coverCache.keys().next().value
    if (oldest) coverCache.delete(oldest)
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
