import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyLocalAction,
  fetchLocalPhotoCount,
  fetchLocalPhotos,
  type LocalPhotoQueryParams,
} from '@/lib/api/local'
import type { LocalPhoto, TagChip } from '@/lib/api/types'
import { useAppStore } from '@/store/appStore'

// Track whether an online save/favorite occurred while away from Local mode so
// returning Online -> Local awaits the fresh list cleanly instead of flashing
// the stale pre-switch wall and firing a chaotic cross-column prepend FLIP (O-08).
let onlineSaveDirty = false

const MAX_LOCAL_SCOPE_CACHE = 8

interface LocalScopeSnapshot {
  items: LocalPhoto[]
  totalCount: number | null
  nextCursor: string | null
  seed: string
  hasMore: boolean
  page: string
  folder: string
}

const localScopeCache = new Map<string, LocalScopeSnapshot>()

export function markLocalDirtyFromOnline() {
  onlineSaveDirty = true
  localScopeCache.clear()
}

export function notifyLocalTagsDirty() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('imtage-local-tags-dirty'))
  }
}

export function notifyLocalTagBookmarkChanged(detail: {
  id: string
  bookmarked: boolean
  version?: number
}) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('imtage-local-tag-bookmark-changed', { detail }))
  }
}

// Bounded idle thumbnail pre-warmer so distant scrollbar jumps & deep scrolls
// (L-15) hit Chromium's MemoryCache synchronously with zero blank grey frames.
const MAX_WARM_THUMBS = 240
const warmThumbCache = new Map<string, HTMLImageElement>()

function prewarmLocalThumb(url: string): Promise<void> {
  if (!url) return Promise.resolve()
  const existing = warmThumbCache.get(url)
  if (existing) {
    warmThumbCache.delete(url)
    warmThumbCache.set(url, existing)
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    const finish = () => {
      if (img.naturalWidth > 0) {
        warmThumbCache.set(url, img)
        while (warmThumbCache.size > MAX_WARM_THUMBS) {
          const oldest = warmThumbCache.keys().next().value
          if (oldest !== undefined) warmThumbCache.delete(oldest)
          else break
        }
      }
      resolve()
    }
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(finish, finish)
      } else {
        finish()
      }
    }
    img.onerror = () => resolve()
    img.src = url
  })
}

