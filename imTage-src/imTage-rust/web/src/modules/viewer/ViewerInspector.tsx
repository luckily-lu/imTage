import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  ArrowLeft,
  Ban,
  Bookmark,
  ChevronDown,
  Copy,
  ExternalLink,
  Layers,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  Search,
  Square,
  User,
  X,
} from 'lucide-react'
import { ButtonGlass, TooltipGlass } from '@/components/glass'
import {
  applyBookmarkTag,
  applyLocalAction,
  fetchLocalPhotoDetail,
} from '@/lib/api/local'
import {
  getWorkArtistId,
  getWorkAuthor,
  ONLINE_SITES,
} from '@/lib/api/online'
import type { LocalPhoto, OnlineWork, PhotoTagRecord, TagChip, ViewerItem } from '@/lib/api/types'
import { desktopWindow } from '@/lib/ipc'
import { useWindowControlsCapsuleDrag, useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { useWindowState } from '@/lib/hooks/useWindowState'
import { cn, fmtBytes, fmtDate } from '@/lib/utils'

export interface WorkPageEntry {
  key: string
  pageIndex: number
  displayPage: number
  thumbSrc: string
  previewSrc: string
  originalSrc: string
  width: number
  height: number
}

/** Exact legacy imTage tag category ordering shared by BOTH Local photos and Online artworks */
const TAG_CATEGORY_ORDER = [
  '画师',
  '角色',
  '作品',
  '裸露',
  '性行为',
  '性交体位',
  '调教与束缚',
  '配对与关系',
  '性癖与题材',
  '贴身与制服',
  '日常服装',
  '身体部位',
  '人物属性',
  '外貌与神态',
  '姿态与动作',
  '构图与画面',
  '场景与物品',
  '元信息',
  '元数据',
  '角色与作品',
  '其他',
]

/** Exact legacy category color tones for 画师 / 角色 / 作品 / 元信息 */
function categoryChipClass(category: string, isManual = false): string {
  if (category === '画师') {
    return 'bg-[rgb(255_179_64_/_0.14)] text-[#ffd591] ring-1 ring-inset ring-[rgb(255_204_128_/_0.24)] hover:bg-[rgb(255_179_64_/_0.24)] hover:text-[#ffe7bf]'
  }
  if (category === '角色') {
    return 'bg-[rgb(52_211_153_/_0.13)] text-[#a3f2cf] ring-1 ring-inset ring-[rgb(110_231_183_/_0.22)] hover:bg-[rgb(52_211_153_/_0.22)] hover:text-[#cffae6]'
  }
  if (category === '作品') {
    return 'bg-[rgb(168_139_250_/_0.15)] text-[#d8c8ff] ring-1 ring-inset ring-[rgb(196_181_253_/_0.24)] hover:bg-[rgb(168_139_250_/_0.24)] hover:text-[#ebe2ff]'
  }
  if (category === '元数据' || category === '元信息') {
    return 'bg-white/[0.06] text-white/58 ring-1 ring-inset ring-white/[0.08] hover:bg-white/[0.12] hover:text-white/85'
  }
  if (isManual) {
    return 'bg-white/[0.15] text-white ring-1 ring-inset ring-white/[0.26] hover:bg-white/[0.22]'
  }
  return 'bg-white/[0.11] text-white/90 ring-1 ring-inset ring-white/[0.10] hover:bg-white/[0.18] hover:text-white'
}

function groupByTaxonomy<T extends { category?: string }>(
  items: T[],
  customOrder?: string[]
): Array<[string, T[]]> {
  const order = customOrder && customOrder.length > 0 ? customOrder : TAG_CATEGORY_ORDER
  const rank = new Map(order.map((c, idx) => [c, idx]))
  const buckets = new Map<string, T[]>()
  for (const item of items) {
    const cat = item.category?.trim() || '其他'
    let list = buckets.get(cat)
    if (!list) {
      list = []
      buckets.set(cat, list)
    }
    list.push(item)
  }
  return Array.from(buckets.entries()).sort(([a], [b]) => {
    const ra = rank.has(a) ? rank.get(a)! : 999
    const rb = rank.has(b) ? rank.get(b)! : 999
    if (ra !== rb) return ra - rb
    return a.localeCompare(b, 'zh-CN')
  })
}

export interface ViewerInspectorProps {
  item: ViewerItem
  onlineDetail: OnlineWork | null
  workPages: WorkPageEntry[]
  index: number
  totalCount: number
  open: boolean
  chromeVisible: boolean
  closing?: boolean
  activePage: number
  onCloseViewer: () => void
  onToggleFullscreen: () => void
  onSelectWorkPage?: (pageIndex: number) => void
  onFilterByTag: (tag: TagChip) => void
  onOpenArtist?: (artistId: number, artistName: string) => void
  onDownloadOnline?: (pages?: number[]) => void
  onToggleFavorite: () => void
  onLocalPhotoUpdated: (photo: LocalPhoto) => void
  onNotify: (msg: string) => void
}

/**
 * Faithful legacy imTage Right Aligned Column (Layout 1) styled in 7.5/10 Dark Frosted Glass:
 * - Aligned Top-Right Bar (312px × 38px): [← Back, Counter + Multi-page indicator] | Drag | [Fullscreen | Min/Max/Close]
 * - Floating Right Tag Sheet: Search+Count+Add, Scrollbar-free Wheel-Scroll Fade Multi-Page Strip, Legacy Categorized Colored Tags, Collapsible File Info.
 */
export function ViewerInspector({
  item,
  onlineDetail,
  workPages,
  index,
  totalCount,
  open,
  chromeVisible,
  closing = false,
  activePage,
  onCloseViewer,
  onToggleFullscreen,
  onSelectWorkPage,
  onFilterByTag,
  onOpenArtist,
  onDownloadOnline,
  onLocalPhotoUpdated,
  onNotify,
}: ViewerInspectorProps) {
  const dragHandlers = useWindowDragHandlers()
  const winDrag = useWindowControlsCapsuleDrag()
  const { maximized, fullscreen } = useWindowState()

  const [loadedDetail, setDetailPhoto] = useState<LocalPhoto | null>(item.localPhoto || null)
  const detailPhoto = loadedDetail?.id === item.id ? loadedDetail : item.localPhoto
  const editGeneration = useRef(0)
  const [hydratedPhotoId, setHydratedPhotoId] = useState<string>(() =>
    item.mode === 'local' && item.localPhoto?.tagRecords ? item.id : ''
  )
  const [tagFilter, setTagFilter] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [newTagInput, setNewTagInput] = useState('')
  const [savingTag, setSavingTag] = useState(false)
  const [metaOpen, setMetaOpen] = useState(false)

  // Multi-page strip ref + dynamic dual-edge fade state
  const stripRef = useRef<HTMLDivElement>(null)
  const [stripFade, setStripFade] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })

  // Vertical tag list ref + dynamic top/bottom smooth edge fade state
  const tagScrollRef = useRef<HTMLDivElement>(null)
  const tagContentRef = useRef<HTMLDivElement>(null)
  const [tagFade, setTagFade] = useState<{ top: boolean; bottom: boolean }>({
    top: false,
    bottom: false,
  })

  const updateTagFade = useCallback(() => {
    const el = tagScrollRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const top = el.scrollTop > 2
    const bottom = maxScroll > 2 && el.scrollTop < maxScroll - 2
    setTagFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [])

  const updateStripFade = useCallback(() => {
    const el = stripRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
    const left = el.scrollLeft > 2
    const right = maxScroll > 2 && el.scrollLeft < maxScroll - 2
    setStripFade((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    )
  }, [])

  // Native non-passive wheel -> horizontal scroll on multi-page thumbnail strip (no scrollbar!)
  useEffect(() => {
    const el = stripRef.current
    if (!el || workPages.length <= 1) return

    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return
      e.preventDefault()
      e.stopPropagation()
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      el.scrollLeft += delta * 1.1
      updateStripFade()
    }

    const onScroll = () => updateStripFade()
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('scroll', onScroll, { passive: true })

    const ro = new ResizeObserver(() => updateStripFade())
    ro.observe(el)
    updateStripFade()

    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [workPages.length, open, updateStripFade])

  // Smoothly auto-center active page thumbnail inside the multi-page strip
  useEffect(() => {
    const el = stripRef.current
    if (!el || workPages.length <= 1) return
    const activeBtn = el.querySelector<HTMLElement>(`[data-page-idx="${activePage}"]`)
    if (!activeBtn) return
    const targetLeft =
      activeBtn.offsetLeft - el.clientWidth / 2 + activeBtn.clientWidth / 2
    el.scrollTo({
      left: Math.max(0, Math.min(el.scrollWidth - el.clientWidth, targetLeft)),
      behavior: 'smooth',
    })
    const t = window.setTimeout(updateStripFade, 220)
    return () => window.clearTimeout(t)
  }, [activePage, workPages.length, item.key, updateStripFade])

  // Scope editor state and asynchronous write completions to this photo.
  useLayoutEffect(() => {
    editGeneration.current++
    setTagFilter('')
    setNewTagInput('')
    setAddOpen(false)
    setSavingTag(false)
  }, [item.key, item.trashed])

  useEffect(() => {
    if (item.mode !== 'local') {
      setDetailPhoto(null)
      setHydratedPhotoId('')
      return
    }
    const ac = new AbortController()
    if (item.localPhoto?.tagRecords) {
      setDetailPhoto(item.localPhoto)
      setHydratedPhotoId(item.id)
    }
    fetchLocalPhotoDetail(item.id, ac.signal)
      .then((full) => {
        if (!ac.signal.aborted) {
          setDetailPhoto(full)
          setHydratedPhotoId(item.id)
          onLocalPhotoUpdated(full)
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) {
          setDetailPhoto(item.localPhoto || null)
          setHydratedPhotoId(item.id)
        }
      })
    return () => ac.abort()
  }, [item.key, item.id, item.mode, item.trashed])

  // Group local tags by legacy taxonomy order
  const groupedLocalTags = useMemo(() => {
    const records = detailPhoto?.id === item.id ? detailPhoto.tagRecords || [] : []
    const q = tagFilter.trim().toLowerCase()
    const filtered = q
      ? records.filter(
          (t) => t.name.toLowerCase().includes(q) || t.id.toLowerCase().includes(q)
        )
      : records
    return groupByTaxonomy(filtered, detailPhoto?.categoryOrder)
  }, [item.id, detailPhoto?.id, detailPhoto?.tagRecords, detailPhoto?.categoryOrder, tagFilter])

  // Normalize & group online tags using the EXACT SAME local taxonomy order & colors!
  const groupedOnlineTags = useMemo(() => {
    const effective = onlineDetail || item.onlineWork
    const raw =
      Array.isArray(effective?.tags) && effective.tags.length > 0
        ? effective.tags
        : Array.isArray(effective?.siteTags)
          ? effective.siteTags
          : []
    const q = tagFilter.trim().toLowerCase()
    const normalized = raw
      .map((t) =>
        typeof t === 'string'
          ? { id: t, raw: t, name: t, category: '其他' }
          : {
              id: t.id || t.raw || t.name || '',
              raw: t.raw || t.id || '',
              name: t.name || t.raw || t.id || '',
              category: t.category || '其他',
            }
      )
      .filter((t) => Boolean(t.name))
    const filtered = q
      ? normalized.filter(
          (t) =>
            t.name.toLowerCase().includes(q) ||
            t.raw.toLowerCase().includes(q) ||
            t.id.toLowerCase().includes(q)
        )
      : normalized
    return groupByTaxonomy(filtered, effective?.categoryOrder)
  }, [onlineDetail, item.onlineWork, tagFilter])

  const totalTagCount =
    item.mode === 'local'
      ? groupedLocalTags.reduce((acc, [, list]) => acc + list.length, 0)
      : groupedOnlineTags.reduce((acc, [, list]) => acc + list.length, 0)

  // Observe tag scroll container & inner content height for smooth dynamic top/bottom edge fades
  useEffect(() => {
    const el = tagScrollRef.current
    if (!el || !open) return
    const onScroll = () => updateTagFade()
    el.addEventListener('scroll', onScroll, { passive: true })

    const ro = new ResizeObserver(() => updateTagFade())
    ro.observe(el)
    if (tagContentRef.current) ro.observe(tagContentRef.current)
    const raf = requestAnimationFrame(updateTagFade)

    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [
    open,
    item.key,
    totalTagCount,
    tagFilter,
    metaOpen,
    addOpen,
    workPages.length,
    updateTagFade,
  ])

  const commitTagEdit = async (
    action: 'tag_add' | 'tag_clear' | 'tag_block' | PhotoTagRecord,
    tag: string,
    message: string
  ) => {
    if (!detailPhoto || detailPhoto.id !== item.id || savingTag || !tag) return
    const generation = editGeneration.current
    setSavingTag(true)
    try {
      if (typeof action !== 'string') {
        await applyBookmarkTag(action)
      } else {
        const result = await applyLocalAction(action, [detailPhoto], { tag })
        if (!result.succeeded.length) throw new Error(result.failed[0] || '主机未确认标签修改')
      }
      if (action === 'tag_add' && editGeneration.current === generation) {
        setNewTagInput('')
        setAddOpen(false)
      }
      const refreshed = await fetchLocalPhotoDetail(detailPhoto.id)
      onLocalPhotoUpdated(refreshed)
      if (editGeneration.current === generation) {
        setDetailPhoto(refreshed)
        onNotify(message)
      }
    } catch (err) {
      onNotify((err as Error).message || '更新标签失败')
    } finally {
      if (editGeneration.current === generation) setSavingTag(false)
    }
  }

  const handleAddLocalTag = (e: React.FormEvent) => {
    e.preventDefault()
    const val = newTagInput.trim()
    void commitTagEdit('tag_add', val, `已添加标签「${val}」`)
  }

  const handleRemoveOrBlockTag = (rec: PhotoTagRecord) => {
    const manual = rec.source === 'manual'
    void commitTagEdit(
      manual ? 'tag_clear' : 'tag_block',
      rec.id,
      manual ? `已移除「${rec.name}」` : `已屏蔽 AI 标签「${rec.name}」`
    )
  }

  const handleToggleBookmarkLocalTag = (rec: PhotoTagRecord) => {
    void commitTagEdit(
      rec,
      rec.id,
      rec.bookmarked ? `已取消常用标签「${rec.name}」` : `已收藏常用标签「${rec.name}」`
    )
  }

  const effectiveOnline = onlineDetail || item.onlineWork
  const onlineAuthor = getWorkAuthor(effectiveOnline)
  const onlineArtistId = getWorkArtistId(effectiveOnline)
  const totalPages = Math.max(workPages.length, item.pageCount || 1)
  const activePageEntry = workPages[activePage]
  const displayW = activePageEntry?.width || item.width
  const displayH = activePageEntry?.height || item.height

  const metaBrief = [
    displayW > 0 && displayH > 0 ? `${displayW} × ${displayH}` : '',
    item.bytes ? fmtBytes(item.bytes) : '',
    item.format ? item.format.toUpperCase() : '',
    item.mode === 'online' && item.site ? ONLINE_SITES[item.site] : '',
  ]
    .filter(Boolean)
    .join(' · ')

  // Dynamic smooth horizontal fade mask (never hard-cut!)
  const stripMask =
    stripFade.left && stripFade.right
      ? 'linear-gradient(to right, transparent 0px, black 26px, black calc(100% - 26px), transparent 100%)'
      : stripFade.right
        ? 'linear-gradient(to right, black 0px, black calc(100% - 26px), transparent 100%)'
        : stripFade.left
          ? 'linear-gradient(to right, transparent 0px, black 26px, black 100%)'
          : undefined

  return (
    <div className="pointer-events-none fixed top-4 right-4 bottom-4 z-30 flex w-[312px] flex-col items-end">
      {/* 1. Aligned Top-Right Legacy Bar (312px wide × 38px tall) */}
      <header
        aria-label="看图器顶栏"
        className={cn(
          'glass-viewer viewer-accent-surface relative flex h-[38px] w-full shrink-0 items-center rounded-[19px] px-[5px] ease-[cubic-bezier(0.22,1,0.36,1)]',
          closing ? 'transition-all duration-75' : 'transition-all duration-200',
          chromeVisible
            ? 'pointer-events-auto translate-y-0 opacity-100'
            : 'pointer-events-none -translate-y-2.5 opacity-0'
        )}
      >
        {/* Left: Original Back/Close Viewer Button + Work/Page Counter with Portaled Frosted Tooltip */}
        <div className="relative flex min-w-0 shrink items-center gap-0.5">
          <TooltipGlass tone="dark" side="bottom" content="返回相册" shortcut="Esc">
            <button
              type="button"
              aria-label="返回相册"
              onClick={onCloseViewer}
              className="flex size-[28px] shrink-0 items-center justify-center rounded-full text-white/90 transition-all duration-150 hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
            >
              <ArrowLeft className="size-4" />
            </button>
          </TooltipGlass>

          <TooltipGlass
            tone="dark"
            side="bottom"
            align="start"
            delayDuration={200}
            content={item.title}
          >
            <span
              tabIndex={0}
              data-viewer-counter="true"
              className="cursor-default truncate rounded-full px-1.5 py-1 text-[12px] font-medium tabular-nums text-white/90 transition-colors hover:bg-white/[0.12] hover:text-white"
            >
              {index + 1} / {Math.max(totalCount, index + 1)}
              {totalPages > 1 && (
                <span className="ml-1 text-[11px] text-white/60">
                  · P{activePage + 1}/{totalPages}
                </span>
              )}
            </span>
          </TooltipGlass>
        </div>

        {/* Middle: Frameless Drag Space with Subtle Hover Grip */}
        <div
          className="group flex h-full min-w-[6px] flex-1 cursor-grab items-center justify-center active:cursor-grabbing"
          {...dragHandlers}
        >
          {open && !fullscreen && (
            <span
              aria-hidden="true"
              className="h-[3px] w-5 rounded-full bg-white/30 opacity-0 transition-all duration-150 group-hover:w-6 group-hover:opacity-100"
            />
          )}
        </div>

        {/* Right: Fullscreen + Divider + Window Controls */}
        <div className="flex shrink-0 items-center gap-0.5">
          <TooltipGlass tone="dark" side="bottom" content={fullscreen ? '退出全屏' : '全屏'} shortcut="F11">
            <button
              type="button"
              aria-label={fullscreen ? '退出全屏' : '全屏'}
              onClick={onToggleFullscreen}
              className="flex size-7 items-center justify-center rounded-full text-white/85 transition-all duration-150 hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
            >
              {fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
            </button>
          </TooltipGlass>

          {!fullscreen && (
            <>
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-white/[0.16]" />
              <div
                role="group"
                aria-label="窗口控制"
                className="flex items-center gap-px"
                {...winDrag}
              >
                <button
                  type="button"
                  aria-label="最小化"
                  onClick={() => desktopWindow.minimize()}
                  className="flex size-7 items-center justify-center rounded-full text-white/82 transition-all hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
                >
                  <Minus className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={maximized ? '还原' : '最大化'}
                  onClick={() => desktopWindow.toggleMaximize()}
                  className="flex size-7 items-center justify-center rounded-full text-white/82 transition-all hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
                >
                  {maximized ? <Copy className="size-3" /> : <Square className="size-3" />}
                </button>
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={() => desktopWindow.close()}
                  className="flex size-7 items-center justify-center rounded-full text-white/82 transition-all hover:bg-rose-500/80 hover:text-white active:scale-[0.92]"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      {/* 2. Floating Right Tag Sheet (pure GPU transform when HUD hides — zero margin-top layout reflow!) */}
      <AnimatePresence>
        {open && (
          <m.aside
            key="viewer-inspector"
            aria-label="照片标签与信息"
            initial={{ opacity: 0, x: 18, y: chromeVisible ? 0 : -46, scale: 0.985 }}
            animate={{ opacity: 1, x: 0, y: chromeVisible ? 0 : -46, scale: 1 }}
            exit={{
              opacity: 0,
              x: 10,
              scale: 0.985,
              transition: { duration: closing ? 0.08 : 0.16, ease: [0.22, 1, 0.36, 1] },
            }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ top: 46 }}
            className="av-panel glass-viewer viewer-accent-surface pointer-events-auto absolute right-0 bottom-0 left-0 flex min-h-0 flex-col overflow-hidden rounded-[20px] will-change-transform"
          >
            {/* Compact Legacy Top Search Pill (with right-aligned tag count + inline local add button) */}
            <div className="shrink-0 px-3 pt-2.5 pb-2">
              <div className="flex items-center gap-1.5">
                <label className="relative flex min-w-0 flex-1 items-center rounded-full border border-white/[0.14] bg-white/[0.08] px-3 py-1.5 transition-colors focus-within:border-white/[0.28] focus-within:bg-white/[0.11]">
                  <Search className="size-3.5 shrink-0 text-white/55" />
                  <input
                    type="search"
                    value={tagFilter}
                    onChange={(e) => setTagFilter(e.target.value)}
                    placeholder="筛选标签"
                    aria-label="查找照片标签"
                    className="w-full bg-transparent px-2 text-xs text-white/95 placeholder:text-white/48 outline-none"
                  />
                  {tagFilter ? (
                    <button
                      type="button"
                      aria-label="清空筛选"
                      onClick={() => setTagFilter('')}
                      className="text-white/55 hover:text-white"
                    >
                      <X className="size-3" />
                    </button>
                  ) : totalTagCount > 0 ? (
                    <span className="shrink-0 text-[11px] font-medium tabular-nums text-white/48">
                      {totalTagCount}
                    </span>
                  ) : null}
                </label>

                {item.mode === 'local' && !item.trashed && (
                  <TooltipGlass tone="dark" content={addOpen ? '取消添加' : '添加人工标签'}>
                    <button
                      type="button"
                      aria-label="添加人工标签"
                      aria-expanded={addOpen}
                      onClick={() => {
                        setNewTagInput('')
                        setAddOpen((v) => !v)
                      }}
                      className={cn(
                        'flex size-7 shrink-0 items-center justify-center rounded-full border border-white/[0.14] transition-colors',
                        addOpen
                          ? 'bg-white/[0.2] text-white'
                          : 'bg-white/[0.08] text-white/75 hover:bg-white/[0.15] hover:text-white'
                      )}
                    >
                      <Plus className={cn('size-3.5 transition-transform', addOpen && 'rotate-45')} />
                    </button>
                  </TooltipGlass>
                )}
              </div>

              {/* Clickable Pixiv Artist Row (when artist info exists) */}
              {item.mode === 'online' && onlineAuthor && onlineArtistId > 0 && onOpenArtist && (
                <button
                  type="button"
                  onClick={() => onOpenArtist(onlineArtistId, onlineAuthor)}
                  className="mt-2 flex w-full items-center gap-1.5 rounded-full bg-[rgb(255_179_64_/_0.14)] px-3 py-1 text-xs font-medium text-[#ffd591] ring-1 ring-inset ring-[rgb(255_204_128_/_0.22)] transition-colors hover:bg-[rgb(255_179_64_/_0.24)] hover:text-[#ffe7bf]"
                >
                  <User className="size-3.5 shrink-0 opacity-80" />
                  <span className="truncate">{onlineAuthor}</span>
                </button>
              )}

              {/* Collapsible Inline Manual Tag Editor */}
              {addOpen && item.mode === 'local' && !item.trashed && (
                <form onSubmit={handleAddLocalTag} className="mt-2 flex items-center gap-1.5">
                  <input
                    autoFocus
                    value={newTagInput}
                    onChange={(e) => setNewTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        setNewTagInput('')
                        setAddOpen(false)
                      }
                    }}
                    placeholder="输入人工标签，回车确认"
                    className="min-w-0 flex-1 rounded-full border border-white/[0.18] bg-white/[0.09] px-3 py-1 text-xs text-white/95 placeholder:text-white/45 outline-none focus:border-white/[0.34]"
                  />
                  <ButtonGlass
                    type="submit"
                    variant="secondary"
                    size="xs"
                    disabled={!newTagInput.trim() || savingTag || !detailPhoto}
                  >
                    添加
                  </ButtonGlass>
                </form>
              )}
            </div>

            {/* Multi-page Artwork Strip (Zero scrollbar, Hover Wheel Horizontal Scroll, Dynamic Dual-Edge Fade, 1-indexed) */}
            {workPages.length > 1 && (
              <div className="shrink-0 border-y border-white/[0.08] py-2">
                <div className="mb-1.5 flex items-center justify-between px-3 text-[11px] text-white/62">
                  <span className="flex items-center gap-1 font-medium tabular-nums">
                    <Layers className="size-3 opacity-80" />
                    多页作品 · P{activePage + 1} / {workPages.length}
                  </span>
                  {item.mode === 'online' && !item.animated && onDownloadOnline && (
                    <button
                      type="button"
                      onClick={() => onDownloadOnline([activePage])}
                      className="rounded-md px-1.5 py-0.5 text-[11px] text-white/78 transition-colors hover:bg-white/[0.12] hover:text-white"
                    >
                      仅存当前页
                    </button>
                  )}
                </div>

                <div
                  ref={stripRef}
                  data-multipage-strip="true"
                  style={
                    stripMask
                      ? { maskImage: stripMask, WebkitMaskImage: stripMask }
                      : undefined
                  }
                  className="scrollbar-hide flex gap-1.5 overflow-x-auto px-3 py-0.5"
                >
                  {workPages.map((pg, idx) => (
                    <button
                      key={pg.key}
                      type="button"
                      data-page-idx={idx}
                      aria-label={`第 ${pg.displayPage} 页`}
                      aria-current={idx === activePage ? 'true' : undefined}
                      onClick={() => onSelectWorkPage?.(idx)}
                      className={cn(
                        'relative h-[54px] w-[42px] shrink-0 overflow-hidden rounded-[7px] border transition-all duration-180',
                        idx === activePage
                          ? 'scale-[1.02] border-white/95 opacity-100 ring-1 ring-white/55 shadow-[0_2px_10px_rgba(0,0,0,0.4)]'
                          : 'border-white/[0.14] opacity-60 hover:border-white/40 hover:opacity-95'
                      )}
                    >
                      <img
                        src={pg.thumbSrc}
                        alt={`第 ${pg.displayPage} 页`}
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="size-full object-cover"
                      />
                      <span className="pointer-events-none absolute right-0.5 bottom-0.5 rounded bg-black/68 px-1 text-[9px] font-semibold tabular-nums leading-[13px] text-white/95">
                        {pg.displayPage}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Categorized Tag Groups (Identical Legacy Taxonomy + Colors + Dynamic Top/Bottom Smooth Fade) */}
            <div
              ref={tagScrollRef}
              data-tag-scroll="true"
              data-fade-top={tagFade.top ? 'true' : 'false'}
              data-fade-bottom={tagFade.bottom ? 'true' : 'false'}
              style={
                {
                  '--im-fade-top': tagFade.top ? '24px' : '0px',
                  '--im-fade-bottom': tagFade.bottom ? '24px' : '0px',
                } as React.CSSProperties
              }
              className="im-scroll im-scroll-fade-y min-h-0 flex-1 overflow-y-auto px-3 py-2"
            >
              <div ref={tagContentRef}>
              {item.mode === 'local' ? (
                groupedLocalTags.length === 0 ? (
                  hydratedPhotoId !== item.id ? (
                    <div className="py-10 text-center text-xs text-white/30" />
                  ) : (
                    <div className="py-10 text-center text-xs text-white/50">
                      {tagFilter ? '没有匹配的标签' : '暂无标签'}
                    </div>
                  )
                ) : (
                  <div className="space-y-3.5 pb-2.5">
                    {groupedLocalTags.map(([category, list]) => (
                      <div key={category}>
                        <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold text-white/60">
                          <span>{category}</span>
                          <span className="tabular-nums text-white/45">{list.length}</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {list.map((rec) => (
                            <div
                              key={rec.id}
                              data-tag-category={category}
                              className={cn(
                                'group/tag inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                                categoryChipClass(category, rec.source === 'manual')
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => onFilterByTag({ id: rec.id, name: rec.name })}
                                className="truncate hover:underline"
                              >
                                {rec.name}
                              </button>
                              <button
                                type="button"
                                aria-label={rec.bookmarked ? '取消收藏标签' : '收藏常用标签'}
                                onClick={() => handleToggleBookmarkLocalTag(rec)}
                                className={cn(
                                  'shrink-0 opacity-45 transition-opacity hover:opacity-100 hover:text-amber-300',
                                  rec.bookmarked && 'text-amber-300 opacity-100'
                                )}
                              >
                                <Bookmark
                                  className={cn('size-2.5', rec.bookmarked && 'fill-current')}
                                />
                              </button>
                              {!item.trashed && (
                                <button
                                  type="button"
                                  aria-label={rec.source === 'manual' ? '移除标签' : '屏蔽此 AI 标签'}
                                  onClick={() => handleRemoveOrBlockTag(rec)}
                                  className="shrink-0 opacity-40 transition-opacity hover:opacity-100 hover:text-rose-300"
                                >
                                  {rec.source === 'manual' ? (
                                    <X className="size-3" />
                                  ) : (
                                    <Ban className="size-2.5" />
                                  )}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : groupedOnlineTags.length === 0 ? (
                <div className="py-10 text-center text-xs text-white/50">
                  {tagFilter ? '没有匹配的标签' : '暂无标签'}
                </div>
              ) : (
                <div className="space-y-3.5 pb-2.5">
                  {groupedOnlineTags.map(([category, list]) => (
                    <div key={category}>
                      <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold text-white/60">
                        <span>{category}</span>
                        <span className="tabular-nums text-white/45">{list.length}</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {list.map((t, idx) => (
                          <button
                            key={`${category}-${t.id || t.raw || t.name}-${idx}`}
                            type="button"
                            data-tag-category={category}
                            onClick={() =>
                              onFilterByTag({ id: t.id, name: t.name, raw: t.raw, site: item.site })
                            }
                            className={cn(
                              'max-w-full truncate rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                              categoryChipClass(category)
                            )}
                          >
                            {t.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              </div>
            </div>

            {/* Bottom Collapsible File Metadata Footer */}
            <div className="shrink-0 border-t border-white/[0.09]">
              <button
                type="button"
                onClick={() => setMetaOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-xs font-medium text-white/70 transition-colors hover:text-white"
              >
                <span className="truncate tabular-nums">{metaBrief || '文件信息'}</span>
                <ChevronDown
                  className={cn('size-3.5 shrink-0 transition-transform duration-200', metaOpen && 'rotate-180')}
                />
              </button>
              {metaOpen && (
                <dl className="grid grid-cols-[60px_1fr] gap-x-2 gap-y-1 px-3.5 pb-3 text-[11px]">
                  <dt className="text-white/48">名称</dt>
                  <dd className="truncate text-white/88">{item.title}</dd>
                  {onlineAuthor && (
                    <>
                      <dt className="text-white/48">画师</dt>
                      <dd className="truncate text-white/85">{onlineAuthor}</dd>
                    </>
                  )}
                  {item.folder && (
                    <>
                      <dt className="text-white/48">文件夹</dt>
                      <dd className="truncate text-white/85">{item.folder}</dd>
                    </>
                  )}
                  {detailPhoto?.importedAt ? (
                    <>
                      <dt className="text-white/48">导入时间</dt>
                      <dd className="tabular-nums text-white/85">{fmtDate(detailPhoto.importedAt)}</dd>
                    </>
                  ) : null}
                  {item.remote && (
                    <>
                      <dt className="text-white/48">作品 ID</dt>
                      <dd className="font-mono text-white/85">{item.remote}</dd>
                    </>
                  )}
                  {effectiveOnline?.url && (
                    <>
                      <dt className="text-white/48">原站链接</dt>
                      <dd className="truncate text-white/80">
                        <span className="inline-flex items-center gap-1">
                          <ExternalLink className="size-3 shrink-0" />
                          {effectiveOnline.url}
                        </span>
                      </dd>
                    </>
                  )}
                </dl>
              )}
            </div>
          </m.aside>
        )}
      </AnimatePresence>
    </div>
  )
}
