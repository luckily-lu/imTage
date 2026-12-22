import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Download, Heart, Layers, Loader2, Play } from 'lucide-react'
import {
  getCachedOnlineDetail,
  getRememberedWorkPage,
  getWorkMotionHandle,
  getWorkPageCount,
  getWorkPageUrls,
  getWorkThumbFallbackSrc,
  getWorkThumbSrc,
  mergeOnlineWorkDetail,
  ONLINE_SITES,
  rememberWorkPage,
  resolveOnlineWorkDetail,
  subscribeOnlineDetail,
  subscribeRememberedWorkPage,
} from '@/lib/api/online'
import type { OnlineWork } from '@/lib/api/types'
import { normalizeMotionKind, resolveOnlineBadges } from '@/lib/onlineMotion'
import { cn } from '@/lib/utils'
import { OnlineMotionLayer, type MotionStatus } from './OnlineMotionLayer'

export interface OnlineWorkCardProps {
  work: OnlineWork
  hoverMotionEnabled: boolean
  downloading: boolean
  onOpen: (work: OnlineWork, triggerEl: HTMLElement | null, initialPage?: number) => void
  onSave: (work: OnlineWork) => void
  onToggleFavorite: (work: OnlineWork) => void
}

const actionButtonClass =
  'flex size-7 items-center justify-center rounded-lg border opacity-0 backdrop-blur-md transition-[opacity,color,background-color,border-color] duration-200 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:opacity-100'

function preloadImageUrl(url: string) {
  if (!url) return
  const img = new Image()
  img.decoding = 'async'
  img.src = url
}

/**
 * Online gallery card (Four-Corner Balanced Hover Layout):
 * - Resting state: clean pure-image card with ONLY quiet top-left structural indicator ([11P] / [▶ 动图])
 * - Hover state:
 *   * Top-right: smoothly reveals [R18G / R18] + [AI (Tech Blue)] without crowding narrow cards
 *   * Bottom: soft dark gradient bar with Source Site (left) + Download / Favorite buttons (right)
 *   * Animated works: auto-plays Pixiv Ugoira (Canvas) / Booru MP4/WebM/GIF on hover (fading motion badge)
 *   * Multi-page works: silently prefetches pages on hover; right-click left half = prev page, right half = next page (wrap-around)
 */
