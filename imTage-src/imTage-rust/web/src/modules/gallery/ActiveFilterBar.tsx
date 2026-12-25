import { X } from 'lucide-react'
import type { TagChip } from '@/lib/api/types'
import { cn } from '@/lib/utils'

export interface ActiveFilterBarProps {
  query: string
  include: TagChip[]
  exclude: TagChip[]
  artistName?: string
  folderName?: string
  onClearQuery: () => void
  onClearArtist?: () => void
  onClearFolder?: () => void
  onFlipTag: (tag: TagChip, isExclude: boolean) => void
  onRemoveTag: (id: string) => void
  onClearAll: () => void
}

export function ActiveFilterBar({
  query,
  include,
  exclude,
  artistName,
  folderName,
  onClearQuery,
  onClearArtist,
  onClearFolder,
  onFlipTag,
  onRemoveTag,
  onClearAll,
}: ActiveFilterBarProps) {
  const hasAny =
    Boolean(query.trim()) ||
    include.length > 0 ||
    exclude.length > 0 ||
    Boolean(artistName) ||
    Boolean(folderName)

  if (!hasAny) return null

  return (
    <div
      aria-label="当前筛选条件"
      className="relative z-[15] flex flex-wrap items-center gap-1.5 px-3.5 pt-[56px] pb-1"
    >
      {folderName && onClearFolder && (
        <span className="glass-chrome inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-slate-800">
          <span>目录: {folderName}</span>
          <button
            type="button"
            aria-label="退出文件夹筛选"
            onClick={onClearFolder}
            className="rounded p-0.5 text-slate-500 hover:bg-slate-900/10 hover:text-slate-950"
          >
            <X className="size-3" />
          </button>
        </span>
      )}

      {artistName && onClearArtist && (
        <span className="glass-chrome inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-slate-800">
          <span>画师: {artistName}</span>
          <button
            type="button"
            aria-label="清除画师筛选"
            onClick={onClearArtist}
            className="rounded p-0.5 text-slate-500 hover:bg-slate-900/10 hover:text-slate-950"
          >
            <X className="size-3" />
          </button>
        </span>
      )}

      {query.trim() && (
        <span className="glass-chrome inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-slate-800">
          <span>搜索: {query.trim()}</span>
          <button
            type="button"
            aria-label="清空搜索词"
            onClick={onClearQuery}
            className="rounded p-0.5 text-slate-500 hover:bg-slate-900/10 hover:text-slate-950"
          >
            <X className="size-3" />
          </button>
        </span>
      )}

      {include.map((tag) => (
        <span
          key={`inc-${tag.id}`}
          className="glass-chrome inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-slate-900"
        >
          <button
            type="button"
            title="点击切换为排除"
            onClick={() => onFlipTag(tag, false)}
            className="hover:underline"
          >
            {tag.name}
          </button>
          <button
            type="button"
            aria-label={`移除 ${tag.name}`}
            onClick={() => onRemoveTag(tag.id)}
            className="rounded p-0.5 text-slate-500 hover:bg-slate-900/10 hover:text-slate-950"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}

      {exclude.map((tag) => (
        <span
          key={`exc-${tag.id}`}
          className="inline-flex h-6 items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/12 px-2 text-[11px] font-medium text-rose-700"
        >
          <button
            type="button"
            title="点击切换为包含"
            onClick={() => onFlipTag(tag, true)}
            className="hover:underline"
          >
            排除 {tag.name}
          </button>
          <button
            type="button"
            aria-label={`移除排除 ${tag.name}`}
            onClick={() => onRemoveTag(tag.id)}
            className="rounded p-0.5 text-rose-500 hover:bg-rose-500/15 hover:text-rose-800"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}

      <button
        type="button"
        onClick={onClearAll}
        className={cn(
          'ml-1 h-6 rounded-lg px-2 text-[11px] font-medium text-slate-500',
          'transition-colors hover:bg-slate-900/[0.07] hover:text-slate-900'
        )}
      >
        全部清除
      </button>
    </div>
  )
}
