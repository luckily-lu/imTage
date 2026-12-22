import { useEffect, useState, type ButtonHTMLAttributes } from 'react'
import { RotateCw } from 'lucide-react'

// The native transport cools down a host for 5s on connection errors and
// 25s after rate limits. Never spin on a failed thumbnail.
const delays = [1200, 5500, 25500]

type Props = {
  src: string
  fallback?: string
  alt: string
  className?: string
  lazy?: boolean
  button?: ButtonHTMLAttributes<HTMLButtonElement> & {
    'data-page-idx'?: number
    'data-active'?: boolean
  }
}

export function RetryThumbnail(props: Props) {
  return <ThumbnailAttempt key={props.src} {...props} />
}

function ThumbnailAttempt({ src, fallback, alt, className, lazy, button }: Props) {
  const [attempt, setAttempt] = useState(0)
  const [backup, setBackup] = useState(false)
  const [failed, setFailed] = useState(false)
  const url = backup && fallback ? fallback : src
  const retry = () => {
    setBackup(false)
    setFailed(false)
    setAttempt((n) => n + 1)
  }
  useEffect(() => {
    if (!failed || attempt >= delays.length) return
    const timer = window.setTimeout(retry, delays[attempt])
    return () => window.clearTimeout(timer)
  }, [attempt, failed])

  const retryLabel = `重试加载${alt || '缩略图'}`
  const image = failed ? <RotateCw className="mx-auto size-4" /> : (
    <img
      key={url}
      src={attempt && url.startsWith('/') ? `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}` : url}
      alt={alt}
      decoding={lazy ? 'async' : 'sync'}
      loading={lazy ? 'lazy' : 'eager'}
      draggable={false}
      className={className || 'size-full object-cover'}
      onError={() => {
        if (!backup && fallback && fallback !== src) setBackup(true)
        else setFailed(true)
      }}
    />
  )
  // In the filmstrip, reuse the existing page button instead of nesting controls.
  if (button) {
    return (
      <button
        type="button"
        {...button}
        aria-label={failed ? retryLabel : button['aria-label']}
        title={failed ? retryLabel : button.title}
        onClick={failed ? retry : button.onClick}
      >
        {image}
        {button.children}
      </button>
    )
  }
  if (!failed) return image
  return (
    <button
      type="button"
      aria-label={retryLabel}
      data-card-actions="true"
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); retry() }}
      className="absolute top-1/2 left-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full bg-slate-900/60 px-3 py-1.5 text-xs whitespace-nowrap text-white hover:bg-slate-900/80"
    >
      {image}重试
    </button>
  )
}
