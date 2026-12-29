import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ImageOff, RotateCw } from 'lucide-react'
import { TooltipGlass } from '@/components/glass'
import { onlineApi, onlineMediaUrl } from '@/lib/api/online'
import type { OnlineTagItem, TagCover } from '@/lib/api/types'
import { RetryThumbnail } from '@/modules/gallery/RetryThumbnail'
import {
  getCachedOnlineTagCover,
  getOnlineTagSessionEpoch,
  setCachedOnlineTagCover,
  subscribeOnlineTagSessionReset,
} from './onlineTagSessionCache'

type Result = TagCover | 'missing' | 'failed'

interface Request {
  tag: OnlineTagItem
  complete: (result: Result) => void
}

interface CoverQueue {
  getCached: (tagId: string, tagSite?: string) => TagCover | 'missing' | undefined
  lockCover: (tagId: string, tagSite: string | undefined, cover: TagCover) => void
  observe: (el: Element, request: Request) => () => void
  dispose: () => void
}

// Persistent session-level cover queues keyed by (contentScopeKey, siteFilter).
// Reused across TagFilterPanel opens/closes and category switches so covers resolved
// once in this app session stay instant and immutable without re-fetching; cleared only
// on explicit user refresh or content config change.
const sharedQueues = new Map<string, CoverQueue>()

subscribeOnlineTagSessionReset(() => {
  for (const q of sharedQueues.values()) q.dispose()
  sharedQueues.clear()
})

function createCoverQueue(site: string, scopeKey: string): CoverQueue {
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
      if (!request) continue
      const cached = getCachedOnlineTagCover(scopeKey, request.tag.site, request.tag.id)
      if (cached) {
        request.complete(cached)
        continue
      }
      batch.push(request)
      if (batch.length === 4) break
    }
    if (!batch.length) {
      if (visible.size) void drain()
      return
    }
    const ac = new AbortController()
    active = ac
    try {
      const items = batch.map(({ tag }) => ({ ...tag, key: tag.id }))
      const { covers, misses } = await onlineApi.tagCovers(items, site, ac.signal)
      if (!ac.signal.aborted) {
        for (const { tag, complete } of batch) {
          const existing = getCachedOnlineTagCover(scopeKey, tag.site, tag.id)
          if (existing && existing !== 'missing') {
            complete(existing)
            continue
          }
          const next: Result = Object.prototype.hasOwnProperty.call(covers, tag.id)
            ? covers[tag.id]
            : misses?.includes(tag.id)
              ? 'missing'
              : 'failed'
          if (next !== 'failed') {
            setCachedOnlineTagCover(scopeKey, tag.site, tag.id, next)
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
      return getCachedOnlineTagCover(scopeKey, tagSite, tagId)
    },
    lockCover(tagId: string, tagSite: string | undefined, cover: TagCover) {
      if (!cover.thumb) return
      setCachedOnlineTagCover(scopeKey, tagSite, tagId, cover)
    },
    observe(el: Element, request: Request) {
      observer ??= new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && requests.has(entry.target)) visible.add(entry.target)
            else visible.delete(entry.target)
          }
          void drain()
        },
        { rootMargin: '120px 0px' }
      )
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

export function useTagCoverQueue(site: string, contentScopeKey: string) {
  const [epoch, setEpoch] = useState(getOnlineTagSessionEpoch)

  useEffect(() => {
    return subscribeOnlineTagSessionReset(() => {
      setEpoch(getOnlineTagSessionEpoch())
    })
  }, [])

  return useMemo(() => {
    const key = `${epoch}|${contentScopeKey}|${site}`
    let queue = sharedQueues.get(key)
    if (!queue) {
      queue = createCoverQueue(site, contentScopeKey)
      sharedQueues.set(key, queue)
      if (sharedQueues.size > 16) {
        const oldestKey = sharedQueues.keys().next().value
        if (oldestKey && oldestKey !== key) {
          sharedQueues.get(oldestKey)?.dispose()
          sharedQueues.delete(oldestKey)
        }
      }
    }
    return queue
  }, [site, contentScopeKey, epoch])
}

