import { useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes } from 'react'
import { RotateCw } from 'lucide-react'
import { TooltipGlass } from '@/components/glass'

// The native transport cools down a host for 5s on connection errors and
// 25s after rate limits. Never spin on a failed thumbnail.
const delays = [1200, 5500, 25500]

function withRetryParam(url: string, attempt: number): string {
  if (!attempt || !url || url.startsWith('data:') || url.startsWith('blob:')) return url
  return `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}`
}

type Props = {
  src: string
  fallback?: string
  alt: string
  className?: string
  lazy?: boolean
  compact?: boolean
  onRetry?: () => void
  onSettled?: (loaded: boolean) => void
  button?: ButtonHTMLAttributes<HTMLButtonElement> & {
    'data-page-idx'?: number
    'data-active'?: boolean
  }
}

export function RetryThumbnail({ src, fallback, alt, className, lazy, compact, button, onRetry, onSettled }: Props) {
  const [displayedUrl, setDisplayedUrl] = useState(src)
  const [attempt, setAttempt] = useState(0)
  const [backup, setBackup] = useState(false)
  const [failed, setFailed] = useState(false)
  const hasLoadedRef = useRef(false)
  const failedRef = useRef(false)
  const attemptRef = useRef(0)
  const activeSrcRef = useRef(src)
  failedRef.current = failed

  // Keep the previous decoded image mounted when src changes (e.g. cold multi-page flip)
  // and preload + decode the next src offscreen before swapping in-place (O-14d).
  useEffect(() => {
    if (src === activeSrcRef.current) return
    activeSrcRef.current = src
    attemptRef.current = 0
    setAttempt(0)
    setBackup(false)

    if (!src) {
      setDisplayedUrl('')
      setFailed(false)
      return
    }

    if (!hasLoadedRef.current || failedRef.current) {
      setFailed(false)
      setDisplayedUrl(src)
      return
    }

    let cancelled = false
    const tryLoad = (candidate: string, allowFallback: boolean) => {
      const loader = new Image()
      loader.decoding = 'async'
      const commit = () => {
        if (cancelled) return
        hasLoadedRef.current = true
        setFailed(false)
        setBackup(!allowFallback)
        setDisplayedUrl(candidate)
      }
      loader.onload = () => {
        if (typeof loader.decode === 'function') {
          loader.decode().then(commit, commit)
        } else {
          commit()
        }
      }
      loader.onerror = () => {
        if (cancelled) return
        if (allowFallback && fallback && fallback !== src) {
          tryLoad(fallback, false)
        } else {
          setBackup(!allowFallback)
          setFailed(true)
        }
      }
      loader.src = candidate
      if (loader.complete && loader.naturalWidth > 0) {
        commit()
      }
    }

    tryLoad(src, true)
    return () => {
      cancelled = true
    }
  }, [src, fallback])

  const retry = useCallback(() => {
    onRetry?.()
    const next = attemptRef.current + 1
    attemptRef.current = next
    setBackup(false)
    setFailed(false)
    setAttempt(next)
    setDisplayedUrl(withRetryParam(src, next))
  }, [src, onRetry])

  useEffect(() => {
    if (!failed || attempt >= delays.length) return
    const timer = window.setTimeout(retry, delays[attempt])
    return () => window.clearTimeout(timer)
  }, [attempt, failed, retry])

  const retryLabel = `重试加载${alt || '缩略图'}`
  const imgSrc = displayedUrl || withRetryParam(backup && fallback ? fallback : src, attempt)

  const image = failed ? (
    <RotateCw className={compact ? 'size-3.5' : 'mx-auto size-4'} />
  ) : (
    <img
      src={imgSrc}
      alt={alt}
      decoding={lazy ? 'async' : 'sync'}
      loading={lazy ? 'lazy' : 'eager'}
      draggable={false}
      className={className || 'size-full object-cover'}
      onLoad={() => {
        hasLoadedRef.current = true
        onSettled?.(true)
      }}
      onError={() => {
        onSettled?.(false)
        if (!backup && fallback && fallback !== src) {
          setBackup(true)
          setDisplayedUrl(withRetryParam(fallback, attempt))
        } else {
          setFailed(true)
        }
      }}
    />
  )

  // In the filmstrip / multi-page strip, reuse the existing page button instead of nesting controls.
  if (button) {
    const { title: buttonTitle, ...restButton } = button
    const tipText = failed ? retryLabel : buttonTitle
    const btnEl = (
      <button
        type="button"
        {...restButton}
        aria-label={failed ? retryLabel : button['aria-label']}
        onClick={failed ? retry : button.onClick}
      >
        {image}
        {button.children}
      </button>
    )
    return tipText ? (
      <TooltipGlass side="top" delayDuration={420} content={tipText}>
        {btnEl}
      </TooltipGlass>
    ) : (
      btnEl
    )
  }

  if (!failed) return image

  if (compact) {
    return (
      <TooltipGlass side="top" content="重试加载">
        <button
          type="button"
          aria-label={retryLabel}
          data-card-actions="true"
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            retry()
          }}
          className="absolute top-1.5 left-1.5 z-20 flex size-6 items-center justify-center rounded-lg bg-black/55 text-white/90 transition-colors hover:bg-black/80"
        >
          {image}
        </button>
      </TooltipGlass>
    )
  }

  return (
    <button
      type="button"
      aria-label={retryLabel}
      data-card-actions="true"
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        retry()
      }}
      className="absolute top-1/2 left-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full bg-slate-900/60 px-3 py-1.5 text-xs whitespace-nowrap text-white hover:bg-slate-900/80"
    >
      {image}重试
    </button>
  )
}
