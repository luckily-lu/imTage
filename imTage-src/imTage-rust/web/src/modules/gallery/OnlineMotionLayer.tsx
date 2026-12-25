import { useEffect, useRef, useState } from 'react'
import { startUgoiraPlayback } from '@/lib/motionDecoder'
import {
  acquireMotionBlobUrl,
  acquireUgoiraCompressed,
  normalizeMotionKind,
} from '@/lib/onlineMotion'
import { cn } from '@/lib/utils'

export type MotionStatus = 'idle' | 'buffering' | 'playing' | 'error'

export interface OnlineMotionLayerProps {
  animated?: boolean
  motionKind?: string
  motionHandle?: string
  remote?: string
  active: boolean
  fit?: 'cover' | 'contain'
  className?: string
  onDimensions?: (dims: { w: number; h: number }) => void
  onStatusChange?: (status: MotionStatus) => void
}

/**
 * Online card hover motion playback layer (used by OnlineWorkCard).
 * Uses sliding-window Ugoira decoding for bounded memory, silent looping <video> for Booru MP4/WebM,
 * and native <img> for GIF/APNG/WebP.
 */
export function OnlineMotionLayer({
  animated,
  motionKind,
  motionHandle,
  remote,
  active,
  fit = 'cover',
  className,
  onDimensions,
  onStatusChange,
}: OnlineMotionLayerProps) {
  const kind = animated ? normalizeMotionKind(motionKind) : ''
  const canPlay =
    active &&
    Boolean(kind) &&
    (kind === 'ugoira' ? Boolean(remote) : Boolean(motionHandle))

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [blobSrc, setBlobSrc] = useState('')
  const [ready, setReady] = useState(false)

  const onStatusRef = useRef(onStatusChange)
  const onDimsRef = useRef(onDimensions)
  onStatusRef.current = onStatusChange
  onDimsRef.current = onDimensions

  useEffect(() => {
    if (kind === 'video' && blobSrc && videoRef.current) {
      const v = videoRef.current
      v.muted = true
      void v.play().catch(() => {})
      if (v.readyState >= 2) {
        setReady(true)
        onStatusRef.current?.('playing')
        if (v.videoWidth > 1 && v.videoHeight > 1) {
          onDimsRef.current?.({ w: v.videoWidth, h: v.videoHeight })
        }
      }
    } else if (kind === 'image' && blobSrc && imgRef.current) {
      const img = imgRef.current
      if (img.complete && img.naturalWidth > 1) {
        setReady(true)
        onStatusRef.current?.('playing')
        onDimsRef.current?.({ w: img.naturalWidth, h: img.naturalHeight })
      }
    }
  }, [kind, blobSrc])

  useEffect(() => {
    setBlobSrc('')
    setReady(false)
    if (!canPlay) {
      onStatusRef.current?.('idle')
      return
    }

    const ac = new AbortController()
    let stopPlayer: (() => void) | null = null
    let releaseResource: (() => void) | null = null
    let cancelled = false

    onStatusRef.current?.('buffering')

    ;(async () => {
      try {
        if (kind === 'ugoira' && remote) {
          const { bundle, release } = await acquireUgoiraCompressed(remote, ac.signal)
          if (cancelled || ac.signal.aborted) {
            release()
            return
          }
          releaseResource = release
          const canvas = canvasRef.current
          if (!canvas) {
            release()
            return
          }
          stopPlayer = startUgoiraPlayback(bundle, canvas, ac.signal, {
            onDimensions: (d) => onDimsRef.current?.(d),
            onPlaying: () => {
              if (!cancelled) {
                setReady(true)
                onStatusRef.current?.('playing')
              }
            },
            onError: () => {
              if (!cancelled) onStatusRef.current?.('error')
            },
          })
        } else if ((kind === 'video' || kind === 'image') && motionHandle) {
          const { url, release } = await acquireMotionBlobUrl(motionHandle, ac.signal)
          if (cancelled || ac.signal.aborted) {
            release()
            return
          }
          releaseResource = release
          setBlobSrc(url)
        }
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError' && !cancelled) {
          onStatusRef.current?.('error')
        }
      }
    })()

    return () => {
      cancelled = true
      ac.abort()
      stopPlayer?.()
      releaseResource?.()
    }
  }, [canPlay, kind, motionHandle, remote])

  if (!canPlay) return null

  const fitClass = fit === 'contain' ? 'object-contain' : 'object-cover'

  if (kind === 'ugoira') {
    return (
      <canvas
        ref={canvasRef}
        className={cn(
          'pointer-events-none absolute inset-0 size-full transition-opacity duration-150',
          fitClass,
          ready ? 'opacity-100' : 'opacity-0',
          className
        )}
      />
    )
  }

  if (kind === 'video' && blobSrc) {
    return (
      <video
        ref={videoRef}
        src={blobSrc}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        onPlaying={(e) => {
          setReady(true)
          onStatusRef.current?.('playing')
          const v = e.currentTarget
          if (v.videoWidth > 1 && v.videoHeight > 1) {
            onDimsRef.current?.({ w: v.videoWidth, h: v.videoHeight })
          }
        }}
        onLoadedData={(e) => {
          const v = e.currentTarget
          void v.play().catch(() => {})
          setReady(true)
          onStatusRef.current?.('playing')
          if (v.videoWidth > 1 && v.videoHeight > 1) {
            onDimsRef.current?.({ w: v.videoWidth, h: v.videoHeight })
          }
        }}
        onError={() => onStatusRef.current?.('error')}
        className={cn(
          'pointer-events-none absolute inset-0 size-full transition-opacity duration-150',
          fitClass,
          ready ? 'opacity-100' : 'opacity-0',
          className
        )}
      />
    )
  }

  if (kind === 'image' && blobSrc) {
    return (
      <img
        ref={imgRef}
        src={blobSrc}
        alt=""
        draggable={false}
        onLoad={(e) => {
          setReady(true)
          onStatusRef.current?.('playing')
          const img = e.currentTarget
          if (img.naturalWidth > 1 && img.naturalHeight > 1) {
            onDimsRef.current?.({ w: img.naturalWidth, h: img.naturalHeight })
          }
        }}
        onError={() => onStatusRef.current?.('error')}
        className={cn(
          'pointer-events-none absolute inset-0 size-full transition-opacity duration-150',
          fitClass,
          ready ? 'opacity-100' : 'opacity-0',
          className
        )}
      />
    )
  }

  return null
}