export function useLocalGallery(enabled: boolean) {
  const localPage = useAppStore((s) => s.localPage)
  const localSort = useAppStore((s) => s.localSort)
  const localQuery = useAppStore((s) => s.localQuery)
  const localScopeFolder = useAppStore((s) => s.localScopeFolder)
  const localInclude = useAppStore((s) => s.localInclude)
  const localExclude = useAppStore((s) => s.localExclude)
  const localGlobalExclude = useAppStore((s) => s.localGlobalExclude)
  const localRandomSeed = useAppStore((s) => s.localRandomSeed)
  const localRefreshTick = useAppStore((s) => s.localRefreshTick)
  const showToast = useAppStore((s) => s.showToast)
  const bumpLocalRefresh = useAppStore((s) => s.bumpLocalRefresh)

  const isGridPage = localPage === 'photos' || localPage === 'favorites' || localPage === 'trash'

  const [items, setItems] = useState<LocalPhoto[]>([])
  const [totalCount, setTotalCount] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState('')

  const cursorRef = useRef<string | null>(null)
  const seedRef = useRef<string>(localRandomSeed)
  const loadingMoreRef = useRef(false)
  const generation = useRef(0)
  const queryParamsRef = useRef<LocalPhotoQueryParams | null>(null)

  // Free-text query searches photo filenames only (`nameOnly: true`), separated cleanly from tag filtering.
  const effectiveLocalQuery = localQuery.trim()

  const effectiveExclude = useMemo<TagChip[]>(() => {
    if (localPage === 'trash' || localGlobalExclude.length === 0) return localExclude
    const map = new Map<string, TagChip>()
    for (const t of localExclude) map.set(t.id, t)
    for (const t of localGlobalExclude) {
      if (!map.has(t.id)) map.set(t.id, t)
    }
    return Array.from(map.values())
  }, [localPage, localExclude, localGlobalExclude])

  const requestScopeKey = `${localPage}|${localSort}|${effectiveLocalQuery}|${localScopeFolder}|${localInclude.map((t) => t.id).join(',')}|${effectiveExclude.map((t) => t.id).join(',')}`
  const [settledScopeKey, setSettledScopeKey] = useState<string>('')
  const [itemsScope, setItemsScope] = useState({
    key: requestScopeKey, page: localPage, folder: localScopeFolder,
  })
  const [showSkeletonDelayed, setShowSkeletonDelayed] = useState(false)
  const lastLocalRefreshTickRef = useRef(localRefreshTick)

  const currentQuery: LocalPhotoQueryParams = {
    page: localPage,
    sort: localSort,
    query: effectiveLocalQuery,
    nameOnly: true,
    scopeFolder: localScopeFolder,
    include: localInclude,
    exclude: effectiveExclude,
    randomSeed: localRandomSeed,
  }
  queryParamsRef.current = currentQuery

  useEffect(() => {
    if (lastLocalRefreshTickRef.current !== localRefreshTick) {
      lastLocalRefreshTickRef.current = localRefreshTick
      localScopeCache.clear()
    }
  }, [localRefreshTick])

  useEffect(() => {
    if (!enabled || !isGridPage) return
    const ac = new AbortController()
    const cached = !onlineSaveDirty ? localScopeCache.get(requestScopeKey) : undefined
    if (cached && cached.page === localPage && cached.folder === localScopeFolder) {
      setItems(cached.items)
      setTotalCount(cached.totalCount)
      setItemsScope({ key: requestScopeKey, page: localPage, folder: localScopeFolder })
      setSettledScopeKey(requestScopeKey)
      cursorRef.current = cached.nextCursor
      seedRef.current = cached.seed
      setHasMore(cached.hasMore)
      setLoading(false)
      setError('')
    } else {
      setLoading(true)
      setError('')
      cursorRef.current = null
      seedRef.current = localRandomSeed
    }

    const params: LocalPhotoQueryParams = {
      page: localPage,
      sort: localSort,
      query: effectiveLocalQuery,
      nameOnly: true,
      scopeFolder: localScopeFolder,
      include: localInclude,
      exclude: effectiveExclude,
      randomSeed: localRandomSeed,
      limit: 192,
    }

    fetchLocalPhotos(params, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return
        onlineSaveDirty = false
        setItems(res.items)
        setItemsScope({ key: requestScopeKey, page: localPage, folder: localScopeFolder })
        setSettledScopeKey(requestScopeKey)
        cursorRef.current = res.nextCursor
        if (res.seed) seedRef.current = res.seed
        const more = Boolean(res.nextCursor)
        setHasMore(more)
        const nextTotal = !more ? res.items.length : undefined
        if (nextTotal !== undefined) setTotalCount(nextTotal)
        localScopeCache.delete(requestScopeKey)
        localScopeCache.set(requestScopeKey, {
          items: res.items,
          totalCount: nextTotal ?? cached?.totalCount ?? null,
          nextCursor: res.nextCursor,
          seed: res.seed || localRandomSeed,
          hasMore: more,
          page: localPage,
          folder: localScopeFolder,
        })
        while (localScopeCache.size > MAX_LOCAL_SCOPE_CACHE) {
          const oldest = localScopeCache.keys().next().value
          if (oldest !== undefined) localScopeCache.delete(oldest)
          else break
        }
      })
      .catch((err) => {
        if (ac.signal.aborted || err?.name === 'AbortError') return
        onlineSaveDirty = false
        setError((err as Error).message || '读取图库失败')
        setItems([])
        setItemsScope({ key: requestScopeKey, page: localPage, folder: localScopeFolder })
        setSettledScopeKey(requestScopeKey)
        setHasMore(false)
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })

    fetchLocalPhotoCount(params, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted && Number.isFinite(res.count)) {
          setTotalCount(res.count)
          const snap = localScopeCache.get(requestScopeKey)
          if (snap) snap.totalCount = res.count
        }
      })
      .catch(() => {})

    return () => {
      generation.current += 1
      ac.abort()
    }
  }, [
    enabled,
    isGridPage,
    localPage,
    localSort,
    effectiveLocalQuery,
    localScopeFolder,
    localInclude,
    effectiveExclude,
    localRandomSeed,
    localRefreshTick,
  ])

  const loadMore = useCallback(async () => {
    const request = generation.current
    if (!cursorRef.current || loadingMoreRef.current || !queryParamsRef.current) return
    loadingMoreRef.current = true
    setLoadingMore(true)
    try {
      const res = await fetchLocalPhotos({
        ...queryParamsRef.current,
        cursor: cursorRef.current,
        randomSeed: seedRef.current,
        limit: 160,
      })
      if (request !== generation.current) return
      cursorRef.current = res.nextCursor
      if (res.seed) seedRef.current = res.seed
      setHasMore(Boolean(res.nextCursor))
      setItems((prev) => {
        const seen = new Set(prev.map((p) => p.id))
        const added = res.items.filter((p) => !seen.has(p.id))
        return added.length > 0 ? [...prev, ...added] : prev
      })
    } catch {
      // Keep the cursor for a later attempt.
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [])

  // Idle background pre-warm for loaded local thumbnails (L-15): starts after
  // first-screen paint settles and decodes 4 thumbnails per idle slice so deep
  // jumps & scrollbar track clicks render decoded bitmaps immediately.
  useEffect(() => {
    if (!enabled || !isGridPage || items.length === 0) return
    const urls = items
      .slice(0, MAX_WARM_THUMBS)
      .map((p) => p.src)
      .filter((u) => Boolean(u) && !warmThumbCache.has(u))
    if (urls.length === 0) return

    let cancelled = false
    let timer = 0
    const run = async () => {
      for (let i = 0; i < urls.length; i += 4) {
        if (cancelled) return
        await Promise.all(urls.slice(i, i + 4).map(prewarmLocalThumb))
        if (cancelled) return
        await new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, 16)
        })
      }
    }
    timer = window.setTimeout(() => {
      void run()
    }, 120)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [enabled, isGridPage, items])

  const updateLocalPhotoInList = useCallback((updated: LocalPhoto) => {
    setItems((prev) =>
      prev.map((p) => p.id === updated.id && p.version <= updated.version ? { ...p, ...updated } : p)
    )
  }, [])

  const toggleFavorite = useCallback(
    async (targets: LocalPhoto[]) => {
      if (targets.length === 0) return
      const allFav = targets.every((p) => p.favorite)
      const nextVal = !allFav
      try {
        const res = await applyLocalAction('favorite', targets, { value: nextVal })
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          const updatedMap = new Map(res.succeeded.map((r) => [r.id, r]))
          localScopeCache.clear()
          setItems((prev) =>
            localPage === 'favorites' && !nextVal
              ? prev.filter((p) => !updatedMap.has(p.id))
              : prev.map((p) => {
                  const s = updatedMap.get(p.id)
                  return s ? { ...p, version: s.version, favorite: nextVal } : p
                })
          )
          if (localPage === 'favorites' && !nextVal) {
            setTotalCount((c) => (c !== null ? Math.max(0, c - res.succeeded.length) : c))
          }
          showToast(
            nextVal
              ? `已收藏 ${res.succeeded.length > 1 ? `${res.succeeded.length} 张照片` : `「${targets[0].title}」`}`
              : `已取消收藏 ${res.succeeded.length > 1 ? `${res.succeeded.length} 张照片` : `「${targets[0].title}」`}`,
            {
              onUndo: () => {
                void applyLocalAction('favorite', res.succeeded, { value: !nextVal }).then(() =>
                  bumpLocalRefresh()
                )
              },
            }
          )
        }
      } catch (err) {
        showToast((err as Error).message || '收藏操作失败')
      }
    },
    [localPage, showToast, bumpLocalRefresh]
  )

  const trashPhotos = useCallback(
    async (targets: LocalPhoto[]) => {
      if (targets.length === 0) return
      try {
        const res = await applyLocalAction('trash', targets)
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          const idSet = new Set(res.succeeded.map((r) => r.id))
          localScopeCache.clear()
          setItems((prev) => prev.filter((p) => !idSet.has(p.id)))
          setTotalCount((c) => (c !== null ? Math.max(0, c - res.succeeded.length) : c))
          notifyLocalTagsDirty()
          showToast(
            `已移入回收站${res.succeeded.length > 1 ? `（${res.succeeded.length} 张）` : ''}`,
            {
              onUndo: () => {
                void applyLocalAction('restore', res.succeeded).then(() => bumpLocalRefresh())
              },
            }
          )
        }
      } catch (err) {
        showToast((err as Error).message || '移入回收站失败')
      }
    },
    [showToast, bumpLocalRefresh]
  )

  const restorePhotos = useCallback(
    async (targets: LocalPhoto[]) => {
      if (targets.length === 0) return
      try {
        const res = await applyLocalAction('restore', targets)
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          const idSet = new Set(res.succeeded.map((r) => r.id))
          localScopeCache.clear()
          setItems((prev) => prev.filter((p) => !idSet.has(p.id)))
          setTotalCount((c) => (c !== null ? Math.max(0, c - res.succeeded.length) : c))
          notifyLocalTagsDirty()
          showToast(
            `已恢复到原文件夹${res.succeeded.length > 1 ? `（${res.succeeded.length} 张）` : ''}`,
            {
              onUndo: () => {
                void applyLocalAction('trash', res.succeeded).then(() => bumpLocalRefresh())
              },
            }
          )
        }
      } catch (err) {
        showToast((err as Error).message || '恢复失败')
      }
    },
    [showToast, bumpLocalRefresh]
  )

  const systemRecyclePhoto = useCallback(
    async (photo: LocalPhoto) => {
      try {
        const res = await applyLocalAction('system_recycle', [photo], { confirmed: true })
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          localScopeCache.clear()
          setItems((prev) => prev.filter((p) => p.id !== photo.id))
          setTotalCount((c) => (c !== null ? Math.max(0, c - 1) : c))
          notifyLocalTagsDirty()
          showToast(`已将「${photo.title}」移至 Windows 回收站`)
        }
      } catch (err) {
        showToast((err as Error).message || '移至系统回收站失败')
      }
    },
    [showToast]
  )

  const batchTagPhotos = useCallback(
    async (
      targets: LocalPhoto[],
      tagId: string,
      tagName: string,
      op: 'tag_add' | 'tag_block' = 'tag_add'
    ) => {
      const cleanTag = tagId.trim()
      if (targets.length === 0 || !cleanTag) return
      try {
        const res = await applyLocalAction(op, targets, { tag: cleanTag })
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          const updatedMap = new Map(res.succeeded.map((r) => [r.id, r]))
          setItems((prev) =>
            prev.map((p) => {
              const s = updatedMap.get(p.id)
              return s ? { ...p, version: s.version, detailsVersion: undefined } : p
            })
          )
          notifyLocalTagsDirty()
          const label = tagName || cleanTag
          const undoOp = op === 'tag_add' ? 'tag_clear' : 'tag_add'
          showToast(
            op === 'tag_add'
              ? `已为 ${res.succeeded.length} 张照片添加标签「${label}」`
              : `已从 ${res.succeeded.length} 张照片移除标签「${label}」`,
            {
              onUndo: () => {
                void applyLocalAction(undoOp, res.succeeded, { tag: cleanTag }).then(() => {
                  notifyLocalTagsDirty()
                  bumpLocalRefresh()
                })
              },
            }
          )
        }
      } catch (err) {
        showToast((err as Error).message || '批量标签操作失败')
      }
    },
    [showToast, bumpLocalRefresh]
  )

  // A freshly mounted wall must never present the previous folder or tab
  // under its new title. Check bounded in-memory scope cache first so tab/folder
  // switches hit Frame 0 instantaneously without flashing a 1-frame gray skeleton!
  const cachedHit = !onlineSaveDirty ? localScopeCache.get(requestScopeKey) : undefined
  const hasWarmCache = Boolean(cachedHit && cachedHit.page === localPage && cachedHit.folder === localScopeFolder)
  const needsReload = isGridPage && !hasWarmCache && (
    onlineSaveDirty || itemsScope.page !== localPage || itemsScope.folder !== localScopeFolder
  )
  const reentryDirty = enabled && needsReload

  // Only reveal the loading skeleton if a genuinely cold reload takes > 140ms (eliminates L05 1-frame gray strobe!).
  useEffect(() => {
    if (!reentryDirty) {
      setShowSkeletonDelayed(false)
      return
    }
    const timer = window.setTimeout(() => setShowSkeletonDelayed(true), 140)
    return () => window.clearTimeout(timer)
  }, [reentryDirty])

  const effectiveLoading =
    loading || reentryDirty || (enabled && isGridPage && !hasWarmCache && settledScopeKey !== requestScopeKey)
  // Keep previous local items mounted during the brief (<140ms) cold SQLite fetch so
  // switching Local tabs never flashes a 1-frame solid white void before the ~8ms query settles!
  const effectiveItems = showSkeletonDelayed
    ? []
    : hasWarmCache && itemsScope.key !== requestScopeKey
      ? cachedHit!.items
      : items
  const effectiveScopeKey = showSkeletonDelayed
    ? requestScopeKey
    : hasWarmCache && itemsScope.key !== requestScopeKey
      ? requestScopeKey
      : itemsScope.key
  const effectiveTotal = showSkeletonDelayed
    ? null
    : hasWarmCache && itemsScope.key !== requestScopeKey
      ? cachedHit!.totalCount
      : reentryDirty
        ? null
        : totalCount

  return {
    needsReload,
    showSkeleton: reentryDirty && showSkeletonDelayed,
    items: effectiveItems,
    itemsScopeKey: `local|${effectiveScopeKey}`,
    totalCount: effectiveTotal,
    loading: effectiveLoading,
    loadingMore,
    hasMore: reentryDirty ? false : hasWarmCache && itemsScope.key !== requestScopeKey ? cachedHit!.hasMore : hasMore,
    error,
    loadMore,
    updateLocalPhotoInList,
    toggleFavorite,
    batchTagPhotos,
    trashPhotos,
    restorePhotos,
    systemRecyclePhoto,
  }
}
