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
  GitBranch,
  Layers,
  Minus,
  Sparkles,
  Tags,
  X,
} from 'lucide-react'
import {
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassTrigger,
  TooltipGlass,
} from '@/components/glass'
import { applyBookmarkTag, fetchLocalTags, thumbUrl } from '@/lib/api/local'
import { ONLINE_SITES, onlineApi } from '@/lib/api/online'
import type {
  OnlineBookmarkedTag,
  OnlineRelatedTagItem,
  OnlineSite,
  OnlineTagItem,
  TagCatalogItem,
  TagCategoryNode,
  TagChip,
} from '@/lib/api/types'
import type { OnlineRelatedIndex } from './onlineRelatedTags'
import {
  LOCAL_TAG_RAIL_CATEGORIES,
  normalizeFlatCategory,
  ONLINE_CATEGORY_REPRESENTATIVE_TAGS,
  ONLINE_TAG_RAIL_CATEGORIES,
  type FlatTagCategory,
} from '@/lib/tagTaxonomy'
import { cn, fmtTagNum, normTagKey } from '@/lib/utils'
import { notifyLocalTagBookmarkChanged } from '@/modules/gallery/useLocalGallery'
import { OnlineTagCover, useTagCoverQueue } from './OnlineTagCover'
import {
  getCachedOnlineTagCatalog,
  getOnlineTagSessionEpoch,
  setCachedOnlineTagCatalog,
  subscribeOnlineTagSessionReset,
} from './onlineTagSessionCache'
import type { OnlineTagActions } from './useOnlineTags'
import { useAppStore } from '@/store/appStore'

const PANEL_CHUNK_SIZE = 24
const INITIAL_RENDER_CHUNK = 40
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
  commitSearch: () => void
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
  onlinePanelTab?: 'related' | 'catalog'
  onSelectOnlinePanelTab?: (tab: 'related' | 'catalog') => void
  onlineRelatedIndex?: OnlineRelatedIndex | null
  onlineLoadedCount?: number
  onlineHasMoreWorks?: boolean
  onLoadMoreOnlineWorks?: () => void
  onAddOnlineOrBranch?: (tag: TagChip) => void
  include: TagChip[]
  exclude: TagChip[]
  recentTags: TagChip[]
  activeCategory: string
  searchDraft: string
  onClearSearchDraft: () => void
  onSelectCategory: (category: string) => void
  onToggleTag: (tag: TagChip, filterMode: 'include' | 'exclude') => void
  onRemoveTag: (id: string) => void
  onClearRecentTags: () => void
  onNotify: (msg: string, opts?: { undoLabel?: string; onUndo?: () => void }) => void
}

interface VisualTagRow {
  id: string
  cid?: string
  name: string
  raw?: string
  qualifier?: string
  kind?: string
  site?: string
  sites?: string[]
  siteTerms?: Record<string, string[]>
  hyponymCount?: number
  resultSites?: OnlineSite[]
  narrowing?: boolean
  count?: number
  category?: string
  bookmarked?: boolean
  version?: number
  coverSrc?: string
  onlineTag?: OnlineTagItem
  isRelated?: boolean
}

const SITE_SHORT: Record<string, string> = {
  pixiv: 'P',
  danbooru: 'D',
  yandere: 'Y',
  safebooru: 'S',
}

function toUnifiedTagChip(tag: VisualTagRow): TagChip {
  return {
    id: tag.cid || tag.id,
    cid: tag.cid,
    name: tag.name,
    raw: tag.raw || tag.id,
    qualifier: tag.qualifier,
    kind: tag.kind,
    site: tag.site,
    // Provenance only — NEVER locks `siteScope`!
    siteScope: null,
    originSite: tag.site,
    originRaw: tag.raw || tag.id,
    sites: tag.sites || tag.onlineTag?.sites,
    siteTerms: tag.siteTerms || tag.onlineTag?.siteTerms,
    hyponymCount: tag.hyponymCount ?? tag.onlineTag?.hyponymCount,
  }
}

