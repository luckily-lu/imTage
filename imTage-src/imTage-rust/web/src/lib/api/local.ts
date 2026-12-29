import { apiJson, apiPost, buildEndpoint } from './client'
import type {
  FoldersCatalog,
  LocalPage,
  LocalPhoto,
  LocalSort,
  TagCatalog,
  TagChip,
} from './types'
import { randomKey } from '@/lib/utils'

export function photoPath(id: string): string {
  return `/v1/photos/${encodeURIComponent(id)}`
}

export function thumbUrl(id: string, version?: number): string {
  return `${photoPath(id)}/thumb?v=${encodeURIComponent(version || 0)}`
}

export function previewUrl(id: string, version?: number): string {
  return `${photoPath(id)}/preview?v=${encodeURIComponent(version || 0)}`
}

export function hdPreviewUrl(id: string, version?: number): string {
  return `${photoPath(id)}/preview?v=${encodeURIComponent(version || 0)}&tier=hd`
}

export function tileUrl(
  id: string,
  version: number | undefined,
  d: 1 | 2 | 4 | 8 | 16,
  tx: number,
  ty: number
): string {
  return `${photoPath(id)}/tiles/${d}/${tx}_${ty}?v=${encodeURIComponent(version || 0)}`
}

export function originalUrl(id: string, version?: number): string {
  return `${photoPath(id)}/original?v=${encodeURIComponent(version || 0)}`
}

export interface RegionRect {
  x: number
  y: number
  w: number
  h: number
  d?: number
  outW?: number
  outH?: number
}

export function regionUrl(
  id: string,
  version: number | undefined,
  rect: RegionRect
): string {
  const params: Record<string, string | number | undefined> = {
    v: version || 0,
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    w: Math.round(rect.w),
    h: Math.round(rect.h),
  }
  if (rect.d !== undefined) {
    params.d = Math.round(rect.d)
  }
  if (rect.outW !== undefined) {
    params.outW = Math.round(rect.outW)
  }
  if (rect.outH !== undefined) {
    params.outH = Math.round(rect.outH)
  }
  return buildEndpoint(`${photoPath(id)}/region`, params)
}

export function normalizeLocalPhoto(raw: Record<string, unknown>, existing?: LocalPhoto): LocalPhoto {
  const ver = Number(raw.version) || 0
  if (existing && existing.version > ver) return existing
  const id = String(raw.id || existing?.id || '')
  const coverId = String(raw.coverId || id)
  const tv = Number(raw.thumbnailVersion) || 0
  const rawPageCount = Number(raw.pageCount ?? raw.total ?? existing?.pageCount ?? 1)
  const pageCount = Number.isFinite(rawPageCount) && rawPageCount > 0 ? Math.floor(rawPageCount) : 1
  const rawArtist = raw.artist ?? raw.author ?? existing?.artist
  const artist = typeof rawArtist === 'string' && rawArtist.trim() ? rawArtist.trim() : undefined
  const merged = {
    ...(existing || {}),
    ...raw,
    id,
    coverId,
    name: String(raw.name || existing?.name || ''),
    title: String(raw.title || raw.name || existing?.title || ''),
    folder: String(raw.folder || existing?.folder || ''),
    folderId: String(raw.folderId || existing?.folderId || ''),
    artist,
    pageCount,
    totalPages: pageCount,
    width: Number(raw.width) || existing?.width || 1,
    height: Number(raw.height) || existing?.height || 1,
    bytes: Number(raw.bytes) || existing?.bytes || 0,
    format: String(raw.format || existing?.format || ''),
    animated: Boolean(raw.animated ?? existing?.animated),
    favorite: Boolean(raw.favorite),
    trashed: Boolean(raw.trashed),
    version: ver,
    importedAt: Number(raw.importedAt) || existing?.importedAt || 0,
    thumbnailVersion: tv,
    src: thumbUrl(coverId, tv),
    previewSrc: previewUrl(coverId, tv),
    originalSrc: originalUrl(coverId, tv),
  } as LocalPhoto
  if (existing && existing.version !== ver) {
    merged.detailsVersion = undefined
  }
  return merged
}

