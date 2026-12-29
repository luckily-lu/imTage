import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  Ban,
  Bookmark,
  Check,
  Clock,
  Minus,
  Tags,
} from 'lucide-react'
import {
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
} from '@/components/glass'
import type { TopBarTagSuggestion } from '@/components/chrome/TopBar'
import { applyBookmarkTag, fetchLocalTags, thumbUrl } from '@/lib/api/local'
import { ONLINE_SITES, onlineApi } from '@/lib/api/online'
import type {
  OnlineBookmarkedTag,
  OnlineSite,
  OnlineTagItem,
  TagCatalogItem,
  TagCategoryNode,
  TagChip,
} from '@/lib/api/types'
import {
  LOCAL_TAG_RAIL_CATEGORIES,
  normalizeFlatCategory,
  ONLINE_CATEGORY_REPRESENTATIVE_TAGS,
  ONLINE_TAG_RAIL_CATEGORIES,
  type FlatTagCategory,
} from '@/lib/tagTaxonomy'
import { cn, fmtTagNum, normTagKey } from '@/lib/utils'
import { notifyLocalTagsDirty } from '@/modules/gallery/useLocalGallery'
import { OnlineTagCover, useTagCoverQueue } from './OnlineTagCover'
import {
  getCachedOnlineTagCatalog,
  getOnlineTagSessionEpoch,
  setCachedOnlineTagCatalog,
  subscribeOnlineTagSessionReset,
} from './onlineTagSessionCache'
import type { OnlineTagActions } from './useOnlineTags'
import { useAppStore } from '@/store/appStore'

const PANEL_CHUNK_SIZE = 12
const CANVAS_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]
const LOCAL_PAGE_SIZE = 120
const EMPTY_ONLINE_BOOKMARKS: OnlineBookmarkedTag[] = []

// Fresh random seed per app boot so Online mode's 13-category covers rotate on every restart
const ONLINE_CAT_SESSION_SEED = Math.floor(Math.random() * 0x7fffffff)

function hashStr32(str: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export interface TagFilterPanelHandle {
  commitSearch: (picked?: TopBarTagSuggestion) => void
}

export interface TagFilterPanelProps {
  open: boolean
  inactive?: boolean
  tagGridWidth: number
  catRailWidth: number
  mode: 'local' | 'online'
  scopeFolder: string
  onlineSite: string
  onlineScope: string
  onlineBookmarked?: OnlineBookmarkedTag[]
  onlineActions?: OnlineTagActions
  include: TagChip[]
  exclude: TagChip[]
  recentTags: TagChip[]
  activeCategory: string
  searchDraft: string
  onClearSearchDraft: () => void
  onSuggestionsChange: (sugs: TopBarTagSuggestion[]) => void
  onSelectCategory: (category: string) => void
  onToggleTag: (tag: TagChip, filterMode: 'include' | 'exclude') => void
  onRemoveTag: (id: string) => void
  onClearRecentTags: () => void
  onNotify: (msg: string, opts?: { undoLabel?: string; onUndo?: () => void }) => void
}

interface VisualTagRow {
  id: string
  name: string
  raw?: string
  site?: string
  count?: number
  category?: string
  bookmarked?: boolean
  version?: number
  coverSrc?: string
  onlineTag?: OnlineTagItem
}

/** Smooth horizontal wheel scroll + dynamic dual-edge fade mask hook (scrollbar-free!) */
function useHorizontalWheelRail(depKey: string | number) {
  const ref = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })

  const updateFade = useCallback(() => {
    const el = ref.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
    const left = el.scrollLeft > 2
    const right = maxScroll > 2 && el.scrollLeft < maxScroll - 2
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      if (!delta) return
      e.preventDefault()
      e.stopPropagation()
      el.scrollLeft += delta * 1.15
      updateFade()
    }
    const onScroll = () => updateFade()
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(updateFade)
    ro.observe(el)
    const raf = requestAnimationFrame(updateFade)
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [depKey, updateFade])

  const maskImage =
    fade.left && fade.right
      ? 'linear-gradient(to right, transparent 0px, black 18px, black calc(100% - 18px), transparent 100%)'
      : fade.right
        ? 'linear-gradient(to right, black 0px, black calc(100% - 18px), transparent 100%)'
        : fade.left
          ? 'linear-gradient(to right, transparent 0px, black 18px, black 100%)'
          : undefined

  return { ref, maskStyle: maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined }
}

