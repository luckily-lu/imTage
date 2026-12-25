import { useEffect, useRef, useState } from 'react'
import { Bookmark, Check, ChevronLeft, Minus, Plus, Tags } from 'lucide-react'
import { ButtonGlass } from '@/components/glass'
import { applyBookmarkTag, fetchLocalTags, previewUrl, thumbUrl } from '@/lib/api/local'
import type { TagCatalog, TagCatalogItem, TagCategoryNode, TagChip } from '@/lib/api/types'
import { cn, fmtNum } from '@/lib/utils'
import { notifyLocalTagsDirty } from '@/modules/gallery/useLocalGallery'

const MAX_TAG_CACHE_ENTRIES = 24
const localTagsCache = new Map<string, TagCatalog>()

function putLocalTagsCache(key: string, value: TagCatalog) {
  localTagsCache.delete(key)
  localTagsCache.set(key, value)
  while (localTagsCache.size > MAX_TAG_CACHE_ENTRIES) {
    const oldest = localTagsCache.keys().next().value
    if (oldest !== undefined) localTagsCache.delete(oldest)
    else break
  }
}

function buildTagCacheKey(
  query: string,
  scopeFolder: string,
  savedOnly: boolean,
  categoryPath: string[],
  sort: 'count' | 'name'
) {
  return `${query.trim()}|${scopeFolder}|${savedOnly ? '1' : '0'}|${categoryPath.join('/')}|${sort}`
}

export interface LocalTagsWorkspaceProps {
  query: string
  scopeFolder: string
  include: TagChip[]
  exclude: TagChip[]
  refreshTick: number
  onToggleTag: (tag: TagChip, mode: 'include' | 'exclude') => void
  onNotify: (msg: string) => void
}

