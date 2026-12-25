import { useEffect, useRef, useState } from 'react'
import { startAnimatedImagePlayback, startUgoiraPlayback } from '@/lib/motionDecoder'
import {
  acquireMotionBlobUrl,
  acquireUgoiraCompressed,
  normalizeMotionKind,
} from '@/lib/onlineMotion'
import type { ViewerItem } from '@/lib/api/types'
import type { ViewerCamera } from './viewer-camera'

export interface ViewerMotionStageProps {
  item: ViewerItem
  pageKey: string
  thumbSrc: string
  originalSrc: string
  camera: ViewerCamera
  active: boolean
  retryAttempt: number
  onDimensions?: (pageKey: string, dims: { w: number; h: number }) => void
  onLoadingChange?: (loading: boolean) => void
  onErrorChange?: (msg: string) => void
}

/**
 * Dedicated animated media stage for the Photo Viewer (completely decoupled from static WebGL2 stage):
 * - Local animated GIF / APNG / animated WebP: WebCodecs ImageDecoder sliding-window <canvas> (with <img> fallback)
 * - Online Pixiv Ugoira: sliding-window ImageBitmap <canvas> (4 frames max in RAM)
 * - Online Booru GIF / APNG / WebP: sliding-window <canvas> (with <img> fallback)
 * - Online Booru MP4 / WebM: silent auto-looping <video> (zero video player UI / progress bar / audio chrome)
 * Directly subscribes to ViewerCamera so zooming and panning animate smoothly with zero React re-renders.
 */