function formatOnlineTagTooltip(tag: VisualTagRow): string {
  const parts: string[] = []
  if (tag.qualifier) parts.push(`限定：${tag.qualifier}`)
  const terms = tag.siteTerms || tag.onlineTag?.siteTerms
  if (terms && Object.keys(terms).length > 0) {
    const entries = Object.entries(terms)
      .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
      .map(([s, arr]) => `${ONLINE_SITES[s as OnlineSite] || s}: ${arr.slice(0, 2).join(' / ')}`)
    if (entries.length > 0) parts.push(entries.join(' · '))
  }
  if (tag.resultSites && tag.resultSites.length > 0) {
    parts.push(`当前结果命中：${tag.resultSites.map((s) => ONLINE_SITES[s] || s).join('、')}`)
  }
  if (tag.hyponymCount && tag.hyponymCount > 0) {
    parts.push(`含 ${tag.hyponymCount} 个已核准下位标签（可在已选条件中展开）`)
  }
  return parts.join('\n') || tag.raw || tag.name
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
  onlineSite,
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
  onlineSite: string
  compact: boolean
  isInc: boolean
  isExc: boolean
  globallyExcluded: boolean
  queue: ReturnType<typeof useTagCoverQueue>
  onClickCard: (tag: VisualTagRow, isExc: boolean) => void
  onOpenContextMenu: (e: React.MouseEvent, tag: VisualTagRow) => void
}) {
  const [resolvedCoverSite, setResolvedCoverSite] = useState<string | undefined>(undefined)

  useEffect(() => {
    setResolvedCoverSite(undefined)
  }, [tag.id])

  const cachedCover = tag.onlineTag && !tag.isRelated ? queue.getCached(tag.id, tag.site) : undefined
  const cachedCoverSite = typeof cachedCover === 'object' ? cachedCover.site : undefined
  const verifiedSites = tag.sites?.length
    ? tag.sites
    : tag.onlineTag?.sites?.length
      ? tag.onlineTag.sites
      : []
  const confirmedSite = verifiedSites.find(Boolean)
  const displaySiteKey =
    mode === 'online'
      ? confirmedSite || resolvedCoverSite || cachedCoverSite || tag.site || onlineSite || undefined
      : undefined
  const displaySiteLabel =
    mode === 'online'
      ? verifiedSites.length > 1
        ? verifiedSites.map((s) => SITE_SHORT[s] || s).join('·')
        : displaySiteKey
          ? ONLINE_SITES[displaySiteKey as OnlineSite] || displaySiteKey
          : ''
      : ''
  // Never display fabricated online total artwork counts (§1.4 / §6.2); keep local photo counts!
  const hasCount = mode === 'local' && tag.count !== undefined && tag.count > 0

  const heightCls = compact ? 'h-[64px]' : 'h-[70px]'
  const cardEl = (
    <div
      data-visual-tag-card={tag.cid || tag.id}
      data-tag-sites={verifiedSites.join(',')}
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
        'group relative cursor-pointer overflow-hidden rounded-[6px] transition-[box-shadow,transform] duration-150 ease-out active:scale-[0.975]',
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
        {tag.isRelated ? (
          tag.coverSrc ? (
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
          )
        ) : tag.onlineTag ? (
          <OnlineTagCover
            tag={tag.onlineTag}
            queue={queue}
            excluded={globallyExcluded}
            compact
            onResolveSite={setResolvedCoverSite}
          />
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

      {/* Top-Right: Verified Multi-Site Indicator Dots (Online mode) */}
      {mode === 'online' && verifiedSites.length > 0 && (
        <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-[3px] rounded bg-black/38 px-1 py-[2px] backdrop-blur-[2px]">
          {verifiedSites.map((s) => {
            const hitInResults = tag.resultSites?.includes(s as OnlineSite)
            return (
              <span
                key={s}
                className={cn(
                  'text-[8.5px] leading-none font-bold tracking-tight',
                  hitInResults ? 'text-emerald-300' : 'text-white/80'
                )}
              >
                {SITE_SHORT[s] || s[0]?.toUpperCase()}
              </span>
            )
          })}
        </div>
      )}

      {/* Bottom: Tag Name + Qualifier + Count / Site */}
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
        {(hasCount || tag.qualifier || (mode === 'online' && verifiedSites.length <= 1 && displaySiteLabel)) && (
          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] leading-[12px] tabular-nums text-white/75 [text-shadow:0_1px_2px_rgba(0,0,0,0.72)]">
            {hasCount && <span>{fmtTagNum(tag.count!)} 张</span>}
            {tag.qualifier && <span className="truncate text-amber-200/90">{tag.qualifier}</span>}
            {mode === 'online' && verifiedSites.length <= 1 && displaySiteLabel && (
              <span className="truncate">{displaySiteLabel}</span>
            )}
          </div>
        )}
      </div>
    </div>
  )

  if (mode === 'online') {
    return (
      <TooltipGlass
        side="left"
        delayDuration={520}
        content={tag.name}
        hint={formatOnlineTagTooltip(tag)}
      >
        {cardEl}
      </TooltipGlass>
    )
  }
  return cardEl
})

