import { getWorkThumbFallbackSrc, getWorkThumbSrc } from '@/lib/api/online'
import type {
  OnlineRelatedTagItem,
  OnlineSite,
  OnlineWork,
} from '@/lib/api/types'
import { normalizeFlatCategory } from '@/lib/tagTaxonomy'
import { normTagKey } from '@/lib/utils'

interface WorkConceptEntry {
  site: OnlineSite
  uid: string
  cids: Set<string>
}

interface ConceptMeta {
  cid: string
  id: string
  raw: string
  name: string
  qualifier: string
  kind: string
  category: string
  sites: Set<string>
  siteTerms: Record<string, string[]>
  hyponymCount: number
}

const MAINTENANCE_META = new Set([
  'highres',
  'absurdres',
  'incredibly_absurdres',
  'lowres',
  'bad_id',
  'bad_pixiv_id',
  'bad_twitter_id',
  'bad_source',
  'bad_link',
  'translated',
  'translation_request',
  'check_translation',
  'partially_translated',
  'commentary',
  'commentary_request',
  'english_commentary',
  'partial_commentary',
  'tagme',
  'jpeg_artifacts',
  'watermark',
  'web_address',
  'scan',
  'fixme',
  'duplicate',
  'image_sample',
])

export function workKeyOf(work: Pick<OnlineWork, 'site' | 'remote'>): string {
  return `${work.site}:${work.remote}`
}

/**
 * Incremental, order-invariant, multi-site-balanced Dynamic Related Tags index (§6.2).
 *
 * Guarantees:
 * 1. Indexes ALL verified loaded works (NO 40-work cap, NO 12-tag truncation).
 * 2. Each work contributes at most once per unified concept (`cid`) across multi-page works
 *    and synonym native forms.
 * 3. Scores using per-site balanced support + narrowing selectivity + site diversity so
 *    tag-dense Danbooru never drowns out Pixiv/Yande.re/Safebooru, and post-#40 slow-site
 *    works enter cleanly as soon as they arrive.
 * 4. Covers for related tags are strictly taken from the intersection of currently loaded
 *    verified works and the candidate concept (§6.2 #5) — never leaking unrelated covers!
 * 5. Deterministic tie-breaking makes rankings 100% invariant to site arrival order.
 */
export class OnlineRelatedIndex {
  private works = new Map<string, WorkConceptEntry>()
  private workObjs = new Map<string, OnlineWork>()
  private conceptSiteWorks = new Map<string, Map<OnlineSite, Set<string>>>()
  private conceptMeta = new Map<string, ConceptMeta>()
  private siteTotals = new Map<OnlineSite, number>()

  get totalWorks(): number {
    return this.works.size
  }

  clear(): void {
    this.works.clear()
    this.workObjs.clear()
    this.conceptSiteWorks.clear()
    this.conceptMeta.clear()
    this.siteTotals.clear()
  }

