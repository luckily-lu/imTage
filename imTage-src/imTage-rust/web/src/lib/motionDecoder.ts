import type { UgoiraCompressedBundle } from './onlineMotion'

// Minimal ambient typing for Chromium WebCodecs ImageDecoder (built into WebView2)
interface WebCodecsImageTrack {
  frameCount: number
  animated: boolean
  repetitionCount: number
}

interface WebCodecsImageTrackList {
  ready: Promise<void>
  selectedTrack: WebCodecsImageTrack | null
}

interface WebCodecsVideoFrame {
  displayWidth: number
  displayHeight: number
  duration: number | null // microseconds
  close(): void
}

interface WebCodecsImageDecoderInstance {
  tracks: WebCodecsImageTrackList
  decode(options?: { frameIndex?: number; completeFramesOnly?: boolean }): Promise<{
    image: WebCodecsVideoFrame
    complete: boolean
  }>
  close(): void
}

interface WebCodecsImageDecoderCtor {
  new (init: { data: BufferSource; type: string }): WebCodecsImageDecoderInstance
  isTypeSupported(type: string): Promise<boolean>
}

function getImageDecoderCtor(): WebCodecsImageDecoderCtor | null {
  const g = globalThis as unknown as { ImageDecoder?: WebCodecsImageDecoderCtor }
  return typeof g.ImageDecoder === 'function' ? g.ImageDecoder : null
}

function safeClose(res: { close(): void } | null | undefined) {
  if (!res) return
  try {
    res.close()
  } catch {
    // ignore already-closed bitmap/frame
  }
}

export interface MotionPlaybackCallbacks {
  onDimensions?: (dims: { w: number; h: number }) => void
  onPlaying?: () => void
  onFrameAdvance?: (frameIndex: number) => void
  onError?: (msg: string) => void
}

/**
 * Sliding-window Ugoira player:
 * Keeps at most `WINDOW_SIZE` (4) decoded ImageBitmaps in RAM/VRAM at any time,
 * immediately closing passed frames so 300-frame 1080p Ugoiras stay ~15-30 MiB
 * instead of exploding to 2+ GiB.
 */
export function startUgoiraPlayback(
  bundle: UgoiraCompressedBundle,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  callbacks: MotionPlaybackCallbacks = {}
): () => void {
  const frames = bundle.frames
  const total = frames.length
  const WINDOW_SIZE = Math.min(4, total)

  let stopped = false
  let raf = 0
  let currentIdx = 0
  let nextAt = 0
  let started = false
  let drawCount = 0

  const decoded = new Map<number, ImageBitmap>()
  const inflight = new Set<number>()

  const cleanup = () => {
    stopped = true
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    for (const bm of decoded.values()) safeClose(bm)
    decoded.clear()
    inflight.clear()
  }

  signal.addEventListener('abort', cleanup, { once: true })

  const requestDecode = (idx: number) => {
    if (stopped || signal.aborted || decoded.has(idx) || inflight.has(idx)) return
    inflight.add(idx)
    void createImageBitmap(frames[idx].blob)
      .then((bm) => {
        inflight.delete(idx)
        if (stopped || signal.aborted) {
          safeClose(bm)
          return
        }
        // Only keep if still inside active lookahead window
        const dist = (idx - currentIdx + total) % total
        if (started && dist >= WINDOW_SIZE && total > WINDOW_SIZE) {
          safeClose(bm)
          return
        }
        decoded.set(idx, bm)
      })
      .catch(() => {
        inflight.delete(idx)
      })
  }

  const refillWindow = (fromIdx: number) => {
    for (let k = 0; k < WINDOW_SIZE; k++) {
      requestDecode((fromIdx + k) % total)
    }
    if (total > WINDOW_SIZE) {
      for (const [k, bm] of decoded.entries()) {
        const dist = (k - fromIdx + total) % total
        if (dist >= WINDOW_SIZE) {
          decoded.delete(k)
          safeClose(bm)
        }
      }
    }
  }

  const paintFrame = (ctx: CanvasRenderingContext2D, idx: number, bm: ImageBitmap, now: number) => {
    if (canvas.width !== bm.width || canvas.height !== bm.height) {
      canvas.width = bm.width
      canvas.height = bm.height
      callbacks.onDimensions?.({ w: bm.width, h: bm.height })
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bm, 0, 0)
    drawCount += 1
    callbacks.onFrameAdvance?.(drawCount)
    nextAt = now + frames[idx].delay
  }

  void (async () => {
    try {
      if (total === 0) throw new Error('动图帧列表为空')
      const first = await createImageBitmap(frames[0].blob)
      if (stopped || signal.aborted) {
        safeClose(first)
        return
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        safeClose(first)
        return
      }
      decoded.set(0, first)
      currentIdx = 0
      started = true
      paintFrame(ctx, 0, first, performance.now())
      callbacks.onPlaying?.()
      if (total === 1) return

      refillWindow(1)

      const tick = (now: number) => {
        if (stopped || signal.aborted || !canvas.isConnected) {
          cleanup()
          return
        }
        if (now >= nextAt) {
          const nextIdx = (currentIdx + 1) % total
          const nextBm = decoded.get(nextIdx)
          if (nextBm) {
            if (total > WINDOW_SIZE) {
              const prevBm = decoded.get(currentIdx)
              if (prevBm && currentIdx !== nextIdx) {
                decoded.delete(currentIdx)
                safeClose(prevBm)
              }
            }
            currentIdx = nextIdx
            paintFrame(ctx, currentIdx, nextBm, now)
            refillWindow((currentIdx + 1) % total)
          } else {
            // Ensure next frame is queued; wait gracefully without busy-spinning decode
            requestDecode(nextIdx)
          }
        }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
    } catch (err) {
      if (!stopped && !signal.aborted) {
        callbacks.onError?.((err as Error)?.message || '无法解码动图')
      }
      cleanup()
    }
  })()

  return cleanup
}

function detectImageMime(bytes: Uint8Array, headerMime: string): string {
  if (bytes.length >= 6) {
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38
    ) {
      return 'image/gif'
    }
  }
  if (bytes.length >= 12) {
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp'
    }
  }
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'image/png'
    }
  }
  return headerMime || 'image/gif'
}

