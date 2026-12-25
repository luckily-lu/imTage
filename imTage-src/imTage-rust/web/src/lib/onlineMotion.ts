import { onlineMotionUrl, onlineUgoiraUrl } from '@/lib/api/online'
import type { OnlineWork } from '@/lib/api/types'

export interface UgoiraFrame {
  bitmap: ImageBitmap
  delay: number
}

export interface UgoiraBundle {
  frames: UgoiraFrame[]
  width: number
  height: number
}

interface RefCountedUgoira {
  bundle: UgoiraBundle
  refs: number
  complete: boolean
  closed: boolean
}

interface RefCountedBlob {
  url: string
  refs: number
}

const UGOIRA_CACHE_MAX = 6
const MOTION_BLOB_CACHE_MAX = 12
const UGOIRA_INITIAL_FRAMES = 2

const ugoiraCache = new Map<string, RefCountedUgoira>()
const motionBlobCache = new Map<string, RefCountedBlob>()

function closeBundleBitmaps(bundle: UgoiraBundle) {
  for (const f of bundle.frames) {
    try {
      f.bitmap.close()
    } catch {
      // ignore
    }
  }
}

function nextAnimFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 16)
    }
  })
}

function evictUgoiraIfNeeded() {
  if (ugoiraCache.size <= UGOIRA_CACHE_MAX) return
  for (const [key, entry] of ugoiraCache.entries()) {
    if (ugoiraCache.size <= UGOIRA_CACHE_MAX) break
    if (entry.refs <= 0) {
      entry.closed = true
      ugoiraCache.delete(key)
      closeBundleBitmaps(entry.bundle)
    }
  }
}

function evictMotionBlobIfNeeded() {
  if (motionBlobCache.size <= MOTION_BLOB_CACHE_MAX) return
  for (const [key, entry] of motionBlobCache.entries()) {
    if (motionBlobCache.size <= MOTION_BLOB_CACHE_MAX) break
    if (entry.refs <= 0) {
      motionBlobCache.delete(key)
      try {
        URL.revokeObjectURL(entry.url)
      } catch {
        // ignore
      }
    }
  }
}

function makeUgoiraRelease(remote: string, entry: RefCountedUgoira): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refs = Math.max(0, entry.refs - 1)
    if (entry.refs === 0 && !entry.complete) {
      // Drop incomplete progressive bundles immediately when no consumer remains
      entry.closed = true
      if (ugoiraCache.get(remote) === entry) ugoiraCache.delete(remote)
      closeBundleBitmaps(entry.bundle)
    } else {
      evictUgoiraIfNeeded()
    }
  }
}

export async function acquireUgoiraFrames(
  remote: string,
  signal?: AbortSignal
): Promise<{ bundle: UgoiraBundle; release: () => void }> {
  const existing = ugoiraCache.get(remote)
  if (existing && !existing.closed) {
    ugoiraCache.delete(remote)
    ugoiraCache.set(remote, existing)
    existing.refs += 1
    return {
      bundle: existing.bundle,
      release: makeUgoiraRelease(remote, existing),
    }
  }

  const res = await fetch(onlineUgoiraUrl(remote), { signal })
  if (!res.ok) throw new Error('无法加载动图')
  const buf = await res.arrayBuffer()
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const view = new DataView(buf)
  const headerLen = view.getUint32(0, true)
  const meta = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buf, 4, headerLen))
  ) as { mime: string; frames: Array<{ len: number; delay?: number }> }

  let offset = 4 + headerLen
  const blobs: Array<{ blob: Blob; delay: number }> = []
  for (const f of meta.frames) {
    blobs.push({
      blob: new Blob([new Uint8Array(buf, offset, f.len)], { type: meta.mime || 'image/jpeg' }),
      delay: Math.max(16, Number(f.delay) || 60),
    })
    offset += f.len
  }

  if (blobs.length === 0) {
    throw new Error('动图帧列表为空')
  }

  // Time-sliced progressive decode: decode only the initial 2 frames before starting
  // playback (yielding between frames so a single rAF never spikes >16ms), then
  // stream the remaining frames at 1 frame per rAF into the live bundle.
  const initialCount = Math.min(UGOIRA_INITIAL_FRAMES, blobs.length)
  const decoded: UgoiraFrame[] = []
  try {
    for (let i = 0; i < initialCount; i++) {
      if (i > 0) await nextAnimFrame()
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const bitmap = await createImageBitmap(blobs[i].blob)
      if (signal?.aborted) {
        try {
          bitmap.close()
        } catch {
          // ignore
        }
        throw new DOMException('Aborted', 'AbortError')
      }
      decoded.push({ bitmap, delay: blobs[i].delay })
    }
  } catch (err) {
    for (const d of decoded) {
      try {
        d.bitmap.close()
      } catch {
        // ignore
      }
    }
    throw err
  }

  const bundle: UgoiraBundle = {
    frames: decoded,
    width: decoded[0].bitmap.width,
    height: decoded[0].bitmap.height,
  }
  const entry: RefCountedUgoira = {
    bundle,
    refs: 1,
    complete: initialCount >= blobs.length,
    closed: false,
  }
  ugoiraCache.set(remote, entry)
  evictUgoiraIfNeeded()

  if (!entry.complete) {
    void (async () => {
      for (let i = initialCount; i < blobs.length; i++) {
        await nextAnimFrame()
        if (entry.closed || entry.refs <= 0) return
        let bitmap: ImageBitmap
        try {
          bitmap = await createImageBitmap(blobs[i].blob)
        } catch {
          continue
        }
        if (entry.closed || entry.refs <= 0) {
          try {
            bitmap.close()
          } catch {
            // ignore
          }
          return
        }
        bundle.frames.push({ bitmap, delay: blobs[i].delay })
      }
      entry.complete = true
    })()
  }

  return {
    bundle,
    release: makeUgoiraRelease(remote, entry),
  }
}

