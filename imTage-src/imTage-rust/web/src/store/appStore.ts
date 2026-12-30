import { create } from 'zustand'
import type {
  DensityPreset,
  LocalPage,
  LocalSort,
  OnlineFilterGroup,
  OnlineRelatedTarget,
  OnlineSite,
  OnlineSort,
  OnlineTab,
  OnlineWork,
  RankPeriod,
  TagChip,
  ViewerItem,
} from '@/lib/api/types'
import type { ToastState } from '@/components/chrome/ToastBanner'
import { normTagKey, randomKey } from '@/lib/utils'

const PREFS_KEY = 'imtage.browsing'
const PANEL_KEY = 'imtage.viewer.inspector'
const RECENT_LOCAL_TAGS_KEY = 'imtage.recentTags.local'
const RECENT_ONLINE_TAGS_KEY = 'imtage.recentTags.online'
const LOCAL_GLOBAL_EXCLUDED_KEY = 'imtage.localExcludedTags'
const MAX_RECENT_TAGS = 20
const MAX_LOCAL_EXCLUDED = 300
const MAX_ONLINE_HISTORY = 500

function loadTagChipList(key: string, max: number): TagChip[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter((t): t is TagChip => Boolean(t && typeof t.id === 'string' && typeof t.name === 'string'))
      .slice(0, max)
  } catch {
    return []
  }
}

function saveTagChipList(key: string, tags: TagChip[], max: number) {
  try {
    localStorage.setItem(key, JSON.stringify(tags.slice(0, max)))
  } catch {
    // ignore storage errors
  }
}

function tagChipKey(t: Pick<TagChip, 'id' | 'cid'>): string {
  const c = t.cid?.trim()
  return c ? c : normTagKey(t.id)
}

function normalizeOnlineChip(tag: TagChip): TagChip {
  const cid = tag.cid?.trim() || (tag.id?.startsWith('c_') ? tag.id.trim() : undefined)
  return {
    ...tag,
    id: cid || tag.id,
    cid,
    // Provenance (`originSite`/`originRaw`) NEVER forces `siteScope`!
    siteScope: tag.siteScope ?? null,
    originSite: tag.originSite || tag.site,
    originRaw: tag.originRaw || tag.raw,
    includeHyponyms: Boolean(tag.includeHyponyms),
  }
}

function flattenGroups(groups: OnlineFilterGroup[]): TagChip[] {
  return groups.flatMap((g) => g.items)
}

function mergeRecentTags(prev: TagChip[], added: TagChip[], storageKey: string): TagChip[] {
  if (!added.length) return prev
  const next: TagChip[] = []
  const seen = new Set<string>()
  for (const tag of [...added, ...prev]) {
    const k = tagChipKey(tag)
    if (!k || seen.has(k)) continue
    seen.add(k)
    next.push({
      id: tag.cid || tag.id,
      cid: tag.cid,
      name: tag.name,
      raw: tag.raw,
      qualifier: tag.qualifier,
      site: tag.site,
      sites: tag.sites,
      siteTerms: tag.siteTerms,
      hyponymCount: tag.hyponymCount,
    })
    if (next.length >= MAX_RECENT_TAGS) break
  }
  saveTagChipList(storageKey, next, MAX_RECENT_TAGS)
  return next
}

export interface BrowsingPreferences {
  seconds: 3 | 5 | 10
  density: DensityPreset
  columns: number | null
  reduceMotion: boolean
}

function loadPreferences(): BrowsingPreferences {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    const cols = Number(raw.columns)
    return {
      seconds: [3, 5, 10].includes(raw.seconds) ? raw.seconds : 5,
      density: ['large', 'standard', 'small'].includes(raw.density) ? raw.density : 'standard',
      columns: Number.isInteger(cols) && cols >= 1 && cols <= 12 ? cols : null,
      reduceMotion:
        typeof raw.reduceMotion === 'boolean'
          ? raw.reduceMotion
          : window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    }
  } catch {
    return {
      seconds: 5,
      density: 'standard',
      columns: null,
      reduceMotion: false,
    }
  }
}

function savePreferences(prefs: BrowsingPreferences) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage errors
  }
}

function loadInspectorPref(): boolean {
  try {
    const v = localStorage.getItem(PANEL_KEY)
    return v === null ? true : v === 'true'
  } catch {
    return true
  }
}

export interface ViewerSession {
  items: ViewerItem[]
  index: number
  initialPage?: number
  triggerElement: HTMLElement | null
  autoplay: boolean
  totalCount?: number | null
  onIndexSync?: (item: ViewerItem) => void
  onItemMutated?: () => void
}

export interface PendingFolderDrop {
  id: string
  path: string
}

export interface SettingsOpenRequest {
  open: boolean
  initialTab?: string
}

export interface LocalLocation {
  localPage: LocalPage
  localSort: LocalSort
  localQuery: string
  localScopeFolder: string
  localFolderTitle: string
  localInclude: TagChip[]
  localExclude: TagChip[]
  localTagPanelOpen: boolean
  localTagCategory: string
  searchBarOpen: boolean
  scrollTop: number
  autoReturnOnPanelClose?: boolean
}

export interface OnlineLocation {
  onlineTab: OnlineTab
  onlinePeriod: RankPeriod
  onlineSort: OnlineSort
  onlineQuery: string
  onlineSiteFilter: string
  onlineInclude: TagChip[]
  onlineIncludeGroups: OnlineFilterGroup[]
  onlineExclude: TagChip[]
  onlineTagPanelOpen: boolean
  onlineTagPanelTab: 'related' | 'catalog'
  onlineTagCategory: string
  onlineArtistId: number
  onlineArtistTag: string
  onlineArtistSite: OnlineSite | ''
  onlineArtistName: string
  onlineRelated: OnlineRelatedTarget | null
  searchBarOpen: boolean
  scrollTop: number
  autoReturnOnPanelClose?: boolean
}

function sameTagChipList(a: TagChip[], b: TagChip[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (normTagKey(a[i].id) !== normTagKey(b[i].id)) return false
  }
  return true
}