/**
 * Sliding-window animated image decoder for local & online GIF, APNG, and animated WebP.
 * Uses Chromium's native WebCodecs ImageDecoder (closing every VideoFrame right after draw)
 * and seamlessly falls back to a Blob `<img>` URL if ImageDecoder is unavailable or rejects.
 */
export function startAnimatedImagePlayback(opts: {
  url?: string
  blob?: Blob
  mimeHint?: string
  canvas: HTMLCanvasElement
  signal: AbortSignal
  onDimensions?: (dims: { w: number; h: number }) => void
  onPlaying?: () => void
  onFrameAdvance?: (drawCount: number) => void
  onFallbackImg: (blobUrl: string) => void
  onError?: (msg: string) => void
}): () => void {
  const {
    url,
    blob: inputBlob,
    mimeHint,
    canvas,
    signal,
    onDimensions,
    onPlaying,
    onFrameAdvance,
    onFallbackImg,
    onError,
  } = opts

  let stopped = false
  let raf = 0
  let decoder: WebCodecsImageDecoderInstance | null = null
  let fallbackBlobUrl: string | null = null
  const bufferedFrames = new Map<number, { frame: WebCodecsVideoFrame; delayMs: number }>()

  const cleanup = () => {
    stopped = true
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    for (const entry of bufferedFrames.values()) safeClose(entry.frame)
    bufferedFrames.clear()
    safeClose(decoder)
    decoder = null
    if (fallbackBlobUrl) {
      URL.revokeObjectURL(fallbackBlobUrl)
      fallbackBlobUrl = null
    }
  }

  signal.addEventListener('abort', cleanup, { once: true })

  void (async () => {
    try {
      let headerMime = (mimeHint || '').split(';')[0].trim().toLowerCase()
      let buf: ArrayBuffer
      if (inputBlob) {
        headerMime = headerMime || inputBlob.type.split(';')[0].trim().toLowerCase()
        buf = await inputBlob.arrayBuffer()
      } else if (url) {
        const res = await fetch(url, { signal })
        if (!res.ok) {
          let msg = res.status === 404 ? '动图原文件丢失' : '无法加载动图'
          try {
            const j = (await res.json()) as { error?: string }
            if (j?.error) msg = j.error
          } catch {
            // ignore
          }
          throw new Error(msg)
        }
        headerMime = (res.headers.get('Content-Type') || headerMime)
          .split(';')[0]
          .trim()
          .toLowerCase()
        buf = await res.arrayBuffer()
      } else {
        throw new Error('缺少动图数据源')
      }
      if (stopped || signal.aborted) return

      const bytes = new Uint8Array(buf)
      const mime = detectImageMime(bytes, headerMime)

      const triggerFallback = () => {
        if (stopped || signal.aborted) return
        fallbackBlobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }))
        onFallbackImg(fallbackBlobUrl)
      }

      const Ctor = getImageDecoderCtor()
      if (!Ctor) {
        triggerFallback()
        return
      }
      const supported = await Ctor.isTypeSupported(mime).catch(() => false)
      if (!supported || stopped || signal.aborted) {
        triggerFallback()
        return
      }

      try {
        const dec = new Ctor({ data: bytes, type: mime })
        decoder = dec
        await dec.tracks.ready
        if (stopped || signal.aborted) {
          cleanup()
          return
        }
        const track = dec.tracks.selectedTrack
        const frameCount = track?.frameCount || 0
        if (frameCount <= 0) {
          safeClose(dec)
          decoder = null
          triggerFallback()
          return
        }

        const ctx = canvas.getContext('2d')
        if (!ctx) {
          safeClose(dec)
          decoder = null
          triggerFallback()
          return
        }

        const normalizeDelay = (durationUs: number | null) => {
          const ms = durationUs && durationUs > 0 ? durationUs / 1000 : 0
          if (ms < 16) return mime === 'image/gif' ? 100 : 60
          return Math.min(ms, 5000)
        }

        const firstRes = await dec.decode({ frameIndex: 0 })
        if (stopped || signal.aborted) {
          safeClose(firstRes.image)
          cleanup()
          return
        }
        const f0 = firstRes.image
        const w = f0.displayWidth
        const h = f0.displayHeight
        if (w <= 0 || h <= 0) {
          safeClose(f0)
          safeClose(dec)
          decoder = null
          triggerFallback()
          return
        }

        canvas.width = w
        canvas.height = h
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(f0 as unknown as CanvasImageSource, 0, 0, w, h)
        const firstDelay = normalizeDelay(f0.duration)
        safeClose(f0)
        onDimensions?.({ w, h })
        onPlaying?.()
        let drawCount = 1
        onFrameAdvance?.(drawCount)

        if (frameCount === 1) {
          safeClose(dec)
          decoder = null
          return
        }

        const WINDOW = Math.min(3, frameCount)
        const inflight = new Set<number>()
        let currentIdx = 0
        let nextAt = performance.now() + firstDelay

        const queueFrame = (idx: number) => {
          if (stopped || signal.aborted || !decoder || bufferedFrames.has(idx) || inflight.has(idx)) {
            return
          }
          inflight.add(idx)
          void decoder
            .decode({ frameIndex: idx })
            .then(({ image }) => {
              inflight.delete(idx)
              if (stopped || signal.aborted) {
                safeClose(image)
                return
              }
              const dist = (idx - currentIdx + frameCount) % frameCount
              if (dist === 0 || dist > WINDOW) {
                safeClose(image)
                return
              }
              bufferedFrames.set(idx, {
                frame: image,
                delayMs: normalizeDelay(image.duration),
              })
            })
            .catch(() => {
              inflight.delete(idx)
            })
        }

        const refill = () => {
          for (let step = 1; step <= WINDOW; step++) {
            queueFrame((currentIdx + step) % frameCount)
          }
        }
        refill()

        const tick = (now: number) => {
          if (stopped || signal.aborted || !canvas.isConnected) {
            cleanup()
            return
          }
          if (now >= nextAt) {
            const nextIdx = (currentIdx + 1) % frameCount
            const ready = bufferedFrames.get(nextIdx)
            if (ready) {
              bufferedFrames.delete(nextIdx)
              ctx.clearRect(0, 0, canvas.width, canvas.height)
              ctx.drawImage(
                ready.frame as unknown as CanvasImageSource,
                0,
                0,
                canvas.width,
                canvas.height
              )
              safeClose(ready.frame)
              currentIdx = nextIdx
              drawCount += 1
              onFrameAdvance?.(drawCount)
              nextAt = now + ready.delayMs
              refill()
            } else {
              queueFrame(nextIdx)
            }
          }
          raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
      } catch {
        safeClose(decoder)
        decoder = null
        triggerFallback()
      }
    } catch (err) {
      if (!stopped && !signal.aborted && (err as Error)?.name !== 'AbortError') {
        onError?.((err as Error)?.message || '无法加载动图')
      }
    }
  })()

  return cleanup
}
