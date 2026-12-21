import { useEffect, useState } from 'react'
import { Ban, Bookmark, Tags } from 'lucide-react'
import { ButtonGlass } from '@/components/glass'
import { ONLINE_SITES, onlineApi, onlineMediaUrl } from '@/lib/api/online'
import type { OnlineConfig, OnlineSite, OnlineTagItem, TagChip } from '@/lib/api/types'
import { cn, fmtTagNum, normTagKey } from '@/lib/utils'

export interface OnlineTagsWorkspaceProps {
  query: string
  siteFilter: string
  cfg: OnlineConfig
  refreshTick: number
  onSelectTag: (tag: TagChip) => void
  onConfigUpdated: (cfg: OnlineConfig) => void
  onNotify: (msg: string) => void
}

export function OnlineTagsWorkspace({
  query,
  siteFilter,
  cfg,
  refreshTick,
  onSelectTag,
  onConfigUpdated,
  onNotify,
}: OnlineTagsWorkspaceProps) {
  const [items, setItems] = useState<OnlineTagItem[]>([])
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    setPage(1)
    onlineApi
      .tags({ site: siteFilter || undefined, q: query.trim() || undefined, sort: 'count', page: 1, limit: 80 }, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return
        const rows = res.items || []
        setItems(rows)
        setHasMore(Boolean(res.more || res.hasMore))
        // Resolve covers asynchronously
        const needCovers = rows.filter((r) => !r.coverKey && !r.coverUrl).slice(0, 36)
        if (needCovers.length > 0) {
          onlineApi
            .tagCovers(
              needCovers.map((r) => ({ id: r.id || r.raw, raw: r.raw || r.id, site: r.site })),
              ac.signal
            )
            .then((cov) => {
              if (ac.signal.aborted || !cov.covers) return
              setItems((prev) =>
                prev.map((row) => {
                  const key = cov.covers?.[row.id] || cov.covers?.[row.raw]
                  return key ? { ...row, coverKey: key } : row
                })
              )
            })
            .catch(() => {})
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setItems([])
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [query, siteFilter, refreshTick])

  const loadMore = async () => {
    if (!hasMore || loadingMore) return
    setLoadingMore(true)
    try {
      const nextPage = page + 1
      const res = await onlineApi.tags({
        site: siteFilter || undefined,
        q: query.trim() || undefined,
        sort: 'count',
        page: nextPage,
        limit: 80,
      })
      setPage(nextPage)
      setHasMore(Boolean(res.more || res.hasMore))
      setItems((prev) => [...prev, ...(res.items || [])])
    } finally {
      setLoadingMore(false)
    }
  }

  const bookmarked = cfg.bookmarkedTags || []
  const excludedSet = new Set((cfg.excludedTags || []).map(normTagKey))
  const isBookmarked = (tag: OnlineTagItem) =>
    bookmarked.some((b) => normTagKey(b.id) === normTagKey(tag.id) || normTagKey(b.raw) === normTagKey(tag.raw))

  const toggleBookmark = async (tag: OnlineTagItem) => {
    try {
      const next = await onlineApi.saveConfig({
        toggleBookmarkedTag: {
          id: tag.id || tag.raw || tag.name,
          raw: tag.raw || tag.id || tag.name,
          name: tag.name || tag.raw || tag.id,
          site: tag.site || '',
        },
      })
      onConfigUpdated(next)
      onNotify(`已更新常用标签「${tag.name}」`)
    } catch (err) {
      onNotify((err as Error).message || '操作失败')
    }
  }

  const toggleGlobalExclude = async (tag: OnlineTagItem) => {
    const term = tag.raw || tag.id || tag.name
    const isEx = excludedSet.has(normTagKey(term))
    try {
      const next = await onlineApi.saveConfig(isEx ? { removeExcludedTag: term } : { addExcludedTag: term })
      onConfigUpdated(next)
      onNotify(isEx ? `已取消全局屏蔽「${tag.name}」` : `已全局屏蔽「${tag.name}」`)
    } catch (err) {
      onNotify((err as Error).message || '操作失败')
    }
  }

  return (
    <div className="mx-auto max-w-[1440px] px-4 pt-[64px] pb-[82px]">
      {bookmarked.length > 0 && !query.trim() && (
        <section className="mb-6">
          <h2 className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-slate-500">
            <Bookmark className="size-3.5" />
            <span>已收藏在线标签</span>
          </h2>
          <div className="flex flex-wrap gap-2">
            {bookmarked.map((bm) => (
              <button
                key={bm.id}
                type="button"
                onClick={() => onSelectTag({ id: bm.id, raw: bm.raw, name: bm.name, site: bm.site })}
                className="glass-chrome rounded-xl px-3 py-1.5 text-xs font-medium text-slate-800 transition-colors hover:bg-white/90 hover:text-slate-950"
              >
                {bm.name}
              </button>
            ))}
          </div>
        </section>
      )}

      {loading && items.length === 0 ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 18 }).map((_, i) => (
            <div key={i} className="h-[116px] animate-pulse rounded-xl bg-slate-900/[0.06]" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="glass-card flex h-56 flex-col items-center justify-center gap-2 rounded-2xl text-slate-500">
          <Tags className="size-7 text-slate-400" />
          <p className="text-sm font-medium text-slate-700">暂无匹配的在线标签</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {items.map((tag) => {
              const cover = tag.coverKey ? onlineMediaUrl(tag.coverKey) : tag.coverUrl
              const bm = isBookmarked(tag)
              const ex = excludedSet.has(normTagKey(tag.raw || tag.id))
              return (
                <div
                  key={`${tag.site || 'all'}-${tag.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectTag({ id: tag.id, raw: tag.raw, name: tag.name, site: tag.site })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onSelectTag({ id: tag.id, raw: tag.raw, name: tag.name, site: tag.site })
                    }
                  }}
                  className={cn(
                    'group relative h-[118px] cursor-pointer overflow-hidden rounded-xl border shadow-xs transition-colors',
                    ex
                      ? 'border-rose-500/50 opacity-65'
                      : 'border-slate-900/[0.09] hover:border-slate-900/[0.26]'
                  )}
                >
                  {cover ? (
                    <img
                      src={cover}
                      alt=""
                      loading="lazy"
                      className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <div className="absolute inset-0 bg-slate-800/80" />
                  )}
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/84 via-black/30 to-black/10" />

                  <div className="absolute top-2 right-2 flex items-center gap-1">
                    <button
                      type="button"
                      title={bm ? '取消收藏标签' : '收藏常用标签'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void toggleBookmark(tag)
                      }}
                      className={cn(
                        'flex size-6 items-center justify-center rounded-lg border border-white/15 bg-black/45 backdrop-blur-md transition-opacity',
                        bm ? 'text-amber-300 opacity-100' : 'text-white/75 opacity-0 group-hover:opacity-100'
                      )}
                    >
                      <Bookmark className={cn('size-3', bm && 'fill-current')} />
                    </button>
                    <button
                      type="button"
                      title={ex ? '取消全局屏蔽' : '全局屏蔽此标签'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void toggleGlobalExclude(tag)
                      }}
                      className={cn(
                        'flex size-6 items-center justify-center rounded-lg border border-white/15 bg-black/45 backdrop-blur-md transition-opacity',
                        ex ? 'text-rose-300 opacity-100' : 'text-white/75 opacity-0 group-hover:opacity-100 hover:text-rose-300'
                      )}
                    >
                      <Ban className="size-3" />
                    </button>
                  </div>

                  <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5">
                    <div className="truncate text-xs font-medium text-white/95">{tag.name}</div>
                    <div className="flex items-center gap-1.5 text-[10px] text-white/58">
                      {tag.site && <span>{ONLINE_SITES[tag.site as OnlineSite] || tag.site}</span>}
                      {tag.count !== undefined && (
                        <span className="tabular-nums">{fmtTagNum(tag.count)}</span>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          {hasMore && (
            <div className="mt-6 flex justify-center">
              <ButtonGlass variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
                加载更多标签
              </ButtonGlass>
            </div>
          )}
        </>
      )}
    </div>
  )
}