function pushLocalLocation(
  s: AppStoreState,
  scrollTop = 0,
  autoReturnOnPanelClose = false
): LocalLocation[] {
  const trail = s.localTrail
  const parents = trail.length < 20 ? trail : [trail[0], ...trail.slice(-18)]
  return [
    ...parents,
    {
      localPage: s.localPage,
      localSort: s.localSort,
      localQuery: s.localQuery,
      localScopeFolder: s.localScopeFolder,
      localFolderTitle: s.localFolderTitle,
      localInclude: s.localInclude.slice(),
      localExclude: s.localExclude.slice(),
      localTagPanelOpen: s.localTagPanelOpen,
      localTagCategory: s.localTagCategory,
      searchBarOpen: s.searchBarOpen,
      scrollTop: Math.max(0, scrollTop),
      autoReturnOnPanelClose,
    },
  ]
}

function pushOnlineLocation(
  s: AppStoreState,
  scrollTop = 0,
  autoReturnOnPanelClose = false
): OnlineLocation[] {
  const trail = s.onlineTrail
  const parents = trail.length < 20 ? trail : [trail[0], ...trail.slice(-18)]
  return [
    ...parents,
    {
      onlineTab: s.onlineTab,
      onlinePeriod: s.onlinePeriod,
      onlineSort: s.onlineSort,
      onlineQuery: s.onlineQuery,
      onlineSiteFilter: s.onlineSiteFilter,
      onlineInclude: s.onlineInclude.slice(),
      onlineIncludeGroups: s.onlineIncludeGroups.map((g) => ({ items: g.items.slice() })),
      onlineExclude: s.onlineExclude.slice(),
      onlineTagPanelOpen: s.onlineTagPanelOpen,
      onlineTagPanelTab: s.onlineTagPanelTab,
      onlineTagCategory: s.onlineTagCategory,
      onlineArtistId: s.onlineArtistId,
      onlineArtistTag: s.onlineArtistTag,
      onlineArtistSite: s.onlineArtistSite,
      onlineArtistName: s.onlineArtistName,
      onlineRelated: s.onlineRelated,
      searchBarOpen: s.searchBarOpen,
      scrollTop: Math.max(0, scrollTop),
      autoReturnOnPanelClose,
    },
  ]
}

interface AppStoreState {
  mode: 'local' | 'online'
  // Local browsing state
  localPage: LocalPage
  localTrail: LocalLocation[]
  localSort: LocalSort
  localQuery: string
  localScopeFolder: string
  localFolderTitle: string
  localInclude: TagChip[]
  localExclude: TagChip[]
  localGlobalExclude: TagChip[]
  localRecentTags: TagChip[]
  localTagPanelOpen: boolean
  localTagCategory: string
  localRandomSeed: string
  localSelectMode: boolean
  localSelectedIds: string[]
  localRefreshTick: number

  // Online browsing state
  onlineTab: OnlineTab
  onlineTrail: OnlineLocation[]
  onlinePeriod: RankPeriod
  onlineSort: OnlineSort
  onlineQuery: string
  onlineSiteFilter: string
  onlineArtistId: number
  onlineArtistTag: string
  onlineArtistSite: OnlineSite | ''
  onlineArtistName: string
  onlineRelated: OnlineRelatedTarget | null
  onlineInclude: TagChip[]
  onlineIncludeGroups: OnlineFilterGroup[]
  onlineExclude: TagChip[]
  onlineRecentTags: TagChip[]
  onlineTagPanelOpen: boolean
  onlineTagPanelTab: 'related' | 'catalog'
  onlineTagCategory: string
  onlineHistory: OnlineWork[]
  onlineRefreshTick: number
  onlineTagsRefreshTick: number

  // Shared UI Chrome
  searchBarOpen: boolean
  tagSearchQuery: string
  settings: SettingsOpenRequest
  pendingDrop: PendingFolderDrop | null
  prefs: BrowsingPreferences
  viewerInspectorOpen: boolean
  viewer: ViewerSession | null
  viewerClosing: boolean
  toast: ToastState | null
  densityHudCols: number | null
  backgroundBusy: boolean

  // Actions
  setMode: (mode: 'local' | 'online') => void
  setLocalPage: (page: LocalPage) => void
  openLocalTagBrowse: (opts?: { scrollTop?: number; fromDock?: boolean }) => void
  setLocalTagPanelOpen: (open: boolean) => LocalLocation | null
  setLocalTagCategory: (cat: string) => void
  setLocalSort: (sort: LocalSort, reshuffle?: boolean) => void
  setLocalQuery: (q: string) => void
  enterLocalFolder: (folderId: string, folderTitle: string, opts?: { scrollTop?: number }) => void
  clearLocalFolder: () => void
  backLocal: () => LocalLocation | null
  applyViewerTags: (
    includeTags: TagChip[],
    excludeTags: TagChip[],
    mode: 'local' | 'online',
    strategy?: 'replace' | 'append',
    opts?: { openPanel?: boolean; scrollTop?: number }
  ) => void
  toggleLocalTagFilter: (
    tag: TagChip,
    mode: 'include' | 'exclude',
    opts?: { stayInPage?: boolean }
  ) => void
  browseLocalWithTag: (
    tag: TagChip,
    mode?: 'include' | 'exclude',
    opts?: { openPanel?: boolean; scrollTop?: number }
  ) => void
  flipLocalTagFilter: (tag: TagChip, currentlyExcluded: boolean) => void
  removeLocalTagFilter: (tagId: string) => void
  removeLastLocalTagFilter: () => void
  clearLocalFilters: () => void
  clearLocalRecentTags: () => void
  recordLocalRecentTag: (tag: TagChip) => void
  toggleLocalGlobalExclude: (tag: TagChip) => boolean
  removeLocalGlobalExclude: (tagId: string) => void
  setLocalSelectMode: (on: boolean) => void
  toggleLocalSelected: (id: string) => void
  setLocalSelectedIds: (ids: string[]) => void
  bumpLocalRefresh: () => void