export interface LocalPhotoQueryParams {
  page: LocalPage
  sort: LocalSort
  query: string
  nameOnly?: boolean
  scopeFolder: string
  include: TagChip[]
  exclude: TagChip[]
  randomSeed: string
  cursor?: string | null
  limit?: number
  anchor?: string
  previous?: string
  atRevision?: number
}

export function buildPhotoParams(q: LocalPhotoQueryParams): Record<string, string | number | undefined> {
  const params: Record<string, string | number | undefined> = {
    sort: q.page === 'trash' ? 'recycled' : q.sort,
    limit: q.limit ?? 96,
  }
  if (q.query.trim()) {
    params.q = q.query.trim()
    if (q.nameOnly) params.nameOnly = 'true'
  }
  if (q.scopeFolder) params.folder = q.scopeFolder
  if (q.include.length) params.include = q.include.map((t) => t.id).join(',')
  if (q.exclude.length) params.exclude = q.exclude.map((t) => t.id).join(',')
  if (q.page === 'favorites') params.favorites = 'true'
  if (q.page === 'trash') params.trash = 'true'
  if (q.sort === 'random' && q.page !== 'trash' && q.randomSeed) params.seed = q.randomSeed
  if (q.cursor) params.cursor = q.cursor
  if (q.anchor) params.anchor = q.anchor
  if (q.previous) params.previous = q.previous
  if (q.atRevision !== undefined) params.atRevision = q.atRevision
  return params
}

export interface PhotosPageResult {
  items: LocalPhoto[]
  nextCursor: string | null
  revision: number
  seed?: string
  anchored?: boolean
  hasPrevious?: boolean
}

export async function fetchLocalPhotos(
  q: LocalPhotoQueryParams,
  signal?: AbortSignal
): Promise<PhotosPageResult> {
  const params = buildPhotoParams(q)
  const raw = await apiJson<{
    items: Record<string, unknown>[]
    nextCursor?: string | null
    revision?: number
    seed?: string
    anchored?: boolean
    hasPrevious?: boolean
  }>(buildEndpoint('/v1/photos', params), { signal })

  return {
    items: (raw.items || []).map((row) => normalizeLocalPhoto(row)),
    nextCursor: raw.nextCursor || null,
    revision: Number(raw.revision) || 0,
    seed: raw.seed,
    anchored: raw.anchored,
    hasPrevious: raw.hasPrevious,
  }
}

export async function fetchLocalPhotoCount(
  q: LocalPhotoQueryParams,
  signal?: AbortSignal
): Promise<{ count: number; exact?: boolean; revision?: number }> {
  const params = buildPhotoParams(q)
  delete params.sort
  delete params.seed
  delete params.cursor
  delete params.limit
  delete params.anchor
  delete params.previous
  delete params.atRevision
  return apiJson(buildEndpoint('/v1/photos/count', params), { signal })
}

export async function fetchLocalPhotoDetail(
  id: string,
  signal?: AbortSignal
): Promise<LocalPhoto> {
  const raw = await apiJson<Record<string, unknown>>(photoPath(id), { signal })
  const photo = normalizeLocalPhoto(raw)
  photo.tagRecords = Array.isArray(raw.tags) ? (raw.tags as LocalPhoto['tagRecords']) : []
  photo.categoryOrder = Array.isArray(raw.categoryOrder) ? (raw.categoryOrder as string[]) : undefined
  photo.detailsVersion = photo.version
  return photo
}