export const OnlineWorkCard = memo(function OnlineWorkCard({
  work,
  hoverMotionEnabled,
  downloading,
  onOpen,
  onSave,
  onToggleFavorite,
}: OnlineWorkCardProps) {
  const triggerRef = useRef<HTMLDivElement>(null)
  const hoverTimerRef = useRef<number>(0)
  const prefetchTimerRef = useRef<number>(0)
  const queuedFlipRef = useRef<number>(0)
  const fetchingPagesRef = useRef(false)

  const workKey = `${work.site}-${work.remote}`
  const [motionActive, setMotionActive] = useState(false)
  const [motionStatus, setMotionStatus] = useState<MotionStatus>('idle')
  const [fellBack, setFellBack] = useState(false)
  const [resolvedDetail, setResolvedDetail] = useState<OnlineWork | null>(
    () => getCachedOnlineDetail(work.site, work.remote) || null
  )
  const [fetchingPages, setFetchingPages] = useState(false)
  const [pageIdx, setPageIdx] = useState<number>(() => getRememberedWorkPage(workKey))

  const effectiveWork = useMemo(
    () => (resolvedDetail ? mergeOnlineWorkDetail(work, resolvedDetail) : work),
    [work, resolvedDetail]
  )
  const pageCount = getWorkPageCount(effectiveWork)
  const isMulti = !effectiveWork.animated && pageCount > 1

  const motionHandle = getWorkMotionHandle(effectiveWork)
  const motionKind = normalizeMotionKind(effectiveWork.motionKind)
  const supportsHoverMotion =
    Boolean(effectiveWork.animated) &&
    Boolean(motionKind) &&
    (motionKind === 'ugoira' ? Boolean(effectiveWork.remote) : Boolean(motionHandle))

  const siteName = ONLINE_SITES[work.site] || work.site
  const badges = useMemo(() => resolveOnlineBadges(effectiveWork), [effectiveWork])

  // Compute displayed image URL (uses active right-click flipped page when available)
  const activePageUrl = useMemo(() => {
    if (isMulti && pageIdx > 0 && Array.isArray(effectiveWork.pages) && effectiveWork.pages[pageIdx]) {
      return getWorkPageUrls(effectiveWork, pageIdx).thumb
    }
    return ''
  }, [isMulti, pageIdx, effectiveWork])

  const primaryThumb = activePageUrl || getWorkThumbSrc(effectiveWork)
  const fallbackThumb = getWorkThumbFallbackSrc(effectiveWork)
  const thumbSrc = fellBack && fallbackThumb ? fallbackThumb : primaryThumb

  useEffect(() => {
    setFellBack(false)
    setMotionActive(false)
    setMotionStatus('idle')
    setFetchingPages(false)
    fetchingPagesRef.current = false
    queuedFlipRef.current = 0
    setResolvedDetail(getCachedOnlineDetail(work.site, work.remote) || null)
    setPageIdx(getRememberedWorkPage(workKey))
    const unsubDetail = subscribeOnlineDetail(work.site, work.remote, (full) => {
      setResolvedDetail(full)
    })
    const unsubPage = subscribeRememberedWorkPage(workKey, (nextPage) => {
      setFellBack(false)
      setPageIdx(nextPage)
    })
    return () => {
      unsubDetail()
      unsubPage()
    }
  }, [workKey, work.site, work.remote])

  useEffect(() => {
    return () => {
      window.clearTimeout(hoverTimerRef.current)
      window.clearTimeout(prefetchTimerRef.current)
    }
  }, [])

  const prewarmAdjacent = useCallback((w: OnlineWork, idx: number) => {
    const total = Array.isArray(w.pages) ? w.pages.length : 0
    if (total <= 1) return
    preloadImageUrl(getWorkPageUrls(w, (idx + 1) % total).thumb)
    preloadImageUrl(getWorkPageUrls(w, (idx - 1 + total) % total).thumb)
  }, [])

  const handlePointerEnter = () => {
    if (supportsHoverMotion && hoverMotionEnabled) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = window.setTimeout(() => {
        setMotionActive(true)
      }, 160)
      return
    }
    // Silent background prefetch for multi-page cards so right-click flip is instant!
    if (isMulti && !(Array.isArray(effectiveWork.pages) && effectiveWork.pages.length >= pageCount)) {
      window.clearTimeout(prefetchTimerRef.current)
      prefetchTimerRef.current = window.setTimeout(() => {
        resolveOnlineWorkDetail(work)
          .then((full) => {
            setResolvedDetail(full)
            prewarmAdjacent(full, getRememberedWorkPage(workKey))
          })
          .catch(() => {})
      }, 420)
    } else if (isMulti) {
      prewarmAdjacent(effectiveWork, pageIdx)
    }
  }

  const handlePointerLeave = () => {
    window.clearTimeout(hoverTimerRef.current)
    window.clearTimeout(prefetchTimerRef.current)
    setMotionActive(false)
    setMotionStatus('idle')
  }

  // Right-click left half = previous page, right half = next page (wrap-around!) on multi-page cards
  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isMulti) return
    if (e.target instanceof Element && e.target.closest('[data-card-actions="true"]')) return
    e.preventDefault()
    e.stopPropagation()

    const rect = e.currentTarget.getBoundingClientRect()
    const dir = e.clientX - rect.left >= rect.width * 0.5 ? 1 : -1

    const pagesReady = Array.isArray(effectiveWork.pages) && effectiveWork.pages.length > 1
    if (pagesReady) {
      const n = effectiveWork.pages!.length
      const nextIdx = (pageIdx + dir + n) % n
      setFellBack(false)
      setPageIdx(nextIdx)
      rememberWorkPage(workKey, nextIdx)
      prewarmAdjacent(effectiveWork, nextIdx)
      return
    }

    // Lazily resolve multi-page list on first right-click and apply queued step immediately
    window.clearTimeout(prefetchTimerRef.current)
    queuedFlipRef.current += dir
    if (fetchingPagesRef.current) return
    fetchingPagesRef.current = true
    setFetchingPages(true)

    resolveOnlineWorkDetail(work)
      .then((full) => {
        setResolvedDetail(full)
        const n = Array.isArray(full.pages) ? full.pages.length : 1
        if (n > 1) {
          const steps = queuedFlipRef.current
          queuedFlipRef.current = 0
          const nextIdx = ((pageIdx + steps) % n + n) % n
          setFellBack(false)
          setPageIdx(nextIdx)
          rememberWorkPage(workKey, nextIdx)
          prewarmAdjacent(full, nextIdx)
        }
      })
      .catch(() => {
        queuedFlipRef.current = 0
      })
      .finally(() => {
        fetchingPagesRef.current = false
        setFetchingPages(false)
      })
  }

  const hasHoverBadges = Boolean(badges.age) || badges.ai

  return (
    <div
      ref={triggerRef}
      data-photo-tile="true"
      data-viewer-trigger-id={workKey}
      data-card-page={pageIdx + 1}
      role="button"
      tabIndex={0}
      aria-label={work.title || `${siteName} #${work.remote}`}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onContextMenu={handleContextMenu}
      onClick={() => onOpen(effectiveWork, triggerRef.current, isMulti ? pageIdx : 0)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(effectiveWork, triggerRef.current, isMulti ? pageIdx : 0)
        }
      }}
      className="group relative size-full cursor-pointer overflow-hidden rounded-[6px] bg-slate-900/[0.05] shadow-[0_1px_3px_rgba(15,23,42,0.06)]"
    >
      {thumbSrc && (
        <img
          src={thumbSrc}
          alt={work.title || work.remote}
          decoding="sync"
          draggable={false}
          onError={() => {
            if (!fellBack && fallbackThumb && fallbackThumb !== primaryThumb) {
              setFellBack(true)
            }
          }}
          className="size-full object-cover transition-transform duration-300 ease-out will-change-transform group-hover:scale-[1.045]"
        />
      )}

      {/* Hover Motion Playback Layer (Pixiv Ugoira Canvas + Booru Video/GIF) */}
      <OnlineMotionLayer
        animated={effectiveWork.animated}
        motionKind={effectiveWork.motionKind}
        motionHandle={motionHandle}
        remote={effectiveWork.remote}
        active={motionActive}
        fit="cover"
        className="transition-transform duration-300 ease-out will-change-transform group-hover:scale-[1.045]"
        onStatusChange={setMotionStatus}
      />

      {/* Top-Left (Always Visible): Quiet Structural Media Indicator ([11P / 2/11] or [▶ 动图]) */}
      {(effectiveWork.animated || pageCount > 1) && (
        <div
          aria-hidden="true"
          data-card-media-badge="true"
          className="pointer-events-none absolute top-2 left-2 z-10 flex items-center gap-1"
        >
          {effectiveWork.animated ? (
            <span
              data-badge="motion"
              className={cn(
                'glass-badge inline-flex h-[19px] items-center gap-1 rounded-[5px] px-1.5 text-[10px] font-semibold tracking-tight text-white/95 shadow-[0_1px_4px_rgba(0,0,0,0.24)] transition-all duration-180',
                motionStatus === 'playing' && 'scale-90 opacity-0'
              )}
            >
              {motionStatus === 'buffering' ? (
                <Loader2 className="size-2.5 animate-spin" />
              ) : (
                <Play className="size-2.5 fill-current" />
              )}
              <span>动图</span>
            </span>
          ) : pageCount > 1 ? (
            <span
              data-badge="pages"
              className="glass-badge inline-flex h-[19px] items-center gap-1 rounded-[5px] px-1.5 text-[10px] font-semibold tabular-nums text-white/95 shadow-[0_1px_4px_rgba(0,0,0,0.24)]"
            >
              {fetchingPages ? (
                <Loader2 className="size-2.5 shrink-0 animate-spin" />
              ) : (
                <Layers className="size-2.5 shrink-0 opacity-90" />
              )}
              <span>{pageIdx > 0 ? `${pageIdx + 1}/${pageCount}` : `${pageCount}P`}</span>
            </span>
          ) : null}
        </div>
      )}

      {/* Top-Right (HOVER-ONLY!): R18G / R18 / Tech-Blue AI Badges */}
      {hasHoverBadges && (
        <div
          aria-hidden="true"
          data-card-hover-badges="true"
          className="pointer-events-none absolute top-2 right-2 z-10 flex items-center gap-1 opacity-0 -translate-y-0.5 transition-all duration-180 group-hover:translate-y-0 group-hover:opacity-100"
        >
          {badges.age === 'R18G' && (
            <span
              data-badge="r18g"
              className="inline-flex h-[19px] items-center rounded-[5px] border border-rose-300/35 bg-[rgb(159_18_57_/_0.88)] px-1.5 text-[10px] font-bold tracking-tight text-white shadow-[0_1px_5px_rgba(159,18,57,0.35)] backdrop-blur-md"
            >
              R18G
            </span>
          )}

          {badges.age === 'R18' && (
            <span
              data-badge="r18"
              className="inline-flex h-[19px] items-center rounded-[5px] border border-rose-200/35 bg-[rgb(225_29_72_/_0.84)] px-1.5 text-[10px] font-bold tracking-tight text-white shadow-[0_1px_5px_rgba(225,29,72,0.32)] backdrop-blur-md"
            >
              R18
            </span>
          )}

          {badges.ai && (
            <span
              data-badge="ai"
              className="inline-flex h-[19px] items-center rounded-[5px] border border-sky-200/50 bg-[rgb(14_165_233_/_0.86)] px-1.5 text-[10px] font-bold tracking-tight text-white shadow-[0_1px_6px_rgba(14,165,233,0.38)] backdrop-blur-md"
            >
              AI
            </span>
          )}
        </div>
      )}

      {/* Fading a parent creates a temporary backdrop root in WebView2.
          Fade the gradient, caption and glass buttons independently so the
          buttons sample the same image throughout the transition. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex items-end justify-between gap-2 px-2.5 pt-10 pb-2">
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-gradient-to-t from-black/78 via-black/26 to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100"
        />
        <span className="truncate text-[11px] font-medium tracking-wide text-white/90 opacity-0 transition-opacity duration-200 group-hover:opacity-100 [text-shadow:0_1px_2px_rgba(0,0,0,0.65)]">
          {siteName}
        </span>

        <div data-card-actions="true" className="flex shrink-0 items-center gap-1.5">
          {!effectiveWork.animated && (
            <button
              type="button"
              aria-label={work.saved ? '已保存到本地' : '保存到本地'}
              disabled={downloading}
              onClick={(e) => {
                e.stopPropagation()
                onSave(effectiveWork)
              }}
              className={cn(
                actionButtonClass,
                work.saved
                  ? 'border-emerald-400/35 bg-emerald-500/25 text-emerald-200 hover:bg-emerald-500/35'
                  : 'border-white/18 bg-black/45 text-white/88 hover:bg-black/70 hover:text-white'
              )}
            >
              {downloading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : work.saved ? (
                <Check className="size-3.5" />
              ) : (
                <Download className="size-3.5" />
              )}
            </button>
          )}

          <button
            type="button"
            aria-label={work.favorite ? '取消收藏' : '收藏'}
            onClick={(e) => {
              e.stopPropagation()
              onToggleFavorite(effectiveWork)
            }}
            className={cn(
              actionButtonClass,
              work.favorite
                ? 'border-rose-400/35 bg-rose-500/28 text-rose-300 hover:bg-rose-500/40'
                : 'border-white/18 bg-black/45 text-white/88 hover:bg-black/70 hover:text-white'
            )}
          >
            <Heart className={cn('size-3.5', work.favorite && 'fill-current')} />
          </button>
        </div>
      </div>
    </div>
  )
})