  setOnlineTab: (tab: OnlineTab) => void
  openOnlineTagBrowse: (opts?: { scrollTop?: number; fromDock?: boolean }) => void
  setOnlineTagPanelOpen: (open: boolean) => OnlineLocation | null
  setOnlineTagPanelTab: (tab: 'related' | 'catalog') => void
  setOnlineTagCategory: (cat: string) => void
  setOnlinePeriod: (period: RankPeriod) => void
  setOnlineSort: (sort: OnlineSort) => void
  setOnlineQuery: (q: string) => void
  setOnlineSiteFilter: (site: string) => void
  enterOnlineArtist: (
    artistId: number,
    artistName: string,
    opts?: { artistTag?: string; site?: OnlineSite; scrollTop?: number }
  ) => void
  backOnline: () => OnlineLocation | null
  enterOnlineRelated: (target: OnlineRelatedTarget, opts?: { scrollTop?: number }) => void
  toggleOnlineTagFilter: (
    tag: TagChip,
    mode: 'include' | 'exclude',
    opts?: { stayInPage?: boolean }
  ) => void
  addOnlineOrBranch: (tag: TagChip, groupIdx?: number) => void
  toggleOnlineTagHyponyms: (tagId: string) => void
  browseOnlineWithTag: (
    tag: TagChip,
    mode?: 'include' | 'exclude',
    opts?: { openPanel?: boolean; scrollTop?: number }
  ) => void
  flipOnlineTagFilter: (tag: TagChip, currentlyExcluded: boolean) => void
  removeOnlineTagFilter: (tagId: string) => void
  removeLastOnlineTagFilter: () => void
  clearOnlineFilters: () => void
  clearOnlineRecentTags: () => void
  recordOnlineHistory: (work: OnlineWork) => void
  patchOnlineHistory: (changes: ReadonlyMap<string, Partial<OnlineWork>>) => void
  clearOnlineHistory: () => void
  bumpOnlineRefresh: () => void
  bumpOnlineTagsRefresh: () => void

  setSearchBarOpen: (open: boolean) => void
  setTagSearchQuery: (q: string) => void
  openSettings: (tab?: string) => void
  closeSettings: () => void
  setPendingDrop: (drop: PendingFolderDrop | null) => void
  updatePref: <K extends keyof BrowsingPreferences>(key: K, value: BrowsingPreferences[K]) => void
  setViewerInspectorOpen: (open: boolean) => void
  openViewer: (session: ViewerSession) => void
  updateViewerItems: (items: ViewerItem[], totalCount: number) => void
  setViewerIndex: (index: number) => void
  setViewerClosing: (closing: boolean) => void
  fadeCloseViewer: () => void
  closeViewer: () => void
  showToast: (message: string, opts?: { undoLabel?: string; onUndo?: () => void }) => void
  dismissToast: () => void
  showDensityHud: (cols: number) => void
  setBackgroundBusy: (busy: boolean) => void
}

let toastSeq = 0
let toastTimer = 0
let hudTimer = 0
let viewerFadeTimer = 0

