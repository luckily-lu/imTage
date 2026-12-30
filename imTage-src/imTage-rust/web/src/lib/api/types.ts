export interface LocalPhoto {
  id: string
  name: string
  title: string
  folder: string
  folderId: string
  width: number
  height: number
  bytes: number
  format: string
  animated?: boolean
  favorite: boolean
  pageFavorite?: boolean
  partialFavorite?: boolean
  trashed: boolean
  version: number
  importedAt: number
  thumbnailVersion: number
  score?: number | null
  // Multi-page artwork decoration from artworks::decorate
  workId?: number | string | null
  workKey?: string
  site?: string
  remote?: string
  coverId?: string
  pageCount?: number
  page?: number
  totalPages?: number
  artist?: string
  url?: string
  // Hydrated detail fields
  tagRecords?: PhotoTagRecord[]
  categoryOrder?: string[]
  detailsVersion?: number
  // Computed URLs
  src: string
  previewSrc: string
  originalSrc: string
}

export interface PhotoTagRecord {
  id: string
  name: string
  source: 'manual' | 'ai'
  score?: number | null
  bookmarked?: boolean
  version?: number
  category?: string
  blocked?: boolean
}

export interface TagChip {
  id: string
  cid?: string
  name: string
  raw?: string
  qualifier?: string
  kind?: string
  site?: string
  /** Explicit single-site restriction (NEVER set purely from provenance!). */
  siteScope?: OnlineSite | string | null
  /** Provenance only: which site the user clicked this tag from. */
  originSite?: OnlineSite | string
  originRaw?: string
  /** Per-condition hyponym expansion toggle (default false). */
  includeHyponyms?: boolean
  sites?: string[]
  siteTerms?: Record<string, string[]>
  hyponymCount?: number
}

export interface OnlineFilterGroup {
  items: TagChip[]
}

export interface GlobalExclusionRule {
  cid: string
  raw: string
  name: string
  siteScope?: OnlineSite | string | null
  includeHyponyms?: boolean
}

export interface OnlineQueryExpr {
  requiredGroups: Array<{
    items: Array<{
      cid?: string
      id?: string
      raw?: string
      name?: string
      siteScope?: string | null
      originSite?: string | null
      originRaw?: string | null
      includeHyponyms?: boolean
    }>
  }>
  excluded: Array<{
    cid?: string
    id?: string
    raw?: string
    name?: string
    siteScope?: string | null
    originSite?: string | null
    originRaw?: string | null
    includeHyponyms?: boolean
  }>
  freeTerms: string[]
  globalExcluded?: GlobalExclusionRule[]
}

export type OnlineSiteFeedStatusKind =
  | 'active'
  | 'missing_mapping'
  | 'scan_paused'
  | 'restricted'
  | 'cooling'
  | 'paused_budget'
  | 'duplicate_cursor_paused'
  | 'conflict'
  | 'exhausted'
  | 'error'

export interface OnlineSiteStatusEntry {
  site: OnlineSite
  status: OnlineSiteFeedStatusKind
  matchedGroups?: number
  totalGroups?: number
  coverageReason?: string
  filteredBy?: string[]
  reason?: string
  missingCids?: string[]
  executedBranches?: string[]
  incompletePending?: number
  nextRetryAt?: number | null
}

export interface TagCatalogItem {
  id: string
  version?: number
  name: string
  raw?: string
  count: number
  bookmarked?: boolean
  coverId?: string
  thumbnailVersion?: number
  category?: string
  subcategory?: string
}

export interface TagCategoryNode {
  id: string
  name: string
  count: number
  coverId?: string
  thumbnailVersion?: number
  children?: TagCategoryNode[]
}

export interface TagCatalog {
  totalTags: number
  total: number
  hasMore: boolean
  revision?: number
  tree?: TagCategoryNode[]
  bookmarks?: TagCatalogItem[]
  categories?: TagCategoryNode[]
  items: TagCatalogItem[]
}

export interface FolderItem {
  id: string
  name: string
  path?: string
  fullPath?: string
  count: number
  coverId?: string
  thumbnailVersion?: number
  sourceId?: string
}

export interface FoldersCatalog {
  items: FolderItem[]
  revision?: number
}