  addWork(work: OnlineWork): void {
    if (!work.site || !work.remote) return
    if (work.tagsComplete === false) return
    const uid = workKeyOf(work)
    if (this.works.has(uid)) {
      this.removeWork(work.site, work.remote)
    }

    const rawTags = Array.isArray(work.tags) ? work.tags : []
    const uniqCids = new Set<string>()

    for (const t of rawTags) {
      if (!t) continue
      const obj = typeof t === 'string' ? { raw: t, id: t, name: t } : t
      const raw = (obj.raw || obj.id || obj.name || '').trim()
      if (!raw) continue
      const rawLow = raw.toLowerCase().replace(/ /g, '_')
      if (obj.kind === 'meta' || obj.category === '元数据' || obj.category === '元信息' || MAINTENANCE_META.has(rawLow)) {
        continue
      }
      const cid = (obj.cid && obj.cid.trim()) || normTagKey(obj.id || raw)
      if (!cid) continue
      uniqCids.add(cid)

      let meta = this.conceptMeta.get(cid)
      if (!meta) {
        const siteTerms: Record<string, string[]> = {}
        if (obj.siteTerms && typeof obj.siteTerms === 'object') {
          for (const [k, vals] of Object.entries(obj.siteTerms)) {
            if (Array.isArray(vals) && vals.length > 0) {
              siteTerms[k] = [...vals]
            }
          }
        }
        if (!siteTerms[work.site]) {
          siteTerms[work.site] = [raw]
        } else if (!siteTerms[work.site].includes(raw)) {
          siteTerms[work.site].push(raw)
        }
        const sites = new Set<string>(Array.isArray(obj.sites) && obj.sites.length > 0 ? obj.sites : [work.site])
        sites.add(work.site)
        meta = {
          cid,
          id: obj.cid || obj.id || raw,
          raw,
          name: (obj.name || raw).trim(),
          qualifier: obj.qualifier || '',
          kind: obj.kind || 'general',
          category: normalizeFlatCategory(obj.category),
          sites,
          siteTerms,
          hyponymCount: Number(obj.hyponymCount) || 0,
        }
        this.conceptMeta.set(cid, meta)
      } else {
        meta.sites.add(work.site)
        if (Array.isArray(obj.sites)) {
          for (const s of obj.sites) if (s) meta.sites.add(s)
        }
        if (obj.siteTerms && typeof obj.siteTerms === 'object') {
          for (const [k, vals] of Object.entries(obj.siteTerms)) {
            if (!Array.isArray(vals)) continue
            const cur = (meta.siteTerms[k] ||= [])
            for (const v of vals) if (v && !cur.includes(v)) cur.push(v)
          }
        }
        const curSiteTerms = (meta.siteTerms[work.site] ||= [])
        if (!curSiteTerms.includes(raw)) curSiteTerms.push(raw)
        if ((!meta.name || meta.name === meta.raw) && obj.name && obj.name !== raw) {
          meta.name = obj.name
        }
        if (meta.category === '其他' && obj.category) {
          meta.category = normalizeFlatCategory(obj.category)
        }
        if (typeof obj.hyponymCount === 'number' && obj.hyponymCount > meta.hyponymCount) {
          meta.hyponymCount = obj.hyponymCount
        }
      }
    }

    this.works.set(uid, { site: work.site, uid, cids: uniqCids })
    this.workObjs.set(uid, work)
    this.siteTotals.set(work.site, (this.siteTotals.get(work.site) ?? 0) + 1)

    for (const cid of uniqCids) {
      let smap = this.conceptSiteWorks.get(cid)
      if (!smap) {
        smap = new Map()
        this.conceptSiteWorks.set(cid, smap)
      }
      let wset = smap.get(work.site)
      if (!wset) {
        wset = new Set()
        smap.set(work.site, wset)
      }
      wset.add(uid)
    }
  }

  removeWork(site: OnlineSite, remote: string): void {
    const uid = `${site}:${remote}`
    const prev = this.works.get(uid)
    if (!prev) return
    this.works.delete(uid)
    this.workObjs.delete(uid)
    const curTotal = this.siteTotals.get(prev.site) ?? 0
    if (curTotal <= 1) this.siteTotals.delete(prev.site)
    else this.siteTotals.set(prev.site, curTotal - 1)
    for (const cid of prev.cids) {
      const smap = this.conceptSiteWorks.get(cid)
      if (!smap) continue
      const wset = smap.get(prev.site)
      if (wset) {
        wset.delete(uid)
        if (wset.size === 0) smap.delete(prev.site)
      }
      if (smap.size === 0) this.conceptSiteWorks.delete(cid)
    }
  }

  syncWorks(works: OnlineWork[]): void {
    const nextKeys = new Set<string>()
    for (const w of works) {
      if (!w.site || !w.remote) continue
      const k = workKeyOf(w)
      nextKeys.add(k)
      if (!this.works.has(k)) {
        this.addWork(w)
      } else {
        // Refresh if tags arrived via detail hydration
        const prevObj = this.workObjs.get(k)
        const prevLen = Array.isArray(prevObj?.tags) ? prevObj!.tags.length : 0
        const nextLen = Array.isArray(w.tags) ? w.tags.length : 0
        if (nextLen > prevLen) {
          this.addWork(w)
        }
      }
    }
    for (const existingKey of Array.from(this.works.keys())) {
      if (!nextKeys.has(existingKey)) {
        const entry = this.works.get(existingKey)
        if (entry) {
          const split = existingKey.indexOf(':')
          this.removeWork(entry.site, existingKey.slice(split + 1))
        }
      }
    }
  }