export const useAppStore = create<AppStoreState>((set, get) => {
  const initialPrefs = loadPreferences()
  document.documentElement.dataset.reduce = String(initialPrefs.reduceMotion)

  return {
    mode: 'local',
    localPage: 'photos',
    localTrail: [],
    localSort: 'latest',
    localQuery: '',
    localScopeFolder: '',
    localFolderTitle: '',
    localInclude: [],
    localExclude: [],
    localGlobalExclude: loadTagChipList(LOCAL_GLOBAL_EXCLUDED_KEY, MAX_LOCAL_EXCLUDED),
    localRecentTags: loadTagChipList(RECENT_LOCAL_TAGS_KEY, MAX_RECENT_TAGS),
    localTagPanelOpen: false,
    localTagCategory: '',
    localRandomSeed: randomKey(),
    localSelectMode: false,
    localSelectedIds: [],
    localRefreshTick: 0,

    onlineTab: 'discover',
    onlineTrail: [],
    onlinePeriod: 'day',
    onlineSort: '',
    onlineQuery: '',
    onlineSiteFilter: '',
    onlineArtistId: 0,
    onlineArtistTag: '',
    onlineArtistSite: '',
    onlineArtistName: '',
    onlineRelated: null,
    onlineInclude: [],
    onlineIncludeGroups: [],
    onlineExclude: [],
    onlineRecentTags: loadTagChipList(RECENT_ONLINE_TAGS_KEY, MAX_RECENT_TAGS),
    onlineTagPanelOpen: false,
    onlineTagPanelTab: 'catalog',
    onlineTagCategory: '',
    onlineHistory: [],
    onlineRefreshTick: 0,
    onlineTagsRefreshTick: 0,

    searchBarOpen: false,
    tagSearchQuery: '',
    settings: { open: false },
    pendingDrop: null,
    prefs: initialPrefs,
    viewerInspectorOpen: loadInspectorPref(),
    viewer: null,
    viewerClosing: false,
    toast: null,
    densityHudCols: null,
    backgroundBusy: false,

    setMode: (mode) =>
      set((s) => ({
        mode,
        localSelectMode: false,
        localSelectedIds: [],
        tagSearchQuery: '',
        searchBarOpen: mode === 'local' ? Boolean(s.localQuery.trim()) : Boolean(s.onlineQuery.trim()),
      })),

    setLocalPage: (localPage) =>
      set((s) => ({
        localPage,
        localTrail: [],
        localScopeFolder: '',
        localFolderTitle: '',
        localTagPanelOpen: false,
        tagSearchQuery: '',
        localSelectMode: false,
        localSelectedIds: [],
        localSort: localPage === 'trash' ? 'latest' : s.localSort,
      })),

    openLocalTagBrowse: (opts) =>
      set((s) => {
        if (s.localPage === 'photos') {
          return {
            localTagPanelOpen: true,
            localSelectMode: false,
            localSelectedIds: [],
          }
        }
        return {
          localTrail: pushLocalLocation(s, opts?.scrollTop ?? 0, Boolean(opts?.fromDock)),
          localPage: 'photos',
          localTagPanelOpen: true,
          localSelectMode: false,
          localSelectedIds: [],
        }
      }),

    setLocalTagPanelOpen: (localTagPanelOpen) => {
      if (!localTagPanelOpen) {
        const s = get()
        const top = s.localTrail.at(-1)
        if (
          top?.autoReturnOnPanelClose &&
          sameTagChipList(s.localInclude, top.localInclude) &&
          sameTagChipList(s.localExclude, top.localExclude)
        ) {
          const { autoReturnOnPanelClose: _, scrollTop: _scroll, ...rest } = top
          set({
            ...rest,
            localTrail: s.localTrail.slice(0, -1),
            tagSearchQuery: '',
            localSelectMode: false,
            localSelectedIds: [],
          })
          return top
        }
      }
      set((s) => ({
        localTagPanelOpen,
        localPage: localTagPanelOpen ? 'photos' : s.localPage,
        tagSearchQuery: localTagPanelOpen ? s.tagSearchQuery : '',
        localSelectMode: localTagPanelOpen ? false : s.localSelectMode,
        localSelectedIds: localTagPanelOpen ? [] : s.localSelectedIds,
        localTrail:
          !localTagPanelOpen && s.localTrail.at(-1)?.autoReturnOnPanelClose
            ? [
                ...s.localTrail.slice(0, -1),
                { ...s.localTrail[s.localTrail.length - 1], autoReturnOnPanelClose: false },
              ]
            : s.localTrail,
      }))
      return null
    },

    setLocalTagCategory: (localTagCategory) => set({ localTagCategory }),

    setLocalSort: (localSort, reshuffle = false) =>
      set((s) => ({
        localSort,
        localRandomSeed:
          localSort === 'random' && (reshuffle || s.localSort !== 'random')
            ? randomKey()
            : s.localRandomSeed,
      })),

    setLocalQuery: (localQuery) => set({ localQuery, localSelectedIds: [] }),

    enterLocalFolder: (folderId, folderTitle, opts) =>
      set((s) => ({
        localTrail: pushLocalLocation(s, opts?.scrollTop ?? 0, false),
        localPage: 'photos',
        localScopeFolder: folderId,
        localFolderTitle: folderTitle,
        localQuery: '',
        searchBarOpen: false,
        localTagPanelOpen: false,
        tagSearchQuery: '',
        localSelectMode: false,
        localSelectedIds: [],
      })),

    clearLocalFolder: () => {
      const popped = get().backLocal()
      if (!popped) {
        set({
          localScopeFolder: '',
          localFolderTitle: '',
          localSelectMode: false,
          localSelectedIds: [],
        })
      }
    },

    backLocal: () => {
      const s = get()
      const parent = s.localTrail.at(-1)
      if (!parent) {
        if (s.localScopeFolder) {
          set({
            localPage: 'folders',
            localScopeFolder: '',
            localFolderTitle: '',
            localTagPanelOpen: false,
            tagSearchQuery: '',
            localSelectMode: false,
            localSelectedIds: [],
          })
        }
        return null
      }
      const { autoReturnOnPanelClose: _, scrollTop: _scroll, ...rest } = parent
      set({
        ...rest,
        localTrail: s.localTrail.slice(0, -1),
        tagSearchQuery: '',
        localSelectMode: false,
        localSelectedIds: [],
      })
      return parent
    },

    applyViewerTags: (includeTags, excludeTags, mode, strategy = 'replace', opts) =>
      set((s) => {
        const online = mode === 'online'
        const allAdded = [...includeTags, ...excludeTags]
        const baseInclude = strategy === 'append' ? (online ? s.onlineInclude : s.localInclude) : []
        const baseExclude = strategy === 'append' ? (online ? s.onlineExclude : s.localExclude) : []
        const incMap = new Map(baseInclude.map((t) => [t.id, t]))
        const excMap = new Map(baseExclude.map((t) => [t.id, t]))
        for (const tag of includeTags) {
          excMap.delete(tag.id)
          incMap.set(tag.id, tag)
        }
        for (const tag of excludeTags) {
          incMap.delete(tag.id)
          excMap.set(tag.id, tag)
        }
        const nextInc = [...incMap.values()]
        const nextExc = [...excMap.values()]
        if (online) {
          const normInc = nextInc.map(normalizeOnlineChip)
          const normExc = nextExc.map(normalizeOnlineChip)
          const groups: OnlineFilterGroup[] = normInc.map((t) => ({ items: [t] }))
          return {
            onlineQuery: strategy === 'replace' ? '' : s.onlineQuery,
            onlineArtistId: strategy === 'replace' ? 0 : s.onlineArtistId,
            onlineArtistTag: strategy === 'replace' ? '' : s.onlineArtistTag,
            onlineArtistSite: strategy === 'replace' ? '' : s.onlineArtistSite,
            onlineArtistName: strategy === 'replace' ? '' : s.onlineArtistName,
            onlineRelated: strategy === 'replace' ? null : s.onlineRelated,
            onlineInclude: normInc,
            onlineIncludeGroups: groups,
            onlineExclude: normExc,
            onlineRecentTags: mergeRecentTags(s.onlineRecentTags, allAdded.map(normalizeOnlineChip), RECENT_ONLINE_TAGS_KEY),
            onlineTab: 'discover',
            onlineTagPanelOpen: opts?.openPanel ?? s.onlineTagPanelOpen,
            onlineTagPanelTab: normInc.length > 0 ? 'related' : s.onlineTagPanelTab,
          }
        }
        const nextSort =
          nextInc.length > 0 && s.localSort === 'latest'
            ? 'fit'
            : nextInc.length === 0 && s.localSort === 'fit'
              ? 'latest'
              : s.localSort
        return {
          localQuery: strategy === 'replace' ? '' : s.localQuery,
          localInclude: nextInc,
          localExclude: nextExc,
          localRecentTags: mergeRecentTags(s.localRecentTags, allAdded, RECENT_LOCAL_TAGS_KEY),
          localSort: nextSort,
          localPage: s.localPage === 'folders' || s.localPage === 'trash' ? 'photos' : opts?.openPanel ? 'photos' : s.localPage,
          localTagPanelOpen: opts?.openPanel ?? s.localTagPanelOpen,
        }
      }),

    toggleLocalTagFilter: (tag, filterMode, opts) =>
      set((s) => {
        const key = normTagKey(tag.id)
        const inInc = s.localInclude.some((t) => normTagKey(t.id) === key)
        const inExc = s.localExclude.some((t) => normTagKey(t.id) === key)
        let include = s.localInclude.filter((t) => normTagKey(t.id) !== key)
        let exclude = s.localExclude.filter((t) => normTagKey(t.id) !== key)
        let added = false
        if (filterMode === 'include' && !inInc) {
          include = [...include, tag]
          added = true
        } else if (filterMode === 'exclude' && !inExc) {
          exclude = [...exclude, tag]
          added = true
        }
        const nextSort =
          include.length > 0 && s.localInclude.length === 0 && s.localSort === 'latest'
            ? 'fit'
            : include.length === 0 && s.localSort === 'fit'
              ? 'latest'
              : s.localSort
        return {
          localInclude: include,
          localExclude: exclude,
          localRecentTags: added
            ? mergeRecentTags(s.localRecentTags, [tag], RECENT_LOCAL_TAGS_KEY)
            : s.localRecentTags,
          localSort: nextSort,
          localPage: !opts?.stayInPage && s.localPage === 'folders' ? 'photos' : s.localPage,
        }
      }),

    browseLocalWithTag: (tag, filterMode = 'include', opts) =>
      set((s) => ({
        localTrail: pushLocalLocation(s, opts?.scrollTop ?? 0, false),
        localQuery: '',
        searchBarOpen: false,
        localInclude: filterMode === 'include' ? [tag] : [],
        localExclude: filterMode === 'exclude' ? [tag] : [],
        localRecentTags: mergeRecentTags(s.localRecentTags, [tag], RECENT_LOCAL_TAGS_KEY),
        localSort:
          filterMode === 'include' && s.localSort === 'latest'
            ? 'fit'
            : filterMode !== 'include' && s.localSort === 'fit'
              ? 'latest'
              : s.localSort,
        localPage: 'photos',
        localTagPanelOpen: opts?.openPanel ?? true,
      })),

    flipLocalTagFilter: (tag, currentlyExcluded) =>
      set((s) => {
        if (currentlyExcluded) {
          const include = [...s.localInclude.filter((t) => t.id !== tag.id), tag]
          return {
            localExclude: s.localExclude.filter((t) => t.id !== tag.id),
            localInclude: include,
            localSort: include.length > 0 && s.localSort === 'latest' ? 'fit' : s.localSort,
          }
        }
        const include = s.localInclude.filter((t) => t.id !== tag.id)
        return {
          localInclude: include,
          localExclude: [...s.localExclude.filter((t) => t.id !== tag.id), tag],
          localSort: include.length === 0 && s.localSort === 'fit' ? 'latest' : s.localSort,
        }
      }),

    removeLocalTagFilter: (tagId) =>
      set((s) => {
        const key = normTagKey(tagId)
        const include = s.localInclude.filter((t) => normTagKey(t.id) !== key)
        const exclude = s.localExclude.filter((t) => normTagKey(t.id) !== key)
        return {
          localInclude: include,
          localExclude: exclude,
          localSort: include.length === 0 && s.localSort === 'fit' ? 'latest' : s.localSort,
        }
      }),

    removeLastLocalTagFilter: () =>
      set((s) => {
        if (s.localExclude.length > 0) {
          return { localExclude: s.localExclude.slice(0, -1) }
        }
        if (s.localInclude.length > 0) {
          const include = s.localInclude.slice(0, -1)
          return {
            localInclude: include,
            localSort: include.length === 0 && s.localSort === 'fit' ? 'latest' : s.localSort,
          }
        }
        return s
      }),

    clearLocalFilters: () =>
      set((s) => ({
        localInclude: [],
        localExclude: [],
        localSort: s.localSort === 'fit' ? 'latest' : s.localSort,
      })),

    clearLocalRecentTags: () => {
      saveTagChipList(RECENT_LOCAL_TAGS_KEY, [], MAX_RECENT_TAGS)
      set({ localRecentTags: [] })
    },

    recordLocalRecentTag: (tag) =>
      set((s) => ({
        localRecentTags: mergeRecentTags(s.localRecentTags, [tag], RECENT_LOCAL_TAGS_KEY),
      })),

    toggleLocalGlobalExclude: (tag) => {
      const targetKey = normTagKey(tag.id)
      const prev = get().localGlobalExclude
      const exists = prev.some((t) => normTagKey(t.id) === targetKey)
      const next = exists
        ? prev.filter((t) => normTagKey(t.id) !== targetKey)
        : [{ id: tag.id, name: tag.name || tag.id, raw: tag.raw }, ...prev].slice(0, MAX_LOCAL_EXCLUDED)
      saveTagChipList(LOCAL_GLOBAL_EXCLUDED_KEY, next, MAX_LOCAL_EXCLUDED)
      set((s) => ({
        localGlobalExclude: next,
        // If newly globally excluded, also drop it from active include filters so nothing conflicts.
        localInclude: exists
          ? s.localInclude
          : s.localInclude.filter((t) => normTagKey(t.id) !== targetKey),
      }))
      return !exists
    },

    removeLocalGlobalExclude: (tagId) => {
      const targetKey = normTagKey(tagId)
      const next = get().localGlobalExclude.filter((t) => normTagKey(t.id) !== targetKey)
      saveTagChipList(LOCAL_GLOBAL_EXCLUDED_KEY, next, MAX_LOCAL_EXCLUDED)
      set({ localGlobalExclude: next })
    },

    setLocalSelectMode: (on) =>
      set((s) => ({
        localSelectMode: on,
        localSelectedIds: on ? s.localSelectedIds : [],
        searchBarOpen: on ? false : s.searchBarOpen,
        localTagPanelOpen: on ? false : s.localTagPanelOpen,
      })),

    toggleLocalSelected: (id) =>
      set((s) => {
        const has = s.localSelectedIds.includes(id)
        const next = has
          ? s.localSelectedIds.filter((x) => x !== id)
          : [...s.localSelectedIds, id]
        return { localSelectedIds: next, localSelectMode: true }
      }),

    setLocalSelectedIds: (ids) => set({ localSelectedIds: ids }),
    bumpLocalRefresh: () => set((s) => ({ localRefreshTick: s.localRefreshTick + 1 })),

    setOnlineTab: (onlineTab) =>
      set({
        onlineTab,
        onlineTrail: [],
        onlineTagPanelOpen: false,
        tagSearchQuery: '',
        onlineArtistId: 0,
        onlineArtistTag: '',
        onlineArtistSite: '',
        onlineArtistName: '',
        onlineRelated: null,
      }),

    openOnlineTagBrowse: (opts) =>
      set((s) => {
        const alreadyHomeDiscover =
          s.onlineTab === 'discover' && !s.onlineArtistName && !s.onlineRelated
        if (alreadyHomeDiscover) {
          return { onlineTagPanelOpen: true }
        }
        return {
          onlineTrail: pushOnlineLocation(s, opts?.scrollTop ?? 0, Boolean(opts?.fromDock)),
          onlineTab: 'discover',
          onlineTagPanelOpen: true,
          onlineArtistId: 0,
          onlineArtistTag: '',
          onlineArtistSite: '',
          onlineArtistName: '',
          onlineRelated: null,
        }
      }),

    setOnlineTagPanelOpen: (onlineTagPanelOpen) => {
      if (!onlineTagPanelOpen) {
        const s = get()
        const top = s.onlineTrail.at(-1)
        if (
          top?.autoReturnOnPanelClose &&
          sameTagChipList(s.onlineInclude, top.onlineInclude) &&
          sameTagChipList(s.onlineExclude, top.onlineExclude)
        ) {
          const { autoReturnOnPanelClose: _, scrollTop: _scroll, ...rest } = top
          set({
            ...rest,
            onlineTrail: s.onlineTrail.slice(0, -1),
            tagSearchQuery: '',
          })
          return top
        }
      }
      set((s) => ({
        onlineTagPanelOpen,
        onlineTab: onlineTagPanelOpen ? 'discover' : s.onlineTab,
        tagSearchQuery: onlineTagPanelOpen ? s.tagSearchQuery : '',
        onlineTrail:
          !onlineTagPanelOpen && s.onlineTrail.at(-1)?.autoReturnOnPanelClose
            ? [
                ...s.onlineTrail.slice(0, -1),
                { ...s.onlineTrail[s.onlineTrail.length - 1], autoReturnOnPanelClose: false },
              ]
            : s.onlineTrail,
      }))
      return null
    },

    setOnlineTagPanelTab: (onlineTagPanelTab) => set({ onlineTagPanelTab }),
    setOnlineTagCategory: (onlineTagCategory) => set({ onlineTagCategory }),
    setOnlinePeriod: (onlinePeriod) => set({ onlinePeriod }),
    setOnlineSort: (onlineSort) => set({ onlineSort }),
    setOnlineQuery: (onlineQuery) => set({ onlineQuery, onlineRelated: null }),
    setOnlineSiteFilter: (onlineSiteFilter) => set({ onlineSiteFilter }),

    enterOnlineArtist: (artistId, artistName, opts) =>
      set((s) => ({
        onlineTrail: pushOnlineLocation(s, opts?.scrollTop ?? 0, false),
        mode: 'online',
        onlineTab: 'discover',
        onlineTagPanelOpen: false,
        tagSearchQuery: '',
        onlineQuery: '',
        searchBarOpen: false,
        onlineInclude: [],
        onlineIncludeGroups: [],
        onlineExclude: [],
        onlineSort: '',
        onlineArtistId: artistId,
        onlineArtistTag: opts?.artistTag || '',
        onlineArtistSite: opts?.site || (artistId > 0 ? 'pixiv' : ''),
        onlineArtistName: artistName,
        onlineRelated: null,
      })),

    backOnline: () => {
      const s = get()
      const parent = s.onlineTrail.at(-1)
      if (!parent) return null
      const { autoReturnOnPanelClose: _, scrollTop: _scroll, ...rest } = parent
      set({
        ...rest,
        onlineTrail: s.onlineTrail.slice(0, -1),
        tagSearchQuery: '',
      })
      return parent
    },

    enterOnlineRelated: (target, opts) =>
      set((s) => ({
        onlineTrail: pushOnlineLocation(s, opts?.scrollTop ?? 0, false),
        mode: 'online',
        onlineTab: 'discover',
        onlineTagPanelOpen: false,
        tagSearchQuery: '',
        onlineQuery: '',
        searchBarOpen: false,
        onlineInclude: [],
        onlineIncludeGroups: [],
        onlineExclude: [],
        onlineSort: '',
        onlineRelated: target,
        onlineArtistId: 0,
        onlineArtistTag: '',
        onlineArtistSite: '',
        onlineArtistName: '',
      })),

    toggleOnlineTagFilter: (rawTag, filterMode, opts) =>
      set((s) => {
        const tag = normalizeOnlineChip(rawTag)
        const key = tagChipKey(tag)
        const inInc = s.onlineIncludeGroups.some((g) => g.items.some((t) => tagChipKey(t) === key))
        const inExc = s.onlineExclude.some((t) => tagChipKey(t) === key)
        let groups = s.onlineIncludeGroups
          .map((g) => ({ items: g.items.filter((t) => tagChipKey(t) !== key) }))
          .filter((g) => g.items.length > 0)
        let exclude = s.onlineExclude.filter((t) => tagChipKey(t) !== key)
        let added = false
        if (filterMode === 'include' && !inInc) {
          groups = [...groups, { items: [tag] }]
          added = true
        } else if (filterMode === 'exclude' && !inExc) {
          exclude = [...exclude, tag]
          added = true
        }
        const include = flattenGroups(groups)
        const hasFilters = include.length > 0 || exclude.length > 0
        return {
          onlineIncludeGroups: groups,
          onlineInclude: include,
          onlineExclude: exclude,
          onlineRelated: opts?.stayInPage ? s.onlineRelated : null,
          onlineRecentTags: added
            ? mergeRecentTags(s.onlineRecentTags, [tag], RECENT_ONLINE_TAGS_KEY)
            : s.onlineRecentTags,
          onlineTab: !opts?.stayInPage && s.onlineTab === 'history' ? 'discover' : s.onlineTab,
          onlineTagPanelTab: !hasFilters ? 'catalog' : s.onlineTagPanelTab,
        }
      }),

    addOnlineOrBranch: (rawTag, groupIdx) =>
      set((s) => {
        const tag = normalizeOnlineChip(rawTag)
        const key = tagChipKey(tag)
        // Remove from exclude if previously excluded
        const exclude = s.onlineExclude.filter((t) => tagChipKey(t) !== key)
        // If already in some include group, leave deduplicated
        if (s.onlineIncludeGroups.some((g) => g.items.some((t) => tagChipKey(t) === key))) {
          return { onlineExclude: exclude }
        }
        const groups = s.onlineIncludeGroups.map((g) => ({ items: [...g.items] }))
        if (groups.length === 0) {
          groups.push({ items: [tag] })
        } else {
          const idx =
            typeof groupIdx === 'number' && groupIdx >= 0 && groupIdx < groups.length
              ? groupIdx
              : groups.length - 1
          groups[idx].items.push(tag)
        }
        return {
          onlineIncludeGroups: groups,
          onlineInclude: flattenGroups(groups),
          onlineExclude: exclude,
          onlineRecentTags: mergeRecentTags(s.onlineRecentTags, [tag], RECENT_ONLINE_TAGS_KEY),
          onlineTab: s.onlineTab === 'history' ? 'discover' : s.onlineTab,
        }
      }),

    toggleOnlineTagHyponyms: (tagId) =>
      set((s) => {
        const key = tagId.startsWith('c_') ? tagId : normTagKey(tagId)
        const flip = (t: TagChip): TagChip =>
          tagChipKey(t) === key ? { ...t, includeHyponyms: !t.includeHyponyms } : t
        const groups = s.onlineIncludeGroups.map((g) => ({ items: g.items.map(flip) }))
        const exclude = s.onlineExclude.map(flip)
        return {
          onlineIncludeGroups: groups,
          onlineInclude: flattenGroups(groups),
          onlineExclude: exclude,
        }
      }),

    browseOnlineWithTag: (rawTag, filterMode = 'include', opts) =>
      set((s) => {
        const tag = normalizeOnlineChip(rawTag)
        const groups = filterMode === 'include' ? [{ items: [tag] }] : []
        return {
          onlineTrail: pushOnlineLocation(s, opts?.scrollTop ?? 0, false),
          onlineQuery: '',
          searchBarOpen: false,
          onlineArtistId: 0,
          onlineArtistTag: '',
          onlineArtistSite: '',
          onlineArtistName: '',
          onlineRelated: null,
          onlineIncludeGroups: groups,
          onlineInclude: flattenGroups(groups),
          onlineExclude: filterMode === 'exclude' ? [tag] : [],
          onlineRecentTags: mergeRecentTags(s.onlineRecentTags, [tag], RECENT_ONLINE_TAGS_KEY),
          onlineTab: 'discover',
          onlineTagPanelOpen: opts?.openPanel ?? true,
          onlineTagPanelTab: filterMode === 'include' ? 'related' : 'catalog',
        }
      }),

    flipOnlineTagFilter: (rawTag, currentlyExcluded) =>
      set((s) => {
        const tag = normalizeOnlineChip(rawTag)
        const key = tagChipKey(tag)
        if (currentlyExcluded) {
          const exclude = s.onlineExclude.filter((t) => tagChipKey(t) !== key)
          const groups = [
            ...s.onlineIncludeGroups
              .map((g) => ({ items: g.items.filter((t) => tagChipKey(t) !== key) }))
              .filter((g) => g.items.length > 0),
            { items: [tag] },
          ]
          return {
            onlineExclude: exclude,
            onlineIncludeGroups: groups,
            onlineInclude: flattenGroups(groups),
          }
        }
        const groups = s.onlineIncludeGroups
          .map((g) => ({ items: g.items.filter((t) => tagChipKey(t) !== key) }))
          .filter((g) => g.items.length > 0)
        return {
          onlineIncludeGroups: groups,
          onlineInclude: flattenGroups(groups),
          onlineExclude: [...s.onlineExclude.filter((t) => tagChipKey(t) !== key), tag],
        }
      }),

    removeOnlineTagFilter: (tagId) =>
      set((s) => {
        const key = tagId.startsWith('c_') ? tagId : normTagKey(tagId)
        const groups = s.onlineIncludeGroups
          .map((g) => ({ items: g.items.filter((t) => tagChipKey(t) !== key) }))
          .filter((g) => g.items.length > 0)
        const exclude = s.onlineExclude.filter((t) => tagChipKey(t) !== key)
        const include = flattenGroups(groups)
        return {
          onlineIncludeGroups: groups,
          onlineInclude: include,
          onlineExclude: exclude,
          onlineTagPanelTab:
            include.length === 0 && exclude.length === 0 ? 'catalog' : s.onlineTagPanelTab,
        }
      }),

    removeLastOnlineTagFilter: () =>
      set((s) => {
        if (s.onlineExclude.length > 0) {
          const exclude = s.onlineExclude.slice(0, -1)
          return {
            onlineExclude: exclude,
            onlineTagPanelTab:
              s.onlineInclude.length === 0 && exclude.length === 0
                ? 'catalog'
                : s.onlineTagPanelTab,
          }
        }
        if (s.onlineIncludeGroups.length > 0) {
          const groups = s.onlineIncludeGroups.map((g) => ({ items: [...g.items] }))
          const last = groups[groups.length - 1]
          last.items.pop()
          if (last.items.length === 0) groups.pop()
          const include = flattenGroups(groups)
          return {
            onlineIncludeGroups: groups,
            onlineInclude: include,
            onlineTagPanelTab:
              include.length === 0 && s.onlineExclude.length === 0
                ? 'catalog'
                : s.onlineTagPanelTab,
          }
        }
        return s
      }),

    clearOnlineFilters: () =>
      set({
        onlineQuery: '',
        tagSearchQuery: '',
        onlineInclude: [],
        onlineIncludeGroups: [],
        onlineExclude: [],
        onlineTagPanelTab: 'catalog',
        onlineArtistId: 0,
        onlineArtistTag: '',
        onlineArtistSite: '',
        onlineArtistName: '',
        onlineRelated: null,
      }),

    clearOnlineRecentTags: () => {
      saveTagChipList(RECENT_ONLINE_TAGS_KEY, [], MAX_RECENT_TAGS)
      set({ onlineRecentTags: [] })
    },

    recordOnlineHistory: (work) =>
      set((s) => {
        if (!work.site || !work.remote) return s
        const key = `${work.site}-${work.remote}`
        // The history viewer consumes this very list. Writing its enriched item
        // back on every render recursively rebuilds the viewer (React #185).
        // Archive and media changes have their own explicit patch paths.
        if (s.onlineTab === 'history') return s
        const filtered = s.onlineHistory.filter((w) => `${w.site}-${w.remote}` !== key)
        const next = [work, ...filtered].slice(0, MAX_ONLINE_HISTORY)
        return { onlineHistory: next }
      }),

    patchOnlineHistory: (changes) =>
      set((s) => {
        let changed = false
        const next = s.onlineHistory.map((w) => {
          const patch = changes.get(`${w.site}-${w.remote}`)
          if (!patch) return w
          changed = true
          return { ...w, ...patch }
        })
        return changed ? { onlineHistory: next } : s
      }),

    clearOnlineHistory: () => set({ onlineHistory: [] }),

    bumpOnlineRefresh: () => set((s) => ({ onlineRefreshTick: s.onlineRefreshTick + 1 })),
    bumpOnlineTagsRefresh: () =>
      set((s) => ({ onlineTagsRefreshTick: s.onlineTagsRefreshTick + 1 })),

    setSearchBarOpen: (searchBarOpen) => set({ searchBarOpen }),
    setTagSearchQuery: (tagSearchQuery) => set({ tagSearchQuery }),
    openSettings: (initialTab) => set({ settings: { open: true, initialTab } }),
    closeSettings: () => set({ settings: { open: false } }),
    setPendingDrop: (pendingDrop) => set({ pendingDrop }),

    updatePref: (key, value) =>
      set((s) => {
        const prefs = { ...s.prefs, [key]: value }
        savePreferences(prefs)
        if (key === 'reduceMotion') {
          document.documentElement.dataset.reduce = String(value)
        }
        return { prefs }
      }),

    setViewerInspectorOpen: (open) => {
      try {
        localStorage.setItem(PANEL_KEY, String(open))
      } catch {
        // ignore
      }
      set({ viewerInspectorOpen: open })
    },

    openViewer: (viewer) => {
      window.clearTimeout(viewerFadeTimer)
      set({ viewer, viewerClosing: false })
    },
    updateViewerItems: (items, totalCount) => {
      const s = get()
      const session = s.viewer
      if (!session || s.viewerClosing) return
      if (!items.length) {
        s.fadeCloseViewer()
        return
      }
      if (items === session.items) {
        if (totalCount !== session.totalCount) set({ viewer: { ...session, totalCount } })
        return
      }
      const key = session.items[session.index]?.key
      const current = items.findIndex((it) => it.key === key)
      const index = current < 0 ? Math.min(session.index, items.length - 1) : current
      set({ viewer: { ...session, items, index, totalCount } })
    },
    setViewerIndex: (index) =>
      set((s) => {
        if (!s.viewer || s.viewerClosing) return s
        const bounded = Math.min(Math.max(0, index), Math.max(0, s.viewer.items.length - 1))
        const target = s.viewer.items[bounded]
        if (target) s.viewer.onIndexSync?.(target)
        return { viewer: { ...s.viewer, index: bounded } }
      }),
    setViewerClosing: (viewerClosing) => set({ viewerClosing }),
    fadeCloseViewer: () => {
      const s = get()
      if (!s.viewer) return
      window.clearTimeout(viewerFadeTimer)
      if (s.prefs.reduceMotion) {
        set({ viewer: null, viewerClosing: false })
        return
      }
      if (!s.viewerClosing) {
        set({ viewerClosing: true })
      }
      viewerFadeTimer = window.setTimeout(() => {
        if (get().viewerClosing) {
          set({ viewer: null, viewerClosing: false })
        }
      }, 210)
    },
    closeViewer: () => {
      window.clearTimeout(viewerFadeTimer)
      set({ viewer: null, viewerClosing: false })
    },

    showToast: (message, opts) => {
      window.clearTimeout(toastTimer)
      const id = ++toastSeq
      set({ toast: { id, message, undoLabel: opts?.undoLabel, onUndo: opts?.onUndo } })
      toastTimer = window.setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null })
      }, opts?.onUndo ? 5500 : 3200)
    },

    dismissToast: () => {
      window.clearTimeout(toastTimer)
      set({ toast: null })
    },

    showDensityHud: (cols) => {
      window.clearTimeout(hudTimer)
      set({ densityHudCols: cols })
      hudTimer = window.setTimeout(() => set({ densityHudCols: null }), 950)
    },

    setBackgroundBusy: (backgroundBusy) => set({ backgroundBusy }),
  }
})
