import { useEffect } from 'react'
import { Heart, Image, Play, RotateCcw, Trash2 } from 'lucide-react'
import type { LocalPhoto } from '@/lib/api/types'
import { cn } from '@/lib/utils'

export interface PhotoContextMenuState {
  x: number
  y: number
  photos: LocalPhoto[]
}

export function PhotoContextMenu({
  menu,
  isTrash,
  onClose,
  onOpen,
  onPlay,
  onFavorite,
  onTrashOrRestore,
  onSystemRecycle,
}: {
  menu: PhotoContextMenuState | null
  isTrash: boolean
  onClose: () => void
  onOpen: (photo: LocalPhoto) => void
  onPlay: (photo: LocalPhoto) => void
  onFavorite: (photos: LocalPhoto[]) => void
  onTrashOrRestore: (photos: LocalPhoto[]) => void
  onSystemRecycle: (photo: LocalPhoto) => void
}) {
  useEffect(() => {
    if (!menu) return
    const close = () => onClose()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu, onClose])

  if (!menu || menu.photos.length === 0) return null

  const single = menu.photos.length === 1 ? menu.photos[0] : null
  const suffix = menu.photos.length > 1 ? `（${menu.photos.length} 张）` : ''
  const allFav = menu.photos.every((p) => p.favorite)

  const left = Math.min(menu.x, window.innerWidth - 216)
  const top = Math.min(menu.y, window.innerHeight - 210)

  const itemCls =
    'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-slate-800 transition-colors hover:bg-slate-900/[0.08] hover:text-slate-950'

  return (
    <div
      role="menu"
      style={{ left, top }}
      onPointerDown={(e) => e.stopPropagation()}
      className="glass-panel fixed z-[70] w-[200px] rounded-xl p-1.5"
    >
      {single && (
        <>
          <button
            type="button"
            className={itemCls}
            onClick={() => {
              onClose()
              onOpen(single)
            }}
          >
            <Image className="size-3.5 text-slate-500" />
            <span>查看原图</span>
          </button>
          {!isTrash && (
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose()
                onPlay(single)
              }}
            >
              <Play className="size-3.5 text-slate-500" />
              <span>从这张播放</span>
            </button>
          )}
          <div className="my-1 h-px bg-slate-900/[0.08]" />
        </>
      )}

      {!isTrash && (
        <button
          type="button"
          className={itemCls}
          onClick={() => {
            onClose()
            onFavorite(menu.photos)
          }}
        >
          <Heart className={cn('size-3.5', allFav ? 'fill-rose-500 text-rose-500' : 'text-slate-500')} />
          <span>{(allFav ? '取消收藏' : '收藏') + suffix}</span>
        </button>
      )}

      <button
        type="button"
        className={cn(
          itemCls,
          !isTrash && 'text-rose-600 hover:bg-rose-500/12 hover:text-rose-700'
        )}
        onClick={() => {
          onClose()
          onTrashOrRestore(menu.photos)
        }}
      >
        {isTrash ? (
          <RotateCcw className="size-3.5 text-slate-500" />
        ) : (
          <Trash2 className="size-3.5" />
        )}
        <span>{(isTrash ? '恢复到原文件夹' : '移入回收站') + suffix}</span>
      </button>

      {isTrash && single && (
        <button
          type="button"
          className={cn(itemCls, 'text-rose-600 hover:bg-rose-500/12 hover:text-rose-700')}
          onClick={() => {
            onClose()
            onSystemRecycle(single)
          }}
        >
          <Trash2 className="size-3.5" />
          <span>移至系统回收站…</span>
        </button>
      )}
    </div>
  )
}
