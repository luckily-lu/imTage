import { onlineMotionUrl, onlineUgoiraUrl } from '@/lib/api/online'
import type { OnlineWork } from '@/lib/api/types'

export interface UgoiraCompressedFrame {
  blob: Blob
  delay: number
}

export interface UgoiraCompressedBundle {
  frames: UgoiraCompressedFrame[]
  mime: string
}

interface RefCountedUgoira {
  bundle: UgoiraCompressedBundle
  bytes: number
  refs: number
}

interface RefCountedBlob {
  url: string
  blob: Blob
  mime: string
  refs: number
}

const UGOIRA_CACHE_MAX = 6
const UGOIRA_CACHE_MAX_BYTES = 48 * 1024 * 1024
const MOTION_BLOB_CACHE_MAX = 12

const ugoiraCache = new Map<string, RefCountedUgoira>()
let ugoiraCacheBytes = 0
const motionBlobCache = new Map<string, RefCountedBlob>()

function evictUgoiraIfNeeded() {
  if (ugoiraCache.size <= UGOIRA_CACHE_MAX && ugoiraCacheBytes <= UGOIRA_CACHE_MAX_BYTES) return
  for (const [key, entry] of ugoiraCache.entries()) {
    if (ugoiraCache.size <= UGOIRA_CACHE_MAX && ugoiraCacheBytes <= UGOIRA_CACHE_MAX_BYTES) break
    if (entry.refs <= 0) {
      ugoiraCache.delete(key)
      ugoiraCacheBytes = Math.max(0, ugoiraCacheBytes - entry.bytes)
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

function makeUgoiraRelease(entry: RefCountedUgoira): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refs = Math.max(0, entry.refs - 1)
    evictUgoiraIfNeeded()
  }
}

async function readResponseError(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string }
    if (data?.error && typeof data.error === 'string') return data.error
  } catch {
    // ignore non-json body
  }
  return fallback
}

/**
 * Fetches and caches ONLY the compressed Ugoira frame blobs (a few MiB).
 * Decoded GPU ImageBitmaps are managed on-demand in a 4-frame sliding window
 * by `playUgoiraSlidingWindow` in `motionDecoder.ts`, keeping memory bounded.
 */
export async function acquireUgoiraCompressed(
  remote: string,
  signal?: AbortSignal
): Promise<{ bundle: UgoiraCompressedBundle; release: () => void }> {
  const existing = ugoiraCache.get(remote)
  if (existing) {
    ugoiraCache.delete(remote)
    ugoiraCache.set(remote, existing)
    existing.refs += 1
    return {
      bundle: existing.bundle,
      release: makeUgoiraRelease(existing),
    }
  }

  const res = await fetch(onlineUgoiraUrl(remote), { signal })
  if (!res.ok) {
    throw new Error(await readResponseError(res, '无法加载动图'))
  }
  const buf = await res.arrayBuffer()
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const view = new DataView(buf)
  if (buf.byteLength < 8) throw new Error('动图数据损坏')
  const headerLen = view.getUint32(0, true)
  if (4 + headerLen > buf.byteLength) throw new Error('动图头数据越界')
  const meta = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buf, 4, headerLen))
  ) as { mime: string; frames: Array<{ len: number; delay?: number }> }

  const mime = meta.mime || 'image/jpeg'
  let offset = 4 + headerLen
  const frames: UgoiraCompressedFrame[] = []
  for (const f of meta.frames) {
    const len = Number(f.len) || 0
    if (len <= 0 || offset + len > buf.byteLength) break
    frames.push({
      blob: new Blob([new Uint8Array(buf, offset, len)], { type: mime }),
      delay: Math.max(16, Number(f.delay) || 60),
    })
    offset += len
  }

  if (frames.length === 0) {
    throw new Error('动图帧列表为空')
  }

  const bundle: UgoiraCompressedBundle = { frames, mime }
  const entry: RefCountedUgoira = { bundle, bytes: buf.byteLength, refs: 1 }
  ugoiraCache.set(remote, entry)
  ugoiraCacheBytes += buf.byteLength
  evictUgoiraIfNeeded()

  return {
    bundle,
    release: makeUgoiraRelease(entry),
  }
}

export async function acquireMotionBlobUrl(
  motionHandle: string,
  signal?: AbortSignal
): Promise<{ url: string; blob: Blob; mime: string; release: () => void }> {
  const existing = motionBlobCache.get(motionHandle)
  if (existing) {
    motionBlobCache.delete(motionHandle)
    motionBlobCache.set(motionHandle, existing)
    existing.refs += 1
    let released = false
    return {
      url: existing.url,
      blob: existing.blob,
      mime: existing.mime,
      release: () => {
        if (released) return
        released = true
        existing.refs = Math.max(0, existing.refs - 1)
        evictMotionBlobIfNeeded()
      },
    }
  }

  const res = await fetch(onlineMotionUrl(motionHandle), { signal })
  if (!res.ok) {
    throw new Error(await readResponseError(res, '无法加载动图媒体'))
  }
  const mime = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase()
  const blob = await res.blob()
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const url = URL.createObjectURL(blob)
  const entry: RefCountedBlob = { url, blob, mime: mime || blob.type || '', refs: 1 }
  motionBlobCache.set(motionHandle, entry)
  evictMotionBlobIfNeeded()

  let released = false
  return {
    url,
    blob,
    mime: entry.mime,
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
  if (k === 'image' || k === 'gif' || k === 'webp' || k === 'png' || k === 'apng') return 'image'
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
