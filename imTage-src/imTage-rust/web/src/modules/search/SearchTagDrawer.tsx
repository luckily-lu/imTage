import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { Bookmark, Check, Minus, Plus, Search, Sparkles, Tags, X } from 'lucide-react'
import { InputGlass } from '@/components/glass'
import { fetchLocalTags, thumbUrl } from '@/lib/api/local'
import { onlineApi } from '@/lib/api/online'
import { OnlineTagCover, useTagCoverQueue } from './OnlineTagCover'
import type { OnlineTagItem, TagCatalogItem, TagChip } from '@/lib/api/types'
import { cn, fmtTagNum } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

const DRAWER_CHUNK_SIZE = 8
const DRAWER_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]

export interface SearchTagDrawerProps {
  open: boolean
  mode: 'local' | 'online'
  query: string
  scopeFolder: string
  onlineSite: string
  onlineScope: string
  include: TagChip[]
  exclude: TagChip[]
  onQueryChange: (q: string) => void
  onToggleTag: (tag: TagChip, filterMode: 'include' | 'exclude') => void
  onFlipTag: (tag: TagChip, currentlyExcluded: boolean) => void
  onRemoveTag: (id: string) => void
  onClearAll: () => void
  onClose: () => void
}

interface VisualTagRow {
  id: string
  name: string
  raw?: string
  site?: string
  count?: number
  coverSrc?: string
  onlineTag?: OnlineTagItem
}

const DrawerTagCard = memo(function DrawerTagCard({
  tag,
  isInc,
  isExc,
  queue,
  onSelectTag,
}: {
  tag: VisualTagRow
  isInc: boolean
  isExc: boolean
  queue: ReturnType<typeof useTagCoverQueue>
  onSelectTag: (chip: TagChip, filterMode: 'include' | 'exclude') => void
}) {
  const chip: TagChip = {
    id: tag.id,
    name: tag.name,
    raw: tag.raw,
    site: tag.site,
  }
  return (
    <div
      onClick={() => onSelectTag(chip, 'include')}
      onContextMenu={(e) => {
        e.preventDefault()
        onSelectTag(chip, 'exclude')
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelectTag(chip, 'include')
        }
      }}
      style={{
        contain: 'layout style paint',
        contentVisibility: 'auto',
        containIntrinsicSize: 'auto 76px',
      }}
      className={cn(
        'group relative h-[76px] cursor-pointer overflow-hidden rounded-xl border transition-colors duration-150',
        isInc
          ? 'border-slate-900/70 ring-1 ring-slate-900/40'
          : isExc
            ? 'border-rose-500/70 ring-1 ring-rose-500/40'
            : 'border-slate-900/[0.10] hover:border-slate-900/[0.26]'
      )}
    >
      {tag.onlineTag ? (
        <OnlineTagCover tag={tag.onlineTag} queue={queue} compact />
      ) : tag.coverSrc ? (
        <img
          src={tag.coverSrc}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : (
        <div className="absolute inset-0 bg-slate-800/75" />
      )}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-black/15" />

      {/* Include / Exclude Quick Toggle Buttons (avoid nested backdrop-filter inside 44px glass drawer — O-13) */}
      <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
        <button
          type="button"
          title={isInc ? '取消包含' : '包含此标签'}
          onClick={(e) => {
            e.stopPropagation()
            onSelectTag(chip, 'include')
          }}
          className={cn(
            'flex size-5 items-center justify-center rounded-md border transition-opacity',
            isInc
              ? 'border-white/50 bg-white text-[#121214]'
              : 'border-white/15 bg-black/62 text-white/80 opacity-0 group-hover:opacity-100 hover:bg-black/82 hover:text-white'
          )}
        >
          {isInc ? <Check className="size-3 stroke-[2.8]" /> : <Plus className="size-3" />}
        </button>
        <button
          type="button"
          title={isExc ? '取消排除' : '排除此标签'}
          onClick={(e) => {
            e.stopPropagation()
            onSelectTag(chip, 'exclude')
          }}
          className={cn(
            'flex size-5 items-center justify-center rounded-md border transition-opacity',
            isExc
              ? 'border-rose-300/60 bg-rose-500 text-white'
              : 'border-white/15 bg-black/62 text-white/80 opacity-0 group-hover:opacity-100 hover:bg-rose-500/85 hover:text-white'
          )}
        >
          <Minus className="size-3" />
        </button>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-2 pb-1.5">
        <div className="truncate text-xs font-medium text-white/95 drop-shadow">
          {tag.name}
        </div>
        {tag.count !== undefined && tag.count > 0 && (
          <div className="text-[10px] tabular-nums text-white/60">
            {fmtTagNum(tag.count)} 张
          </div>
        )}
      </div>
    </div>
  )
})

