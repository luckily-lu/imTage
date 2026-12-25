import { create } from 'zustand'
import type {
  DensityPreset,
  LocalPage,
  LocalSort,
  OnlineTab,
  RankPeriod,
  TagChip,
  ViewerItem,
} from '@/lib/api/types'
import type { ToastState } from '@/components/chrome/ToastBanner'
import { randomKey } from '@/lib/utils'

const PREFS_KEY = 'imtage.browsing'
const PANEL_KEY = 'imtage.viewer.inspector'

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

interface AppStoreState {
  mode: 'local' | 'online'
  // Local browsing state
  localPage: LocalPage
  localSort: LocalSort
  localQuery: string
  localScopeFolder: string
  localFolderTitle: string
  localInclude: TagChip[]
  localExclude: TagChip[]
  localRandomSeed: string
  localSelectMode: boolean
  localSelectedIds: string[]
  localRefreshTick: number

  // Online browsing state
  onlineTab: OnlineTab
  onlinePeriod: RankPeriod
  onlineQuery: string
  onlineSiteFilter: string
  onlineArtistId: number
  onlineArtistName: string
  onlineInclude: TagChip[]
  onlineExclude: TagChip[]
  onlineRefreshTick: number

  // Shared UI Chrome
  searchDrawerOpen: boolean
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
  setLocalSort: (sort: LocalSort, reshuffle?: boolean) => void
  setLocalQuery: (q: string) => void
  enterLocalFolder: (folderId: string, folderTitle: string) => void
  clearLocalFolder: () => void
  applyViewerTags: (tags: TagChip[], mode: 'local' | 'online') => void
  toggleLocalTagFilter: (tag: TagChip, mode: 'include' | 'exclude') => void
  flipLocalTagFilter: (tag: TagChip, currentlyExcluded: boolean) => void
  removeLocalTagFilter: (tagId: string) => void
  clearLocalFilters: () => void
  setLocalSelectMode: (on: boolean) => void
  toggleLocalSelected: (id: string) => void
  setLocalSelectedIds: (ids: string[]) => void
  bumpLocalRefresh: () => void

  setOnlineTab: (tab: OnlineTab) => void
  setOnlinePeriod: (period: RankPeriod) => void
  setOnlineQuery: (q: string) => void
  setOnlineSiteFilter: (site: string) => void
  enterOnlineArtist: (artistId: number, artistName: string) => void
  clearOnlineArtist: () => void
  toggleOnlineTagFilter: (tag: TagChip, mode: 'include' | 'exclude') => void
  flipOnlineTagFilter: (tag: TagChip, currentlyExcluded: boolean) => void
  removeOnlineTagFilter: (tagId: string) => void
  clearOnlineFilters: () => void
  bumpOnlineRefresh: () => void

  setSearchDrawerOpen: (open: boolean) => void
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
    localSort: 'latest',
    localQuery: '',
    localScopeFolder: '',
    localFolderTitle: '',
    localInclude: [],
    localExclude: [],
    localRandomSeed: randomKey(),
    localSelectMode: false,
    localSelectedIds: [],
    localRefreshTick: 0,

    onlineTab: 'discover',
    onlinePeriod: 'day',
    onlineQuery: '',
    onlineSiteFilter: '',
    onlineArtistId: 0,
    onlineArtistName: '',
    onlineInclude: [],
    onlineExclude: [],
    onlineRefreshTick: 0,

    searchDrawerOpen: false,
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
      set({
        mode,
        localSelectMode: false,
        localSelectedIds: [],
        searchDrawerOpen: false,
      }),

    setLocalPage: (localPage) =>
      set((s) => ({
        localPage,
        localSelectMode: false,
        localSelectedIds: [],
        localSort: localPage === 'trash' ? 'latest' : s.localSort,
      })),

    setLocalSort: (localSort, reshuffle = false) =>
      set((s) => ({
        localSort,
        localRandomSeed:
          localSort === 'random' && (reshuffle || s.localSort !== 'random')
            ? randomKey()
            : s.localRandomSeed,
      })),

    setLocalQuery: (localQuery) => set({ localQuery, localSelectedIds: [] }),

    enterLocalFolder: (folderId, folderTitle) =>
      set({
        localPage: 'photos',
        localScopeFolder: folderId,
        localFolderTitle: folderTitle,
        localSelectMode: false,
        localSelectedIds: [],
      }),

    clearLocalFolder: () =>
      set({
        localScopeFolder: '',
        localFolderTitle: '',
        localSelectMode: false,
        localSelectedIds: [],
      }),

    applyViewerTags: (tags, mode) =>
      set((s) => {
        const online = mode === 'online'
        const include = new Map((online ? s.onlineInclude : s.localInclude).map((t) => [t.id, t]))
        for (const tag of tags) include.set(tag.id, tag)
        const exclude = (online ? s.onlineExclude : s.localExclude).filter((t) => !include.has(t.id))
        if (online) {
          return {
            onlineQuery: '', onlineInclude: [...include.values()], onlineExclude: exclude,
            onlineTab: s.onlineTab === 'tags' ? 'discover' : s.onlineTab,
          }
        }
        return {
          localQuery: '', localInclude: [...include.values()], localExclude: exclude,
          localSort: !s.localInclude.length && s.localSort === 'latest' ? 'fit' : s.localSort,
        }
      }),

