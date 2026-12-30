import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import {
  ArrowLeft,
  Ban,
  Bookmark,
  ChevronDown,
  Copy,
  Layers,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  Search,
  Sparkles,
  User,
  X,
} from 'lucide-react'
import {
  ButtonGlass,
  DropdownMenuGlass,
  DropdownMenuGlassContent,
  DropdownMenuGlassItem,
  DropdownMenuGlassSeparator,
  DropdownMenuGlassTrigger,
  TooltipGlass,
} from '@/components/glass'
import {
  WinCloseIcon,
  WinMaxIcon,
  WinMinIcon,
  WinRestoreIcon,
} from '@/components/chrome/WindowControlIcons'
import type { OnlineTagActions } from '@/modules/search/useOnlineTags'
import { notifyLocalTagBookmarkChanged, notifyLocalTagsDirty } from '@/modules/gallery/useLocalGallery'
import { RetryThumbnail } from '@/modules/gallery/RetryThumbnail'
import {
  applyBookmarkTag,
  applyLocalAction,
  fetchLocalPhotoDetail,
  fetchLocalTags,
  resolveLocalTagMeta,
} from '@/lib/api/local'
import {
  getWorkArtistId,
  getWorkAuthor,
  ONLINE_SITES,
} from '@/lib/api/online'
import type {
  LocalPhoto,
  OnlineRelatedTarget,
  OnlineSite,
  OnlineWork,
  PhotoTagRecord,
  TagCatalogItem,
  TagChip,
  ViewerItem,
} from '@/lib/api/types'
import { desktopWindow } from '@/lib/ipc'
import { useWindowControlsCapsuleDrag, useWindowDragHandlers } from '@/lib/hooks/useWindowDrag'
import { useWindowState } from '@/lib/hooks/useWindowState'
import { normalizeFlatCategory, VIEWER_TAG_CATEGORY_ORDER } from '@/lib/tagTaxonomy'
import { cn, fmtBytes, fmtDate, normTagKey } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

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

interface InspectorTag extends TagChip {
  category: string
  rawCategory?: string
  score?: number | null
  local?: PhotoTagRecord
}

/** Category header visual accent for 人工标签 & 角色作品 special display */
function categoryHeaderClass(category: string): { text: string; dot?: string } {
  if (category === '人工标签') {
    return { text: 'text-sky-300/95', dot: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.65)]' }
  }
  if (category === '角色作品') {
    return { text: 'text-amber-200/95', dot: 'bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.55)]' }
  }
  if (category === '元信息') {
    return { text: 'text-white/46' }
  }
  return { text: 'text-white/62' }
}

/** Distinct capsule shell styles (manual & character tags use neutral shell + subtle inline colored dot) */
function capsuleShellClass(category: string, active: boolean, excluded: boolean): string {
  if (excluded) {
    return 'bg-rose-500/[0.13] text-rose-200/75 ring-1 ring-inset ring-rose-400/32'
  }
  if (category === '元信息') {
    return cn(
      'bg-white/[0.06] text-white/58 ring-1 ring-inset',
      active
        ? 'ring-white/75 bg-white/[0.16] text-white/95'
        : 'ring-white/[0.09] hover:bg-white/[0.12] hover:text-white/84'
    )
  }
  return cn(
    'bg-white/[0.11] text-white/92 ring-1 ring-inset',
    active
      ? 'ring-white/80 bg-white/[0.22] text-white'
      : 'ring-white/[0.11] hover:bg-white/[0.17] hover:text-white'
  )
}

function groupAndSortViewerTags(tags: InspectorTag[]): Array<[string, InspectorTag[]]> {
  const rank = new Map<string, number>(VIEWER_TAG_CATEGORY_ORDER.map((c, idx) => [c, idx]))
  const buckets = new Map<string, InspectorTag[]>()
  for (const tag of tags) {
    const groupKey = tag.local?.source === 'manual' ? '人工标签' : tag.category || '其他'
    let list = buckets.get(groupKey)
    if (!list) {
      list = []
      buckets.set(groupKey, list)
    }
    list.push(tag)
  }

  // Within each category, sort highest match/confidence first ("匹配度高的标签在前"),
  // then bookmarked tags, then natural name.
  for (const [groupKey, list] of buckets.entries()) {
    if (groupKey === '人工标签') {
      list.sort((a, b) => {
        const bmA = a.local?.bookmarked ? 1 : 0
        const bmB = b.local?.bookmarked ? 1 : 0
        if (bmA !== bmB) return bmB - bmA
        return a.name.localeCompare(b.name, 'zh-CN')
      })
    } else {
      list.sort((a, b) => {
        const sa = typeof a.score === 'number' ? a.score : -1
        const sb = typeof b.score === 'number' ? b.score : -1
        if (sa !== sb) return sb - sa
        const bmA = a.local?.bookmarked ? 1 : 0
        const bmB = b.local?.bookmarked ? 1 : 0
        if (bmA !== bmB) return bmB - bmA
        return a.name.localeCompare(b.name, 'zh-CN')
      })
    }
  }

  return Array.from(buckets.entries()).sort(([a], [b]) => {
    const ra = rank.has(a) ? rank.get(a)! : 999
    const rb = rank.has(b) ? rank.get(b)! : 999
    if (ra !== rb) return ra - rb
    return a.localeCompare(b, 'zh-CN')
  })
}

export interface ViewerInspectorProps {
  onlineTags: OnlineTagActions
  item: ViewerItem
  onlineDetail: OnlineWork | null
  workPages: WorkPageEntry[]
  index: number
  totalCount: number
  open: boolean
  chromeVisible: boolean
  closing?: boolean
  entryFlying?: boolean
  activePage: number
  liveDimensions?: { w: number; h: number } | null
  onCloseViewer: () => void
  onToggleFullscreen: () => void
  onSelectWorkPage?: (pageIndex: number) => void
  onJumpFilterTag: (tag: TagChip) => void
  onToggleFilterTag: (tag: TagChip, currentlyFiltered: boolean) => void
  onOpenActiveFilteredWall: () => void
  onOpenArtist?: (
    artistId: number,
    artistName: string,
    opts?: { artistTag?: string; site?: OnlineSite }
  ) => void
  onOpenRelated?: (target: OnlineRelatedTarget) => void
  onDownloadOnline?: (pages?: number[]) => void
  onToggleFavorite: () => void
  onLocalPhotoUpdated: (photo: LocalPhoto) => void
  onNotify: (msg: string, opts?: { undoLabel?: string; onUndo?: () => void }) => void
}

