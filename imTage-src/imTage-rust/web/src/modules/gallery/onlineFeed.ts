import { ONLINE_SITES, type onlineApi } from '@/lib/api/online'
import type { OnlineSite, OnlineSiteStatusEntry, OnlineWork } from '@/lib/api/types'

type FeedPage = Awaited<ReturnType<typeof onlineApi.feed>>

export interface SiteFeedBucket extends OnlineSiteStatusEntry {
  page: number
  cursor: string | number | null
  done: boolean
  failStreak?: number
  emptyPages?: number
  buffered?: OnlineWork[]
}

export function newBucket(site: OnlineSite): SiteFeedBucket {
  return { site, page: 1, cursor: null, done: false, status: 'active' }
}

export function applyPage(b: SiteFeedBucket, res: FeedPage, loggedIn: boolean) {
  const more = res.more ?? Boolean(res.nextCursor)
  b.status = res.siteStatus || (res.unsupported ? 'restricted' : res.error ? 'error' : more ? 'active' : 'exhausted')
  b.reason = res.siteReason || res.error || (res.unsupported
    ? b.site === 'safebooru' ? '仅提供全年龄作品，当前分级已排除全年龄'
      : b.site === 'pixiv' && !loggedIn ? '此功能需要登录 Pixiv' : '当前图源不支持此操作'
    : undefined)
  b.filteredBy = res.filteredBy
  b.missingCids = res.missingCids
  b.executedBranches = res.executedBranches
  b.incompletePending = res.incompletePending
  b.matchedGroups = res.matchedGroups ?? b.matchedGroups
  b.totalGroups = res.totalGroups ?? b.totalGroups
  b.coverageReason = res.coverageReason ?? b.coverageReason
  const cooling = b.status === 'cooling'
  b.failStreak = cooling && !res.items?.length ? (b.failStreak || 0) + 1 : 0
  b.nextRetryAt = cooling ? Math.max(Date.now() + 1000, res.nextRetryAt ? res.nextRetryAt * 1000 : Date.now() + 8000) : undefined
  b.done = !cooling && (!more || !!res.done || !!res.unsupported ||
    ['conflict', 'missing_mapping', 'duplicate_cursor_paused', 'error'].includes(b.status))
  // A cooldown before dispatch has consumed neither a page nor its cursor.
  b.page = res.nextPage ?? (cooling ? b.page : b.page + 1)
  b.cursor = res.nextCursor ?? (cooling ? b.cursor : null)
}

export function failPage(b: SiteFeedBucket, error: unknown) {
  const message = (error as Error)?.message || '图源请求失败'
  const cooling = /冷却|429|503/.test(message)
  b.failStreak = (b.failStreak || 0) + 1
  b.done = !cooling && (/\b(400|401|403|404|422)\b|需要登录/.test(message) || b.failStreak >= 3)
  b.status = cooling ? 'cooling' : 'error'
  b.reason = /401|需要登录/.test(message) ? '需要登录或重新授权'
    : /403/.test(message) ? '站点拒绝访问（HTTP 403）'
    : /422/.test(message) ? '站点不接受当前查询，请减少标签或更换排序'
    : /timeout|timed out|超时/i.test(message) ? '图源响应超时' : message
  const seconds = Number(message.match(/(\d+)\s*秒后/)?.[1])
  b.nextRetryAt = b.done ? undefined : Date.now() + (seconds || (cooling ? 8 : 2 ** b.failStreak)) * 1000
}

// Count only pages that could make progress. A slow or throttled source must
// never exhaust the scan allowance of a different one.
export function noteYield(b: SiteFeedBucket, freshCount: number) {
  if (freshCount) b.emptyPages = 0
  if (freshCount || b.done || b.nextRetryAt) return
  b.emptyPages = (b.emptyPages || 0) + 1
  if (b.emptyPages >= 12) {
    b.done = true
    b.status = 'scan_paused'
    b.reason = '连续 12 轮没有新匹配，已暂停。可放宽条件或从当前位置继续。'
  } else if (b.emptyPages > 2) {
    b.status = 'paused_budget'
    b.nextRetryAt = Date.now() + Math.min(6000, 500 * 2 ** (b.emptyPages - 3))
  }
}

export function workUid(w: { site: string; remote: string }): string {
  return `${w.site}-${w.remote}`
}

// If a new mapping changed a site's verification rules, discard only that
// site's stale results. They must never be counted as fully verified matches.
export function changedCoverage(before: SiteFeedBucket[], after: SiteFeedBucket[]) {
  const reset = new Set<OnlineSite>()
  for (const next of after) {
    const old = before.find((b) => b.site === next.site)
    if (old?.matchedGroups && next.matchedGroups !== undefined && next.matchedGroups !== old.matchedGroups) {
      reset.add(next.site)
      next.buffered = []
    }
  }
  return reset
}

function countsBySite(items: OnlineWork[]) {
  const counts = new Map<OnlineSite, number>()
  for (const work of items) counts.set(work.site, (counts.get(work.site) || 0) + 1)
  return counts
}

