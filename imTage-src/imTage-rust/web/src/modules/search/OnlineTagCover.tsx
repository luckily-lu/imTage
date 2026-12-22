import { useEffect, useMemo, useRef, useState } from 'react'
import { ImageOff, RotateCw } from 'lucide-react'
import { onlineApi, onlineMediaUrl } from '@/lib/api/online'
import type { OnlineTagItem, TagCover } from '@/lib/api/types'
import { RetryThumbnail } from '@/modules/gallery/RetryThumbnail'

type Result = TagCover | 'missing' | 'failed'

interface Request {
  tag: OnlineTagItem
  complete: (result: Result) => void
}

// Resolve just the rows near the viewport. Four requests fit the engine's
// parallel slots and let the first images paint before the next batch.
function createCoverQueue(site: string) {
  const requests = new Map<Element, Request>()
  const visible = new Set<Element>()
  let observer: IntersectionObserver | undefined
  let active: AbortController | undefined

  async function drain() {
    if (active || !visible.size) return
    const batch: Request[] = []
    for (const el of visible) {
      visible.delete(el)
      observer?.unobserve(el)
      const request = requests.get(el)
      requests.delete(el)
      if (request) batch.push(request)
      if (batch.length === 4) break
    }
    if (!batch.length) return
    const ac = new AbortController()
    active = ac
    try {
      const items = batch.map(({ tag }) => ({ ...tag, key: tag.id }))
      const { covers, misses } = await onlineApi.tagCovers(items, site, ac.signal)
      if (!ac.signal.aborted) {
        for (const { tag, complete } of batch) {
          complete(covers[tag.id] ?? (misses?.includes(tag.id) ? 'missing' : 'failed'))
        }
      }
    } catch {
      if (!ac.signal.aborted) batch.forEach(({ complete }) => complete('failed'))
    } finally {
      if (active === ac) {
        active = undefined
        void drain()
      }
    }
  }

  return {
    observe(el: Element, request: Request) {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && requests.has(entry.target)) visible.add(entry.target)
          else visible.delete(entry.target)
        }
        void drain()
      }, { rootMargin: '120px 0px' })
      requests.set(el, request)
      observer.observe(el)
      return () => {
        observer?.unobserve(el)
        visible.delete(el)
        requests.delete(el)
      }
    },
    dispose() {
      observer?.disconnect()
      active?.abort()
      active = undefined
      visible.clear()
      requests.clear()
    },
  }
}

export function useTagCoverQueue(site: string, scope: string) {
  const queue = useMemo(() => createCoverQueue(site), [site, scope])
  useEffect(() => () => queue.dispose(), [queue])
  return queue
}

export function OnlineTagCover({ tag, queue }: {
  tag: OnlineTagItem
  queue: ReturnType<typeof createCoverQueue>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<Result>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el || tag.excluded || tag.thumb) return
    let active = true
    setResult(undefined)
    const stop = queue.observe(el, { tag, complete: (next) => { if (active) setResult(next) } })
    return () => {
      active = false
      stop()
    }
  }, [tag, queue, attempt])

  const cover = typeof result === 'object' ? result : undefined
  const thumb = tag.thumb || cover?.thumb
  const fallback = tag.thumbFallback || cover?.fallback
  return (
    <div ref={ref} className="absolute inset-0 bg-slate-700">
      {tag.excluded ? null : thumb ? (
        <RetryThumbnail
          src={onlineMediaUrl(thumb)}
          fallback={onlineMediaUrl(fallback)}
          alt={`${tag.name}封面`}
          lazy
          className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : result === undefined ? (
        <div className="size-full animate-pulse bg-white/10" />
      ) : result === 'failed' ? (
        <button
          type="button"
          aria-label={`重试加载${tag.name}封面`}
          title="重试加载封面"
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); setAttempt((n) => n + 1) }}
          className="absolute top-1.5 left-1.5 z-10 rounded-lg bg-black/40 p-1.5 text-white/80 hover:bg-black/65"
        >
          <RotateCw className="size-3.5" />
        </button>
      ) : (
        <span title="当前筛选下暂无可用封面" className="absolute top-2 left-2 text-white/60">
          <ImageOff className="size-3.5" />
        </span>
      )}
    </div>
  )
}