export type LocalPage = 'photos' | 'folders' | 'favorites' | 'trash'
export type OnlineTab = 'discover' | 'rank' | 'favorites' | 'history'
export type LocalSort = 'latest' | 'fit' | 'random'
export type OnlineSort = '' | 'latest' | 'popular' | 'random'
export type DensityPreset = 'large' | 'standard' | 'small'
export type RankPeriod = 'day' | 'week' | 'month'
export type OnlineSite = 'pixiv' | 'danbooru' | 'yandere' | 'safebooru'
export type RatingTier = 'general' | 'r18' | 'r18g'

export interface OnlineRelatedTarget {
  site: OnlineSite
  remote: string
  title: string
  parentId?: number
  hasChildren?: boolean
  relatedTags?: string[]
}

export interface OnlineBookmarkedTag {
  id: string
  cid?: string
  raw: string
  name: string
  site?: string
  siteScope?: string | null
  qualifier?: string
  category?: string
}

export interface OnlineConfig {
  consent?: boolean
  root?: string
  defaultRoot?: string
  disabled?: string[]
  ratings?: RatingTier[]
  rating?: string
  ai?: '' | 'exclude' | 'only'
  thumbQuality?: 'hd' | 'standard'
  hoverMotion?: boolean
  route?: '' | 'direct' | 'custom' | 'nosni'
  proxy?: string
  proxySet?: boolean
  mirror?: string
  excludedTags?: string[]
  excludedTagRules?: GlobalExclusionRule[]
  bookmarkedTags?: OnlineBookmarkedTag[]
  pixiv?: boolean
  pixivWeb?: boolean
  pixivUser?: string
  pixivUserId?: string
  pixivAccountPremium?: boolean | null
  pixivPremium?: boolean
  pixivPopularOrder?: 'popular_desc' | 'popular_male_desc' | 'popular_female_desc'
  pixivMinBookmarks?: number
  pixivSearchDuration?:
    | ''
    | 'within_last_day'
    | 'within_last_week'
    | 'within_last_month'
    | 'within_last_half_year'
    | 'within_last_year'
  danbooru?: boolean
  danbooruUser?: string
  oauth?: boolean
}

export interface OnlineWorkPage {
  page: number
  width: number
  height: number
  thumb?: string
  preview?: string | null
  sample?: string
  original?: string | null
  hd?: string
}

export interface OnlineWork {
  site: OnlineSite
  remote: string
  title?: string
  author?: string
  artist?: string
  artistId?: string | number
  artistTag?: string
  parentId?: number
  hasChildren?: boolean
  width: number
  height: number
  rating?: RatingTier | string
  gore?: boolean
  ai?: boolean
  contentBadge?: '' | 'R18' | 'R18G' | string
  sanity?: number
  animated?: boolean
  motion?: string | null
  motionKind?: string
  motionKey?: string
  thumb?: string | null
  thumbFallback?: string | null
  localThumbUrl?: string
  localPreviewUrl?: string
  localOriginalUrl?: string
  preview?: string
  sample?: string
  original?: string
  url?: string
  total?: number
  pageCount?: number
  pages?: OnlineWorkPage[]
  tags?: Array<
    | string
    | {
        id?: string
        cid?: string
        raw?: string
        name?: string
        qualifier?: string
        kind?: string
        category?: string
        source?: string
        sites?: string[]
        siteTerms?: Record<string, string[]>
        hyponymCount?: number
      }
  >
  tagsComplete?: boolean
  siteTags?: string[]
  categoryOrder?: string[]
  popularity?: number
  score?: number
  recScore?: number
  time?: number
  createdAt?: string | number
  // Local archived status overlay
  saved?: boolean
  savedPages?: number[]
  favorite?: boolean
  partialFavorite?: boolean
  localWorkId?: number
  localPhotoId?: string
  localCoverId?: string
  localThumbVersion?: number
}

export interface OnlineTagItem {
  cid?: string
  id: string
  raw: string
  name: string
  qualifier?: string
  kind?: string
  site?: string
  count?: number
  category?: string
  sites?: string[]
  siteTerms?: Record<string, string[]>
  hyponymCount?: number
  mappingStatus?: 'verified' | 'partial' | 'native_only' | string
  coverSite?: string
  thumb?: string | null
  thumbFallback?: string | null
  excluded?: boolean
  bookmarked?: boolean
}

