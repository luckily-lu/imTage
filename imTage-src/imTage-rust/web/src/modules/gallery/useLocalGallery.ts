import { useCallback, useEffect, useRef, useState } from 'react'
import {
  applyLocalAction,
  fetchLocalPhotoCount,
  fetchLocalPhotos,
  type LocalPhotoQueryParams,
} from '@/lib/api/local'
import type { LocalPhoto } from '@/lib/api/types'
import { useAppStore } from '@/store/appStore'

export function useLocalGallery(enabled: boolean) {
  const localPage = useAppStore((s) => s.localPage)
  const localSort = useAppStore((s) => s.localSort)
  const localQuery = useAppStore((s) => s.localQuery)
  const localScopeFolder = useAppStore((s) => s.localScopeFolder)
  const localInclude = useAppStore((s) => s.localInclude)
  const localExclude = useAppStore((s) => s.localExclude)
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

  const hasSelectedTags = localInclude.length > 0 || localExclude.length > 0
  const effectiveLocalQuery = hasSelectedTags ? '' : localQuery

  const requestScopeKey = `${localPage}|${localSort}|${effectiveLocalQuery}|${localScopeFolder}|${localInclude.map((t) => t.id).join(',')}|${localExclude.map((t) => t.id).join(',')}`
  const [settledScopeKey, setSettledScopeKey] = useState<string>('')
  const [itemsScopeKey, setItemsScopeKey] = useState<string>(requestScopeKey)

  const currentQuery: LocalPhotoQueryParams = {
    page: localPage,
    sort: localSort,
    query: effectiveLocalQuery,
    scopeFolder: localScopeFolder,
    include: localInclude,
    exclude: localExclude,
    randomSeed: localRandomSeed,
  }
  queryParamsRef.current = currentQuery

  useEffect(() => {
    if (!enabled || !isGridPage) return
    const ac = new AbortController()
    setLoading(true)
    setError('')
    cursorRef.current = null
    seedRef.current = localRandomSeed

    const params: LocalPhotoQueryParams = {
      page: localPage,
      sort: localSort,
      query: effectiveLocalQuery,
      scopeFolder: localScopeFolder,
      include: localInclude,
      exclude: localExclude,
      randomSeed: localRandomSeed,
      limit: 192,
    }

    fetchLocalPhotos(params, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return
        setItems(res.items)
        setItemsScopeKey(requestScopeKey)
        setSettledScopeKey(requestScopeKey)
        cursorRef.current = res.nextCursor
        if (res.seed) seedRef.current = res.seed
        const more = Boolean(res.nextCursor)
        setHasMore(more)
        if (!more) setTotalCount(res.items.length)
      })
      .catch((err) => {
        if (ac.signal.aborted || err?.name === 'AbortError') return
        setError((err as Error).message || '读取图库失败')
        setItems([])
        setItemsScopeKey(requestScopeKey)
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
    localExclude,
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
          setItems((prev) => prev.filter((p) => !idSet.has(p.id)))
          setTotalCount((c) => (c !== null ? Math.max(0, c - res.succeeded.length) : c))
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
          setItems((prev) => prev.filter((p) => !idSet.has(p.id)))
          setTotalCount((c) => (c !== null ? Math.max(0, c - res.succeeded.length) : c))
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
        const res = await applyLocalAction('system_recycle', [photo])
        if (res.failed.length) showToast(res.failed[0])
        if (res.succeeded.length > 0) {
          setItems((prev) => prev.filter((p) => p.id !== photo.id))
          setTotalCount((c) => (c !== null ? Math.max(0, c - 1) : c))
          showToast(`已将「${photo.title}」移至 Windows 回收站`)
        }
      } catch (err) {
        showToast((err as Error).message || '移至系统回收站失败')
      }
    },
    [showToast]
  )

  const effectiveLoading =
    loading || (enabled && isGridPage && settledScopeKey !== requestScopeKey)

  return {
    items,
    itemsScopeKey: `local|${itemsScopeKey}`,
    totalCount,
    loading: effectiveLoading,
    loadingMore,
    hasMore,
    error,
    loadMore,
    updateLocalPhotoInList,
    toggleFavorite,
    trashPhotos,
    restorePhotos,
    systemRecyclePhoto,
  }
}
