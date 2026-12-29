import { apiJson, apiPost } from './client'
import type {
  AdminStatus,
  AdminTasksResponse,
  TaggingStatus,
  UpdateCheckResult,
} from './types'

export const adminApi = {
  getStatus: (signal?: AbortSignal) => apiJson<AdminStatus>('/v1/admin/status', { signal }),
  getTasks: (signal?: AbortSignal) => apiJson<AdminTasksResponse>('/v1/admin/tasks', { signal }),
  getTagging: (signal?: AbortSignal) => apiJson<TaggingStatus>('/v1/admin/tagging', { signal }),
  updateSettings: (patch: Record<string, unknown>) =>
    apiPost<AdminStatus>('/v1/admin/settings', patch),
  importFolder: (autoTag: boolean) =>
    apiPost<{ cancelled?: boolean; taskId?: string }>('/desktop/import-folder', { autoTag }),
  importDrop: (id: string, autoTag: boolean) =>
    apiPost<{ taskId?: string }>('/desktop/import-drop', { id, autoTag }),
  rescanAll: () => apiPost<{ queued?: number }>('/v1/admin/rescan', { all: true }),
  rescanSource: (sourceId: string, autoTag?: boolean) =>
    apiPost<{ queued?: number }>('/v1/admin/rescan', { sourceId, autoTag }),
  cancelTask: (payload: { taskId?: string; sourceId?: string }) =>
    apiPost('/v1/admin/tasks/cancel', payload),
  clearTaskHistory: () => apiPost<{ cleared: number }>('/v1/admin/tasks/clear', {}),
  updateSource: (payload: { sourceId: string; label?: string; autoTag?: boolean }) =>
    apiPost('/v1/admin/sources/update', payload),
  relocateSource: (sourceId: string) =>
    apiPost<{ cancelled?: boolean; unchanged?: boolean }>('/desktop/relocate-source', { sourceId }),
  removeSource: (sourceId: string) => apiPost('/v1/admin/sources/remove', { sourceId }),
  purgeArchived: () =>
    apiPost<{ purged: number }>('/v1/admin/archived/purge', { confirmed: true }),
  clearMissingThumbs: () =>
    apiPost<{
      clearedThumbs: number
      clearedPreviews: number
      reclaimedBytes: number
      skipped?: number
    }>('/v1/admin/thumbs/clear-missing', { confirmed: true }),
  clearThumbs: () =>
    apiPost<{ clearedThumbs?: number; reclaimedBytes?: number }>('/v1/admin/thumbs/clear', {
      confirmed: true,
    }),
  startTagging: (payload: { scope?: 'all'; sourceId?: string }) =>
    apiPost<TaggingStatus>('/v1/admin/tagging/start', payload),
  pauseTagging: () => apiPost<TaggingStatus>('/v1/admin/tagging/pause', {}),
  retryFailedTagging: (payload: { sourceId?: string } = {}) =>
    apiPost<TaggingStatus>('/v1/admin/tagging/retry-failed', payload),
  ignoreFailedTagging: (payload: { photoId?: string; sourceId?: string } = {}) =>
    apiPost<TaggingStatus>('/v1/admin/tagging/ignore-failed', payload),
  restoreIgnoredTagging: (
    payload: { photoId?: string; sourceId?: string; retry?: boolean } = {}
  ) => apiPost<TaggingStatus>('/v1/admin/tagging/restore-ignored', payload),
  retag: (payload: { sourceId?: string; confirmed: true }) =>
    apiPost<TaggingStatus>('/v1/admin/tagging/retag', payload),
  generatePairCode: () =>
    apiPost<{ code: string; expiresAt: number; url?: string }>('/v1/admin/pair-code', {}),
  revokeDevice: (deviceId: string) => apiPost('/v1/admin/revoke', { deviceId }),
  openFolder: (payload: { target?: 'dataDir' | 'onlineRoot'; sourceId?: string; photoId?: string }) =>
    apiPost('/desktop/open-folder', payload),
  openUrl: (url: string) => apiPost('/desktop/open-url', { url }),
  checkUpdate: () => apiPost<UpdateCheckResult>('/desktop/check-update', {}),
}