/**
 * Unified Search + Visual Tag Filter Drawer:
 * Expands from right side directly below TopBar.
 * Top: direct filename / artist search input with live tag autocomplete.
 * Bottom: visual thumbnail tag cards with 1-click include / exclude filtering.
 */
export function SearchTagDrawer({
  open,
  mode,
  query,
  scopeFolder,
  onlineSite,
  onlineScope,
  include,
  exclude,
  onQueryChange,
  onToggleTag,
  onFlipTag,
  onRemoveTag,
  onClearAll,
  onClose,
}: SearchTagDrawerProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const localRefreshTick = useAppStore((s) => s.localRefreshTick)
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)
  const [draft, setDraft] = useState(query)
  const [composing, setComposing] = useState(false)
  const [subTab, setSubTab] = useState<'all' | 'bookmarked'>('all')
  const [tags, setTags] = useState<VisualTagRow[]>([])
  const [renderedCount, setRenderedCount] = useState(0)
  const [suggestions, setSuggestions] = useState<VisualTagRow[]>([])
  const [loading, setLoading] = useState(false)
  const [dirtyNonce, setDirtyNonce] = useState(0)
  const rootTagsCacheRef = useRef<Map<string, VisualTagRow[]>>(new Map())

  const queue = useTagCoverQueue(onlineSite, JSON.stringify([open, mode, onlineScope, draft.trim()]))
  const hasSelectedTags = include.length > 0 || exclude.length > 0

  // Invalidate local root tag cache whenever localRefreshTick bumps or tag/bookmark mutations fire (L-18-4).
  useEffect(() => {
    rootTagsCacheRef.current.clear()
  }, [localRefreshTick])

  useEffect(() => {
    const onDirty = () => {
      rootTagsCacheRef.current.clear()
      setDirtyNonce((n) => n + 1)
    }
    window.addEventListener('imtage-local-tags-dirty', onDirty)
    return () => window.removeEventListener('imtage-local-tags-dirty', onDirty)
  }, [])

  useEffect(() => {
    if (!hasSelectedTags) setDraft(query)
  }, [query, hasSelectedTags])

  // Focus input cleanly when opening
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 60)
    return () => window.clearTimeout(timer)
  }, [open])

  // Debounced filename/query commit — ONLY when NO tags are selected!
  // When tags are selected, input text strictly searches/suggests tags inside the drawer and does NOT filter photos.
  useEffect(() => {
    if (!open || composing) return
    if (hasSelectedTags) {
      if (query) onQueryChange('')
      return
    }
    if (draft === query) return
    const delay = draft.trim() ? 180 : 0
    const timer = window.setTimeout(() => {
      onQueryChange(draft)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [draft, query, open, composing, hasSelectedTags, onQueryChange])

  const handleSelectTag = useCallback(
    (chip: TagChip, filterMode: 'include' | 'exclude') => {
      // Selecting a tag immediately invalidates/clears the text search query
      setDraft('')
      if (query) onQueryChange('')
      onToggleTag(chip, filterMode)
    },
    [query, onQueryChange, onToggleTag]
  )

  const listScopeKey = `${mode}|${draft.trim()}|${scopeFolder}|${subTab}|${onlineSite}|${onlineScope}`
  // Defer tag grid mount by 1 frame after drawer open so the GPU slide starts at 4.2ms rAF,
  // then stream 8 cards per rAF (O-13).
  useEffect(() => {
    setRenderedCount(0)
  }, [listScopeKey, open])

  // Progressively mount tag cards in small rAF chunks inside the 44px backdrop-filter
  // glass drawer to eliminate 150ms mount/decode stutters (O-13).
  useEffect(() => {
    if (!open || renderedCount >= tags.length) return
    const raf = requestAnimationFrame(() => {
      setRenderedCount((prev) => Math.min(tags.length, prev + DRAWER_CHUNK_SIZE))
    })
    return () => cancelAnimationFrame(raf)
  }, [open, renderedCount, tags.length])

  // Load visual tags + live tag suggestions based on current draft input
  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    const term = draft.trim()
    const rootCacheKey = `${mode}|${scopeFolder}|${subTab}`
    if (mode === 'local' && !term && rootTagsCacheRef.current.has(rootCacheKey)) {
      setTags(rootTagsCacheRef.current.get(rootCacheKey)!)
      setSuggestions([])
    } else {
      setTags([])
      setSuggestions([])
      setLoading(true)
    }

    const load = async () => {
      try {
        if (mode === 'local') {
          const catalog = await fetchLocalTags(
            {
              q: term || undefined,
              folder: scopeFolder || undefined,
              bookmarked: subTab === 'bookmarked' && !term,
              sort: 'count',
              limit: 80,
            },
            ac.signal
          )
          if (ac.signal.aborted) return
          const mapLocal = (item: TagCatalogItem): VisualTagRow => ({
            id: item.id,
            name: item.name,
            raw: item.raw,
            count: item.count,
            coverSrc: item.coverId ? thumbUrl(item.coverId, item.thumbnailVersion) : undefined,
          })
          const rows = (catalog.items || []).map(mapLocal)
          if (!term) rootTagsCacheRef.current.set(rootCacheKey, rows)
          setTags(rows)
          setSuggestions(term ? rows.slice(0, 8) : [])
        } else {
          const [tagRes, suggestions] = await Promise.all([
            onlineApi.tags({ site: onlineSite || undefined, q: term || undefined, page: 1, limit: 60 }, ac.signal),
            term ? onlineApi.suggest(term, ac.signal).catch(() => []) : Promise.resolve([]),
          ])
          if (ac.signal.aborted) return
          setTags((tagRes.items || []).map((tag) => ({ ...tag, onlineTag: tag })))
          setSuggestions(suggestions.slice(0, 8).map((s) => ({
            id: s.id || s.raw || s.name || '',
            raw: s.raw || s.id,
            name: s.name || s.raw || s.id || '',
            site: s.site,
            count: s.count,
          })))
        }
      } catch {
        if (!ac.signal.aborted) setTags([])
      } finally {
        if (!ac.signal.aborted) setLoading(false)
      }
    }

    const debounce = window.setTimeout(load, term ? 140 : 0)
    return () => {
      window.clearTimeout(debounce)
      ac.abort()
    }
  }, [open, mode, draft, scopeFolder, subTab, onlineSite, onlineScope, localRefreshTick, dirtyNonce])

  const includeSet = useMemo(() => new Set(include.map((t) => t.id)), [include])
  const excludeSet = useMemo(() => new Set(exclude.map((t) => t.id)), [exclude])
  const visibleTags = useMemo(
    () => (renderedCount >= tags.length ? tags : tags.slice(0, renderedCount)),
    [tags, renderedCount]
  )

  return (
    <AnimatePresence>
      {open && (
        <m.aside
          key="search-tag-drawer"
          aria-label="搜索与标签筛选"
          // Slide purely on transform at opacity: 1 so WebView2 never collapses
          // .glass-panel's 44px backdrop-filter to 0px blur mid-transition (L-08).
          initial={{ x: 'calc(100% + 24px)' }}
          animate={{ x: 0 }}
          exit={{ x: 'calc(100% + 24px)' }}
          transition={
            reduceMotion
              ? { duration: 0 }
              : { duration: 0.22, ease: DRAWER_EASE }
          }
          className="glass-panel fixed top-[54px] right-3 bottom-[66px] z-40 flex w-[min(368px,calc(100vw-24px))] flex-col overflow-hidden rounded-2xl will-change-transform"
        >
          {/* Top Search Bar: Filename / ID / Artist + Tag Autocomplete */}
          <div className="shrink-0 border-b border-slate-900/[0.08] p-3">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Search className="size-3.5 text-slate-500" />
                <span>搜索与标签筛选</span>
              </div>
              <button
                type="button"
                aria-label="关闭搜索面板"
                onClick={onClose}
                className="flex size-6 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-900/[0.08] hover:text-slate-900"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <InputGlass
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => {
                setComposing(false)
                if (!hasSelectedTags) {
                  onQueryChange(inputRef.current?.value ?? draft)
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  onClose()
                }
              }}
              placeholder={
                hasSelectedTags
                  ? '已选标签：此处仅搜索更多标签（不叠加关键词）…'
                  : mode === 'local'
                    ? '搜索文件名、标签或 ID，同时联想标签…'
                    : '搜索关键词、标签或画师…'
              }
              icon={<Search className="size-3.5" />}
              trailing={
                draft ? (
                  <button
                    type="button"
                    aria-label="清空输入"
                    onClick={() => {
                      setDraft('')
                      onQueryChange('')
                      inputRef.current?.focus()
                    }}
                    className="flex size-5 items-center justify-center rounded text-slate-400 hover:bg-slate-900/10 hover:text-slate-900"
                  >
                    <X className="size-3" />
                  </button>
                ) : null
              }
            />

            {/* Live Tag Autocomplete Suggestions */}
            {draft.trim() && suggestions.length > 0 && (
              <div className="mt-2">
                <div className="mb-1 flex items-center gap-1 text-[10px] font-medium text-slate-500">
                  <Sparkles className="size-3" />
                  <span>标签联想（点选加入筛选）</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {suggestions.map((sug) => {
                    const isInc = includeSet.has(sug.id)
                    const isExc = excludeSet.has(sug.id)
                    return (
                      <button
                        key={`sug-${sug.id}`}
                        type="button"
                        onClick={() =>
                          handleSelectTag(
                            { id: sug.id, name: sug.name, raw: sug.raw, site: sug.site },
                            'include'
                          )
                        }
                        onContextMenu={(e) => {
                          e.preventDefault()
                          handleSelectTag(
                            { id: sug.id, name: sug.name, raw: sug.raw, site: sug.site },
                            'exclude'
                          )
                        }}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                          isInc
                            ? 'border-slate-900/30 bg-slate-900 text-white'
                            : isExc
                              ? 'border-rose-500/35 bg-rose-500/14 text-rose-700'
                              : 'border-slate-900/[0.10] bg-white/62 text-slate-800 hover:bg-white/85 hover:text-slate-950'
                        )}
                      >
                        <span>{sug.name}</span>
                        {sug.count !== undefined && sug.count > 0 && (
                          <span className={cn('text-[10px] tabular-nums', isInc ? 'text-white/70' : 'text-slate-400')}>
                            {fmtTagNum(sug.count)}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Active Selected Tag Chips */}
            {(include.length > 0 || exclude.length > 0) && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t border-slate-900/[0.08] pt-2">
                {include.map((tag) => (
                  <span
                    key={`chip-inc-${tag.id}`}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-slate-900/[0.15] bg-slate-900/[0.08] px-1.5 text-[11px] font-medium text-slate-900"
                  >
                    <button
                      type="button"
                      title="点击切换为排除"
                      onClick={() => onFlipTag(tag, false)}
                    >
                      {tag.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`移除 ${tag.name}`}
                      onClick={() => onRemoveTag(tag.id)}
                      className="text-slate-500 hover:text-slate-950"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
                {exclude.map((tag) => (
                  <span
                    key={`chip-exc-${tag.id}`}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 text-[11px] font-medium text-rose-700"
                  >
                    <button
                      type="button"
                      title="点击切换为包含"
                      onClick={() => onFlipTag(tag, true)}
                    >
                      排除 {tag.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`移除 ${tag.name}`}
                      onClick={() => onRemoveTag(tag.id)}
                      className="text-rose-500 hover:text-rose-800"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  onClick={onClearAll}
                  className="ml-auto text-[11px] text-slate-500 transition-colors hover:text-slate-900"
                >
                  清空
                </button>
              </div>
            )}
          </div>

          {/* Filter Sub-header */}
          <div className="flex shrink-0 items-center justify-between px-3 pt-2.5 pb-1.5">
            <div className="flex items-center gap-1 rounded-lg bg-slate-900/[0.06] p-0.5">
              <button
                type="button"
                onClick={() => setSubTab('all')}
                className={cn(
                  'flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors',
                  subTab === 'all' ? 'bg-white/82 text-slate-950 shadow-xs ring-1 ring-slate-900/[0.06]' : 'text-slate-700 hover:text-slate-950'
                )}
              >
                <Tags className="size-3" />
                <span>带图标签</span>
              </button>
              {mode === 'local' && (
                <button
                  type="button"
                  onClick={() => setSubTab('bookmarked')}
                  className={cn(
                    'flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors',
                    subTab === 'bookmarked'
                      ? 'bg-white/82 text-slate-950 shadow-xs ring-1 ring-slate-900/[0.06]'
                      : 'text-slate-700 hover:text-slate-950'
                  )}
                >
                  <Bookmark className="size-3" />
                  <span>已收藏</span>
                </button>
              )}
            </div>
            <span className="text-[10px] font-medium text-slate-700/85 [text-shadow:0_1px_4px_rgba(255,255,255,0.5)]">左键包含 · 减号排除</span>
          </div>

          {/* Visual Thumbnail Tag Cards Grid */}
          <div className="im-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            {loading && tags.length === 0 ? (
              <div className="grid grid-cols-2 gap-2 pt-1">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-[74px] rounded-xl bg-slate-900/[0.06]"
                  />
                ))}
              </div>
            ) : tags.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-1.5 text-center text-xs text-slate-500">
                <Tags className="size-5 text-slate-400" />
                <span>没有匹配的标签</span>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2 pt-1">
                {visibleTags.map((tag) => (
                  <DrawerTagCard
                    key={tag.id}
                    tag={tag}
                    isInc={includeSet.has(tag.id)}
                    isExc={excludeSet.has(tag.id)}
                    queue={queue}
                    onSelectTag={handleSelectTag}
                  />
                ))}
              </div>
            )}
          </div>
        </m.aside>
      )}
    </AnimatePresence>
  )
}
