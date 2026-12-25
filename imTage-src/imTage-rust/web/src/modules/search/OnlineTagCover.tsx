import { memo, useEffect, useMemo, useRef, useState } from 'react'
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
  const resolved = new Map<string, TagCover | 'missing'>()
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
          const next: Result = Object.prototype.hasOwnProperty.call(covers, tag.id)
            ? covers[tag.id]
            : misses?.includes(tag.id)
              ? 'missing'
              : 'failed'
          if (next !== 'failed') {
            resolved.set(`${tag.site || ''}|${tag.id}`, next)
          }
          complete(next)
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
    getCached(tagId: string, tagSite?: string) {
      return resolved.get(`${tagSite || ''}|${tagId}`)
    },
    observe(el: Element, request: Request) {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && requests.has(entry.target)) visible.add(entry.target)
          else visible.delete(entry.target)
        }
        void drain()
      }, { rootMargin: '80px 0px' })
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

export const OnlineTagCover = memo(function OnlineTagCover({
  tag,
  queue,
  excluded,
  compact,
}: {
  tag: OnlineTagItem
  queue: ReturnType<typeof createCoverQueue>
  excluded?: boolean
  compact?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const tagRef = useRef(tag)
  tagRef.current = tag

  const isExcluded = excluded ?? Boolean(tag.excluded)
  const tagId = tag.id
  const tagRaw = tag.raw
  const tagName = tag.name
  const tagSite = tag.site
  const tagThumb = tag.thumb
  const tagThumbFallback = tag.thumbFallback

  const [result, setResult] = useState<Result | undefined>(() =>
    queue.getCached(tagId, tagSite)
  )
  const [attempt, setAttempt] = useState(0)
  const hasResolvedThumb = Boolean(tagThumb || (typeof result === 'object' && result?.thumb))

  // Stabilize dependencies on primitive tag keys (R16-5) so parent re-renders
  // with cloned tag objects never reset cover state or re-query, and preserve
  // already-loaded bitmaps when a tag is globally excluded in-place (O-04).
  useEffect(() => {
    const el = ref.current
    if (!el || tagThumb) return
    if (attempt === 0) {
      const cached = queue.getCached(tagId, tagSite)
      if (cached) {
        setResult(cached)
        return
      }
    }
    if (isExcluded) return
    let active = true
    setResult((prev) => (attempt > 0 ? undefined : prev))
    const stop = queue.observe(el, {
      tag: tagRef.current,
      complete: (next) => {
        if (active) setResult(next)
      },
    })
    return () => {
      active = false
      stop()
    }
  }, [tagId, tagRaw, tagName, tagSite, tagThumb, isExcluded, queue, attempt])

  const cover = typeof result === 'object' ? result : undefined
  const thumb = tagThumb || cover?.thumb
  const fallback = tagThumbFallback || cover?.fallback

  return (
    <div ref={ref} style={{ contain: 'layout style paint' }} className="absolute inset-0 bg-slate-700">
      {thumb ? (
        <RetryThumbnail
          src={onlineMediaUrl(thumb)}
          fallback={onlineMediaUrl(fallback)}
          alt={`${tagName}封面`}
          lazy
          compact={compact}
          className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : isExcluded && !hasResolvedThumb ? null : result === undefined ? (
        <div className="size-full bg-gradient-to-br from-slate-700/95 via-slate-600/75 to-slate-800/95" />
      ) : result === 'failed' ? (
        <button
          type="button"
          aria-label={`重试加载${tagName}封面`}
          title="重试加载封面"
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            setAttempt((n) => n + 1)
          }}
          className="absolute top-1.5 left-1.5 z-10 rounded-lg bg-black/45 p-1.5 text-white/85 hover:bg-black/70"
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
})