export function ViewerInspector({
  onlineTags,
  item,
  onlineDetail,
  workPages,
  index,
  totalCount,
  open,
  chromeVisible,
  closing = false,
  entryFlying = false,
  activePage,
  liveDimensions,
  onCloseViewer,
  onToggleFullscreen,
  onSelectWorkPage,
  onJumpFilterTag,
  onToggleFilterTag,
  onOpenActiveFilteredWall,
  onOpenArtist,
  onOpenRelated,
  onDownloadOnline,
  onLocalPhotoUpdated,
  onNotify,
}: ViewerInspectorProps) {
  const dragHandlers = useWindowDragHandlers()
  const winDrag = useWindowControlsCapsuleDrag()
  const { maximized, fullscreen } = useWindowState()

  const activeInclude = useAppStore((s) => (item.mode === 'online' ? s.onlineInclude : s.localInclude))
  const activeExclude = useAppStore((s) => (item.mode === 'online' ? s.onlineExclude : s.localExclude))
  const toggleSessionTagFilter = useAppStore((s) =>
    item.mode === 'online' ? s.toggleOnlineTagFilter : s.toggleLocalTagFilter
  )
  const flipSessionTagFilter = useAppStore((s) =>
    item.mode === 'online' ? s.flipOnlineTagFilter : s.flipLocalTagFilter
  )
  const removeTagFilter = useAppStore((s) =>
    item.mode === 'online' ? s.removeOnlineTagFilter : s.removeLocalTagFilter
  )
  const clearFilters = useAppStore((s) =>
    item.mode === 'online' ? s.clearOnlineFilters : s.clearLocalFilters
  )
  const localGlobalExclude = useAppStore((s) => s.localGlobalExclude)
  const toggleLocalGlobalExclude = useAppStore((s) => s.toggleLocalGlobalExclude)

  const headerRef = useRef<HTMLElement>(null)
  const [loadedDetail, setDetailPhoto] = useState<LocalPhoto | null>(item.localPhoto || null)
  const loadedDetailRef = useRef<LocalPhoto | null>(loadedDetail)
  loadedDetailRef.current = loadedDetail

  const detailPhoto = useMemo<LocalPhoto | undefined>(() => {
    const live = item.localPhoto
    const loaded = loadedDetail?.id === item.id ? loadedDetail : null
    if (!loaded) return live
    if (!live) return loaded
    if (live.version > loaded.version) {
      return {
        ...loaded,
        ...live,
        tagRecords: live.tagRecords ?? loaded.tagRecords,
        categoryOrder: live.categoryOrder ?? loaded.categoryOrder,
      }
    }
    if (loaded.version > live.version) {
      return loaded
    }
    return {
      ...live,
      ...loaded,
      favorite: live.favorite,
      trashed: live.trashed,
      tagRecords: loaded.tagRecords ?? live.tagRecords,
      categoryOrder: loaded.categoryOrder ?? live.categoryOrder,
    }
  }, [loadedDetail, item.id, item.localPhoto])

  const editGeneration = useRef(0)
  const [hydratedPhotoId, setHydratedPhotoId] = useState<string>(() =>
    item.mode === 'local' && item.localPhoto?.tagRecords ? item.id : ''
  )
  const [tagFilter, setTagFilter] = useState('')
  const [menu, setMenu] = useState<{ tag: InspectorTag; x: number; y: number } | null>(null)
  const [menuLocalMeta, setMenuLocalMeta] = useState<{
    tagId: string
    id: string
    version: number
    bookmarked: boolean
  } | null>(null)
  const openTagMenu = (event: React.MouseEvent, tag: InspectorTag) => {
    event.preventDefault()
    event.stopPropagation()
    const panel = event.currentTarget.closest('aside')!.getBoundingClientRect()
    setMenu({ tag, x: event.clientX - panel.left, y: event.clientY - panel.top })
  }

  // Resolve bookmark/version for local filter chips that aren't in the current photo's tagRecords
  useEffect(() => {
    if (!menu || item.mode !== 'local' || menu.tag.local) {
      setMenuLocalMeta(null)
      return
    }
    const ac = new AbortController()
    const tagId = menu.tag.id
    resolveLocalTagMeta(tagId, ac.signal)
      .then((meta) => {
        if (!ac.signal.aborted && meta) {
          setMenuLocalMeta({ tagId, ...meta })
        }
      })
      .catch(() => {})
    return () => ac.abort()
  }, [menu, item.mode])

  const [addOpen, setAddOpen] = useState(false)
  const [newTagInput, setNewTagInput] = useState('')
  const [addSuggestions, setAddSuggestions] = useState<TagCatalogItem[]>([])
  const [savingTag, setSavingTag] = useState(false)
  const [metaOpen, setMetaOpen] = useState(false)

  const stripRef = useRef<HTMLDivElement>(null)
  const [stripFade, setStripFade] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })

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

  useLayoutEffect(() => {
    editGeneration.current++
    setTagFilter('')
    setMenu(null)
    setNewTagInput('')
    setAddSuggestions([])
    setAddOpen(false)
    setSavingTag(false)
  }, [item.key, item.trashed])

  useEffect(() => {
    if (item.mode !== 'local' || item.trashed) return
    const onOpenAdd = () => {
      setAddOpen(true)
    }
    window.addEventListener('imtage-viewer-open-tag-add', onOpenAdd)
    window.addEventListener('imtage-viewer-focus-add-tag', onOpenAdd)
    return () => {
      window.removeEventListener('imtage-viewer-open-tag-add', onOpenAdd)
      window.removeEventListener('imtage-viewer-focus-add-tag', onOpenAdd)
    }
  }, [item.mode, item.trashed])

  useEffect(() => {
    const q = newTagInput.trim()
    if (!addOpen || item.mode !== 'local' || !q) {
      setAddSuggestions([])
      return
    }
    const ac = new AbortController()
    const t = window.setTimeout(() => {
      fetchLocalTags({ q, sort: 'count', limit: 6 }, ac.signal)
        .then((res) => {
          if (!ac.signal.aborted) setAddSuggestions(res.items || [])
        })
        .catch(() => {
          if (!ac.signal.aborted) setAddSuggestions([])
        })
    }, 120)
    return () => {
      window.clearTimeout(t)
      ac.abort()
    }
  }, [addOpen, item.mode, newTagInput])

  useEffect(() => {
    if (!chromeVisible) {
      const activeEl = document.activeElement
      if (activeEl instanceof HTMLElement && headerRef.current?.contains(activeEl)) {
        activeEl.blur()
      }
    }
  }, [chromeVisible])

  const localVersion = item.mode === 'local' ? item.localPhoto?.version : undefined

  useEffect(() => {
    if (item.mode !== 'local') {
      setDetailPhoto(null)
      setHydratedPhotoId('')
      return
    }
    if (entryFlying) return
    const existing = loadedDetailRef.current
    if (
      existing &&
      existing.id === item.id &&
      localVersion !== undefined &&
      existing.version >= localVersion &&
      existing.tagRecords
    ) {
      setHydratedPhotoId(item.id)
      return
    }
    const ac = new AbortController()
    if (item.localPhoto?.tagRecords) {
      setDetailPhoto((prev) =>
        prev && prev.id === item.id && prev.version > (item.localPhoto?.version ?? 0)
          ? prev
          : item.localPhoto || null
      )
      setHydratedPhotoId(item.id)
    }
    fetchLocalPhotoDetail(item.id, ac.signal)
      .then((full) => {
        if (!ac.signal.aborted) {
          startTransition(() => {
            setDetailPhoto((prev) =>
              prev && prev.id === full.id && prev.version > full.version ? prev : full
            )
            setHydratedPhotoId(item.id)
          })
          onLocalPhotoUpdated(full)
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) {
          setDetailPhoto((prev) => {
            if (prev && prev.id === item.id && item.localPhoto && item.localPhoto.version > prev.version) {
              return {
                ...prev,
                ...item.localPhoto,
                tagRecords: item.localPhoto.tagRecords ?? prev.tagRecords,
                categoryOrder: item.localPhoto.categoryOrder ?? prev.categoryOrder,
              }
            }
            return prev?.id === item.id ? prev : item.localPhoto || null
          })
          setHydratedPhotoId(item.id)
        }
      })
    return () => ac.abort()
  }, [item.key, item.id, item.mode, item.trashed, localVersion, entryFlying])

  const effectiveOnline = onlineDetail || item.onlineWork
  const tags = useMemo<InspectorTag[]>(() => {
    if (item.mode === 'local') {
      return (detailPhoto?.tagRecords || []).map((local) => ({
        id: local.id,
        name: local.name,
        category: normalizeFlatCategory(local.category),
        rawCategory: local.category,
        score: local.score ?? null,
        local,
      }))
    }
    const source = effectiveOnline?.tags?.length ? effectiveOnline.tags : effectiveOnline?.siteTags || []
    const unique = new Map<string, InspectorTag>()
    for (const record of source) {
      const tag = typeof record === 'string' ? { raw: record } : record
      const raw = tag.raw || tag.id || tag.name || ''
      const cid = tag.cid?.trim() || undefined
      const id = cid || (tag.id || raw).trim().replace(/ /g, '_')
      if (!id || unique.has(id)) continue
      unique.set(id, {
        id,
        cid,
        raw,
        qualifier: tag.qualifier,
        kind: tag.kind,
        site: item.site,
        // Provenance only — NEVER restricts target siteScope!
        siteScope: null,
        originSite: item.site,
        originRaw: raw,
        sites: tag.sites,
        siteTerms: tag.siteTerms,
        hyponymCount: tag.hyponymCount,
        name: tag.name || raw,
        rawCategory: tag.category,
        category: normalizeFlatCategory(tag.category),
      })
    }
    return [...unique.values()]
  }, [item.mode, item.site, detailPhoto?.tagRecords, effectiveOnline])

  const activeIncludeKeySet = useMemo(() => {
    const s = new Set<string>()
    for (const t of activeInclude) {
      if (t.cid) s.add(t.cid)
      if (t.id) s.add(normTagKey(t.id))
      if (t.raw) s.add(normTagKey(t.raw))
    }
    return s
  }, [activeInclude])

  const activeExcludeKeySet = useMemo(() => {
    const s = new Set<string>()
    for (const t of activeExclude) {
      if (t.cid) s.add(t.cid)
      if (t.id) s.add(normTagKey(t.id))
      if (t.raw) s.add(normTagKey(t.raw))
    }
    return s
  }, [activeExclude])

  const localGlobalExcludeSet = useMemo(
    () => new Set(localGlobalExclude.map((t) => normTagKey(t.id))),
    [localGlobalExclude]
  )

  const isTagFiltered = useCallback(
    (tag: { id: string; cid?: string; raw?: string }) =>
      Boolean(tag.cid && activeIncludeKeySet.has(tag.cid)) ||
      activeIncludeKeySet.has(normTagKey(tag.id)) ||
      Boolean(tag.raw && activeIncludeKeySet.has(normTagKey(tag.raw))),
    [activeIncludeKeySet]
  )

  const isTagSessionExcluded = useCallback(
    (tag: { id: string; cid?: string; raw?: string }) =>
      Boolean(tag.cid && activeExcludeKeySet.has(tag.cid)) ||
      activeExcludeKeySet.has(normTagKey(tag.id)) ||
      Boolean(tag.raw && activeExcludeKeySet.has(normTagKey(tag.raw))),
    [activeExcludeKeySet]
  )

  const isTagGloballyExcluded = useCallback(
    (tag: InspectorTag) => {
      if (item.mode === 'local') {
        return localGlobalExcludeSet.has(normTagKey(tag.id))
      }
      return Boolean(onlineTags.excludedTerm(tag))
    },
    [item.mode, localGlobalExcludeSet, onlineTags]
  )

  const toInspectorMenuTag = useCallback(
    (chip: TagChip): InspectorTag => {
      const targetKey = normTagKey(chip.id)
      const matched = tags.find(
        (t) =>
          normTagKey(t.id) === targetKey ||
          Boolean(chip.raw && t.raw && normTagKey(t.raw) === normTagKey(chip.raw))
      )
      if (matched) return matched
      return {
        id: chip.id,
        name: chip.name,
        raw: chip.raw,
        site: chip.site ?? item.site,
        category: '其他',
      }
    },
    [tags, item.site]
  )

  const groupedTags = useMemo(() => {
    const q = tagFilter.trim().toLowerCase()
    const filtered = q
      ? tags.filter((tag) =>
          [tag.name, tag.id, tag.raw].some((text) => text?.toLowerCase().includes(q))
        )
      : tags
    return groupAndSortViewerTags(filtered)
  }, [tags, tagFilter])

  const totalTagCount = groupedTags.reduce((acc, [, list]) => acc + list.length, 0)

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
    activeInclude.length,
    activeExclude.length,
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
        const nextVersion = await applyBookmarkTag(action)
        notifyLocalTagBookmarkChanged({
          id: action.id,
          bookmarked: !action.bookmarked,
          version: nextVersion ?? (typeof action.version === 'number' ? action.version + 1 : undefined),
        })
      } else {
        const result = await applyLocalAction(action, [detailPhoto], { tag })
        if (!result.succeeded.length) throw new Error(result.failed[0] || '主机未确认标签修改')
        notifyLocalTagsDirty()
      }
      if (action === 'tag_add' && editGeneration.current === generation) {
        setNewTagInput('')
        setAddSuggestions([])
        setAddOpen(false)
      }
      const refreshed = await fetchLocalPhotoDetail(detailPhoto.id)
      onLocalPhotoUpdated(refreshed)
      if (editGeneration.current === generation) {
        setDetailPhoto(refreshed)
        const canUndoRemove = action === 'tag_block' || action === 'tag_clear'
        const photoSnap = detailPhoto
        onNotify(
          message,
          canUndoRemove
            ? {
                undoLabel: '撤销',
                onUndo: () => {
                  void applyLocalAction('tag_add', [photoSnap], { tag }).then(async () => {
                    notifyLocalTagsDirty()
                    const restored = await fetchLocalPhotoDetail(photoSnap.id)
                    onLocalPhotoUpdated(restored)
                    if (editGeneration.current === generation) setDetailPhoto(restored)
                  })
                },
              }
            : undefined
        )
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

  const handleToggleBookmarkLocalTag = (rec: PhotoTagRecord) => {
    void commitTagEdit(
      rec,
      rec.id,
      rec.bookmarked ? `已取消收藏标签「${rec.name}」` : `已收藏标签「${rec.name}」`
    )
  }

  const handleToggleBookmarkStandaloneLocalTag = async (tag: InspectorTag) => {
    if (savingTag) return
    setSavingTag(true)
    try {
      const meta =
        menuLocalMeta?.tagId === tag.id
          ? { id: menuLocalMeta.id, version: menuLocalMeta.version, bookmarked: menuLocalMeta.bookmarked }
          : await resolveLocalTagMeta(tag.id)
      if (!meta) {
        onNotify(`未找到标签「${tag.name}」的本地记录`)
        return
      }
      const nextVersion = await applyBookmarkTag(meta)
      notifyLocalTagBookmarkChanged({
        id: meta.id,
        bookmarked: !meta.bookmarked,
        version: nextVersion ?? meta.version + 1,
      })
      onNotify(meta.bookmarked ? `已取消收藏标签「${tag.name}」` : `已收藏标签「${tag.name}」`)
    } catch (err) {
      onNotify((err as Error).message || '更新收藏状态失败')
    } finally {
      setSavingTag(false)
    }
  }

  const handleToggleSessionExclude = (tag: InspectorTag) => {
    const currentlyExcluded = isTagSessionExcluded(tag)
    const chip: TagChip = { id: tag.id, name: tag.name, raw: tag.raw, site: tag.site }
    if (currentlyExcluded) {
      removeTagFilter(tag.id)
      onNotify(`已取消排除标签「${tag.name}」`)
    } else {
      toggleSessionTagFilter(chip, 'exclude', { stayInPage: true })
      onNotify(`已排除标签「${tag.name}」`)
    }
  }

  const handlePromoteExcludedToInclude = (chip: TagChip) => {
    flipSessionTagFilter(chip, true)
    onNotify(`「${chip.name}」已退出排除并加入筛选`)
  }

  const handleToggleGlobalExclude = (tag: InspectorTag) => {
    if (item.mode === 'local') {
      const added = toggleLocalGlobalExclude({ id: tag.id, name: tag.name, raw: tag.raw })
      onNotify(
        added ? `已全局排除标签「${tag.name}」` : `已取消全局排除「${tag.name}」`,
        added
          ? {
              undoLabel: '撤销',
              onUndo: () => {
                toggleLocalGlobalExclude({ id: tag.id, name: tag.name, raw: tag.raw })
              },
            }
          : undefined
      )
    } else {
      void onlineTags.toggleGlobalExclude(tag)
    }
  }

  const menuBookmarked = menu
    ? item.mode === 'local'
      ? menu.tag.local
        ? Boolean(menu.tag.local.bookmarked)
        : menuLocalMeta?.tagId === menu.tag.id
          ? menuLocalMeta.bookmarked
          : false
      : onlineTags.isBookmarked(menu.tag)
    : false
  const menuSessionExcluded = menu ? isTagSessionExcluded(menu.tag) : false
  const menuGloballyExcluded = menu ? isTagGloballyExcluded(menu.tag) : false

  const onlineAuthor = getWorkAuthor(effectiveOnline)
  const onlineArtistId = getWorkArtistId(effectiveOnline)
  const onlineArtistTag =
    effectiveOnline?.artistTag ||
    tags.find((t) => t.rawCategory === '画师')?.raw ||
    tags.find((t) => t.rawCategory === '画师')?.id ||
    ''
  const canOpenArtist =
    item.mode === 'online' &&
    Boolean(onOpenArtist) &&
    ((item.site === 'pixiv' && onlineArtistId > 0 && Boolean(onlineAuthor)) ||
      (item.site !== 'pixiv' && Boolean(onlineArtistTag)))
  const artistDisplayName = onlineAuthor || onlineArtistTag
  const canOpenRelated =
    item.mode === 'online' &&
    Boolean(onOpenRelated) &&
    Boolean(item.site && item.remote) &&
    (item.site === 'pixiv' || tags.length > 0 || Boolean(effectiveOnline?.parentId || effectiveOnline?.hasChildren))
  const handleTriggerRelated = () => {
    if (!onOpenRelated || !item.site || !item.remote) return
    const seedTags = tags
      .filter((t) => t.category !== '元信息')
      .map((t) => t.raw || t.id)
      .filter(Boolean)
      .slice(0, 12)
    onOpenRelated({
      site: item.site,
      remote: item.remote,
      title: item.title || `#${item.remote}`,
      parentId: effectiveOnline?.parentId,
      hasChildren: effectiveOnline?.hasChildren,
      relatedTags: seedTags,
    })
  }
  const totalPages = Math.max(workPages.length, item.pageCount || 1)
  const activePageEntry = workPages[activePage]
  const displayW = liveDimensions?.w || activePageEntry?.width || item.width
  const displayH = liveDimensions?.h || activePageEntry?.height || item.height

  const metaBrief = [
    displayW > 0 && displayH > 0 ? `${displayW} × ${displayH}` : '',
    item.bytes ? fmtBytes(item.bytes) : '',
    item.format ? item.format.toUpperCase() : '',
    item.mode === 'online' && item.site ? ONLINE_SITES[item.site] : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const stripMask =
    stripFade.left && stripFade.right
      ? 'linear-gradient(to right, transparent 0px, black 26px, black calc(100% - 26px), transparent 100%)'
      : stripFade.right
        ? 'linear-gradient(to right, black 0px, black calc(100% - 26px), transparent 100%)'
        : stripFade.left
          ? 'linear-gradient(to right, transparent 0px, black 26px, black 100%)'
          : undefined

  return (
    <div className="pointer-events-none fixed top-[8px] right-[14px] bottom-4 z-30 flex w-[312px] flex-col items-end">
      {/* 1. Aligned Top-Right Bar */}
      <header
        ref={headerRef}
        aria-label="看图器顶栏"
        className={cn(
          'glass-viewer viewer-accent-surface relative flex h-[34px] w-full shrink-0 items-center rounded-[17px] px-[3px] ease-[cubic-bezier(0.22,1,0.36,1)]',
          closing ? 'transition-[transform,opacity] duration-75' : 'transition-[transform,opacity] duration-200',
          chromeVisible
            ? 'pointer-events-auto translate-y-0 opacity-100'
            : 'pointer-events-none -translate-y-2.5 opacity-0'
        )}
      >
        <div className="relative flex min-w-0 shrink items-center gap-0.5">
          <TooltipGlass tone="dark" side="bottom" content={chromeVisible ? '返回相册' : ''} shortcut="Esc">
            <button
              type="button"
              aria-label="返回相册"
              onClick={onCloseViewer}
              className="flex size-[26px] shrink-0 items-center justify-center rounded-full text-white/90 transition-all duration-150 hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
            >
              <ArrowLeft className="size-4" />
            </button>
          </TooltipGlass>

          <TooltipGlass
            tone="dark"
            side="bottom"
            align="start"
            delayDuration={200}
            content={chromeVisible ? item.title : ''}
          >
            <span
              tabIndex={0}
              data-viewer-counter="true"
              className="cursor-default truncate rounded-full px-1.5 py-0.5 text-[12px] font-medium tabular-nums text-white/90 transition-colors hover:bg-white/[0.12] hover:text-white"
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

        <div className="flex shrink-0 items-center gap-0.5">
          <TooltipGlass
            tone="dark"
            side="bottom"
            content={chromeVisible ? (fullscreen ? '退出全屏' : '全屏') : ''}
            shortcut="F11"
          >
            <button
              type="button"
              aria-label={fullscreen ? '退出全屏' : '全屏'}
              onClick={onToggleFullscreen}
              className="flex size-[26px] items-center justify-center rounded-full text-white/85 transition-all duration-150 hover:bg-white/[0.13] hover:text-white active:scale-[0.92]"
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
                className="flex items-center gap-[2px]"
                {...winDrag}
              >
                <TooltipGlass tone="dark" side="bottom" content={chromeVisible ? '最小化' : ''}>
                  <button
                    type="button"
                    aria-label="最小化"
                    onClick={() => desktopWindow.minimize()}
                    className="flex size-[26px] items-center justify-center rounded-full text-white/82 transition-all hover:bg-white/[0.14] hover:text-white active:scale-[0.92]"
                  >
                    <WinMinIcon />
                  </button>
                </TooltipGlass>
                <TooltipGlass
                  tone="dark"
                  side="bottom"
                  content={chromeVisible ? (maximized ? '还原窗口' : '最大化') : ''}
                >
                  <button
                    type="button"
                    aria-label={maximized ? '还原' : '最大化'}
                    onClick={() => desktopWindow.toggleMaximize()}
                    className="flex size-[26px] items-center justify-center rounded-full text-white/82 transition-all hover:bg-white/[0.14] hover:text-white active:scale-[0.92]"
                  >
                    {maximized ? <WinRestoreIcon /> : <WinMaxIcon />}
                  </button>
                </TooltipGlass>
                <TooltipGlass tone="dark" side="bottom" align="end" content={chromeVisible ? '关闭窗口' : ''}>
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={() => desktopWindow.close()}
                    className="flex size-[26px] items-center justify-center rounded-full text-white/82 transition-all hover:bg-gradient-to-b hover:from-rose-500/85 hover:to-rose-600/90 hover:text-white active:scale-[0.92]"
                  >
                    <WinCloseIcon />
                  </button>
                </TooltipGlass>
              </div>
            </>
          )}
        </div>
      </header>

      {/* 2. Floating Right Tag Sheet */}
      <AnimatePresence>
        {open && (
          <m.aside
            key="viewer-inspector"
            aria-label="照片标签与信息"
            initial={{ opacity: 0, x: 18, scale: 0.985 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{
              opacity: 0,
              x: 10,
              scale: 0.985,
              transition: { duration: closing ? 0.08 : 0.16, ease: [0.22, 1, 0.36, 1] },
            }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ top: chromeVisible ? 42 : 8 }}
            className={cn(
              'av-panel glass-viewer viewer-accent-surface pointer-events-auto absolute right-0 bottom-0 left-0 flex min-h-0 flex-col overflow-hidden rounded-[20px] will-change-transform',
              document.documentElement.dataset.reduce !== 'true' &&
                'transition-[top] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)]'
            )}
          >
            {/* Top Search Pill + Manual Add + Active Gallery Filter Summary */}
            <div className="shrink-0 px-3 pt-2.5 pb-2">
              <div className="flex items-center gap-1.5">
                <label className="relative flex min-w-0 flex-1 items-center rounded-full border border-white/[0.14] bg-white/[0.08] px-3 py-1.5 transition-colors focus-within:border-white/[0.28] focus-within:bg-white/[0.11]">
                  <Search className="size-3.5 shrink-0 text-white/55" />
                  <input
                    type="search"
                    value={tagFilter}
                    onChange={(e) => setTagFilter(e.target.value)}
                    placeholder="查找当前照片标签"
                    aria-label="查找照片标签"
                    className="w-full bg-transparent px-2 text-xs text-white/95 placeholder:text-white/48 outline-none"
                  />
                  {tagFilter ? (
                    <TooltipGlass tone="dark" side="bottom" content="清空标签查找">
                      <button
                        type="button"
                        aria-label="清空筛选"
                        onClick={() => setTagFilter('')}
                        className="text-white/55 hover:text-white"
                      >
                        <X className="size-3" />
                      </button>
                    </TooltipGlass>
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

              {/* Live Active Gallery Filter Strip (synchronized with capsule +/- buttons & full exclude controls) */}
              {(activeInclude.length > 0 || activeExclude.length > 0) && (
                <section aria-label="当前筛选标签" className="mt-2.5 border-t border-white/10 pt-2">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white/70">
                    <span className="mr-auto">
                      正在筛选 · {activeInclude.length + activeExclude.length}
                    </span>
                    <TooltipGlass tone="dark" side="top" content="清空全部筛选标签">
                      <button
                        type="button"
                        onClick={clearFilters}
                        className="rounded-md px-1.5 py-0.5 text-white/65 transition-colors hover:bg-white/10 hover:text-white"
                      >
                        清空
                      </button>
                    </TooltipGlass>
                    <TooltipGlass tone="dark" side="top" align="end" content="返回图墙查看当前筛选结果">
                      <button
                        type="button"
                        onClick={onOpenActiveFilteredWall}
                        className="rounded-md bg-white/18 px-2 py-0.5 text-white transition-colors hover:bg-white/28"
                      >
                        查看结果
                      </button>
                    </TooltipGlass>
                  </div>
                  <div className="im-scroll flex max-h-[min(15vh,84px)] flex-wrap gap-1 overflow-y-auto">
                    {activeInclude.map((tag) => (
                      <div
                        key={`v-inc-${tag.id}`}
                        data-viewer-active-chip={tag.id}
                        data-viewer-chip-mode="include"
                        onContextMenu={(e) => openTagMenu(e, toInspectorMenuTag(tag))}
                        className="inline-flex max-w-full items-center overflow-hidden rounded-full bg-white/16 text-[11px] text-white ring-1 ring-inset ring-white/26 transition-colors hover:bg-white/24"
                      >
                        <TooltipGlass
                          tone="dark"
                          side="top"
                          disabled={Boolean(menu)}
                          content={`「${tag.name}」筛选中`}
                          hint="点击移出筛选 · 右键更多"
                        >
                          <button
                            type="button"
                            aria-label={`移出筛选 ${tag.name}`}
                            onClick={() => removeTagFilter(tag.id)}
                            className="inline-flex min-w-0 items-center gap-1 py-0.5 pr-1.5 pl-2 text-left"
                          >
                            <span className="truncate">{tag.name}</span>
                            <X className="size-2.5 shrink-0 opacity-80" />
                          </button>
                        </TooltipGlass>
                      </div>
                    ))}
                    {activeExclude.map((tag) => (
                      <div
                        key={`v-exc-${tag.id}`}
                        data-viewer-active-chip={tag.id}
                        data-viewer-chip-mode="exclude"
                        onContextMenu={(e) => openTagMenu(e, toInspectorMenuTag(tag))}
                        className="inline-flex max-w-full items-center overflow-hidden rounded-full bg-rose-500/22 text-[11px] text-rose-200 ring-1 ring-inset ring-rose-400/35 transition-colors hover:bg-rose-500/30"
                      >
                        <TooltipGlass
                          tone="dark"
                          side="top"
                          disabled={Boolean(menu)}
                          content={`「${tag.name}」排除中`}
                          hint="点击退出排除进入筛选 · 右键更多"
                        >
                          <button
                            type="button"
                            aria-label={`将「${tag.name}」退出排除并进入筛选`}
                            onClick={() => handlePromoteExcludedToInclude(tag)}
                            className="inline-flex min-w-0 items-center gap-1 py-0.5 pr-1 pl-2 text-left transition-colors hover:text-white"
                          >
                            <Minus className="size-2.5 shrink-0" />
                            <span className="truncate">{tag.name}</span>
                          </button>
                        </TooltipGlass>
                        <TooltipGlass tone="dark" side="top" disabled={Boolean(menu)} content="移出排除">
                          <button
                            type="button"
                            aria-label={`移出排除 ${tag.name}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              removeTagFilter(tag.id)
                            }}
                            className="mr-[2px] flex size-[16px] shrink-0 items-center justify-center rounded-full text-rose-200/80 transition-colors hover:bg-rose-400/35 hover:text-white"
                          >
                            <X className="size-2.5" />
                          </button>
                        </TooltipGlass>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Clickable Artist & Similar Works Row (Online mode) */}
              {(canOpenArtist || canOpenRelated) && (
                <div className="mt-2 flex items-center gap-1.5">
                  {canOpenArtist && onOpenArtist && (
                    <TooltipGlass tone="dark" side="top" content={`查看画师「${artistDisplayName}」的全部作品`}>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenArtist(
                            item.site === 'pixiv' ? onlineArtistId : 0,
                            artistDisplayName,
                            item.site && item.site !== 'pixiv'
                              ? { artistTag: onlineArtistTag, site: item.site }
                              : undefined
                          )
                        }
                        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-full bg-[rgb(255_179_64_/_0.14)] px-3 py-1 text-xs font-medium text-[#ffd591] ring-1 ring-inset ring-[rgb(255_204_128_/_0.22)] transition-colors hover:bg-[rgb(255_179_64_/_0.24)] hover:text-[#ffe7bf]"
                      >
                        <User className="size-3.5 shrink-0 opacity-80" />
                        <span className="truncate">{artistDisplayName}</span>
                      </button>
                    </TooltipGlass>
                  )}
                  {canOpenRelated && (
                    <TooltipGlass tone="dark" side="top" content="浏览与此作品风格或标签相近的作品">
                      <button
                        type="button"
                        onClick={handleTriggerRelated}
                        className={cn(
                          'flex shrink-0 items-center justify-center gap-1 rounded-full bg-white/[0.08] px-2.5 py-1 text-xs font-medium text-white/82 ring-1 ring-inset ring-white/[0.12] transition-colors hover:bg-white/[0.16] hover:text-white',
                          !canOpenArtist && 'flex-1'
                        )}
                      >
                        <Sparkles className="size-3 shrink-0 opacity-80" />
                        <span>相似作品</span>
                      </button>
                    </TooltipGlass>
                  )}
                </div>
              )}

              {/* Collapsible Inline Manual Tag Editor */}
              {addOpen && item.mode === 'local' && !item.trashed && (
                <div className="mt-2">
                  <form onSubmit={handleAddLocalTag} className="flex items-center gap-1.5">
                    <input
                      autoFocus
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setNewTagInput('')
                          setAddSuggestions([])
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
                  {addSuggestions.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {addSuggestions.map((sug) => (
                        <button
                          key={sug.id}
                          type="button"
                          onClick={() => void commitTagEdit('tag_add', sug.id, `已添加标签「${sug.name}」`)}
                          className="rounded-full bg-white/[0.09] px-2 py-0.5 text-[11px] text-white/85 ring-1 ring-inset ring-white/[0.12] hover:bg-white/[0.18] hover:text-white"
                        >
                          {sug.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Multi-page Artwork Strip */}
            {workPages.length > 1 && (
              <div className="shrink-0 border-y border-white/[0.08] py-2">
                <div className="mb-1.5 flex items-center justify-between px-3 text-[11px] text-white/62">
                  <span className="flex items-center gap-1 font-medium tabular-nums">
                    <Layers className="size-3 opacity-80" />
                    多页作品 · P{activePage + 1} / {workPages.length}
                  </span>
                  {item.mode === 'online' && !item.animated && onDownloadOnline && (
                    <TooltipGlass tone="dark" side="top" content="仅保存当前这一页到本地" shortcut="Shift+S">
                      <button
                        type="button"
                        onClick={() => onDownloadOnline([activePage])}
                        className="rounded-md px-1.5 py-0.5 text-[11px] text-white/78 transition-colors hover:bg-white/[0.12] hover:text-white"
                      >
                        仅存当前页
                      </button>
                    </TooltipGlass>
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
                    <RetryThumbnail
                      key={pg.key}
                      src={pg.thumbSrc}
                      fallback={pg.previewSrc}
                      alt={`第 ${pg.displayPage} 页`}
                      lazy
                      button={{
                        'data-page-idx': idx,
                        'aria-label': `第 ${pg.displayPage} 页`,
                        title: `第 ${pg.displayPage} / ${workPages.length} 页`,
                        'aria-current': idx === activePage,
                        onClick: () => onSelectWorkPage?.(idx),
                        className: cn(
                          'relative h-[54px] w-[42px] shrink-0 overflow-hidden rounded-[7px] border transition-all duration-180',
                          idx === activePage
                            ? 'scale-[1.02] border-white/95 opacity-100 ring-1 ring-white/55 shadow-[0_2px_10px_rgba(0,0,0,0.4)]'
                            : 'border-white/[0.14] opacity-60 hover:border-white/40 hover:opacity-95'
                        ),
                        children: (
                          <span className="pointer-events-none absolute right-0.5 bottom-0.5 rounded bg-black/68 px-1 text-[9px] font-semibold tabular-nums leading-[13px] text-white/95">
                            {pg.displayPage}
                          </span>
                        ),
                      }}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Categorized Tag Groups (Flat 12 Categories + Special 人工标签 & 角色作品 + Split +/- Capsules) */}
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
              <div ref={tagContentRef} className="space-y-3.5 pb-2.5">
                {!entryFlying && !groupedTags.length && (item.mode === 'online' || hydratedPhotoId === item.id) && (
                  <div className="py-10 text-center text-xs text-white/50">
                    {tagFilter ? '没有匹配的标签' : '暂无标签'}
                  </div>
                )}
                {!entryFlying &&
                  groupedTags.map(([category, list]) => {
                    const headerStyle = categoryHeaderClass(category)
                    return (
                      <div key={category} data-viewer-tag-group={category}>
                        <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold">
                          <span className={cn('flex items-center gap-1.5', headerStyle.text)}>
                            {headerStyle.dot && (
                              <span
                                aria-hidden="true"
                                className={cn('size-[6px] shrink-0 rounded-full', headerStyle.dot)}
                              />
                            )}
                            <span>{category}</span>
                          </span>
                          <span className="tabular-nums text-white/45">{list.length}</span>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {list.map((tag) => {
                            const filtered = isTagFiltered(tag)
                            const sessionExcluded = isTagSessionExcluded(tag)
                            const globallyExcluded = isTagGloballyExcluded(tag)
                            const anyExcluded = sessionExcluded || globallyExcluded
                            const isBookmarked = tag.local
                              ? Boolean(tag.local.bookmarked)
                              : onlineTags.isBookmarked(tag)
                            const chip: TagChip = {
                              id: tag.id,
                              name: tag.name,
                              raw: tag.raw,
                              site: tag.site,
                            }
                            const pct =
                              typeof tag.score === 'number' && tag.score > 0
                                ? `匹配度 ${Math.round(tag.score * 100)}%`
                                : tag.local?.source === 'manual'
                                  ? '人工标签'
                                  : ''
                            const bodyHint = sessionExcluded
                              ? [pct, '排除中 · 点击退出排除进入筛选 · 右键更多'].filter(Boolean).join(' · ')
                              : globallyExcluded
                                ? [pct, '已全局排除 · 点击直接跳转筛选 · 右键更多'].filter(Boolean).join(' · ')
                                : [pct, '点击直接跳转筛选 · 右键更多'].filter(Boolean).join(' · ')
                            return (
                              <div
                                key={tag.id}
                                data-tag-category={category}
                                data-tag-source={tag.local?.source || 'site'}
                                data-tag-filtered={filtered ? 'true' : 'false'}
                                data-tag-excluded={sessionExcluded ? 'session' : globallyExcluded ? 'global' : 'false'}
                                onContextMenu={(e) => openTagMenu(e, tag)}
                                className={cn(
                                  'inline-flex max-w-full items-center overflow-hidden rounded-full text-xs font-medium transition-colors duration-150',
                                  capsuleShellClass(category, filtered, anyExcluded)
                                )}
                              >
                                {/* Main Tag Body: Session-excluded exits exclude & enters filter; normal jumps to filter */}
                                <TooltipGlass
                                  tone="dark"
                                  side="top"
                                  disabled={Boolean(menu)}
                                  content={tag.name}
                                  hint={bodyHint}
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (sessionExcluded) {
                                        handlePromoteExcludedToInclude(chip)
                                      } else {
                                        onJumpFilterTag(chip)
                                      }
                                    }}
                                    className={cn(
                                      'flex min-w-0 items-center gap-1.5 py-1 pr-1 pl-2.5 text-left transition-colors hover:text-white',
                                      globallyExcluded && 'line-through decoration-rose-300/75'
                                    )}
                                  >
                                    {sessionExcluded ? (
                                      <Minus
                                        aria-hidden="true"
                                        className="size-2.5 shrink-0 text-rose-300"
                                      />
                                    ) : category === '人工标签' ? (
                                      <span
                                        aria-hidden="true"
                                        data-manual-tag-dot="true"
                                        className="size-[4.5px] shrink-0 rounded-full bg-sky-300/75"
                                      />
                                    ) : category === '角色作品' ? (
                                      <span
                                        aria-hidden="true"
                                        data-character-tag-dot="true"
                                        className="size-[4.5px] shrink-0 rounded-full bg-amber-200/80"
                                      />
                                    ) : null}
                                    {isBookmarked && (
                                      <Bookmark
                                        aria-hidden="true"
                                        className="size-2.5 shrink-0 fill-amber-300 text-amber-300"
                                      />
                                    )}
                                    <span className="truncate">{tag.name}</span>
                                  </button>
                                </TooltipGlass>

                                {/* Trailing + / - / × Circular Micro-Button */}
                                <TooltipGlass
                                  tone="dark"
                                  side="top"
                                  disabled={Boolean(menu)}
                                  content={
                                    sessionExcluded
                                      ? '移出排除'
                                      : filtered
                                        ? '移出筛选'
                                        : '加入筛选'
                                  }
                                >
                                  <button
                                    type="button"
                                    aria-label={
                                      sessionExcluded
                                        ? `将「${tag.name}」移出排除`
                                        : filtered
                                          ? `将「${tag.name}」移出筛选`
                                          : `将「${tag.name}」加入筛选`
                                    }
                                    aria-pressed={filtered || sessionExcluded}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      if (sessionExcluded) {
                                        removeTagFilter(tag.id)
                                      } else {
                                        onToggleFilterTag(chip, filtered)
                                      }
                                    }}
                                    className={cn(
                                      'mr-[3px] flex size-[18px] shrink-0 items-center justify-center rounded-full transition-colors',
                                      sessionExcluded
                                        ? 'text-rose-200/85 hover:bg-rose-400/35 hover:text-white'
                                        : filtered
                                          ? 'text-white/90 hover:bg-rose-400/35 hover:text-white'
                                          : 'text-white/65 hover:bg-white/20 hover:text-white'
                                    )}
                                  >
                                    {sessionExcluded ? (
                                      <X className="size-2.5 stroke-[2.4]" />
                                    ) : filtered ? (
                                      <Minus className="size-3 stroke-[2.4]" />
                                    ) : (
                                      <Plus className="size-3 stroke-[2.2]" />
                                    )}
                                  </button>
                                </TooltipGlass>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
              </div>
            </div>

            {/* Complete Right-Click Menu: 收藏标签 · 排除标签 · 全局排除标签 (+ 移除人工标签 for manual tags) */}
            {menu && (
              <DropdownMenuGlass
                open
                modal={false}
                onOpenChange={(isOpen) => {
                  if (!isOpen) setMenu(null)
                }}
              >
                <DropdownMenuGlassTrigger asChild>
                  <span
                    className="pointer-events-none absolute size-px"
                    style={{ left: menu.x, top: menu.y }}
                  />
                </DropdownMenuGlassTrigger>
                <DropdownMenuGlassContent
                  tone="dark"
                  align="start"
                  aria-label="管理标签"
                  onEscapeKeyDown={(event) => event.stopPropagation()}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuGlassItem
                    disabled={savingTag || onlineTags.busy}
                    onSelect={() => {
                      if (item.mode === 'local') {
                        if (menu.tag.local) {
                          handleToggleBookmarkLocalTag(menu.tag.local)
                        } else {
                          void handleToggleBookmarkStandaloneLocalTag(menu.tag)
                        }
                      } else {
                        void onlineTags.toggleBookmark(menu.tag)
                      }
                    }}
                  >
                    <Bookmark
                      className={cn('size-3.5', menuBookmarked && 'fill-amber-400 text-amber-300')}
                    />
                    {menuBookmarked ? '取消收藏标签' : '收藏标签'}
                  </DropdownMenuGlassItem>

                  <DropdownMenuGlassItem
                    onSelect={() => handleToggleSessionExclude(menu.tag)}
                  >
                    <Minus className={cn('size-3.5', menuSessionExcluded && 'text-rose-300')} />
                    {menuSessionExcluded ? '取消排除标签' : '排除标签'}
                  </DropdownMenuGlassItem>

                  <DropdownMenuGlassItem
                    disabled={onlineTags.busy}
                    onSelect={() => handleToggleGlobalExclude(menu.tag)}
                  >
                    <Ban className={cn('size-3.5', menuGloballyExcluded && 'text-rose-300')} />
                    {menuGloballyExcluded ? '取消全局排除' : '全局排除标签'}
                  </DropdownMenuGlassItem>

                  {menu.tag.local?.source === 'manual' && !item.trashed && (
                    <>
                      <DropdownMenuGlassSeparator />
                      <DropdownMenuGlassItem
                        disabled={savingTag}
                        onSelect={() =>
                          void commitTagEdit(
                            'tag_clear',
                            menu.tag.id,
                            `已移除人工标签「${menu.tag.name}」`
                          )
                        }
                      >
                        <X className="size-3.5" />
                        移除此人工标签
                      </DropdownMenuGlassItem>
                    </>
                  )}
                </DropdownMenuGlassContent>
              </DropdownMenuGlass>
            )}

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
                <dl className="im-scroll grid max-h-[30vh] cursor-text grid-cols-[60px_minmax(0,1fr)] gap-x-2 gap-y-1 overflow-y-auto px-3.5 pb-3 text-[11px] select-text">
                  {[
                    ['尺寸与来源', metaBrief],
                    ['名称', item.title],
                    ['画师', onlineAuthor],
                    ['文件夹', item.folder],
                    ['导入时间', detailPhoto?.importedAt ? fmtDate(detailPhoto.importedAt) : ''],
                    ['作品 ID', item.remote],
                    ['原站链接', effectiveOnline?.url],
                  ].map(([label, value]) => value && (
                    <div key={label} className="group/meta contents">
                      <dt className="text-white/55">{label}</dt>
                      <dd className="flex min-w-0 items-start gap-1 text-white/90">
                        <span className="min-w-0 flex-1 select-text [overflow-wrap:anywhere]">{value}</span>
                        <TooltipGlass tone="dark" side="left" content={`复制${label}`}>
                          <button
                            type="button"
                            aria-label={`复制${label}`}
                            className="shrink-0 p-0.5 text-white/60 opacity-0 group-hover/meta:opacity-100 hover:text-white focus-visible:opacity-100"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(value)
                                onNotify(`已复制${label}`)
                              } catch {
                                onNotify('复制失败，请选中文字后按 Ctrl+C')
                              }
                            }}
                          >
                            <Copy className="size-3" />
                          </button>
                        </TooltipGlass>
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </m.aside>
        )}
      </AnimatePresence>
    </div>
  )
}