export function ViewerMotionStage({
  item,
  pageKey,
  thumbSrc,
  originalSrc,
  camera,
  active,
  retryAttempt,
  onDimensions,
  onLoadingChange,
  onErrorChange,
}: ViewerMotionStageProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const fallbackImgRef = useRef<HTMLImageElement>(null)

  const [ready, setReady] = useState(false)
  const [videoSrc, setVideoSrc] = useState('')
  const [fallbackImgSrc, setFallbackImgSrc] = useState('')
  const [frameCountAttr, setFrameCountAttr] = useState(0)

  const loadingTimerRef = useRef<number>(0)
  const settledRef = useRef(false)

  const onDimsRef = useRef(onDimensions)
  const onLoadingRef = useRef(onLoadingChange)
  const onErrorRef = useRef(onErrorChange)
  onDimsRef.current = onDimensions
  onLoadingRef.current = onLoadingChange
  onErrorRef.current = onErrorChange

  const clearPendingLoading = () => {
    settledRef.current = true
    window.clearTimeout(loadingTimerRef.current)
    loadingTimerRef.current = 0
    onLoadingRef.current?.(false)
  }

  const isLocal = item.mode === 'local'
  const onlineKind = !isLocal ? normalizeMotionKind(item.motionKind) : ''
  const effectiveKind: 'local-image' | 'ugoira' | 'video' | 'online-image' | '' = isLocal
    ? item.animated
      ? 'local-image'
      : ''
    : onlineKind === 'ugoira'
      ? 'ugoira'
      : onlineKind === 'video'
        ? 'video'
        : onlineKind === 'image'
          ? 'online-image'
          : ''

  // Drive outer media box directly from ViewerCamera at 60-240Hz without React re-renders
  useEffect(() => {
    let raf = 0
    const applyTransform = () => {
      const el = frameRef.current
      if (!el) return
      const r = camera.getImageRect()
      el.style.width = `${r.width}px`
      el.style.height = `${r.height}px`
      el.style.transform = `translate3d(${r.left}px, ${r.top}px, 0)`
      el.style.borderRadius = r.borderRadius > 0.1 ? `${r.borderRadius.toFixed(2)}px` : '0px'
    }
    applyTransform()
    const unsub = camera.subscribe(applyTransform)
    const tick = () => {
      applyTransform()
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      unsub()
      cancelAnimationFrame(raf)
    }
  }, [camera, pageKey])

  // Start / stop animated playback cleanly per pageKey
  useEffect(() => {
    settledRef.current = false
    window.clearTimeout(loadingTimerRef.current)
    loadingTimerRef.current = 0
    setReady(false)
    setVideoSrc('')
    setFallbackImgSrc('')
    setFrameCountAttr(0)
    onErrorRef.current?.('')
    onLoadingRef.current?.(false)

    if (!active || !effectiveKind) return

    const ac = new AbortController()
    let stopPlayer: (() => void) | null = null
    let releaseResource: (() => void) | null = null
    let cancelled = false

    loadingTimerRef.current = window.setTimeout(() => {
      if (!cancelled && !ac.signal.aborted && !settledRef.current) {
        onLoadingRef.current?.(true)
      }
    }, 240)

    const markPlaying = () => {
      if (cancelled) return
      settledRef.current = true
      window.clearTimeout(loadingTimerRef.current)
      loadingTimerRef.current = 0
      onLoadingRef.current?.(false)
      onErrorRef.current?.('')
      setReady(true)
    }

    const markError = (msg: string) => {
      if (cancelled) return
      settledRef.current = true
      window.clearTimeout(loadingTimerRef.current)
      loadingTimerRef.current = 0
      onLoadingRef.current?.(false)
      onErrorRef.current?.(msg || '无法播放动图')
    }

    ;(async () => {
      try {
        if (effectiveKind === 'local-image') {
          const canvas = canvasRef.current
          if (!canvas || !originalSrc) return
          stopPlayer = startAnimatedImagePlayback({
            url: originalSrc,
            canvas,
            signal: ac.signal,
            onDimensions: (d) => onDimsRef.current?.(pageKey, d),
            onPlaying: markPlaying,
            onFrameAdvance: (n) => setFrameCountAttr(n),
            onFallbackImg: (blobUrl) => {
              if (!cancelled) setFallbackImgSrc(blobUrl)
            },
            onError: markError,
          })
        } else if (effectiveKind === 'ugoira' && item.remote) {
          const { bundle, release } = await acquireUgoiraCompressed(item.remote, ac.signal)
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
            onDimensions: (d) => onDimsRef.current?.(pageKey, d),
            onPlaying: markPlaying,
            onFrameAdvance: (n) => setFrameCountAttr(n),
            onError: markError,
          })
        } else if (effectiveKind === 'video' && item.motionKey) {
          const { url, release } = await acquireMotionBlobUrl(item.motionKey, ac.signal)
          if (cancelled || ac.signal.aborted) {
            release()
            return
          }
          releaseResource = release
          setVideoSrc(url)
        } else if (effectiveKind === 'online-image' && item.motionKey) {
          const { blob, mime, release } = await acquireMotionBlobUrl(item.motionKey, ac.signal)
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
          stopPlayer = startAnimatedImagePlayback({
            blob,
            mimeHint: mime,
            canvas,
            signal: ac.signal,
            onDimensions: (d) => onDimsRef.current?.(pageKey, d),
            onPlaying: markPlaying,
            onFrameAdvance: (n) => setFrameCountAttr(n),
            onFallbackImg: (blobUrl) => {
              if (!cancelled) setFallbackImgSrc(blobUrl)
            },
            onError: markError,
          })
        } else {
          markError('该动图缺少可播放资源')
        }
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError' && !cancelled) {
          markError((err as Error)?.message || '无法加载动图')
        }
      }
    })()

    return () => {
      cancelled = true
      settledRef.current = true
      window.clearTimeout(loadingTimerRef.current)
      loadingTimerRef.current = 0
      ac.abort()
      stopPlayer?.()
      releaseResource?.()
      onLoadingRef.current?.(false)
    }
  }, [active, effectiveKind, pageKey, originalSrc, item.remote, item.motionKey, retryAttempt])

  // Ensure <video> starts muted autoplay reliably and reports playing frames
  useEffect(() => {
    const v = videoRef.current
    if (!videoSrc || !v) return
    v.muted = true
    void v.play().catch(() => {})
    let raf = 0
    let lastTime = -1
    const poll = () => {
      if (!v.isConnected) return
      if (!v.paused && v.readyState >= 2 && v.currentTime !== lastTime) {
        lastTime = v.currentTime
        setFrameCountAttr((c) => c + 1)
      }
      raf = requestAnimationFrame(poll)
    }
    raf = requestAnimationFrame(poll)
    return () => cancelAnimationFrame(raf)
  }, [videoSrc])

  return (
    <div
      ref={frameRef}
      data-viewer-slide={pageKey}
      data-viewer-camera="true"
      data-viewer-media-frame="true"
      data-viewer-motion-stage="true"
      data-viewer-motion-kind={effectiveKind}
      data-viewer-motion-ready={ready ? 'true' : 'false'}
      data-viewer-motion-frames={frameCountAttr}
      className="pointer-events-none fixed top-0 left-0 z-[5] overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.45)] will-change-transform"
    >
      {/* Static cover thumbnail bridge underneath until first motion frame is painted; hidden once playing so transparent frames never ghost Frame 0 */}
      {thumbSrc && (
        <img
          data-viewer-primary-img={!ready ? 'true' : undefined}
          src={thumbSrc}
          alt={item.title}
          decoding="sync"
          draggable={false}
          className={`relative z-0 size-full object-contain transition-opacity duration-150 ${
            ready ? 'opacity-0' : 'opacity-100'
          }`}
        />
      )}

      {/* Canvas player for Local GIF/APNG/WebP, Online GIF/APNG/WebP, and Pixiv Ugoira */}
      {effectiveKind !== 'video' && !fallbackImgSrc && (
        <canvas
          ref={canvasRef}
          data-viewer-primary-img={ready ? 'true' : undefined}
          className={`pointer-events-none absolute inset-0 z-[2] size-full object-contain transition-opacity duration-150 ${
            ready ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}

      {/* Fallback native <img> player when WebCodecs ImageDecoder isn't available for an image */}
      {fallbackImgSrc && (
        <img
          ref={fallbackImgRef}
          data-viewer-primary-img="true"
          src={fallbackImgSrc}
          alt={item.title}
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget
            if (img.naturalWidth > 1 && img.naturalHeight > 1) {
              onDimsRef.current?.(pageKey, { w: img.naturalWidth, h: img.naturalHeight })
            }
            clearPendingLoading()
            onErrorRef.current?.('')
            setReady(true)
            setFrameCountAttr((c) => c + 1)
          }}
          onError={() => {
            clearPendingLoading()
            onErrorRef.current?.('动图解码失败')
          }}
          className={`pointer-events-none absolute inset-0 z-[2] size-full object-contain transition-opacity duration-150 ${
            ready ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}

      {/* Silent looping <video> for Booru MP4/WebM animated works (zero video player chrome) */}
      {effectiveKind === 'video' && videoSrc && (
        <video
          ref={videoRef}
          data-viewer-primary-img={ready ? 'true' : undefined}
          src={videoSrc}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          onPlaying={(e) => {
            const v = e.currentTarget
            if (v.videoWidth > 1 && v.videoHeight > 1) {
              onDimsRef.current?.(pageKey, { w: v.videoWidth, h: v.videoHeight })
            }
            clearPendingLoading()
            onErrorRef.current?.('')
            setReady(true)
          }}
          onLoadedData={(e) => {
            const v = e.currentTarget
            void v.play().catch(() => {})
            if (v.videoWidth > 1 && v.videoHeight > 1) {
              onDimsRef.current?.(pageKey, { w: v.videoWidth, h: v.videoHeight })
            }
            clearPendingLoading()
            onErrorRef.current?.('')
            setReady(true)
          }}
          onError={() => {
            clearPendingLoading()
            onErrorRef.current?.('无法播放该在线动图')
          }}
          className={`pointer-events-none absolute inset-0 z-[2] size-full object-contain transition-opacity duration-150 ${
            ready ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </div>
  )
}