export interface OnlineRelatedTagItem extends OnlineTagItem {
  cid: string
  resultSites: OnlineSite[]
  hitCount: number
  score: number
  narrowing: boolean
  coverWorkKey?: string
}

export interface TagCover {
  thumb: string
  fallback?: string | null
  site?: string
}

export interface DownloadTask {
  id: string
  site: string
  remote: string
  title?: string
  artist?: string
  state: 'queued' | 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'cancelled' | string
  total: number
  done: number
  failed: number
  skipped?: number
  error?: string
  thumb?: string
  pages?: number[]
  heart?: boolean
  createdAt?: number
  updatedAt?: number
}

export interface AdminSource {
  id: string
  label: string
  path: string
  online: boolean
  scanning: boolean
  autoTag: boolean
  photoCount: number
  taggedCount: number
  pendingTagCount: number
  failedTagCount: number
  ignoredTagCount?: number
  trashCount: number
  missingReclaimableCount?: number
}

export interface ScanTask {
  id: string
  sourceId?: string
  label?: string
  path?: string
  state: string
  phase?: string
  total: number
  scanned: number
  imported: number
  restored?: number
  thumbs: number
  skipped: number
  failed: number
  error?: string
  errors?: Array<{ name?: string; path?: string; message?: string; error?: string }>
}

export interface AdminTasksResponse {
  items: ScanTask[]
  sources: AdminSource[]
  archived?: {
    photoCount: number
    taggedCount: number
    favoriteCount: number
  }
}

export interface AdminStatus {
  dataDir?: string
  photoCount?: number
  thumbBytes?: number
  previewBytes?: number
  activeScans?: number
  keepRunning?: boolean
  lanEnabled?: boolean
  lanUrls?: string[]
  devices?: Array<{ id: string; name?: string; lastSeen?: number; createdAt?: number }>
  missingCount?: number
  missingReclaimableCount?: number
  missingReclaimableBytes?: number
  missingCleanup?: {
    running?: boolean
    phase?: string
    totalPacks?: number
    processedPacks?: number
    clearedThumbs?: number
    reclaimedBytes?: number
  }
  tagging?: {
    state?: string
  }
}

export interface TaggingStatus {
  state: 'idle' | 'loading_model' | 'running' | 'stopping' | 'paused' | 'error' | string
  userPaused?: boolean
  workerRunning?: boolean
  clReady: boolean
  clDetails?: {
    model?: boolean
    consent?: boolean
    runtime?: boolean
    worker?: boolean
    backend?: string
  }
  scope?: string
  scopeLabel?: string
  lastError?: string
  current?: { id?: string; folder?: string; name: string; sourceId?: string } | null
  totals: {
    total: number
    tagged: number
    pending: number
    autoPending?: number
    scopePending?: number
    failed: number
    ignored?: number
  }
  session: {
    done?: number
    failed?: number
    startedAt?: number | null
    elapsedSeconds?: number
    ratePerSec?: number
    etaSeconds?: number | null
  }
  sources: Array<{
    id: string
    label: string
    path?: string
    autoTag: boolean
    total: number
    tagged: number
    pending: number
    failed: number
    ignored?: number
  }>
  recentErrors: Array<{ id?: string; name?: string; path?: string; message?: string; error?: string; at?: number }>
  ignoredItems?: Array<{ id?: string; name?: string; path?: string; message?: string; error?: string }>
}

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string | null
  hasUpdate: boolean
  ahead?: boolean
  noRelease: boolean
  repoUrl: string
  releaseUrl: string
  releaseName?: string
  publishedAt?: string
  notes?: string
  message?: string
}

export interface ViewerItem {
  key: string
  mode: 'local' | 'online'
  id: string
  title: string
  width: number
  height: number
  bytes?: number
  format?: string
  folder?: string
  artist?: string
  site?: OnlineSite
  remote?: string
  url?: string
  favorite: boolean
  partialFavorite?: boolean
  trashed?: boolean
  saved?: boolean
  animated?: boolean
  motionKind?: string
  motionKey?: string
  pageCount?: number
  page?: number
  thumbSrc: string
  previewSrc: string
  originalSrc: string
  localPhoto?: LocalPhoto
  onlineWork?: OnlineWork
}