export const OnlineTagCover = memo(function OnlineTagCover({
  tag,
  queue,
  excluded,
  compact,
  onResolveSite,
  mediaHeight,
  mediaClassName,
  imgClassName,
}: {
  tag: OnlineTagItem
  queue: CoverQueue
  excluded?: boolean
  compact?: boolean
  onResolveSite?: (site: string) => void
  mediaHeight?: number
  mediaClassName?: string
  imgClassName?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const tagRef = useRef(tag)
  tagRef.current = tag
  const onResolveSiteRef = useRef(onResolveSite)
  onResolveSiteRef.current = onResolveSite

  const isExcluded = excluded ?? Boolean(tag.excluded)
  const tagId = tag.id
  const tagRaw = tag.raw
  const tagName = tag.name
  const tagSite = tag.site
  const tagThumb = tag.thumb
  const tagThumbFallback = tag.thumbFallback

  // Session-locked resolution: if the session cache already holds a valid cover
  // for this tagId, ALWAYS prefer it over any newly arriving tag.thumb so covers
  // NEVER change or flicker mid-session!
  const [result, setResult] = useState<Result | undefined>(() => {
    const cached = queue.getCached(tagId, tagSite)
    if (cached && cached !== 'missing') return cached
    if (tagThumb) {
      const initial: TagCover = { thumb: tagThumb, fallback: tagThumbFallback, site: tagSite }
      queue.lockCover(tagId, tagSite, initial)
      return initial
    }
    return cached
  })
  const [attempt, setAttempt] = useState(0)

  const cachedObj = typeof result === 'object' ? result : undefined
  const thumb = cachedObj?.thumb || tagThumb
  const fallback = cachedObj?.fallback || tagThumbFallback
  const hasResolvedThumb = Boolean(thumb)

  useEffect(() => {
    if (cachedObj?.site) {
      onResolveSiteRef.current?.(cachedObj.site)
    }
  }, [cachedObj?.site])

  useEffect(() => {
    const existing = queue.getCached(tagId, tagSite)
    if (existing && existing !== 'missing') {
      setResult((prev) =>
        typeof prev === 'object' && prev?.thumb === existing.thumb ? prev : existing
      )
      return
    }
    if (tagThumb) {
      const locked: TagCover = { thumb: tagThumb, fallback: tagThumbFallback, site: tagSite }
      queue.lockCover(tagId, tagSite, locked)
      setResult((prev) =>
        typeof prev === 'object' && prev?.thumb === locked.thumb ? prev : locked
      )
      return
    }
    const el = ref.current
    if (!el) return
    if (attempt === 0 && existing === 'missing') {
      setResult('missing')
      return
    }
    if (isExcluded) return
    let active = true
    if (attempt > 0) setResult(undefined)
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
  }, [tagId, tagRaw, tagName, tagSite, tagThumb, tagThumbFallback, isExcluded, queue, attempt])

  return (
    <div ref={ref} className="absolute inset-0 bg-slate-700">
      {thumb ? (
        <div
          style={mediaHeight ? { height: mediaHeight } : undefined}
          className={
            mediaHeight
              ? `absolute inset-x-0 top-1/2 -translate-y-1/2 ${mediaClassName || ''}`
              : `size-full ${mediaClassName || ''}`
          }
        >
          <RetryThumbnail
            src={onlineMediaUrl(thumb)}
            fallback={onlineMediaUrl(fallback)}
            alt={`${tagName}封面`}
            lazy
            compact={compact}
            className={imgClassName || 'size-full object-cover'}
          />
        </div>
      ) : isExcluded && !hasResolvedThumb ? null : result === undefined ? (
        <div className="size-full bg-gradient-to-br from-slate-700/95 via-slate-600/75 to-slate-800/95" />
      ) : result === 'failed' ? (
        <TooltipGlass side="top" content="重试加载封面">
          <button
            type="button"
            aria-label={`重试加载${tagName}封面`}
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              setAttempt((n) => n + 1)
            }}
            className="absolute top-1.5 left-1.5 z-10 rounded-lg bg-black/45 p-1.5 text-white/85 transition-colors hover:bg-black/70"
          >
            <RotateCw className="size-3.5" />
          </button>
        </TooltipGlass>
      ) : (
        <TooltipGlass side="top" content="当前筛选下暂无可用封面">
          <span className="absolute top-2 left-2 text-white/60">
            <ImageOff className="size-3.5" />
          </span>
        </TooltipGlass>
      )}
    </div>
  )
})