export async function fetchLocalTags(
  opts: {
    q?: string
    folder?: string
    bookmarked?: boolean
    category?: string
    subcategory?: string
    sort?: 'count' | 'name'
    limit?: number
    offset?: number
    include?: TagChip[]
    exclude?: TagChip[]
    favorites?: boolean
    trash?: boolean
    scopeQ?: string
  },
  signal?: AbortSignal
): Promise<TagCatalog> {
  const params: Record<string, string | number | undefined> = {
    sort: opts.sort === 'name' ? 'name' : 'count',
    limit: opts.limit ?? 240,
    offset: opts.offset ?? 0,
  }
  if (opts.q?.trim()) params.q = opts.q.trim()
  if (opts.folder) params.folder = opts.folder
  if (opts.bookmarked) params.bookmarked = 'true'
  if (!opts.bookmarked && opts.category) params.category = opts.category
  if (!opts.bookmarked && opts.subcategory) params.subcategory = opts.subcategory
  if (opts.include?.length) params.include = opts.include.map((t) => t.id).join(',')
  if (opts.exclude?.length) params.exclude = opts.exclude.map((t) => t.id).join(',')
  if (opts.favorites) params.favorites = 'true'
  if (opts.trash) params.trash = 'true'
  if (opts.scopeQ?.trim()) params.scopeQ = opts.scopeQ.trim()
  return apiJson<TagCatalog>(buildEndpoint('/v1/tags', params), { signal })
}

export async function fetchLocalFolders(
  opts: { q?: string } = {},
  signal?: AbortSignal
): Promise<FoldersCatalog> {
  const params: Record<string, string | undefined> = {}
  if (opts.q?.trim()) params.q = opts.q.trim()
  return apiJson<FoldersCatalog>(buildEndpoint('/v1/folders', params), { signal })
}

export interface ActionItemOutcome {
  id: string
  ok: boolean
  version?: number
  error?: string
  undoPages?: unknown
}

export interface ActionApplyResult {
  succeeded: Array<LocalPhoto & { undoPages?: unknown }>
  failed: string[]
  revision?: number
  previousRevision?: number
}

export interface LocalActionOptions {
  value?: unknown
  tag?: string
  confirmed?: boolean
  [key: string]: unknown
}

export async function applyLocalAction(
  action:
    | 'favorite'
    | 'trash'
    | 'restore'
    | 'system_recycle'
    | 'tag_add'
    | 'tag_clear'
    | 'tag_block',
  records: LocalPhoto[],
  options: LocalActionOptions = {}
): Promise<ActionApplyResult> {
  const succeeded: Array<LocalPhoto & { undoPages?: unknown }> = []
  const failed: string[] = []
  let revision: number | undefined
  let previousRevision: number | undefined

  for (let offset = 0; offset < records.length; offset += 500) {
    const chunk = records.slice(offset, offset + 500)
    const versions = Object.fromEntries(chunk.map((row) => [row.id, row.version]))
    const payload = {
      action,
      ids: chunk.map((row) => row.id),
      versions,
      ...options,
    }
    const res = await apiPost<{
      items: ActionItemOutcome[]
      revision?: number
      previousRevision?: number
    }>('/v1/actions', payload, { idempotencyKey: randomKey(), retryOn5xx: true })

    if (offset === 0) previousRevision = res.previousRevision
    revision = res.revision
    const outcomes = new Map((res.items || []).map((it) => [it.id, it]))
    for (const row of chunk) {
      const o = outcomes.get(row.id)
      if (o?.ok) {
        succeeded.push({
          ...row,
          version: o.version ?? row.version,
          undoPages: o.undoPages,
        })
      } else {
        failed.push(o?.error || '主机未确认该项操作')
      }
    }
  }

  return { succeeded, failed, revision, previousRevision }
}

export async function applyBookmarkTag(
  record: { id: string; version?: number; bookmarked?: boolean }
): Promise<void> {
  const { id: tag, version } = record
  if (!Number.isInteger(version)) throw new Error('标签版本缺失，请刷新后重试')
  const res = await apiPost<{ items: ActionItemOutcome[] }>(
    '/v1/actions',
    { action: 'bookmark', tag, value: !record.bookmarked, versions: { [tag]: version } },
    { idempotencyKey: randomKey() }
  )
  const result = res.items?.find((it) => it.id === tag)
  if (!result?.ok) throw new Error(result?.error || '主机未确认收藏操作')
}

export async function fetchLocalArtworkPages(workId: number | string): Promise<{
  pages?: Array<{
    id: string
    page: number
    version: number
    recycled: number
    favorite: boolean
    width: number
    height: number
    thumbnailVersion: number
    name: string
    bytes: number
    format: string
    animated?: boolean
    missing: boolean
  }>
}> {
  return apiPost('/v1/admin/artwork', { op: 'pages', workId: Number(workId) })
}