    toggleLocalTagFilter: (tag, filterMode) =>
      set((s) => {
        const inInc = s.localInclude.some((t) => t.id === tag.id)
        const inExc = s.localExclude.some((t) => t.id === tag.id)
        let include = s.localInclude.filter((t) => t.id !== tag.id)
        let exclude = s.localExclude.filter((t) => t.id !== tag.id)
        if (filterMode === 'include' && !inInc) {
          include = [...include, tag]
        } else if (filterMode === 'exclude' && !inExc) {
          exclude = [...exclude, tag]
        }
        const nextSort =
          include.length > 0 && s.localInclude.length === 0 && s.localSort === 'latest'
            ? 'fit'
            : include.length === 0 && s.localSort === 'fit'
              ? 'latest'
              : s.localSort
        return {
          localQuery: include.length > 0 || exclude.length > 0 ? '' : s.localQuery,
          localInclude: include,
          localExclude: exclude,
          localSort: nextSort,
          localPage: s.localPage === 'tags' || s.localPage === 'folders' ? 'photos' : s.localPage,
        }
      }),

    flipLocalTagFilter: (tag, currentlyExcluded) =>
      set((s) => {
        if (currentlyExcluded) {
          return {
            localExclude: s.localExclude.filter((t) => t.id !== tag.id),
            localInclude: [...s.localInclude.filter((t) => t.id !== tag.id), tag],
          }
        }
        return {
          localInclude: s.localInclude.filter((t) => t.id !== tag.id),
          localExclude: [...s.localExclude.filter((t) => t.id !== tag.id), tag],
        }
      }),

    removeLocalTagFilter: (tagId) =>
      set((s) => {
        const include = s.localInclude.filter((t) => t.id !== tagId)
        const exclude = s.localExclude.filter((t) => t.id !== tagId)
        return {
          localInclude: include,
          localExclude: exclude,
          localSort: include.length === 0 && s.localSort === 'fit' ? 'latest' : s.localSort,
        }
      }),

    clearLocalFilters: () =>
      set((s) => ({
        localQuery: '',
        localInclude: [],
        localExclude: [],
        localSort: s.localSort === 'fit' ? 'latest' : s.localSort,
      })),

    setLocalSelectMode: (on) =>
      set({
        localSelectMode: on,
        localSelectedIds: on ? get().localSelectedIds : [],
        searchDrawerOpen: on ? false : get().searchDrawerOpen,
      }),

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
        onlineArtistId: 0,
        onlineArtistName: '',
      }),

    setOnlinePeriod: (onlinePeriod) => set({ onlinePeriod }),
    setOnlineQuery: (onlineQuery) => set({ onlineQuery }),
    setOnlineSiteFilter: (onlineSiteFilter) => set({ onlineSiteFilter }),

    enterOnlineArtist: (artistId, artistName) =>
      set({
        mode: 'online',
        onlineTab: 'latest',
        onlineArtistId: artistId,
        onlineArtistName: artistName,
      }),

    clearOnlineArtist: () => set({ onlineArtistId: 0, onlineArtistName: '' }),

    toggleOnlineTagFilter: (tag, filterMode) =>
      set((s) => {
        const inInc = s.onlineInclude.some((t) => t.id === tag.id)
        const inExc = s.onlineExclude.some((t) => t.id === tag.id)
        let include = s.onlineInclude.filter((t) => t.id !== tag.id)
        let exclude = s.onlineExclude.filter((t) => t.id !== tag.id)
        if (filterMode === 'include' && !inInc) include = [...include, tag]
        else if (filterMode === 'exclude' && !inExc) exclude = [...exclude, tag]
        return {
          onlineQuery: include.length > 0 || exclude.length > 0 ? '' : s.onlineQuery,
          onlineInclude: include,
          onlineExclude: exclude,
          onlineTab: s.onlineTab === 'tags' ? 'discover' : s.onlineTab,
        }
      }),

    flipOnlineTagFilter: (tag, currentlyExcluded) =>
      set((s) => {
        if (currentlyExcluded) {
          return {
            onlineExclude: s.onlineExclude.filter((t) => t.id !== tag.id),
            onlineInclude: [...s.onlineInclude.filter((t) => t.id !== tag.id), tag],
          }
        }
        return {
          onlineInclude: s.onlineInclude.filter((t) => t.id !== tag.id),
          onlineExclude: [...s.onlineExclude.filter((t) => t.id !== tag.id), tag],
        }
      }),

    removeOnlineTagFilter: (tagId) =>
      set((s) => ({
        onlineInclude: s.onlineInclude.filter((t) => t.id !== tagId),
        onlineExclude: s.onlineExclude.filter((t) => t.id !== tagId),
      })),

    clearOnlineFilters: () =>
      set({
        onlineQuery: '',
        onlineInclude: [],
        onlineExclude: [],
        onlineArtistId: 0,
        onlineArtistName: '',
      }),

    bumpOnlineRefresh: () => set((s) => ({ onlineRefreshTick: s.onlineRefreshTick + 1 })),

    setSearchDrawerOpen: (searchDrawerOpen) => set({ searchDrawerOpen }),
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