const CategoryRailTile = memo(function CategoryRailTile({
  label,
  tileHeight,
  mediaStageHeight,
  active,
  dimmed,
  empty,
  accent,
  coverSrc,
  onlineCoverTag,
  queue,
  reduceMotion,
  onClick,
}: {
  label: string
  tileHeight: number
  mediaStageHeight: number
  active: boolean
  dimmed: boolean
  empty?: boolean
  accent?: 'manual' | 'character' | 'bookmark'
  coverSrc?: string
  onlineCoverTag?: OnlineTagItem
  queue: ReturnType<typeof useTagCoverQueue>
  reduceMotion: boolean
  onClick: () => void
}) {
  const hasVisual = Boolean(onlineCoverTag || coverSrc)
  const hasDarkBackdrop = active || hasVisual || !empty
  // Fixed-height inner media stage keeps every cover image at constant layout dimensions (90 x activeH)
  // while the outer tile aperture smoothly breathes open/closed — zero landscape aspect-flip jitter!
  const mediaMotionCls = cn(
    reduceMotion
      ? 'transition-none duration-0'
      : 'transition-[transform,filter] duration-[320ms] ease-[cubic-bezier(0.22,1,0.36,1)]',
    active
      ? 'scale-100 saturate-[1.10] brightness-[1.03] group-hover:scale-[1.04]'
      : dimmed
        ? 'scale-100 saturate-[0.58] brightness-[0.82] group-hover:scale-[1.06] group-hover:saturate-100 group-hover:brightness-[0.98]'
        : 'scale-100 group-hover:scale-[1.06] group-hover:brightness-[1.04]'
  )

  return (
    <TooltipGlass
      side="left"
      delayDuration={420}
      content={active ? `取消筛选「${label}」` : `按「${label}」筛选标签`}
      hint={active ? '点击恢复全部标签' : undefined}
    >
      <button
        type="button"
        data-tag-category-card={label}
        data-tag-category-active={active ? 'true' : 'false'}
        aria-pressed={active}
        onClick={onClick}
        style={{ height: tileHeight }}
        className={cn(
          'group relative w-full shrink-0 cursor-pointer overflow-hidden rounded-[7px] text-left active:scale-[0.975]',
          reduceMotion
            ? 'transition-none duration-0'
            : 'transition-[height,box-shadow,transform] duration-[280ms] ease-[cubic-bezier(0.22,1,0.36,1)]',
          active
            ? hasVisual
              ? 'z-10 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.74),inset_0_1px_0_rgba(255,255,255,0.9),0_8px_20px_-4px_rgba(15,23,42,0.34),0_2px_6px_rgba(15,23,42,0.14)]'
              : 'z-10 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.24),0_8px_20px_-4px_rgba(15,23,42,0.32),0_2px_6px_rgba(15,23,42,0.14)]'
            : empty && !hasVisual
              ? 'ring-1 ring-inset ring-slate-900/[0.08] hover:ring-slate-900/25'
              : 'ring-1 ring-inset ring-black/[0.07] hover:ring-white/45 hover:shadow-[0_3px_10px_-2px_rgba(15,23,42,0.18)]'
        )}
      >
        {onlineCoverTag ? (
          <OnlineTagCover
            tag={onlineCoverTag}
            queue={queue}
            compact
            mediaHeight={mediaStageHeight}
            mediaClassName={mediaMotionCls}
            imgClassName="size-full object-cover object-[50%_22%]"
          />
        ) : coverSrc ? (
          <div
            style={{ height: mediaStageHeight }}
            className={cn(
              'pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2',
              mediaMotionCls
            )}
          >
            <img
              src={coverSrc}
              alt=""
              loading="lazy"
              decoding="sync"
              draggable={false}
              className="size-full object-cover object-[50%_22%]"
            />
          </div>
        ) : (
          <div
            className={cn(
              'absolute inset-0 transition-colors duration-200',
              active
                ? 'bg-gradient-to-br from-slate-800 via-slate-900 to-slate-950'
                : empty
                  ? 'bg-slate-900/[0.05] group-hover:bg-slate-900/[0.08]'
                  : 'bg-gradient-to-br from-slate-700/85 via-slate-800/85 to-slate-900/90'
            )}
          />
        )}

        {hasVisual && (
          <div
            className={cn(
              'pointer-events-none absolute inset-0 transition-opacity duration-200',
              active
                ? 'bg-gradient-to-t from-black/82 via-black/14 to-white/[0.08]'
                : dimmed
                  ? 'bg-gradient-to-t from-black/82 via-black/30 to-black/12 group-hover:from-black/72 group-hover:via-black/18'
                  : 'bg-gradient-to-t from-black/80 via-black/24 to-black/8 group-hover:from-black/70 group-hover:via-black/16'
            )}
          />
        )}

        {/* Active Hover-Only Cancel Cue: invisible at rest for pure artwork, whispers in on hover */}
        {active && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1.5 right-1.5 z-20 flex size-[16px] items-center justify-center rounded-full bg-black/40 text-white/90 opacity-0 backdrop-blur-[4px] transition-opacity duration-150 group-hover:opacity-100"
          >
            <X className="size-2.5 stroke-[2.5]" />
          </span>
        )}

        {/* Editorial Bottom Typography: expands smoothly with whisper '筛选中' cue when active */}
        <div
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-0 z-10',
            active ? 'px-2 pb-[7px]' : 'px-1.5 pb-1.5'
          )}
        >
          <AnimatePresence initial={false}>
            {active && (
              <m.div
                key="cat-active-cue"
                initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 3 }}
                transition={
                  reduceMotion
                    ? { duration: 0 }
                    : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
                }
                className="mb-[2px] flex items-center gap-1 text-[9.5px] leading-none font-medium tracking-[0.03em] text-white/80 [text-shadow:0_1px_2.5px_rgba(0,0,0,0.85)]"
              >
                <span className="size-[5px] shrink-0 rounded-full bg-white shadow-[0_0_6px_rgba(255,255,255,0.95)]" />
                <span>筛选中</span>
              </m.div>
            )}
          </AnimatePresence>

          <div
            className={cn(
              'flex items-center gap-1 truncate transition-[color] duration-150',
              active
                ? 'text-[12px] leading-[15px] font-bold text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.88)]'
                : hasDarkBackdrop
                  ? cn(
                      'text-[11px] leading-[14px] [text-shadow:0_1px_2px_rgba(0,0,0,0.82)]',
                      dimmed
                        ? 'font-medium text-white/78 group-hover:text-white'
                        : 'font-semibold text-white'
                    )
                  : 'text-[11px] leading-[14px] font-semibold text-slate-600 group-hover:text-slate-900'
            )}
          >
            {accent === 'manual' && (
              <span
                aria-hidden="true"
                className="size-[4.5px] shrink-0 rounded-full bg-sky-300/90"
              />
            )}
            {accent === 'character' && (
              <span
                aria-hidden="true"
                className="size-[4.5px] shrink-0 rounded-full bg-amber-300 shadow-[0_0_5px_rgba(252,211,77,0.75)]"
              />
            )}
            {accent === 'bookmark' && (
              <Bookmark
                aria-hidden="true"
                className={cn(
                  'size-2.5 shrink-0',
                  hasDarkBackdrop
                    ? 'fill-amber-300 text-amber-300'
                    : 'fill-amber-500/80 text-amber-500'
                )}
              />
            )}
            <span className="truncate">{label}</span>
          </div>
        </div>
      </button>
    </TooltipGlass>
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
      onlinePanelTab = 'catalog',
      onSelectOnlinePanelTab,
      onlineRelatedIndex = null,
      onlineLoadedCount = 0,
      onlineHasMoreWorks = false,
      onLoadMoreOnlineWorks,
      onAddOnlineOrBranch,
      include,
      exclude,
      recentTags,
      activeCategory,
      searchDraft,
      onClearSearchDraft,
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
    const localCoverLockRef = useRef<Map<string, string>>(new Map())
    const onlineCategoryPoolsRef = useRef<Map<string, OnlineTagItem[]>>(new Map())
    const lockedOnlineCatCoverRef = useRef<Map<string, OnlineTagItem>>(new Map())
    const onlineRawItemsRef = useRef<OnlineTagItem[]>([])
    const onlinePageRef = useRef(1)
    onlinePageRef.current = onlinePage
    const tagsRef = useRef<VisualTagRow[]>([])
    tagsRef.current = tags
    const streamScrollMapRef = useRef<Map<string, number>>(new Map())
    const prevStructuralScopeRef = useRef<string>('')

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
        lockedOnlineCatCoverRef.current.clear()
        setOnlineCoverRev((v) => v + 1)
        setOnlineEpoch(getOnlineTagSessionEpoch())
      })
    }, [])

    useEffect(() => {
      onlineCategoryPoolsRef.current.clear()
      lockedOnlineCatCoverRef.current.clear()
      setOnlineCoverRev((v) => v + 1)
    }, [onlineSite, onlineScope])

    useEffect(() => {
      localCacheRef.current.clear()
      localCoverLockRef.current.clear()
    }, [localRefreshTick, scopeFolder])

    useEffect(() => {
      const onDirty = () => {
        localCacheRef.current.clear()
        localCoverLockRef.current.clear()
        setDirtyNonce((n) => n + 1)
      }
      const onBookmarkChanged = (e: Event) => {
        const detail = (e as CustomEvent<{ id?: string; bookmarked?: boolean; version?: number }>).detail
        if (!detail?.id) return
        const targetKey = normTagKey(detail.id)
        const patchRow = (row: VisualTagRow) =>
          normTagKey(row.id) === targetKey
            ? {
                ...row,
                bookmarked: Boolean(detail.bookmarked),
                version: typeof detail.version === 'number' ? detail.version : row.version,
              }
            : row
        setTags((prev) => prev.map(patchRow))
        for (const [k, snap] of localCacheRef.current.entries()) {
          localCacheRef.current.set(k, {
            ...snap,
            items: snap.items.map(patchRow),
          })
        }
      }
      window.addEventListener('imtage-local-tags-dirty', onDirty)
      window.addEventListener('imtage-local-tag-bookmark-changed', onBookmarkChanged)
      return () => {
        window.removeEventListener('imtage-local-tags-dirty', onDirty)
        window.removeEventListener('imtage-local-tag-bookmark-changed', onBookmarkChanged)
      }
    }, [])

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

    // Structural scope key (ONLY changes on mode/search/folder/category/site/session change).
    // Toggling include/exclude/global-exclude/bookmark NEVER resets scroll position, wipes
    // renderedCount, refreshes the tag list, or re-orders the tag grid!
    const structuralScopeKey = `${mode}|${searchNeedle}|${scopeFolder}|${activeCategory}|${onlineSite}|${onlineScope}|${onlineEpoch}`

    // Persist scroll position per structuralScopeKey so closing & reopening the Tag Panel
    // returns to the exact tag scroll offset instead of jumping back to top.
    useEffect(() => {
      if (!open) return
      const el = listScrollRef.current
      if (!el) return
      const onScroll = () => {
        streamScrollMapRef.current.set(structuralScopeKey, el.scrollTop)
      }
      el.addEventListener('scroll', onScroll, { passive: true })
      return () => el.removeEventListener('scroll', onScroll)
    }, [open, structuralScopeKey])

    useEffect(() => {
      if (!open) return
      const scopeChanged = prevStructuralScopeRef.current !== structuralScopeKey
      prevStructuralScopeRef.current = structuralScopeKey
      if (scopeChanged) {
        scopeGenRef.current += 1
        loadMoreAbortRef.current?.abort()
        loadMoreAbortRef.current = null
        loadingMoreRef.current = false
        setLoadingMore(false)
        // Keep first viewport rendered immediately (no 1-frame blank white flash on category switch!)
        setRenderedCount(INITIAL_RENDER_CHUNK)
        setOnlinePage(1)
        onlinePageRef.current = 1
      }
      const savedTop = scopeChanged ? 0 : (streamScrollMapRef.current.get(structuralScopeKey) ?? 0)
      if (scopeChanged) {
        streamScrollMapRef.current.set(structuralScopeKey, 0)
      }
      const raf = requestAnimationFrame(() => {
        if (listScrollRef.current) {
          listScrollRef.current.scrollTop = savedTop
        }
      })
      return () => cancelAnimationFrame(raf)
    }, [structuralScopeKey, open])

    useEffect(() => {
      if (!open || renderedCount >= tags.length) return
      const raf = requestAnimationFrame(() => {
        setRenderedCount((prev) => Math.min(tags.length, prev + PANEL_CHUNK_SIZE))
      })
      return () => cancelAnimationFrame(raf)
    }, [open, renderedCount, tags.length])

    const mapLocalTag = useCallback(
      (item: TagCatalogItem): VisualTagRow => {
        const freshCover = item.coverId ? thumbUrl(item.coverId, item.thumbnailVersion) : undefined
        let lockedCover = localCoverLockRef.current.get(item.id)
        if (!lockedCover && freshCover) {
          localCoverLockRef.current.set(item.id, freshCover)
          lockedCover = freshCover
        }
        return {
          id: item.id,
          name: item.name,
          raw: item.raw,
          count: item.count,
          category: normalizeFlatCategory(item.category),
          bookmarked: Boolean(item.bookmarked),
          version: item.version,
          coverSrc: lockedCover || freshCover,
        }
      },
      []
    )

    const mapOnlineTag = useCallback(
      (tag: OnlineTagItem): VisualTagRow => ({
        id: tag.cid || tag.id,
        cid: tag.cid,
        name: tag.name,
        raw: tag.raw,
        qualifier: tag.qualifier,
        kind: tag.kind,
        site: tag.site,
        sites: tag.sites,
        siteTerms: tag.siteTerms,
        hyponymCount: tag.hyponymCount,
        count: tag.count,
        category: normalizeFlatCategory(tag.category),
        bookmarked: onlineActions ? onlineActions.isBookmarked(tag) : Boolean(tag.bookmarked),
        onlineTag: tag,
      }),
      [onlineActions]
    )

    const mapRelatedTag = useCallback(
      (item: OnlineRelatedTagItem): VisualTagRow => ({
        id: item.cid,
        cid: item.cid,
        name: item.name,
        raw: item.raw,
        qualifier: item.qualifier,
        kind: item.kind,
        site: item.coverSite || item.site,
        sites: item.sites,
        siteTerms: item.siteTerms,
        hyponymCount: item.hyponymCount,
        resultSites: item.resultSites,
        narrowing: item.narrowing,
        category: normalizeFlatCategory(item.category),
        bookmarked: onlineActions ? onlineActions.isBookmarked(item) : false,
        coverSrc: item.thumb || undefined,
        onlineTag: item,
        isRelated: true,
      }),
      [onlineActions]
    )

    const mapLocalTagRef = useRef(mapLocalTag)
    mapLocalTagRef.current = mapLocalTag
    const mapOnlineTagRef = useRef(mapOnlineTag)
    mapOnlineTagRef.current = mapOnlineTag

    const onlineCacheKey = `panel|${onlineScope}|${onlineSite}|${activeCategory}|${searchNeedle}`
    const onlineCacheKeyRef = useRef(onlineCacheKey)
    onlineCacheKeyRef.current = onlineCacheKey

    // Load visual tags + categories.
    // Critical: Neither Local nor Online tag catalog ever re-fetches or re-orders when clicking,
    // excluding, globally excluding, or bookmarking tags! Only true structural changes (search
    // text, category selection, folder/site switch, or explicit refresh) reload the list.
    useEffect(() => {
      if (!open) return
      const ac = new AbortController()
      const term = searchNeedle
      const curOnlineCacheKey = `panel|${onlineScope}|${onlineSite}|${activeCategory}|${term}`

      if (mode === 'online' && activeCategory === '收藏标签') {
        const needleNorm = term ? normTagKey(term) : ''
        const needleLower = term.toLowerCase()
        const bmRows: VisualTagRow[] = (
          Array.isArray(onlineBookmarkedRef.current) ? onlineBookmarkedRef.current : []
        )
          .filter((b) => {
            if (!b || !(b.id || b.raw || b.name)) return false
            if (!term) return true
            return [b.name, b.id, b.raw].some((field) => {
              if (!field) return false
              return (
                field.toLowerCase().includes(needleLower) ||
                normTagKey(field).includes(needleNorm)
              )
            })
          })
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
        onlineRawItemsRef.current = bmRows
          .map((r) => r.onlineTag)
          .filter((t): t is OnlineTagItem => Boolean(t))
        setTags(bmRows)
        setRenderedCount(Math.max(INITIAL_RENDER_CHUNK, bmRows.length))
        setHasMore(false)
        setLoading(false)
        return () => ac.abort()
      }

      const localCacheKey = `${scopeFolder}|${activeCategory}`

      if (mode === 'local' && !term && localCacheRef.current.has(localCacheKey)) {
        const hit = localCacheRef.current.get(localCacheKey)!
        setTags(hit.items)
        setRenderedCount((prev) => Math.max(prev, Math.min(hit.items.length, INITIAL_RENDER_CHUNK)))
        if (hit.categories.length > 0) setLocalCategories(hit.categories)
        setHasMore(hit.hasMore)
        setLoading(false)
        return () => ac.abort()
      }
      if (mode === 'online') {
        const cachedSnap = getCachedOnlineTagCatalog(curOnlineCacheKey)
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
          onlineRawItemsRef.current = cachedSnap.items
          const mapped = cachedSnap.items.map((t) => mapOnlineTagRef.current(t))
          setOnlinePage(cachedSnap.page || 1)
          onlinePageRef.current = cachedSnap.page || 1
          setTags(mapped)
          setRenderedCount((prev) => Math.max(prev, Math.min(mapped.length, INITIAL_RENDER_CHUNK)))
          setHasMore(cachedSnap.hasMore)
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
                category: activeCategory || undefined,
                sort: 'count',
                limit: LOCAL_PAGE_SIZE,
                offset: 0,
              },
              ac.signal
            )
            if (ac.signal.aborted) return
            const rows = (catalog.items || []).map((it) => mapLocalTagRef.current(it))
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
            setRenderedCount((prev) => Math.max(prev, Math.min(rows.length, INITIAL_RENDER_CHUNK)))
            setHasMore(Boolean(catalog.hasMore))
          } else {
            const tagRes = await onlineApi.tags(
              {
                site: onlineSite || undefined,
                category:
                  activeCategory && activeCategory !== '收藏标签'
                    ? activeCategory
                    : undefined,
                q: term || undefined,
                page: 1,
                limit: 0,
              },
              ac.signal
            )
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
            onlineRawItemsRef.current = items
            setOnlinePage(1)
            onlinePageRef.current = 1
            setCachedOnlineTagCatalog(curOnlineCacheKey, {
              items,
              page: 1,
              hasMore: Boolean(tagRes.more),
              error: '',
            })
            const mapped = items.map((t) => mapOnlineTagRef.current(t))
            setTags(mapped)
            setRenderedCount((prev) => Math.max(prev, Math.min(mapped.length, INITIAL_RENDER_CHUNK)))
            setHasMore(Boolean(tagRes.more))
          }
        } catch {
          if (!ac.signal.aborted) {
            setTags([])
            setHasMore(false)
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
      // Only re-run bookmarks list when viewing 收藏标签
      activeCategory === '收藏标签' ? onlineBookmarkKey : '',
      localRefreshTick,
      dirtyNonce,
      onlineEpoch,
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
              category: activeCategory || undefined,
              sort: 'count',
              limit: LOCAL_PAGE_SIZE,
              offset: tagsRef.current.length,
            },
            ac.signal
          )
          if (ac.signal.aborted || scopeGenRef.current !== gen) return
          const added = (catalog.items || []).map((it) => mapLocalTagRef.current(it))
          const nextMore = Boolean(catalog.hasMore) && added.length > 0
          setTags((prev) => {
            const seen = new Set(prev.map((x) => x.id))
            const fresh = added.filter((x) => !seen.has(x.id))
            const next = fresh.length > 0 ? [...prev, ...fresh] : prev
            if (!searchNeedle) {
              const localCacheKey = `${scopeFolder}|${activeCategory}`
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
          // Advance up to 3 pages if an intermediate page happens to contain only duplicates,
          // and persist ALL loaded pages into onlineTagSessionCache so nothing is ever lost.
          let nextPg = onlinePageRef.current
          let serverMore = true
          const seenIds = new Set(onlineRawItemsRef.current.map((x) => x.id))
          const collectedRaw: OnlineTagItem[] = []
          for (let hop = 0; hop < 3 && serverMore; hop++) {
            nextPg += 1
            const res = await onlineApi.tags(
              {
                site: onlineSite || undefined,
                category: activeCategory || undefined,
                page: nextPg,
                limit: 0,
              },
              ac.signal
            )
            if (ac.signal.aborted || scopeGenRef.current !== gen) return
            serverMore = Boolean(res.more)
            for (const item of res.items || []) {
              if (!seenIds.has(item.id)) {
                seenIds.add(item.id)
                collectedRaw.push(item)
              }
            }
            if (collectedRaw.length >= 16) break
          }
          if (ac.signal.aborted || scopeGenRef.current !== gen) return
          onlinePageRef.current = nextPg
          setOnlinePage(nextPg)
          if (collectedRaw.length > 0) {
            const mergedRaw = [...onlineRawItemsRef.current, ...collectedRaw]
            onlineRawItemsRef.current = mergedRaw
            setCachedOnlineTagCatalog(onlineCacheKeyRef.current, {
              items: mergedRaw,
              page: nextPg,
              hasMore: serverMore,
              error: '',
            })
            const addedRows = collectedRaw.map((t) => mapOnlineTagRef.current(t))
            setTags((prev) => {
              const seen = new Set(prev.map((x) => x.id))
              const fresh = addedRows.filter((x) => !seen.has(x.id))
              return fresh.length > 0 ? [...prev, ...fresh] : prev
            })
          } else {
            setCachedOnlineTagCatalog(onlineCacheKeyRef.current, {
              items: onlineRawItemsRef.current,
              page: nextPg,
              hasMore: serverMore,
              error: '',
            })
          }
          setHasMore(serverMore)
        }
      } catch {
        // Keep hasMore true on transient network errors so scrolling again can retry cleanly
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
      onlineSite,
    ])

    const allLoadedRendered = tags.length > 0 && renderedCount >= tags.length

    useEffect(() => {
      const sentinel = loadMoreRef.current
      const root = listScrollRef.current
      if (!open || !hasMore || loading || !allLoadedRendered || !root) return
      const checkScroll = () => {
        if (loadingMoreRef.current) return
        const remaining = root.scrollHeight - (root.scrollTop + root.clientHeight)
        if (remaining < 360) {
          void loadMoreTags()
        }
      }
      root.addEventListener('scroll', checkScroll, { passive: true })
      const rafCheck = requestAnimationFrame(checkScroll)
      let io: IntersectionObserver | null = null
      if (sentinel) {
        io = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              void loadMoreTags()
            }
          },
          { root, rootMargin: '320px 0px' }
        )
        io.observe(sentinel)
      }
      return () => {
        cancelAnimationFrame(rafCheck)
        root.removeEventListener('scroll', checkScroll)
        io?.disconnect()
      }
    }, [open, hasMore, loading, allLoadedRendered, loadMoreTags, tags.length])

    const includeSet = useMemo(() => new Set(include.map((t) => t.cid || t.id)), [include])
    const excludeSet = useMemo(() => new Set(exclude.map((t) => t.cid || t.id)), [exclude])
    const localGlobalExSet = useMemo(
      () => new Set(localGlobalExclude.map((t) => normTagKey(t.id))),
      [localGlobalExclude]
    )

    // Hover-freeze order lock for Dynamic Related Tags (§6.2 #4)
    const [relatedHovered, setRelatedHovered] = useState(false)
    const frozenRelatedOrderRef = useRef<string[] | null>(null)
    const isOnlineRelatedView =
      mode === 'online' && onlinePanelTab === 'related' && !searchNeedle && activeCategory !== '收藏标签'

    const relatedRows = useMemo<VisualTagRow[]>(() => {
      if (!isOnlineRelatedView || !onlineRelatedIndex) return []
      const excludeKeys = new Set<string>()
      for (const t of [...include, ...exclude]) {
        if (t.cid) excludeKeys.add(t.cid)
        if (t.id) excludeKeys.add(normTagKey(t.id))
        if (t.raw) excludeKeys.add(normTagKey(t.raw))
      }
      if (onlineActions) {
        for (const r of onlineActions.excludedRules) {
          if (r.cid) excludeKeys.add(r.cid)
          if (r.raw) excludeKeys.add(normTagKey(r.raw))
        }
      }
      const ranked = onlineRelatedIndex.rank({
        excludeKeys,
        category: activeCategory || undefined,
        limit: 96,
        frozenOrder: relatedHovered ? frozenRelatedOrderRef.current : null,
      })
      if (!relatedHovered) {
        frozenRelatedOrderRef.current = ranked.map((x) => x.cid)
      }
      return ranked.map(mapRelatedTag)
    }, [
      isOnlineRelatedView,
      onlineRelatedIndex,
      onlineLoadedCount,
      include,
      exclude,
      onlineActions,
      activeCategory,
      relatedHovered,
      mapRelatedTag,
    ])

    // Keep search results intact on card click / context exclude so users can toggle
    // multiple matching tags consecutively without the list vanishing or refreshing!
    const handleSelectTag = useCallback(
      (chip: TagChip, filterMode: 'include' | 'exclude') => {
        onToggleTag(chip, filterMode)
      },
      [onToggleTag]
    )

    const handleClickCard = useCallback(
      (tag: VisualTagRow, currentlyExcluded: boolean) => {
        const key = tag.cid || tag.id
        if (currentlyExcluded) {
          onRemoveTag(key)
          return
        }
        handleSelectTag(toUnifiedTagChip(tag), 'include')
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

    const commitSearch = useCallback(() => {
      const trimmed = searchDraft.trim()
      if (!trimmed) return
      const targetMode: 'include' | 'exclude' = isNegDraft ? 'exclude' : 'include'
      const needleLower = searchNeedle.toLowerCase()
      const exact = tags.find(
        (t) =>
          t.name.toLowerCase() === needleLower ||
          t.id.toLowerCase() === needleLower ||
          (t.raw && t.raw.toLowerCase() === needleLower)
      )
      if (exact) {
        onClearSearchDraft()
        handleSelectTag(toUnifiedTagChip(exact), targetMode)
        return
      }
      if (tags.length > 0) {
        const first = tags[0]
        onClearSearchDraft()
        handleSelectTag(toUnifiedTagChip(first), targetMode)
        return
      }
      if (searchNeedle) {
        const cleanId = searchNeedle.replace(/\s+/g, '_')
        onClearSearchDraft()
        handleSelectTag({ id: cleanId, raw: cleanId, name: searchNeedle }, targetMode)
      }
    }, [searchDraft, isNegDraft, searchNeedle, tags, handleSelectTag, onClearSearchDraft])

    useImperativeHandle(ref, () => ({ commitSearch }), [commitSearch])

    const handleToggleBookmark = useCallback(
      async (tag: VisualTagRow) => {
        if (mode === 'local') {
          try {
            const nextVersion = await applyBookmarkTag({
              id: tag.id,
              version: tag.version,
              bookmarked: tag.bookmarked,
            })
            notifyLocalTagBookmarkChanged({
              id: tag.id,
              bookmarked: !tag.bookmarked,
              version: nextVersion ?? (typeof tag.version === 'number' ? tag.version + 1 : undefined),
            })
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
        let chosen = lockedOnlineCatCoverRef.current.get(flatCat)
        if (!chosen) {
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
            if (chosen) {
              lockedOnlineCatCoverRef.current.set(flatCat, chosen)
            }
          }
        }
        if (chosen) usedOnlineIds.add(chosen.id)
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

    const activeDisplayTags = isOnlineRelatedView ? relatedRows : tags
    const visibleTags = useMemo(
      () =>
        isOnlineRelatedView
          ? relatedRows
          : renderedCount >= tags.length
            ? tags
            : tags.slice(0, renderedCount),
      [isOnlineRelatedView, relatedRows, tags, renderedCount]
    )

    const isCompactCards = tagGridWidth < 258
    const gridColsClass = tagGridWidth >= 372 ? 'grid-cols-3' : 'grid-cols-2'
    // Keep a fixed 24px whisper bar slot at the top when browsing unfiltered tags so clicking
    // the first tag NEVER inserts a 30px bar above the grid and shifts tag positions downward!
    const showTopWhisperSlot = !searchNeedle && !activeCategory
    const hasRecentTags = recentTags.length > 0
    // Exact TopBar-aligned right region: 14px left channel + tagGridWidth + 8px gap + catRailWidth (90px) + 14px right margin
    const totalCanvasWidth = 14 + tagGridWidth + 8 + catRailWidth + 14
    const catTileCount = Math.max(1, categoryTiles.length)
    // Scheme 1 (Accordion Focal Expansion) with exact 0px total-height conservation:
    // (catTileCount - 1) * catInactiveHeight + catActiveHeight === catTileCount * catIdleHeight
    const catIdleHeight = Math.max(
      42,
      Math.min(64, Math.floor((viewportHeight - 58 - 14 - (catTileCount - 1) * 5) / catTileCount))
    )
    const catAccordionShrink = catTileCount > 1 ? Math.min(3, Math.max(2, catIdleHeight - 38)) : 0
    const catInactiveHeight = catIdleHeight - catAccordionShrink
    const catActiveHeight = catIdleHeight + (catTileCount - 1) * catAccordionShrink
    const hasSelectedCategory = Boolean(activeCategory) && categoryTiles.some((c) => c.id === activeCategory)

    // Keep the expanded active category card comfortably visible on short viewports
    useEffect(() => {
      if (!open || !activeCategory) return
      const rail = catRailRef.current
      if (!rail || rail.scrollHeight <= rail.clientHeight + 2) return
      const raf = requestAnimationFrame(() => {
        const el = rail.querySelector<HTMLElement>(
          `[data-tag-category-card="${CSS.escape(activeCategory)}"]`
        )
        el?.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' })
      })
      return () => cancelAnimationFrame(raf)
    }, [open, activeCategory, reduceMotion])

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
              {/* Dual Reachable Online Entries (§6.1): 「当前结果关联」 + 「全部标签」 */}
              {mode === 'online' && onSelectOnlinePanelTab && (
                <div
                  data-online-tag-panel-tabs="true"
                  className="mb-[7px] flex items-center justify-between gap-1.5"
                >
                  <div className="flex items-center rounded-[7px] bg-slate-900/[0.06] p-[2px]">
                    <button
                      type="button"
                      data-tag-panel-tab="related"
                      onClick={() => onSelectOnlinePanelTab('related')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-[5px] px-2 py-[3px] text-[11px] font-medium transition-colors',
                        onlinePanelTab === 'related' && !searchNeedle
                          ? 'bg-white text-slate-950 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-950'
                      )}
                    >
                      <Sparkles className="size-3" />
                      <span>当前结果关联</span>
                    </button>
                    <button
                      type="button"
                      data-tag-panel-tab="catalog"
                      onClick={() => onSelectOnlinePanelTab('catalog')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-[5px] px-2 py-[3px] text-[11px] font-medium transition-colors',
                        onlinePanelTab === 'catalog' || Boolean(searchNeedle)
                          ? 'bg-white text-slate-950 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-950'
                      )}
                    >
                      <Layers className="size-3" />
                      <span>全部标签</span>
                    </button>
                  </div>
                  {isOnlineRelatedView && (
                    <span
                      data-related-works-caption="true"
                      className="truncate text-[10px] text-slate-500 tabular-nums"
                    >
                      已核验 {onlineLoadedCount} 件
                    </span>
                  )}
                </div>
              )}

              {/* Fixed-Height 24px Top Whisper Slot — zero vertical shift when first tag is clicked! */}
              {showTopWhisperSlot && (
                <div className="group/recent mb-[6px] flex h-[24px] items-center gap-1.5">
                  {hasRecentTags ? (
                    <>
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
                            <TooltipGlass
                              key={`rec-${tag.id}`}
                              side="bottom"
                              content={tag.name}
                              hint="左键包含 · 右键排除"
                            >
                              <button
                                type="button"
                                onClick={() => onToggleTag(tag, 'include')}
                                onContextMenu={(e) => {
                                  e.preventDefault()
                                  onToggleTag(tag, 'exclude')
                                }}
                                className={cn(
                                  'inline-flex h-[21px] shrink-0 items-center rounded-[5px] px-1.5 text-[11px] font-medium transition-colors duration-150',
                                  isInc
                                    ? 'bg-slate-900 text-white'
                                    : isExc
                                      ? 'bg-rose-500/14 text-rose-700 ring-1 ring-inset ring-rose-500/30'
                                      : 'bg-slate-900/[0.055] text-slate-700 hover:bg-slate-900/[0.11] hover:text-slate-950'
                                )}
                              >
                                <span className="max-w-[92px] truncate">{tag.name}</span>
                              </button>
                            </TooltipGlass>
                          )
                        })}
                      </div>
                      <TooltipGlass side="bottom" align="end" content="清空最近使用标签">
                        <button
                          type="button"
                          aria-label="清空最近标签"
                          onClick={onClearRecentTags}
                          className="shrink-0 rounded-[4px] px-1 py-0.5 text-[10px] text-slate-400 opacity-0 transition-opacity group-hover/recent:opacity-100 hover:bg-slate-900/[0.08] hover:text-slate-800"
                        >
                          清空
                        </button>
                      </TooltipGlass>
                    </>
                  ) : (
                    <span className="truncate text-[10.5px] font-medium text-slate-400/90">
                      左键包含筛选 · 右键排除或收藏标签
                    </span>
                  )}
                </div>
              )}

              {/* Compact Visual Tag Grid — smooth opacity transition during category switches (zero white flash!) */}
              {!isOnlineRelatedView && loading && activeDisplayTags.length === 0 ? (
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
              ) : activeDisplayTags.length === 0 ? (
                <div className="flex h-52 flex-col items-center justify-center gap-2 px-3 text-center text-xs text-slate-500">
                  <Tags className="size-5 text-slate-400" />
                  <span>
                    {isOnlineRelatedView
                      ? onlineLoadedCount === 0
                        ? '当前筛选下尚无已核验作品，关联标签将在加载后出现'
                        : activeCategory
                          ? `当前结果在「${activeCategory}」下暂无可继续细分的关联标签`
                          : '当前已加载作品暂无可进一步收窄的关联标签'
                      : searchNeedle && activeCategory
                        ? `「${activeCategory}」分类下没有匹配「${searchNeedle}」的标签`
                        : activeCategory === '人工标签'
                          ? '还没有添加过人工标签'
                          : activeCategory === '收藏标签'
                            ? '还没有收藏过在线标签'
                            : '没有匹配的标签'}
                  </span>
                  {isOnlineRelatedView && (
                    <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
                      {onlineHasMoreWorks && onLoadMoreOnlineWorks && (
                        <button
                          type="button"
                          onClick={onLoadMoreOnlineWorks}
                          className="rounded-md bg-slate-900/[0.08] px-2.5 py-1 text-[11px] font-medium text-slate-800 transition-colors hover:bg-slate-900/[0.14]"
                        >
                          继续加载更多
                        </button>
                      )}
                      {onSelectOnlinePanelTab && (
                        <button
                          type="button"
                          onClick={() => onSelectOnlinePanelTab('catalog')}
                          className="rounded-md bg-slate-900/[0.07] px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-900/[0.13] hover:text-slate-950"
                        >
                          切换到全部标签
                        </button>
                      )}
                    </div>
                  )}
                  {!isOnlineRelatedView && searchNeedle && activeCategory && (
                    <button
                      type="button"
                      onClick={() => onSelectCategory('')}
                      className="rounded-md bg-slate-900/[0.07] px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-900/[0.13] hover:text-slate-950"
                    >
                      在全部分类中搜索
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div
                    onMouseEnter={() => {
                      if (isOnlineRelatedView) setRelatedHovered(true)
                    }}
                    onMouseLeave={() => {
                      if (relatedHovered) setRelatedHovered(false)
                    }}
                    className={cn(
                      'grid gap-[6px] transition-opacity duration-150 ease-out',
                      gridColsClass,
                      !isOnlineRelatedView && loading && 'opacity-70'
                    )}
                  >
                    {visibleTags.map((tag) => (
                      <VisualTagCard
                        key={`${mode}-${isOnlineRelatedView ? 'rel' : 'cat'}-${tag.cid || tag.id}`}
                        tag={tag}
                        mode={mode}
                        onlineSite={onlineSite}
                        compact={isCompactCards}
                        isInc={includeSet.has(tag.cid || tag.id)}
                        isExc={excludeSet.has(tag.cid || tag.id)}
                        globallyExcluded={isTagGloballyExcluded(tag)}
                        queue={queue}
                        onClickCard={handleClickCard}
                        onOpenContextMenu={handleOpenContextMenu}
                      />
                    ))}
                  </div>
                  {!isOnlineRelatedView && hasMore && allLoadedRendered && (
                    <div ref={loadMoreRef} className="flex h-9 items-center justify-center">
                      <span className="text-[11px] text-slate-400">
                        {loadingMore ? '加载更多标签…' : ''}
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Column B: Far-Right 13-Item Visual Category Strip (optical 6px shadow bleed, inner tiles pixel-flush under [- □ ×]!) */}
            <nav
              ref={catRailRef}
              aria-label="标签分类"
              data-tag-category-rail="true"
              style={{ width: catRailWidth + 12 }}
              className="scrollbar-hide ml-[2px] -mr-[6px] flex h-full shrink-0 flex-col gap-[5px] overflow-y-auto overscroll-contain px-[6px] pt-[58px] pb-[14px]"
            >
              {categoryTiles.map((cat) => {
                const isActive = activeCategory === cat.id
                const tileHeight = !hasSelectedCategory
                  ? catIdleHeight
                  : isActive
                    ? catActiveHeight
                    : catInactiveHeight
                return (
                  <CategoryRailTile
                    key={cat.id}
                    label={cat.label}
                    tileHeight={tileHeight}
                    mediaStageHeight={catActiveHeight}
                    active={isActive}
                    dimmed={hasSelectedCategory && !isActive}
                    empty={cat.empty}
                    accent={cat.accent}
                    coverSrc={cat.coverSrc}
                    onlineCoverTag={cat.onlineCoverTag}
                    queue={queue}
                    reduceMotion={reduceMotion}
                    onClick={() => onSelectCategory(isActive ? '' : cat.id)}
                  />
                )
              })}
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
                  {mode === 'online' && onAddOnlineOrBranch && (
                    <DropdownMenuGlassItem
                      onSelect={() => onAddOnlineOrBranch(toUnifiedTagChip(tagMenu.tag))}
                    >
                      <GitBranch className="size-3.5 text-sky-600" />
                      <span>加入任选组（或）</span>
                    </DropdownMenuGlassItem>
                  )}
                  <DropdownMenuGlassItem
                    onSelect={() =>
                      handleSelectTag(toUnifiedTagChip(tagMenu.tag), 'exclude')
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