const VisualTagCard = memo(function VisualTagCard({
  tag,
  mode,
  compact,
  isInc,
  isExc,
  globallyExcluded,
  queue,
  onClickCard,
  onOpenContextMenu,
}: {
  tag: VisualTagRow
  mode: 'local' | 'online'
  compact: boolean
  isInc: boolean
  isExc: boolean
  globallyExcluded: boolean
  queue: ReturnType<typeof useTagCoverQueue>
  onClickCard: (tag: VisualTagRow, isExc: boolean) => void
  onOpenContextMenu: (e: React.MouseEvent, tag: VisualTagRow) => void
}) {
  const heightCls = compact ? 'h-[64px]' : 'h-[70px]'
  return (
    <div
      data-visual-tag-card={tag.id}
      onClick={() => onClickCard(tag, isExc)}
      onContextMenu={(e) => onOpenContextMenu(e, tag)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onClickCard(tag, isExc)
        }
      }}
      className={cn(
        'group relative cursor-pointer overflow-hidden rounded-[6px] transition-shadow duration-150',
        heightCls,
        isInc
          ? 'ring-[1.5px] ring-slate-900 shadow-[0_2px_8px_rgba(15,23,42,0.16)]'
          : isExc || globallyExcluded
            ? 'ring-[1.5px] ring-rose-500/85'
            : 'ring-1 ring-inset ring-black/[0.06] hover:ring-slate-900/40'
      )}
    >
      <div
        className={cn(
          'absolute inset-0 transition-opacity duration-150',
          globallyExcluded && 'opacity-50 grayscale-[40%]'
        )}
      >
        {tag.onlineTag ? (
          <OnlineTagCover tag={tag.onlineTag} queue={queue} excluded={globallyExcluded} compact />
        ) : tag.coverSrc ? (
          <img
            src={tag.coverSrc}
            alt=""
            loading="lazy"
            decoding="sync"
            draggable={false}
            className="absolute inset-0 size-full object-cover"
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-slate-700/85 via-slate-800/80 to-slate-900/85" />
        )}
      </div>

      <div
        className={cn(
          'pointer-events-none absolute inset-0 bg-gradient-to-t transition-colors duration-150',
          globallyExcluded
            ? 'from-rose-950/84 via-black/46 to-black/22'
            : 'from-black/82 via-black/26 to-black/8 group-hover:from-black/70 group-hover:via-black/18'
        )}
      />

      {/* Top-Left: Quiet Active Filter / Global Exclude Status Cue (non-interactive) */}
      {(isInc || isExc || globallyExcluded) && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute top-1.5 left-1.5 z-10 flex size-[17px] items-center justify-center rounded-[4px] shadow-2xs',
            isInc
              ? 'bg-white text-slate-950'
              : 'bg-rose-500/92 text-white'
          )}
        >
          {isInc ? (
            <Check className="size-2.5 stroke-[2.8]" />
          ) : globallyExcluded ? (
            <Ban className="size-2.5" />
          ) : (
            <Minus className="size-2.5 stroke-[2.6]" />
          )}
        </span>
      )}

      {/* Bottom: Tag Name + Count / Site (integer line heights + native text-shadow for razor-sharp rendering) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-2 pb-1.5">
        <div
          className={cn(
            'truncate text-[12px] leading-[16px] font-medium [text-shadow:0_1px_2px_rgba(0,0,0,0.78)]',
            globallyExcluded
              ? 'text-white/65 line-through decoration-rose-300/75'
              : 'text-white/95'
          )}
        >
          {tag.name}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] leading-[12px] tabular-nums text-white/75 [text-shadow:0_1px_2px_rgba(0,0,0,0.72)]">
          {tag.count !== undefined && tag.count > 0 && <span>{fmtTagNum(tag.count)} 张</span>}
          {mode === 'online' && tag.site && (
            <span className="truncate">{ONLINE_SITES[tag.site as OnlineSite] || tag.site}</span>
          )}
        </div>
      </div>
    </div>
  )
})

const CategoryRailTile = memo(function CategoryRailTile({
  label,
  tileHeight,
  active,
  dimmed,
  empty,
  accent,
  coverSrc,
  onlineCoverTag,
  queue,
  onClick,
}: {
  label: string
  tileHeight: number
  active: boolean
  dimmed: boolean
  empty?: boolean
  accent?: 'manual' | 'character' | 'bookmark'
  coverSrc?: string
  onlineCoverTag?: OnlineTagItem
  queue: ReturnType<typeof useTagCoverQueue>
  onClick: () => void
}) {
  const hasVisual = Boolean(onlineCoverTag || coverSrc)
  return (
    <button
      type="button"
      data-tag-category-card={label}
      aria-pressed={active}
      title={active ? `取消筛选「${label}」（恢复全部标签）` : `按「${label}」筛选标签`}
      onClick={onClick}
      style={{ height: tileHeight }}
      className={cn(
        'group relative w-full shrink-0 cursor-pointer overflow-hidden rounded-[6px] text-left transition-[opacity,box-shadow] duration-150',
        active
          ? 'opacity-100 ring-[1.5px] ring-slate-900 shadow-[0_2px_8px_rgba(15,23,42,0.18)]'
          : dimmed
            ? 'opacity-72 ring-1 ring-inset ring-black/[0.06] hover:opacity-100 hover:ring-slate-900/35'
            : empty && !hasVisual
              ? 'opacity-72 ring-1 ring-inset ring-slate-900/[0.07] hover:opacity-95'
              : 'ring-1 ring-inset ring-black/[0.06] hover:ring-slate-900/40'
      )}
    >
      {onlineCoverTag ? (
        <OnlineTagCover tag={onlineCoverTag} queue={queue} compact />
      ) : coverSrc ? (
        <img
          src={coverSrc}
          alt=""
          loading="lazy"
          decoding="sync"
          draggable={false}
          className="absolute inset-0 size-full object-cover"
        />
      ) : (
        <div
          className={cn(
            'absolute inset-0',
            empty
              ? 'bg-slate-900/[0.045]'
              : 'bg-gradient-to-br from-slate-700/85 via-slate-800/85 to-slate-900/90'
          )}
        />
      )}

      {hasVisual && (
        <div
          className={cn(
            'pointer-events-none absolute inset-0 transition-colors duration-150',
            active
              ? 'bg-gradient-to-t from-slate-950/86 via-slate-950/38 to-slate-950/10'
              : 'bg-gradient-to-t from-black/80 via-black/28 to-black/8 group-hover:from-black/70'
          )}
        />
      )}

      {active && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute top-1/2 left-[3px] h-4 w-[2.5px] -translate-y-1/2 rounded-full',
            hasVisual ? 'bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]' : 'bg-slate-900'
          )}
        />
      )}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-1.5 pb-1.5">
        <div
          className={cn(
            'flex items-center gap-1 truncate text-[11px] leading-[14px] font-semibold',
            hasVisual ? 'text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]' : 'text-slate-600'
          )}
        >
          {accent === 'manual' && (
            <span
              aria-hidden="true"
              className="size-[4.5px] shrink-0 rounded-full bg-sky-300/85"
            />
          )}
          {accent === 'character' && (
            <span
              aria-hidden="true"
              className="size-[4.5px] shrink-0 rounded-full bg-amber-300 shadow-[0_0_5px_rgba(252,211,77,0.7)]"
            />
          )}
          {accent === 'bookmark' && (
            <Bookmark
              aria-hidden="true"
              className="size-2.5 shrink-0 fill-amber-300 text-amber-300"
            />
          )}
          <span className="truncate">{label}</span>
        </div>
      </div>
    </button>
  )
})

/**
 * Open, Borderless Visual Tag Canvas (Local & Online):
 * - Pixel-aligned vertically to TopBar right capsules:
 *   [Tag Stream (tagGridWidth) == Actions Capsule] --8px-- [13-Cat Column (90px) == Window Controls] --14px-- edge
 * - Active filters dock as an optical frosted `.glass-topbar` capsule 6px directly beneath the TopBar search capsule
 *   (same width, same 11px radius, same frost); scrolling tag cards glide cleanly underneath its blur.
 * - Tag cards carry only a single Bookmark button; click filters/unfilters; right-click opens Exclude / Global Exclude menu.
 */
export const TagFilterPanel = forwardRef<TagFilterPanelHandle, TagFilterPanelProps>(
  function TagFilterPanel(
    {
      open,
      inactive = false,
      tagGridWidth,
      catRailWidth,
      mode,
      scopeFolder,
      onlineSite,
      onlineScope,
      onlineBookmarked = EMPTY_ONLINE_BOOKMARKS,
      onlineActions,
      include,
      exclude,
      recentTags,
      activeCategory,
      searchDraft,
      onClearSearchDraft,
      onSuggestionsChange,
      onSelectCategory,
      onToggleTag,
      onRemoveTag,
      onClearRecentTags,
      onNotify,
    },
    ref
  ) {
    const asideRef = useRef<HTMLElement>(null)
    const listScrollRef = useRef<HTMLDivElement>(null)
    const catRailRef = useRef<HTMLElement>(null)
    const loadMoreRef = useRef<HTMLDivElement>(null)
    const loadingMoreRef = useRef(false)
    const loadMoreAbortRef = useRef<AbortController | null>(null)
    const scopeGenRef = useRef(0)
    const onlineBookmarkedRef = useRef(onlineBookmarked)
    onlineBookmarkedRef.current = onlineBookmarked

    const localRefreshTick = useAppStore((s) => s.localRefreshTick)
    const localGlobalExclude = useAppStore((s) => s.localGlobalExclude)
    const toggleLocalGlobalExclude = useAppStore((s) => s.toggleLocalGlobalExclude)
    const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)

    const [tags, setTags] = useState<VisualTagRow[]>([])
    const [hasMore, setHasMore] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)
    const [onlinePage, setOnlinePage] = useState(1)
    const [localCategories, setLocalCategories] = useState<TagCategoryNode[]>([])
    const [onlineCoverRev, setOnlineCoverRev] = useState(0)
    const [renderedCount, setRenderedCount] = useState(0)
    const [suggestions, setSuggestions] = useState<VisualTagRow[]>([])
    const [loading, setLoading] = useState(false)
    const [dirtyNonce, setDirtyNonce] = useState(0)
    const [onlineEpoch, setOnlineEpoch] = useState(getOnlineTagSessionEpoch)
    const [viewportHeight, setViewportHeight] = useState(() =>
      typeof window !== 'undefined' ? window.innerHeight : 800
    )
    const [tagMenu, setTagMenu] = useState<{ tag: VisualTagRow; x: number; y: number } | null>(null)

    const localCacheRef = useRef<
      Map<string, { items: VisualTagRow[]; categories: TagCategoryNode[]; total: number; hasMore: boolean }>
    >(new Map())
    const onlineCategoryPoolsRef = useRef<Map<string, OnlineTagItem[]>>(new Map())

    const queue = useTagCoverQueue(onlineSite, onlineScope)

    // Keep 13-category tile height snapped to exact integer pixels so no category card sits at
    // fractional Y offsets (e.g. 114.921875px) that degrade clarity under Windows DPI scaling.
    useEffect(() => {
      const onResize = () => setViewportHeight(window.innerHeight)
      window.addEventListener('resize', onResize, { passive: true })
      return () => window.removeEventListener('resize', onResize)
    }, [])

    useEffect(() => {
      if (!open || inactive) setTagMenu(null)
    }, [open, inactive, mode])

    // Strictly isolate wheel scrolling inside the open Tag Canvas so reaching top/bottom
    // or overshooting with fast wheel deltas never chains into the Photo Wall (#scroller) behind it.
    useEffect(() => {
      if (!open || inactive) return
      const aside = asideRef.current
      if (!aside) return

      const guardVerticalWheel = (e: WheelEvent, scroller: HTMLElement | null) => {
        if (e.ctrlKey || e.metaKey) return
        if (!scroller) {
          e.preventDefault()
          return
        }
        if (Math.abs(e.deltaY) < Math.abs(e.deltaX) || e.deltaY === 0) {
          if (e.deltaX !== 0) e.preventDefault()
          return
        }
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        if (maxScroll <= 0) {
          e.preventDefault()
          return
        }
        const dy =
          e.deltaMode === 1
            ? e.deltaY * 40
            : e.deltaMode === 2
              ? e.deltaY * scroller.clientHeight
              : e.deltaY
        if (dy > 0) {
          if (scroller.scrollTop >= maxScroll - 1) {
            e.preventDefault()
          } else if (scroller.scrollTop + dy >= maxScroll) {
            scroller.scrollTop = maxScroll
            e.preventDefault()
          }
        } else if (dy < 0) {
          if (scroller.scrollTop <= 0) {
            e.preventDefault()
          } else if (scroller.scrollTop + dy <= 0) {
            scroller.scrollTop = 0
            e.preventDefault()
          }
        }
      }

      const onAsideWheel = (e: WheelEvent) => {
        const target = e.target instanceof Element ? e.target : null
        if (target?.closest('[data-horizontal-wheel-rail="true"]')) return
        const stream = listScrollRef.current
        const rail = catRailRef.current
        const scroller =
          stream && target && stream.contains(target)
            ? stream
            : rail && target && rail.contains(target)
              ? rail
              : null
        guardVerticalWheel(e, scroller)
      }

      aside.addEventListener('wheel', onAsideWheel, { passive: false })
      return () => aside.removeEventListener('wheel', onAsideWheel)
    }, [open, inactive])

    useEffect(() => {
      return subscribeOnlineTagSessionReset(() => {
        onlineCategoryPoolsRef.current.clear()
        setOnlineCoverRev((v) => v + 1)
        setOnlineEpoch(getOnlineTagSessionEpoch())
      })
    }, [])

    useEffect(() => {
      onlineCategoryPoolsRef.current.clear()
      setOnlineCoverRev((v) => v + 1)
    }, [onlineSite, onlineScope])

    useEffect(() => {
      localCacheRef.current.clear()
    }, [localRefreshTick, scopeFolder])

    useEffect(() => {
      const onDirty = () => {
        localCacheRef.current.clear()
        setDirtyNonce((n) => n + 1)
      }
      window.addEventListener('imtage-local-tags-dirty', onDirty)
      return () => window.removeEventListener('imtage-local-tags-dirty', onDirty)
    }, [])

    const effectiveLocalExclude = useMemo(() => {
      if (mode !== 'local') return exclude
      const map = new Map<string, TagChip>()
      for (const t of exclude) map.set(t.id, t)
      for (const t of localGlobalExclude) {
        if (!map.has(t.id)) map.set(t.id, t)
      }
      return Array.from(map.values())
    }, [mode, exclude, localGlobalExclude])

    const includeIdsKey = useMemo(() => include.map((t) => t.id).join(','), [include])
    const excludeIdsKey = useMemo(
      () => effectiveLocalExclude.map((t) => t.id).join(','),
      [effectiveLocalExclude]
    )
    const onlineContextTags = useMemo(
      () => include.slice(0, 2).map((t) => t.raw || t.id || t.name).filter(Boolean),
      [include]
    )
    const onlineContextKey = onlineContextTags.join(',')
    const onlineBookmarkKey = useMemo(
      () =>
        (Array.isArray(onlineBookmarked) ? onlineBookmarked : EMPTY_ONLINE_BOOKMARKS)
          .map((b) => b?.id || b?.raw || '')
          .filter(Boolean)
          .join(','),
      [onlineBookmarked]
    )

    const rawDraft = searchDraft.trim()
    const isNegDraft = rawDraft.startsWith('-') && rawDraft.length > 1
    const searchNeedle = isNegDraft ? rawDraft.slice(1).trim() : rawDraft

    const listScopeKey = `${mode}|${searchNeedle}|${scopeFolder}|${activeCategory}|${onlineSite}|${onlineScope}|${includeIdsKey}|${excludeIdsKey}|${onlineEpoch}`

    useEffect(() => {
      scopeGenRef.current += 1
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      loadingMoreRef.current = false
      setLoadingMore(false)
      setRenderedCount(0)
      setOnlinePage(1)
      if (listScrollRef.current) listScrollRef.current.scrollTop = 0
    }, [listScopeKey, open])

    useEffect(() => {
      if (!open || renderedCount >= tags.length) return
      const raf = requestAnimationFrame(() => {
        setRenderedCount((prev) => Math.min(tags.length, prev + PANEL_CHUNK_SIZE))
      })
      return () => cancelAnimationFrame(raf)
    }, [open, renderedCount, tags.length])

    const mapLocalTag = useCallback(
      (item: TagCatalogItem): VisualTagRow => ({
        id: item.id,
        name: item.name,
        raw: item.raw,
        count: item.count,
        category: normalizeFlatCategory(item.category),
        bookmarked: Boolean(item.bookmarked),
        version: item.version,
        coverSrc: item.coverId ? thumbUrl(item.coverId, item.thumbnailVersion) : undefined,
      }),
      []
    )

    const mapOnlineTag = useCallback(
      (tag: OnlineTagItem): VisualTagRow => ({
        id: tag.id,
        name: tag.name,
        raw: tag.raw,
        site: tag.site,
        count: tag.count,
        category: normalizeFlatCategory(tag.category),
        bookmarked: onlineActions ? onlineActions.isBookmarked(tag) : false,
        onlineTag: tag,
      }),
      [onlineActions]
    )

    // Load visual tags + categories + live TopBar autocomplete suggestions
    useEffect(() => {
      if (!open) return
      const ac = new AbortController()
      const term = searchNeedle

      if (mode === 'online' && activeCategory === '收藏标签' && !term) {
        const bmRows: VisualTagRow[] = (
          Array.isArray(onlineBookmarkedRef.current) ? onlineBookmarkedRef.current : []
        )
          .filter((b) => Boolean(b && (b.id || b.raw || b.name)))
          .map((b) => {
            const id = b.id || b.raw || b.name
            const onlineTag: OnlineTagItem = {
              id,
              raw: b.raw || id,
              name: b.name || id,
              site: b.site,
              category: b.category,
            }
            return {
              id,
              name: b.name || id,
              raw: b.raw || id,
              site: b.site,
              category: normalizeFlatCategory(b.category),
              bookmarked: true,
              onlineTag,
            }
          })
        setTags(bmRows)
        setHasMore(false)
        setSuggestions([])
        setLoading(false)
        return () => ac.abort()
      }

      const localCacheKey = `${scopeFolder}|${activeCategory}|${includeIdsKey}|${excludeIdsKey}`
      const onlineCacheKey = `panel|${onlineScope}|${onlineSite}|${activeCategory}|${term}|${term ? '' : onlineContextKey}|${onlineBookmarkKey}`

      if (mode === 'local' && !term && localCacheRef.current.has(localCacheKey)) {
        const hit = localCacheRef.current.get(localCacheKey)!
        setTags(hit.items)
        if (hit.categories.length > 0) setLocalCategories(hit.categories)
        setHasMore(hit.hasMore)
        setSuggestions([])
        setLoading(false)
        return () => ac.abort()
      }
      if (mode === 'online') {
        const cachedSnap = getCachedOnlineTagCatalog(onlineCacheKey)
        if (cachedSnap) {
          if (!term && !activeCategory && cachedSnap.items.length > 0) {
            let added = false
            for (const it of cachedSnap.items) {
              const cat = normalizeFlatCategory(it.category)
              if (cat !== '其他') {
                let pool = onlineCategoryPoolsRef.current.get(cat)
                if (!pool) {
                  pool = []
                  onlineCategoryPoolsRef.current.set(cat, pool)
                }
                if (pool.length < 12 && !pool.some((p) => p.id === it.id)) {
                  pool.push(it)
                  added = true
                }
              }
            }
            if (added) setOnlineCoverRev((v) => v + 1)
          }
          const mapped = cachedSnap.items.map(mapOnlineTag)
          setTags(mapped)
          setHasMore(cachedSnap.hasMore)
          setSuggestions(term ? mapped.slice(0, 8) : [])
          setLoading(false)
          return () => ac.abort()
        }
      }

      setLoading(true)

      const load = async () => {
        try {
          if (mode === 'local') {
            const catalog = await fetchLocalTags(
              {
                q: term || undefined,
                folder: scopeFolder || undefined,
                category: !term && activeCategory ? activeCategory : undefined,
                include,
                exclude: effectiveLocalExclude,
                sort: 'count',
                limit: LOCAL_PAGE_SIZE,
                offset: 0,
              },
              ac.signal
            )
            if (ac.signal.aborted) return
            const rows = (catalog.items || []).map(mapLocalTag)
            const cats = catalog.categories || []
            const total = catalog.total || rows.length
            if (!term) {
              localCacheRef.current.set(localCacheKey, {
                items: rows,
                categories: cats,
                total,
                hasMore: Boolean(catalog.hasMore),
              })
              if (localCacheRef.current.size > 36) {
                const oldest = localCacheRef.current.keys().next().value
                if (oldest) localCacheRef.current.delete(oldest)
              }
            }
            if (cats.length > 0 || !activeCategory) {
              setLocalCategories(cats)
            }
            setTags(rows)
            setHasMore(Boolean(catalog.hasMore))
            setSuggestions(term ? rows.slice(0, 8) : [])
          } else {
            const [tagRes, suggList] = await Promise.all([
              onlineApi.tags(
                {
                  site: onlineSite || undefined,
                  category:
                    !term && activeCategory && activeCategory !== '收藏标签'
                      ? activeCategory
                      : undefined,
                  q: term || undefined,
                  contextTags: !term && onlineContextTags.length > 0 ? onlineContextTags : undefined,
                  page: 1,
                  limit: 80,
                },
                ac.signal
              ),
              term ? onlineApi.suggest(term, ac.signal).catch(() => []) : Promise.resolve([]),
            ])
            if (ac.signal.aborted) return
            const items = tagRes.items || []
            if (!term && !activeCategory) {
              let added = false
              for (const it of items) {
                const cat = normalizeFlatCategory(it.category)
                if (cat !== '其他') {
                  let pool = onlineCategoryPoolsRef.current.get(cat)
                  if (!pool) {
                    pool = []
                    onlineCategoryPoolsRef.current.set(cat, pool)
                  }
                  if (pool.length < 12 && !pool.some((p) => p.id === it.id)) {
                    pool.push(it)
                    added = true
                  }
                }
              }
              if (added) setOnlineCoverRev((v) => v + 1)
            }
            setCachedOnlineTagCatalog(onlineCacheKey, {
              items,
              page: 1,
              hasMore: Boolean(tagRes.more),
              error: '',
            })
            const mapped = items.map(mapOnlineTag)
            setTags(mapped)
            setHasMore(Boolean(tagRes.more))
            setSuggestions(
              suggList.slice(0, 8).map((s) => ({
                id: s.id || s.raw || s.name || '',
                raw: s.raw || s.id,
                name: s.name || s.raw || s.id || '',
                site: s.site,
                count: s.count,
              }))
            )
          }
        } catch {
          if (!ac.signal.aborted) {
            setTags([])
            setHasMore(false)
            setSuggestions([])
          }
        } finally {
          if (!ac.signal.aborted) setLoading(false)
        }
      }

      const debounce = window.setTimeout(load, term ? 120 : 0)
      return () => {
        window.clearTimeout(debounce)
        ac.abort()
      }
    }, [
      open,
      mode,
      searchNeedle,
      scopeFolder,
      activeCategory,
      onlineSite,
      onlineScope,
      onlineBookmarkKey,
      onlineContextKey,
      includeIdsKey,
      excludeIdsKey,
      localRefreshTick,
      dirtyNonce,
      onlineEpoch,
      mapLocalTag,
      mapOnlineTag,
    ])

    const loadMoreTags = useCallback(async () => {
      if (!hasMore || loadingMoreRef.current || loading) return
      const gen = scopeGenRef.current
      loadingMoreRef.current = true
      setLoadingMore(true)
      const ac = new AbortController()
      loadMoreAbortRef.current = ac
      try {
        if (mode === 'local') {
          const catalog = await fetchLocalTags(
            {
              q: searchNeedle || undefined,
              folder: scopeFolder || undefined,
              category: !searchNeedle && activeCategory ? activeCategory : undefined,
              include,
              exclude: effectiveLocalExclude,
              sort: 'count',
              limit: LOCAL_PAGE_SIZE,
              offset: tags.length,
            },
            ac.signal
          )
          if (ac.signal.aborted || scopeGenRef.current !== gen) return
          const added = (catalog.items || []).map(mapLocalTag)
          const nextMore = Boolean(catalog.hasMore) && added.length > 0
          setTags((prev) => {
            const seen = new Set(prev.map((x) => x.id))
            const fresh = added.filter((x) => !seen.has(x.id))
            const next = fresh.length > 0 ? [...prev, ...fresh] : prev
            if (!searchNeedle) {
              const localCacheKey = `${scopeFolder}|${activeCategory}|${includeIdsKey}|${excludeIdsKey}`
              const prevCache = localCacheRef.current.get(localCacheKey)
              if (prevCache) {
                localCacheRef.current.set(localCacheKey, {
                  ...prevCache,
                  items: next,
                  hasMore: nextMore,
                })
              }
            }
            return next
          })
          setHasMore(nextMore)
        } else if (!searchNeedle && activeCategory !== '收藏标签') {
          const nextPg = onlinePage + 1
          const res = await onlineApi.tags(
            {
              site: onlineSite || undefined,
              category: activeCategory || undefined,
              page: nextPg,
              limit: 80,
            },
            ac.signal
          )
          if (ac.signal.aborted || scopeGenRef.current !== gen) return
          const added = (res.items || []).map(mapOnlineTag)
          setOnlinePage(nextPg)
          setTags((prev) => {
            const seen = new Set(prev.map((x) => x.id))
            const fresh = added.filter((x) => !seen.has(x.id))
            return fresh.length > 0 ? [...prev, ...fresh] : prev
          })
          setHasMore(Boolean(res.more) && added.length > 0)
        }
      } catch {
        if (!ac.signal.aborted && scopeGenRef.current === gen) {
          setHasMore(false)
        }
      } finally {
        if (loadMoreAbortRef.current === ac) loadMoreAbortRef.current = null
        if (scopeGenRef.current === gen) {
          loadingMoreRef.current = false
          setLoadingMore(false)
        }
      }
    }, [
      hasMore,
      loading,
      mode,
      searchNeedle,
      scopeFolder,
      activeCategory,
      include,
      effectiveLocalExclude,
      includeIdsKey,
      excludeIdsKey,
      tags.length,
      onlinePage,
      onlineSite,
      mapLocalTag,
      mapOnlineTag,
    ])

    const allLoadedRendered = tags.length > 0 && renderedCount >= tags.length

    useEffect(() => {
      const sentinel = loadMoreRef.current
      const root = listScrollRef.current
      if (!open || !hasMore || loading || !allLoadedRendered || !sentinel || !root) return
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            void loadMoreTags()
          }
        },
        { root, rootMargin: '180px 0px' }
      )
      io.observe(sentinel)
      return () => io.disconnect()
    }, [open, hasMore, loading, allLoadedRendered, loadMoreTags])

    const includeSet = useMemo(() => new Set(include.map((t) => t.id)), [include])
    const excludeSet = useMemo(() => new Set(exclude.map((t) => t.id)), [exclude])
    const localGlobalExSet = useMemo(
      () => new Set(localGlobalExclude.map((t) => normTagKey(t.id))),
      [localGlobalExclude]
    )

    useEffect(() => {
      if (!open || !searchNeedle) {
        onSuggestionsChange([])
        return
      }
      onSuggestionsChange(
        suggestions.map((s) => ({
          id: s.id,
          name: s.name,
          raw: s.raw,
          site: s.site,
          count: s.count,
          isInc: includeSet.has(s.id),
          isExc: excludeSet.has(s.id),
        }))
      )
    }, [open, searchNeedle, suggestions, includeSet, excludeSet, onSuggestionsChange])

    const handleSelectTag = useCallback(
      (chip: TagChip, filterMode: 'include' | 'exclude') => {
        onClearSearchDraft()
        onToggleTag(chip, filterMode)
      },
      [onClearSearchDraft, onToggleTag]
    )

    const handleClickCard = useCallback(
      (tag: VisualTagRow, currentlyExcluded: boolean) => {
        if (currentlyExcluded) {
          onRemoveTag(tag.id)
          return
        }
        handleSelectTag({ id: tag.id, name: tag.name, raw: tag.raw, site: tag.site }, 'include')
      },
      [handleSelectTag, onRemoveTag]
    )

    const handleOpenContextMenu = useCallback((e: React.MouseEvent, tag: VisualTagRow) => {
      e.preventDefault()
      e.stopPropagation()
      const rect = asideRef.current?.getBoundingClientRect()
      if (!rect) return
      setTagMenu({
        tag,
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      })
    }, [])

    const commitSearch = useCallback(
      (picked?: TopBarTagSuggestion) => {
        const trimmed = searchDraft.trim()
        if (!trimmed) return
        const targetMode: 'include' | 'exclude' = isNegDraft ? 'exclude' : 'include'
        if (picked) {
          handleSelectTag(
            { id: picked.id, name: picked.name, raw: picked.raw, site: picked.site },
            targetMode
          )
          return
        }
        const needleLower = searchNeedle.toLowerCase()
        const exact = [...suggestions, ...tags].find(
          (t) =>
            t.name.toLowerCase() === needleLower ||
            t.id.toLowerCase() === needleLower ||
            (t.raw && t.raw.toLowerCase() === needleLower)
        )
        if (exact) {
          handleSelectTag(
            { id: exact.id, name: exact.name, raw: exact.raw, site: exact.site },
            targetMode
          )
          return
        }
        if (suggestions.length > 0) {
          const first = suggestions[0]
          handleSelectTag(
            { id: first.id, name: first.name, raw: first.raw, site: first.site },
            targetMode
          )
          return
        }
        if (searchNeedle) {
          const cleanId = searchNeedle.replace(/\s+/g, '_')
          handleSelectTag({ id: cleanId, raw: cleanId, name: searchNeedle }, targetMode)
        }
      },
      [searchDraft, isNegDraft, searchNeedle, suggestions, tags, handleSelectTag]
    )

    useImperativeHandle(ref, () => ({ commitSearch }), [commitSearch])

    const handleToggleBookmark = useCallback(
      async (tag: VisualTagRow) => {
        if (mode === 'local') {
          try {
            await applyBookmarkTag({
              id: tag.id,
              version: tag.version,
              bookmarked: tag.bookmarked,
            })
            notifyLocalTagsDirty()
            onNotify(
              tag.bookmarked
                ? `已取消收藏标签「${tag.name}」`
                : `已收藏并置顶标签「${tag.name}」`
            )
          } catch (err) {
            onNotify((err as Error).message || '收藏标签失败')
          }
        } else if (onlineActions && tag.onlineTag) {
          await onlineActions.toggleBookmark(tag.onlineTag)
        }
      },
      [mode, onlineActions, onNotify]
    )

    const handleToggleGlobalExclude = useCallback(
      (tag: VisualTagRow) => {
        if (mode === 'local') {
          const chip: TagChip = { id: tag.id, name: tag.name, raw: tag.raw }
          const added = toggleLocalGlobalExclude(chip)
          onNotify(
            added ? `已全局排除标签「${tag.name}」` : `已取消全局排除「${tag.name}」`,
            added
              ? {
                  undoLabel: '撤销',
                  onUndo: () => {
                    toggleLocalGlobalExclude(chip)
                  },
                }
              : undefined
          )
        } else if (onlineActions && tag.onlineTag) {
          void onlineActions.toggleGlobalExclude(tag.onlineTag)
        }
      },
      [mode, onlineActions, toggleLocalGlobalExclude, onNotify]
    )

    const isTagGloballyExcluded = useCallback(
      (tag: VisualTagRow) =>
        mode === 'online' && onlineActions && tag.onlineTag
          ? Boolean(onlineActions.excludedTerm(tag.onlineTag))
          : localGlobalExSet.has(normTagKey(tag.id)),
      [mode, onlineActions, localGlobalExSet]
    )

    // Fixed 13-item far-right vertical visual category rail (NO "全部" item; session-random covers per restart!)
    const categoryTiles = useMemo(() => {
      if (mode === 'local') {
        const byId = new Map(
          localCategories.map((c) => [
            c.id === '人工标签' ? '人工标签' : normalizeFlatCategory(c.id),
            c,
          ])
        )
        return LOCAL_TAG_RAIL_CATEGORIES.map((cat) => {
          const hit = byId.get(cat)
          return {
            id: cat,
            label: cat,
            count: hit?.count ?? 0,
            empty: !hit || hit.count <= 0,
            accent:
              cat === '人工标签'
                ? ('manual' as const)
                : cat === '角色作品'
                  ? ('character' as const)
                  : undefined,
            coverSrc: hit?.coverId ? thumbUrl(hit.coverId, hit.thumbnailVersion) : undefined,
            onlineCoverTag: undefined as OnlineTagItem | undefined,
          }
        })
      }

      const validBookmarked = Array.isArray(onlineBookmarked)
        ? onlineBookmarked.filter((b) => Boolean(b && (b.id || b.raw || b.name)))
        : EMPTY_ONLINE_BOOKMARKS
      const usedOnlineIds = new Set<string>()
      return ONLINE_TAG_RAIL_CATEGORIES.map((cat) => {
        if (cat === '收藏标签') {
          let bmTag: OnlineTagItem | undefined
          if (validBookmarked.length > 0) {
            const pickIdx =
              ((ONLINE_CAT_SESSION_SEED ^ hashStr32(cat)) >>> 0) % validBookmarked.length
            const picked = validBookmarked[pickIdx]
            if (picked) {
              const id = picked.id || picked.raw || picked.name
              usedOnlineIds.add(id)
              bmTag = {
                id,
                raw: picked.raw || id,
                name: picked.name || id,
                site: picked.site,
                category: picked.category,
              }
            }
          }
          return {
            id: cat,
            label: cat,
            count: validBookmarked.length,
            empty: validBookmarked.length === 0,
            accent: 'bookmark' as const,
            coverSrc: undefined as string | undefined,
            onlineCoverTag: bmTag,
          }
        }
        const flatCat = cat as FlatTagCategory
        const harvested = onlineCategoryPoolsRef.current.get(flatCat) || []
        const reps: OnlineTagItem[] = (ONLINE_CATEGORY_REPRESENTATIVE_TAGS[flatCat] || []).map(
          (r) => ({
            id: r.id,
            raw: r.raw,
            name: r.name,
            category: flatCat,
          })
        )
        const pool = harvested.length > 0 ? harvested : reps
        let chosen: OnlineTagItem | undefined
        if (pool.length > 0) {
          const seedIdx = ((ONLINE_CAT_SESSION_SEED ^ hashStr32(flatCat)) >>> 0) % pool.length
          chosen = pool[seedIdx]
          for (let step = 0; step < pool.length; step++) {
            const cand = pool[(seedIdx + step) % pool.length]
            if (cand && !usedOnlineIds.has(cand.id)) {
              chosen = cand
              break
            }
          }
          if (chosen) usedOnlineIds.add(chosen.id)
        }
        return {
          id: cat,
          label: cat,
          count: undefined as number | undefined,
          empty: false,
          accent: cat === '角色作品' ? ('character' as const) : undefined,
          coverSrc: undefined as string | undefined,
          onlineCoverTag: chosen,
        }
      })
    }, [mode, localCategories, onlineBookmarked, onlineCoverRev])

    const recentRail = useHorizontalWheelRail(`${mode}-${recentTags.length}-${open}`)

    const visibleTags = useMemo(
      () => (renderedCount >= tags.length ? tags : tags.slice(0, renderedCount)),
      [tags, renderedCount]
    )

    const isCompactCards = tagGridWidth < 258
    const gridColsClass = tagGridWidth >= 372 ? 'grid-cols-3' : 'grid-cols-2'
    const showRecentRow = !searchNeedle && !activeCategory && recentTags.length > 0
    // Exact TopBar-aligned right region: 14px left channel + tagGridWidth + 8px gap + catRailWidth (90px) + 14px right margin
    const totalCanvasWidth = 14 + tagGridWidth + 8 + catRailWidth + 14
    const catTileCount = Math.max(1, categoryTiles.length)
    const catTileHeight = Math.max(
      42,
      Math.min(64, Math.floor((viewportHeight - 58 - 12 - (catTileCount - 1) * 5) / catTileCount))
    )

    const menuIsBookmarked = tagMenu
      ? mode === 'online' && onlineActions && tagMenu.tag.onlineTag
        ? onlineActions.isBookmarked(tagMenu.tag.onlineTag)
        : Boolean(tagMenu.tag.bookmarked)
      : false
    const menuIsExcluded = tagMenu ? excludeSet.has(tagMenu.tag.id) : false
    const menuIsGloballyExcluded = tagMenu ? isTagGloballyExcluded(tagMenu.tag) : false

    return (
      <AnimatePresence>
        {open && (
          <m.aside
            ref={asideRef}
            key="open-tag-canvas"
            data-tag-filter-panel="true"
            data-open-tag-canvas="true"
            aria-label="开放式标签筛选"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{
              x: '100%',
              transition: reduceMotion
                ? { duration: 0 }
                : { duration: 0.25, ease: CANVAS_EASE },
            }}
            transition={
              reduceMotion ? { duration: 0 } : { duration: 0.30, ease: CANVAS_EASE }
            }
            style={{ width: totalCanvasWidth }}
            className={cn(
              // No permanent `will-change-transform` (avoids Chromium/WebView2 compositor texture blur at rest);
              // opaque canvas background matches `#f5f6f9` so DirectWrite LCD subpixel text stays razor-sharp.
              'fixed top-0 right-0 bottom-0 z-[15] flex bg-[#f5f6f9] pr-[14px] pl-[14px]',
              inactive && 'pointer-events-none'
            )}
          >
            {/* Whisper-subtle vertical hairline inside the 14px channel separating Photo Wall & Tag Stream */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-[58px] bottom-[16px] left-[6px] w-px bg-gradient-to-b from-transparent via-slate-900/[0.06] to-transparent"
            />

            {/* Column A: Open Visual Tag Stream — 100% pure tag cards aligned pixel-flush at y=58 */}
            <div
              ref={listScrollRef}
              data-open-tag-stream="true"
              style={{ width: tagGridWidth }}
              className="scrollbar-hide h-full shrink-0 overflow-x-hidden overflow-y-auto overscroll-contain pt-[58px] pb-[76px]"
            >
              {/* Borderless 1-Line Recent Tags Whisper Row (scrolls naturally under TopBar / filter tray blur) */}
              {showRecentRow && (
                <div className="group/recent mb-[6px] flex h-[24px] items-center gap-1.5">
                  <span className="flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-slate-500">
                    <Clock className="size-3" />
                    <span>最近</span>
                  </span>
                  <div
                    ref={recentRail.ref}
                    data-horizontal-wheel-rail="true"
                    style={recentRail.maskStyle}
                    className="scrollbar-hide flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
                  >
                    {recentTags.map((tag) => {
                      const isInc = includeSet.has(tag.id)
                      const isExc = excludeSet.has(tag.id)
                      return (
                        <button
                          key={`rec-${tag.id}`}
                          type="button"
                          title="左键包含 · 右键排除"
                          onClick={() => onToggleTag(tag, 'include')}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            onToggleTag(tag, 'exclude')
                          }}
                          className={cn(
                            'inline-flex h-[21px] shrink-0 items-center rounded-[5px] px-1.5 text-[11px] font-medium transition-colors',
                            isInc
                              ? 'bg-slate-900 text-white'
                              : isExc
                                ? 'bg-rose-500/14 text-rose-700 ring-1 ring-inset ring-rose-500/30'
                                : 'bg-slate-900/[0.055] text-slate-700 hover:bg-slate-900/[0.11] hover:text-slate-950'
                          )}
                        >
                          <span className="max-w-[92px] truncate">{tag.name}</span>
                        </button>
                      )
                    })}
                  </div>
                  <button
                    type="button"
                    title="清空最近标签"
                    aria-label="清空最近标签"
                    onClick={onClearRecentTags}
                    className="shrink-0 rounded-[4px] px-1 py-0.5 text-[10px] text-slate-400 opacity-0 transition-opacity group-hover/recent:opacity-100 hover:bg-slate-900/[0.08] hover:text-slate-800"
                  >
                    清空
                  </button>
                </div>
              )}

              {/* Compact Visual Tag Grid */}
              {loading && tags.length === 0 ? (
                <div className={cn('grid gap-[6px]', gridColsClass)}>
                  {Array.from({ length: 16 }).map((_, i) => (
                    <div
                      key={i}
                      className={cn(
                        'animate-pulse rounded-[6px] bg-slate-900/[0.055]',
                        isCompactCards ? 'h-[64px]' : 'h-[70px]'
                      )}
                    />
                  ))}
                </div>
              ) : tags.length === 0 ? (
                <div className="flex h-52 flex-col items-center justify-center gap-1.5 text-center text-xs text-slate-500">
                  <Tags className="size-5 text-slate-400" />
                  <span>
                    {activeCategory === '人工标签'
                      ? '还没有添加过人工标签'
                      : activeCategory === '收藏标签'
                        ? '还没有收藏过在线标签'
                        : '没有匹配的标签'}
                  </span>
                </div>
              ) : (
                <>
                  <div className={cn('grid gap-[6px]', gridColsClass)}>
                    {visibleTags.map((tag) => (
                      <VisualTagCard
                        key={`${mode}-${tag.site || 'all'}-${tag.id}`}
                        tag={tag}
                        mode={mode}
                        compact={isCompactCards}
                        isInc={includeSet.has(tag.id)}
                        isExc={excludeSet.has(tag.id)}
                        globallyExcluded={isTagGloballyExcluded(tag)}
                        queue={queue}
                        onClickCard={handleClickCard}
                        onOpenContextMenu={handleOpenContextMenu}
                      />
                    ))}
                  </div>
                  {hasMore && allLoadedRendered && (
                    <div ref={loadMoreRef} className="flex h-8 items-center justify-center">
                      <span className="text-[11px] text-slate-400">
                        {loadingMore ? '加载更多标签…' : ''}
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Column B: Far-Right Fixed 13-Item Visual Category Strip (aligned pixel-flush under [- □ ×]!) */}
            <nav
              ref={catRailRef}
              aria-label="标签分类"
              data-tag-category-rail="true"
              style={{ width: catRailWidth }}
              className="scrollbar-hide ml-[8px] flex h-full shrink-0 flex-col gap-[5px] overflow-y-auto overscroll-contain pt-[58px] pb-[12px]"
            >
              {categoryTiles.map((cat) => (
                <CategoryRailTile
                  key={cat.id}
                  label={cat.label}
                  tileHeight={catTileHeight}
                  active={activeCategory === cat.id}
                  dimmed={Boolean(activeCategory) && activeCategory !== cat.id}
                  empty={cat.empty}
                  accent={cat.accent}
                  coverSrc={cat.coverSrc}
                  onlineCoverTag={cat.onlineCoverTag}
                  queue={queue}
                  onClick={() => onSelectCategory(activeCategory === cat.id ? '' : cat.id)}
                />
              ))}
            </nav>

            {/* Right-Click Context Menu on Visual Tag Cards: Bookmark, Exclude & Global Exclude */}
            {tagMenu && (
              <DropdownMenuGlass
                open
                modal={false}
                onOpenChange={(isOpen) => {
                  if (!isOpen) setTagMenu(null)
                }}
              >
                <DropdownMenuGlassTrigger asChild>
                  <span
                    className="pointer-events-none absolute size-px"
                    style={{ left: tagMenu.x, top: tagMenu.y }}
                  />
                </DropdownMenuGlassTrigger>
                <DropdownMenuGlassContent
                  align="start"
                  aria-label="标签筛选操作"
                  onEscapeKeyDown={(event) => event.stopPropagation()}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuGlassItem onSelect={() => handleToggleBookmark(tagMenu.tag)}>
                    <Bookmark
                      className={cn(
                        'size-3.5',
                        menuIsBookmarked && 'fill-amber-400 text-amber-500'
                      )}
                    />
                    <span>{menuIsBookmarked ? '取消收藏标签' : '收藏标签'}</span>
                  </DropdownMenuGlassItem>
                  <DropdownMenuGlassItem
                    onSelect={() =>
                      handleSelectTag(
                        {
                          id: tagMenu.tag.id,
                          name: tagMenu.tag.name,
                          raw: tagMenu.tag.raw,
                          site: tagMenu.tag.site,
                        },
                        'exclude'
                      )
                    }
                  >
                    <Minus className={cn('size-3.5', menuIsExcluded && 'text-rose-600')} />
                    <span>{menuIsExcluded ? '取消排除此标签' : '排除此标签'}</span>
                  </DropdownMenuGlassItem>
                  <DropdownMenuGlassItem
                    onSelect={() => handleToggleGlobalExclude(tagMenu.tag)}
                  >
                    <Ban className={cn('size-3.5', menuIsGloballyExcluded && 'text-rose-600')} />
                    <span>{menuIsGloballyExcluded ? '取消全局排除' : '全局排除标签'}</span>
                  </DropdownMenuGlassItem>
                </DropdownMenuGlassContent>
                </DropdownMenuGlass>
              )}
          </m.aside>
        )}
      </AnimatePresence>
    )
  }
)