export function LocalTagsWorkspace({
  query,
  scopeFolder,
  include,
  exclude,
  refreshTick,
  onToggleTag,
  onNotify,
}: LocalTagsWorkspaceProps) {
  const [savedOnly, setSavedOnly] = useState(false)
  const [sort, setSort] = useState<'count' | 'name'>('count')
  const [categoryPath, setCategoryPath] = useState<string[]>([])
  const [reloadNonce, setReloadNonce] = useState(0)
  const cacheKey = buildTagCacheKey(query, scopeFolder, savedOnly, categoryPath, sort)
  const [catalog, setCatalog] = useState<TagCatalog | null>(
    () => localTagsCache.get(cacheKey) ?? null
  )
  const [loading, setLoading] = useState(() => !localTagsCache.has(cacheKey))
  const [loadingMore, setLoadingMore] = useState(false)
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDirty = () => {
      localTagsCache.clear()
      setReloadNonce((n) => n + 1)
    }
    window.addEventListener('imtage-local-tags-dirty', onDirty)
    return () => window.removeEventListener('imtage-local-tags-dirty', onDirty)
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    const cached = localTagsCache.get(cacheKey)
    if (cached) {
      setCatalog(cached)
      setLoading(false)
    } else {
      setLoading(true)
    }
    fetchLocalTags(
      {
        q: query.trim() || undefined,
        folder: scopeFolder || undefined,
        bookmarked: savedOnly,
        category: !savedOnly ? categoryPath[0] : undefined,
        subcategory: !savedOnly && categoryPath.length > 1 ? categoryPath.slice(1).join(',') : undefined,
        sort,
        limit: 120,
        offset: 0,
      },
      ac.signal
    )
      .then((res) => {
        if (!ac.signal.aborted) {
          putLocalTagsCache(cacheKey, res)
          setCatalog(res)
        }
      })
      .catch(() => {
        if (!ac.signal.aborted && !cached) setCatalog(null)
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [cacheKey, query, scopeFolder, savedOnly, categoryPath, sort, refreshTick, reloadNonce])

  const loadMore = async () => {
    if (!catalog || !catalog.hasMore || loadingMore) return
    setLoadingMore(true)
    try {
      const next = await fetchLocalTags({
        q: query.trim() || undefined,
        folder: scopeFolder || undefined,
        bookmarked: savedOnly,
        category: !savedOnly ? categoryPath[0] : undefined,
        subcategory: !savedOnly && categoryPath.length > 1 ? categoryPath.slice(1).join(',') : undefined,
        sort,
        limit: 120,
        offset: catalog.items.length,
      })
      setCatalog((prev) => {
        if (!prev) {
          putLocalTagsCache(cacheKey, next)
          return next
        }
        const seen = new Set(prev.items.map((x) => x.id))
        const added = (next.items || []).filter((x) => !seen.has(x.id))
        const merged = {
          ...prev,
          items: [...prev.items, ...added],
          hasMore: next.hasMore && added.length > 0,
        }
        putLocalTagsCache(cacheKey, merged)
        return merged
      })
    } finally {
      setLoadingMore(false)
    }
  }

  const includeIds = new Set(include.map((t) => t.id))
  const excludeIds = new Set(exclude.map((t) => t.id))

  const handleBookmark = async (item: TagCatalogItem) => {
    try {
      await applyBookmarkTag(item)
      notifyLocalTagsDirty()
      onNotify(item.bookmarked ? `已取消收藏标签「${item.name}」` : `已收藏标签「${item.name}」`)
    } catch (err) {
      onNotify((err as Error).message || '操作失败')
    }
  }

  const categories: TagCategoryNode[] = catalog?.categories || catalog?.tree || []
  const bookmarks: TagCatalogItem[] = catalog?.bookmarks || []

  return (
    <div className="mx-auto max-w-[1440px] px-4 pt-[64px] pb-[82px]">
      {/* Toolbar: All / Bookmarked / Breadcrumb / Sort */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {categoryPath.length > 0 && !savedOnly && (
            <ButtonGlass
              variant="secondary"
              size="xs"
              onClick={() => setCategoryPath((p) => p.slice(0, -1))}
            >
              <ChevronLeft className="size-3.5" />
              <span>返回全部分类</span>
            </ButtonGlass>
          )}
          <div className="glass-chrome flex items-center gap-0.5 rounded-xl p-0.5">
            <button
              type="button"
              onClick={() => setSavedOnly(false)}
              className={cn(
                'h-7 rounded-lg px-3 text-xs font-medium transition-colors',
                !savedOnly ? 'bg-white/90 text-slate-950 shadow-xs' : 'text-slate-600 hover:text-slate-950'
              )}
            >
              全部标签
            </button>
            <button
              type="button"
              onClick={() => setSavedOnly(true)}
              className={cn(
                'flex h-7 items-center gap-1 rounded-lg px-3 text-xs font-medium transition-colors',
                savedOnly ? 'bg-white/90 text-slate-950 shadow-xs' : 'text-slate-600 hover:text-slate-950'
              )}
            >
              <Bookmark className="size-3" />
              <span>已收藏</span>
            </button>
          </div>
        </div>

        <div className="glass-chrome flex items-center gap-0.5 rounded-xl p-0.5">
          <button
            type="button"
            onClick={() => setSort('count')}
            className={cn(
              'h-7 rounded-lg px-2.5 text-xs font-medium transition-colors',
              sort === 'count' ? 'bg-white/90 text-slate-950 shadow-xs' : 'text-slate-600 hover:text-slate-950'
            )}
          >
            按照片数
          </button>
          <button
            type="button"
            onClick={() => setSort('name')}
            className={cn(
              'h-7 rounded-lg px-2.5 text-xs font-medium transition-colors',
              sort === 'name' ? 'bg-white/90 text-slate-950 shadow-xs' : 'text-slate-600 hover:text-slate-950'
            )}
          >
            按名称
          </button>
        </div>
      </div>

      {/* Bookmarked Tags Horizontal Strip (on root view) */}
      {!savedOnly && !query.trim() && categoryPath.length === 0 && bookmarks.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-500">
            <Bookmark className="size-3.5" />
            <span>常用收藏标签</span>
          </h2>
          <div className="im-scroll flex gap-2.5 overflow-x-auto pb-2">
            {bookmarks.map((bm) => (
              <button
                key={bm.id}
                type="button"
                onClick={() => onToggleTag({ id: bm.id, name: bm.name }, 'include')}
                className="group relative h-[84px] w-[156px] shrink-0 overflow-hidden rounded-xl border border-slate-900/[0.09] bg-slate-800/80 text-left shadow-xs transition-colors hover:border-slate-900/[0.25]"
              >
                {bm.coverId && (
                  <img
                    src={thumbUrl(bm.coverId, bm.thumbnailVersion)}
                    alt=""
                    loading="lazy"
                    className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-105"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-black/82 via-black/30 to-transparent" />
                <div className="absolute inset-x-0 bottom-0 p-2">
                  <div className="truncate text-xs font-medium text-white/95">{bm.name}</div>
                  <div className="text-[10px] tabular-nums text-white/60">
                    {fmtNum(bm.count)} 张
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Category Cards Rail */}
      {!savedOnly && !query.trim() && categories.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-2.5 text-xs font-semibold tracking-wide text-slate-500">
            {categoryPath.length === 0 ? '标签分类' : '子分类'}
          </h2>
          <div className="im-scroll flex gap-2.5 overflow-x-auto pb-2">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategoryPath((p) => [...p, cat.id])}
                className="group relative h-[92px] w-[170px] shrink-0 overflow-hidden rounded-xl border border-slate-900/[0.09] bg-slate-800/80 text-left shadow-xs transition-colors hover:border-slate-900/[0.26]"
              >
                {cat.coverId && (
                  <img
                    src={previewUrl(cat.coverId, cat.thumbnailVersion)}
                    alt=""
                    loading="lazy"
                    className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-105"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-black/82 via-black/35 to-transparent" />
                <div className="absolute inset-x-0 bottom-0 p-2.5">
                  <div className="truncate text-xs font-semibold text-white/95">{cat.name}</div>
                  <div className="text-[10px] tabular-nums text-white/60">
                    {fmtNum(cat.count)} 张
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Tag Cards Grid */}
      <section>
        <div className="mb-2.5 flex items-center justify-between text-xs text-slate-500">
          <span className="font-semibold">
            {savedOnly ? '已收藏标签' : query.trim() ? `搜索「${query.trim()}」` : '全部标签'}
          </span>
          {catalog && (
            <span className="tabular-nums">共 {fmtNum(catalog.total || catalog.items.length)} 个</span>
          )}
        </div>

        {loading && !catalog ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 18 }).map((_, i) => (
              <div key={i} className="h-[116px] animate-pulse rounded-xl bg-slate-900/[0.06]" />
            ))}
          </div>
        ) : !catalog || catalog.items.length === 0 ? (
          <div className="glass-card flex h-56 flex-col items-center justify-center gap-2 rounded-2xl text-slate-500">
            <Tags className="size-7 text-slate-400" />
            <p className="text-sm font-medium text-slate-700">暂无标签</p>
            <p className="text-xs">导入照片并启用 AI 标签标注后，标签会显示在这里</p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
              {catalog.items.map((item) => {
                const isInc = includeIds.has(item.id)
                const isExc = excludeIds.has(item.id)
                const chip: TagChip = { id: item.id, name: item.name, raw: item.raw }
                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onToggleTag(chip, 'include')}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      onToggleTag(chip, 'exclude')
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onToggleTag(chip, 'include')
                      }
                    }}
                    style={{
                      contain: 'layout style paint',
                      contentVisibility: 'auto',
                      containIntrinsicSize: 'auto 118px',
                    }}
                    className={cn(
                      'group relative h-[118px] cursor-pointer overflow-hidden rounded-xl border shadow-xs transition-colors duration-150',
                      isInc
                        ? 'border-slate-900/75 ring-1 ring-slate-900/35'
                        : isExc
                          ? 'border-rose-500/75 ring-1 ring-rose-500/35'
                          : 'border-slate-900/[0.09] hover:border-slate-900/[0.26]'
                    )}
                  >
                    {item.coverId ? (
                      <img
                        src={thumbUrl(item.coverId, item.thumbnailVersion)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-105"
                      />
                    ) : (
                      <div className="absolute inset-0 bg-slate-800/80" />
                    )}
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/84 via-black/30 to-black/10" />

                    <div className="absolute top-2 right-2 flex items-center gap-1">
                      <button
                        type="button"
                        title={item.bookmarked ? '取消收藏' : '收藏常用标签'}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleBookmark(item)
                        }}
                        className={cn(
                          'flex size-6 items-center justify-center rounded-lg border border-white/15 bg-black/58 transition-opacity',
                          item.bookmarked
                            ? 'text-amber-300 opacity-100'
                            : 'text-white/80 opacity-0 group-hover:opacity-100 hover:bg-black/78 hover:text-amber-300'
                        )}
                      >
                        <Bookmark className={cn('size-3', item.bookmarked && 'fill-current')} />
                      </button>
                      <button
                        type="button"
                        title="包含筛选"
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleTag(chip, 'include')
                        }}
                        className={cn(
                          'flex size-6 items-center justify-center rounded-lg border transition-opacity',
                          isInc
                            ? 'border-white/60 bg-white text-[#121214] opacity-100'
                            : 'border-white/15 bg-black/58 text-white/85 opacity-0 group-hover:opacity-100 hover:bg-black/80'
                        )}
                      >
                        {isInc ? <Check className="size-3 stroke-[2.8]" /> : <Plus className="size-3" />}
                      </button>
                      <button
                        type="button"
                        title="排除筛选"
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleTag(chip, 'exclude')
                        }}
                        className={cn(
                          'flex size-6 items-center justify-center rounded-lg border transition-opacity',
                          isExc
                            ? 'border-rose-300 bg-rose-500 text-white opacity-100'
                            : 'border-white/15 bg-black/58 text-white/85 opacity-0 group-hover:opacity-100 hover:bg-rose-500/85'
                        )}
                      >
                        <Minus className="size-3" />
                      </button>
                    </div>

                    <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5">
                      <div className="truncate text-xs font-medium text-white/95 drop-shadow">
                        {item.name}
                      </div>
                      <div className="text-[10px] tabular-nums text-white/62">
                        {fmtNum(item.count)} 张
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            {catalog.hasMore && (
              <div ref={sentinelRef} className="mt-6 flex justify-center">
                <ButtonGlass variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
                  加载更多标签
                </ButtonGlass>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