function coverageTiers(buckets: SiteFeedBucket[], items: OnlineWork[]) {
  const counts = countsBySite(items)
  const groups = new Map<number, SiteFeedBucket[]>()
  for (const b of buckets) {
    if (!b.matchedGroups) continue
    const tier = groups.get(b.matchedGroups) || []
    tier.push(b)
    groups.set(b.matchedGroups, tier)
  }
  return [...groups.entries()].sort(([a], [b]) => b - a).map(([weight, sites]) => ({
    weight, sites, counts,
    shown: sites.reduce((sum, s) => sum + (counts.get(s.site) || 0), 0),
  }))
}

// A tier shares its quota across all sites at that coverage. Keep the unused
// tail for the next page, including across tab switches. Never re-sort the wall.
export function takeWeighted(
  buckets: SiteFeedBucket[],
  incoming: { site: OnlineSite; items: OnlineWork[] }[],
  existing: OnlineWork[]
): OnlineWork[] {
  const seen = new Set(existing.map(workUid))
  const out: OnlineWork[] = []
  for (const b of buckets) {
    const page = incoming.find((x) => x.site === b.site)
    b.buffered = [...(b.buffered || []), ...(page?.items || [])].filter((work) => {
      const key = workUid(work)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }
  const tiers = coverageTiers(buckets, existing)
  const lead = tiers.find((t) => t.shown || t.sites.some((b) => b.buffered?.length ||
    (!b.done && (b.status === 'active' || b.status === 'paused_budget'))))
  if (!lead) return out
  const positions = new Map<OnlineSite, number>()
  for (;;) {
    let emitted = false
    for (const t of tiers) {
      if (t !== lead && t.shown >= Math.ceil(lead.shown * t.weight / lead.weight)) continue
      const next = t.sites.filter((b) => (positions.get(b.site) || 0) < (b.buffered?.length || 0))
        .sort((a, b) => (t.counts.get(a.site) || 0) - (t.counts.get(b.site) || 0))[0]
      if (!next) continue
      const pos = positions.get(next.site) || 0
      out.push(next.buffered![pos])
      positions.set(next.site, pos + 1)
      t.counts.set(next.site, (t.counts.get(next.site) || 0) + 1)
      t.shown++
      emitted = true
    }
    if (!emitted) break
  }
  for (const b of buckets) b.buffered = b.buffered?.slice(positions.get(b.site) || 0)
  return out
}

export function fetchable(buckets: SiteFeedBucket[], items: OnlineWork[]) {
  const tiers = coverageTiers(buckets, items)
  const lead = tiers.find((t) => t.shown > 0)
  return buckets.filter((b) => {
    if (b.done || b.buffered?.length || b.matchedGroups === 0) return false
    if (!lead || !b.matchedGroups || b.matchedGroups >= lead.weight) return true
    const tier = tiers.find((t) => t.weight === b.matchedGroups)!
    return tier.shown < Math.ceil(lead.shown * tier.weight / lead.weight) ||
      (lead.sites.some((s) => !s.done && !s.nextRetryAt) && !tier.sites.some((s) => s.buffered?.length))
  })
}

export function isRetryable(st: OnlineSiteStatusEntry) {
  return st.status === 'scan_paused' || st.status === 'duplicate_cursor_paused' ||
    (st.status === 'error' && !st.nextRetryAt)
}

export function statusText(st: OnlineSiteStatusEntry) {
  const time = st.nextRetryAt && new Date(st.nextRetryAt).toLocaleTimeString('zh-CN', { hour12: false })
  if (st.status === 'cooling' || (st.status === 'error' && time)) {
    return `${st.reason || '请求受限'}，${time || '稍后'} 自动重试`
  }
  return st.reason || st.coverageReason || ''
}

export function emptyFeedMessage(entries: OnlineSiteStatusEntry[], filtered: boolean) {
  const conflict = entries.find((s) => s.status === 'conflict')
  if (conflict) return conflict.reason || '包含与排除条件冲突，请调整筛选'
  if (entries.some((s) => ['active', 'paused_budget'].includes(s.status))) {
    return '暂未找到匹配作品，正在自动查找更早的作品…'
  }
  const waiting = entries.find((s) => s.nextRetryAt)
  if (waiting) return `${ONLINE_SITES[waiting.site]} ${statusText(waiting)}`
  if (entries.some((s) => s.status === 'scan_paused' || s.status === 'duplicate_cursor_paused')) {
    return '未找到新匹配，搜索已暂停。可查看图源提示或减少筛选条件。'
  }
  const errors = entries.filter((s) => s.status === 'error')
  if (entries.some((s) => s.status === 'exhausted')) {
    const extra = errors.length ? '部分图源请求失败。' : ''
    const reasons = [...new Set(entries.flatMap((s) => s.filteredBy || []))]
    if (reasons.length) return `没有符合当前条件的作品。请检查${reasons.join('、')}。${extra}`
    return (filtered ? '已搜索的图源没有符合当前条件的作品，请减少标签或放宽筛选。'
      : '当前图源没有可显示的作品，请检查分级和屏蔽设置。') + extra
  }
  if (errors.length) return `${ONLINE_SITES[errors[0].site]} ${statusText(errors[0])}`
  if (entries.some((s) => s.status === 'missing_mapping')) {
    return '可搜索的图源均缺少对应标签，请更换标签或图源。'
  }
  if (entries.length === 1) return `${ONLINE_SITES[entries[0].site]} ${statusText(entries[0])}`
  return entries.length ? '当前分级或账号权限限制了所有图源，请检查图源设置。' : '没有可用图源，请在设置中启用图源。'
}
