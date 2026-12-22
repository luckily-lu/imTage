import { useEffect, useState } from 'react'
import { Ban, Bookmark, Tags } from 'lucide-react'
import { ButtonGlass } from '@/components/glass'
import { ONLINE_SITES, onlineApi } from '@/lib/api/online'
import { OnlineTagCover, useTagCoverQueue } from '@/modules/search/OnlineTagCover'
import type { OnlineConfig, OnlineSite, OnlineTagItem, TagChip } from '@/lib/api/types'
import { cn, fmtTagNum } from '@/lib/utils'
import type { OnlineTagActions } from '@/modules/search/useOnlineTags'
import { category_order } from '../../../../../../imTage-assets/imTage-tag-categories.json'

export interface OnlineTagsWorkspaceProps {
  query: string
  siteFilter: string
  cfg: OnlineConfig
  onSelectTag: (tag: TagChip) => void
  actions: OnlineTagActions
}

export function OnlineTagsWorkspace({
  query,
  siteFilter,
  cfg,
  onSelectTag,
  actions,
}: OnlineTagsWorkspaceProps) {
  const [items, setItems] = useState<OnlineTagItem[]>([])
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState('')
  const queue = useTagCoverQueue(siteFilter, query)

  // App keys this workspace by query, source and content settings.
  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    setError('')
    onlineApi.tags({ site: siteFilter || undefined, q: query.trim() || undefined, page }, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return
        const rows = res.items || []
        if (res.errors?.length) {
          const sites = res.errors.map(({ site }) => ONLINE_SITES[site as OnlineSite] || site)
          setError(`${sites.join('、')} 暂时无法加载标签`)
        }
        setHasMore(Boolean(res.more))
        setItems((prev) => {
          const seen = new Set(prev.map((tag) => tag.id))
          return [...prev, ...rows.filter((tag) => !seen.has(tag.id))]
        })
      })
      .catch((err) => {
        if (!ac.signal.aborted) {
          setError(err.message || '在线标签加载失败')
          setHasMore(false)
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [query, siteFilter, page])

  const { bookmarked, isBookmarked, excludedTerm, toggleBookmark, toggleGlobalExclude } = actions
  const groups = new Map(category_order.map((name) => [name, [] as typeof bookmarked]))
  for (const tag of bookmarked) {
    const category = tag.category || '其他'
    const group = ['画师', '角色', '作品'].includes(category) ? '角色与作品'
      : category === '元数据' ? '元信息' : category
    const bucket = groups.get(group) || groups.get('其他')
    bucket?.push(tag)
  }

  return (
    <div className="mx-auto max-w-[1440px] px-4 pt-[64px] pb-[82px]">
      {bookmarked.length > 0 && !query.trim() && (
        <section className="mb-6">
          <h2 className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-slate-500">
            <Bookmark className="size-3.5" />
            <span>已收藏在线标签</span>
          </h2>
          {[...groups].map(([category, tags]) => tags.length > 0 && (
            <div key={category} className="mb-2 flex items-start gap-3" data-bookmark-category={category}>
              <h3 className="w-20 shrink-0 pt-1.5 text-xs text-slate-500">{category}</h3>
              <div className="flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <div key={tag.id} className="glass-chrome inline-flex max-w-full items-center rounded-xl text-xs text-slate-800">
                    <button type="button" onClick={() => onSelectTag(tag)} className="truncate py-1.5 pr-1 pl-3 hover:underline">
                      {tag.name}
                    </button>
                    <button
                      type="button"
                      disabled={actions.busy}
                      aria-label={`取消收藏 ${tag.name}`}
                      onClick={() => void toggleBookmark(tag)}
                      className="px-2 py-1.5 text-amber-600 hover:text-slate-500"
                    >
                      <Bookmark className="size-3 fill-current" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </section>
      )}

      {error && <p role="status" className="mb-3 text-xs text-slate-600">{error}，可在更多菜单中刷新</p>}
      {loading && items.length === 0 ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 18 }).map((_, i) => (
            <div key={i} className="h-[116px] animate-pulse rounded-xl bg-slate-900/[0.06]" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="glass-card flex h-56 flex-col items-center justify-center gap-2 rounded-2xl text-slate-500">
          <Tags className="size-7 text-slate-400" />
          <p className="text-sm font-medium text-slate-700">{siteFilter === 'pixiv' && !cfg.pixiv
              ? '登录 Pixiv 后可浏览热门标签'
              : siteFilter === 'safebooru' && !cfg.ratings?.includes('general')
                ? '启用全年龄分级后可浏览 Safebooru 标签'
                : '暂无匹配的在线标签'}</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {items.map((tag) => {
              const bm = isBookmarked(tag)
              const ex = Boolean(excludedTerm(tag))
              return (
                <div
                  key={`${tag.site || 'all'}-${tag.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectTag({ id: tag.id, raw: tag.raw, name: tag.name, site: tag.site })}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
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
                  <OnlineTagCover tag={tag} queue={queue} />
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
                      {tag.count !== undefined && tag.count > 0 && (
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
              <ButtonGlass variant="secondary" loading={loading} disabled={loading} onClick={() => setPage(page + 1)}>
                加载更多标签
              </ButtonGlass>
            </div>
          )}
        </>
      )}
    </div>
  )
}