export async function acquireMotionBlobUrl(
  motionHandle: string,
  signal?: AbortSignal
): Promise<{ url: string; release: () => void }> {
  const existing = motionBlobCache.get(motionHandle)
  if (existing) {
    motionBlobCache.delete(motionHandle)
    motionBlobCache.set(motionHandle, existing)
    existing.refs += 1
    let released = false
    return {
      url: existing.url,
      release: () => {
        if (released) return
        released = true
        existing.refs = Math.max(0, existing.refs - 1)
        evictMotionBlobIfNeeded()
      },
    }
  }

  const res = await fetch(onlineMotionUrl(motionHandle), { signal })
  if (!res.ok) throw new Error('无法加载动图媒体')
  const blob = await res.blob()
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const url = URL.createObjectURL(blob)
  const entry: RefCountedBlob = { url, refs: 1 }
  motionBlobCache.set(motionHandle, entry)
  evictMotionBlobIfNeeded()

  let released = false
  return {
    url,
    release: () => {
      if (released) return
      released = true
      entry.refs = Math.max(0, entry.refs - 1)
      evictMotionBlobIfNeeded()
    },
  }
}

export function normalizeMotionKind(
  motionKind?: string
): 'ugoira' | 'video' | 'image' | '' {
  const k = String(motionKind || '').toLowerCase()
  if (k === 'ugoira') return 'ugoira'
  if (k === 'video' || k === 'mp4' || k === 'webm') return 'video'
  if (k === 'image' || k === 'gif' || k === 'webp' || k === 'png') return 'image'
  return ''
}

const OL_GORE_TAGS = new Set([
  'r 18g',
  'r18g',
  'guro',
  'gore',
  'ryona',
  'snuff',
  'decapitation',
  'dismemberment',
  'amputation',
  'disembowelment',
  'evisceration',
  'necrophilia',
  'severed head',
  'beheading',
  'impaled',
  'cannibalism',
  'corpse',
  'dead body',
  'execution',
  'hanging',
  'torture',
  'entrails',
  'internal organs',
  'intestines',
  'bloodbath',
  'blood splatter',
  'extreme violence',
  'grotesque',
  'mutilation',
  'bisection',
  'flaying',
  'vivisection',
  'body horror',
  'eye trauma',
  'missing limb',
  'headless',
  'slit throat',
  'skewered',
  'laceration',
  'guts',
  'グロ',
  'グロテスク',
  'リョナ',
  '欠損',
  '四肢切断',
  '斬首',
  '斬首死体',
  '死体',
  '猟奇',
  '残酷',
  '内臓',
  '解体',
  '肢解',
  '断肢',
  '分尸',
  '斩首',
  '血腥',
  '猎奇',
  '尸体',
  '残酷描写',
  '尸奸',
  '尸体奸',
  '切割',
])

const OL_AI_TAGS = new Set([
  'ai generated',
  'ai assisted',
  'ai art',
  'ai illust',
  'ai illustration',
  'ai生成',
  'aiイラスト',
])

function normBadgeTag(raw?: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
}

export interface OnlineCardBadges {
  age: '' | 'R18' | 'R18G'
  ai: boolean
}

export function resolveOnlineBadges(work?: OnlineWork | null): OnlineCardBadges {
  if (!work) return { age: '', ai: false }
  let rating = String(work.rating || '').trim().toLowerCase()
  const backendBadge = String(work.contentBadge || '').trim()
  let gore = Boolean(work.gore) || backendBadge === 'R18G'
  let ai = Boolean(work.ai)

  if (backendBadge === 'R18' || backendBadge === 'questionable' || backendBadge === 'sensitive') {
    rating = 'explicit'
  }

  // Always scan tags for R18G / explicit R18 / AI so explicit tags override lower or unknown ratings
  if (
    !gore ||
    (rating !== 'explicit' &&
      rating !== 'r18' &&
      rating !== 'questionable' &&
      rating !== 'q' &&
      rating !== 'sensitive') ||
    !ai
  ) {
    const pools: Array<unknown> = []
    if (Array.isArray(work.siteTags) && work.siteTags.length > 0) {
      pools.push(...work.siteTags)
    }
    if (Array.isArray(work.tags) && work.tags.length > 0) {
      pools.push(...work.tags)
    }
    for (const entry of pools) {
      const vals =
        typeof entry === 'string'
          ? [entry]
          : entry && typeof entry === 'object'
            ? [
                (entry as { id?: string }).id,
                (entry as { raw?: string }).raw,
                (entry as { name?: string }).name,
              ]
            : []
      for (const v of vals) {
        const n = normBadgeTag(v)
        if (!n) continue
        const compact = n.replace(/\s+/g, '')
        if (!gore && (compact.includes('r18g') || OL_GORE_TAGS.has(n))) gore = true
        if (compact === 'r18' || compact === 'r18g') rating = 'explicit'
        if (!ai && OL_AI_TAGS.has(n)) ai = true
      }
    }
  }

  const age: '' | 'R18' | 'R18G' = gore
    ? 'R18G'
    : rating === 'explicit' ||
        rating === 'r18' ||
        rating === 'e' ||
        rating === 'questionable' ||
        rating === 'q' ||
        rating === 'sensitive'
      ? 'R18'
      : ''
  return { age, ai }
}
