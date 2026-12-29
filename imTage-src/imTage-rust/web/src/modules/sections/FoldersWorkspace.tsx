import { useEffect, useState } from 'react'
import { m } from 'motion/react'
import { FolderOpen } from 'lucide-react'
import { TooltipGlass } from '@/components/glass'
import { fetchLocalFolders, previewUrl } from '@/lib/api/local'
import type { FolderItem } from '@/lib/api/types'
import { fmtNum, fmtPath } from '@/lib/utils'
import { useAppStore } from '@/store/appStore'

const MAX_FOLDER_CACHE_ENTRIES = 16
const localFoldersCache = new Map<string, FolderItem[]>()
let prewarmFoldersStarted = false

function putFoldersCache(key: string, items: FolderItem[]) {
  localFoldersCache.delete(key)
  localFoldersCache.set(key, items)
  while (localFoldersCache.size > MAX_FOLDER_CACHE_ENTRIES) {
    const oldest = localFoldersCache.keys().next().value
    if (oldest !== undefined) localFoldersCache.delete(oldest)
    else break
  }
}

/** Silently pre-warms the root local folders list + cover thumbnails so switching to Folders hits Frame 0 with zero blank white frames. */
export function prewarmLocalFolders() {
  if (prewarmFoldersStarted || localFoldersCache.has('')) return
  prewarmFoldersStarted = true
  fetchLocalFolders({})
    .then((res) => {
      const next = res.items || []
      putFoldersCache('', next)
      for (const f of next.slice(0, 12)) {
        if (f.coverId) {
          const img = new Image()
          img.decoding = 'async'
          img.src = previewUrl(f.coverId, f.thumbnailVersion)
        }
      }
    })
    .catch(() => {
      prewarmFoldersStarted = false
    })
}

export interface FoldersWorkspaceProps {
  query: string
  refreshTick: number
  onOpenFolder: (folderId: string, folderName: string) => void
  onOpenSettingsImport: () => void
}

export function FoldersWorkspace({
  query,
  refreshTick,
  onOpenFolder,
  onOpenSettingsImport,
}: FoldersWorkspaceProps) {
  const reduceMotion = useAppStore((s) => s.prefs.reduceMotion)
  const cacheKey = query.trim()
  const [items, setItems] = useState<FolderItem[]>(
    () => localFoldersCache.get(cacheKey) ?? []
  )
  const [loading, setLoading] = useState(() => !localFoldersCache.has(cacheKey))
  const [showSkeletonDelayed, setShowSkeletonDelayed] = useState(false)

  useEffect(() => {
    if (!loading || items.length > 0) {
      setShowSkeletonDelayed(false)
      return
    }
    const t = window.setTimeout(() => setShowSkeletonDelayed(true), 140)
    return () => window.clearTimeout(t)
  }, [loading, items.length])

  useEffect(() => {
    const ac = new AbortController()
    const cached = localFoldersCache.get(cacheKey)
    if (cached) {
      setItems(cached)
      setLoading(false)
    } else {
      setLoading(true)
    }
    fetchLocalFolders({ q: cacheKey || undefined }, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          const next = res.items || []
          putFoldersCache(cacheKey, next)
          setItems(next)
        }
      })
      .catch(() => {
        if (!ac.signal.aborted && !cached) setItems([])
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [cacheKey, refreshTick])

  return (
    <m.div
      initial={reduceMotion ? false : { opacity: 0.9, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="mx-auto max-w-[1440px] px-4 pt-[64px] pb-[82px]"
    >
      {loading && items.length === 0 ? (
        showSkeletonDelayed ? (
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {Array.from({ length: 10 }).map((_, i) => (
              <div key={i} className="h-[196px] animate-pulse rounded-2xl bg-slate-900/[0.06]" />
            ))}
          </div>
        ) : null
      ) : items.length === 0 ? (
        <div className="glass-card flex h-64 flex-col items-center justify-center gap-2.5 rounded-2xl text-slate-500">
          <FolderOpen className="size-8 text-slate-400" />
          <p className="text-sm font-medium text-slate-800">
            {query.trim() ? '没有匹配的文件夹' : '还没有导入任何照片文件夹'}
          </p>
          {!query.trim() && (
            <button
              type="button"
              onClick={onOpenSettingsImport}
              className="mt-1 rounded-xl bg-slate-900 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800"
            >
              前往导入文件夹
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {items.map((folder, idx) => (
            <m.button
              key={folder.id}
              type="button"
              initial={reduceMotion ? false : { opacity: 0.85, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { duration: 0.2, delay: Math.min(idx * 0.02, 0.14), ease: [0.22, 1, 0.36, 1] }
              }
              onClick={() => onOpenFolder(folder.id, folder.name)}
              className="glass-card group flex flex-col overflow-hidden rounded-2xl text-left transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out hover:-translate-y-0.5 hover:border-slate-900/[0.16] hover:bg-white/90 hover:shadow-md active:scale-[0.985]"
            >
              <div className="relative aspect-[16/10] w-full overflow-hidden bg-slate-900/[0.05]">
                {folder.coverId ? (
                  <img
                    src={previewUrl(folder.coverId, folder.thumbnailVersion)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.045]"
                  />
                ) : (
                  <div className="flex size-full items-center justify-center text-slate-400">
                    <FolderOpen className="size-8" />
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-0.5 px-3 py-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <TooltipGlass side="top" onlyWhenTruncated content={folder.name}>
                    <span className="truncate text-xs font-semibold text-slate-900">
                      {folder.name}
                    </span>
                  </TooltipGlass>
                  <span className="shrink-0 text-[11px] tabular-nums text-slate-500">
                    {fmtNum(folder.count)} 张
                  </span>
                </div>
                {(folder.path || folder.fullPath) && (
                  <TooltipGlass
                    side="bottom"
                    align="start"
                    onlyWhenTruncated
                    content={fmtPath(folder.fullPath || folder.path)}
                  >
                    <span className="truncate font-mono text-[10px] text-slate-400">
                      {fmtPath(folder.path || folder.fullPath)}
                    </span>
                  </TooltipGlass>
                )}
              </div>
            </m.button>
          ))}
        </div>
      )}
    </m.div>
  )
}