  rank(opts: {
    excludeKeys: Set<string>
    category?: string
    limit?: number
    frozenOrder?: string[] | null
  }): OnlineRelatedTagItem[] {
    const total = this.works.size
    const limit = opts.limit ?? 80
    if (total === 0 || limit <= 0) return []

    const activeResultSites: Array<[OnlineSite, number]> = []
    for (const [s, cnt] of this.siteTotals.entries()) {
      if (cnt > 0) activeResultSites.push([s, cnt])
    }
    activeResultSites.sort(([a], [b]) => a.localeCompare(b))
    const nResultSites = Math.max(1, activeResultSites.length)
    const targetCat = opts.category?.trim() ? normalizeFlatCategory(opts.category) : ''

    const scored: OnlineRelatedTagItem[] = []

    for (const [cid, smap] of this.conceptSiteWorks.entries()) {
      const meta = this.conceptMeta.get(cid)
      if (!meta) continue
      if (
        opts.excludeKeys.has(cid) ||
        opts.excludeKeys.has(normTagKey(meta.id)) ||
        opts.excludeKeys.has(normTagKey(meta.raw)) ||
        opts.excludeKeys.has(normTagKey(meta.name))
      ) {
        continue
      }
      if (targetCat && meta.category !== targetCat) continue

      let hitTotal = 0
      let balancedSupportSum = 0
      const resultSites: OnlineSite[] = []
      let deterministicCoverUid = ''

      for (const [s, sTot] of activeResultSites) {
        const wset = smap.get(s)
        if (!wset || wset.size === 0) continue
        const h = wset.size
        hitTotal += h
        resultSites.push(s)
        balancedSupportSum += h / sTot
        // Pick deterministic cover strictly from intersection of loaded verified works & this concept!
        if (!deterministicCoverUid) {
          let bestUid = ''
          for (const uid of wset) {
            const wObj = this.workObjs.get(uid)
            if (!wObj || wObj.animated) continue
            if (!bestUid || uid < bestUid) bestUid = uid
          }
          if (!bestUid) {
            for (const uid of wset) {
              if (!bestUid || uid < bestUid) bestUid = uid
            }
          }
          deterministicCoverUid = bestUid
        }
      }
      if (hitTotal === 0) continue

      const balancedP = Math.min(1, Math.max(0, balancedSupportSum / nResultSites))
      const globalP = hitTotal / total
      const narrowing = hitTotal < total
      const selectivity = narrowing ? Math.max(0.05, Math.min(1, 4 * globalP * (1 - globalP))) : 0.08
      const singleSmooth = hitTotal === 1 && total >= 6 ? 0.45 : 1.0
      const siteDivBonus = 1.0 + 0.35 * Math.max(0, resultSites.length - 1)
      const score = Math.round((0.55 * balancedP + 0.45 * selectivity) * singleSmooth * siteDivBonus * 10000) / 10000

      const coverWork = deterministicCoverUid ? this.workObjs.get(deterministicCoverUid) : undefined
      const coverThumb = coverWork ? getWorkThumbSrc(coverWork) : ''
      const coverFallback = coverWork ? getWorkThumbFallbackSrc(coverWork) : ''
      const verifiedSites = Array.from(meta.sites).sort()
      const primarySite = resultSites[0] || (verifiedSites[0] as OnlineSite | undefined) || 'danbooru'
      const primaryRaw = meta.siteTerms[primarySite]?.[0] || meta.raw

      scored.push({
        cid: meta.cid,
        id: meta.cid,
        raw: primaryRaw,
        name: meta.name,
        qualifier: meta.qualifier || undefined,
        kind: meta.kind,
        category: meta.category,
        site: primarySite,
        sites: verifiedSites,
        siteTerms: meta.siteTerms,
        hyponymCount: meta.hyponymCount,
        mappingStatus: verifiedSites.length >= 4 ? 'verified' : verifiedSites.length >= 2 ? 'partial' : 'native_only',
        resultSites,
        hitCount: hitTotal,
        score,
        narrowing,
        coverWorkKey: deterministicCoverUid || undefined,
        coverSite: coverWork?.site,
        thumb: coverThumb || null,
        thumbFallback: coverFallback || null,
      })
    }

    scored.sort((a, b) => {
      if (a.narrowing !== b.narrowing) return a.narrowing ? -1 : 1
      if (b.score !== a.score) return b.score - a.score
      return a.cid.localeCompare(b.cid)
    })

    // Hover-freeze stability (§6.2 #4): keep already-visible card order locked while pointer is hovering
    if (opts.frozenOrder && opts.frozenOrder.length > 0) {
      const rankPos = new Map(opts.frozenOrder.map((id, i) => [id, i]))
      scored.sort((a, b) => {
        const pa = rankPos.has(a.cid) ? rankPos.get(a.cid)! : 1e9
        const pb = rankPos.has(b.cid) ? rankPos.get(b.cid)! : 1e9
        if (pa !== pb) return pa - pb
        if (a.narrowing !== b.narrowing) return a.narrowing ? -1 : 1
        if (b.score !== a.score) return b.score - a.score
        return a.cid.localeCompare(b.cid)
      })
    }

    return scored.slice(0, limit)
  }
}

export function buildRelatedTagsSnapshot(
  works: OnlineWork[],
  opts: {
    excludeKeys: Set<string>
    category?: string
    limit?: number
    frozenOrder?: string[] | null
  }
): OnlineRelatedTagItem[] {
  const idx = new OnlineRelatedIndex()
  for (const w of works) idx.addWork(w)
  return idx.rank(opts)
}
