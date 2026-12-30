// Run from web with node --test tests/online-state.test.mjs
import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
})
after(() => vite.close())
// Store initialization reflects the user's motion preference on <html>.
globalThis.document = { documentElement: { dataset: {} } }
after(() => { delete globalThis.document })
const { useAppStore } = await vite.ssrLoadModule('/src/store/appStore.ts')
const { mergeOnlineWorkDetail } = await vite.ssrLoadModule('/src/lib/api/online.ts')
const { OnlineRelatedIndex, buildRelatedTagsSnapshot } = await vite.ssrLoadModule(
  '/src/modules/search/onlineRelatedTags.ts'
)
const { createThumbnailQueue } = await vite.ssrLoadModule('/src/modules/gallery/thumbnailQueue.ts')
const { newBucket, applyPage, noteYield, failPage, emptyFeedMessage, takeWeighted, fetchable, isRetryable, changedCoverage } =
  await vite.ssrLoadModule('/src/modules/gallery/onlineFeed.ts')
const { layoutMasonry, visibleMasonryBoxes, masonryTransition, anchoredScrollTop } =
  await vite.ssrLoadModule('/src/modules/gallery/masonryLayout.ts')
const state = useAppStore.getState
beforeEach(() => useAppStore.setState(useAppStore.getInitialState(), true))

const a = { site: 'safebooru', remote: '4673360', width: 1080, height: 1440 }
const b = { ...a, site: 'danbooru' }

const sources = ['pixiv', 'danbooru', 'yandere', 'safebooru']
const bucketsFor = (...weights) =>
  weights.map((matchedGroups, i) => ({ ...newBucket(sources[i]), matchedGroups }))
const pageOf = ({ site }, n, start = 1) => ({
  site, items: Array.from({ length: n }, (_, i) => ({ site, remote: String(i + start) })),
})
const totals = (items) => sources.map((site) => items.filter((item) => item.site === site).length)

test('four, three, two, one matched groups share the wall by coverage across pages', () => {
  const buckets = bucketsFor(4, 3, 2, 1)
  const first = takeWeighted(buckets, buckets.map((b) => pageOf(b, 12)).reverse(), [])
  assert.deepEqual(totals(first), [12, 9, 6, 3])
  assert.deepEqual(fetchable(buckets, first).map((b) => b.site), ['pixiv'])
  const next = takeWeighted(buckets, [pageOf(buckets[0], 5, 12)], first)
  assert.deepEqual(totals([...first, ...next]), [16, 12, 8, 4])
  assert.deepEqual(next.filter((w) => w.site === 'danbooru').map((w) => w.remote), ['10', '11', '12'])
})

test('one shared partial tier cannot crowd out full matches, and zero matches never appear', () => {
  const buckets = bucketsFor(2, 1, 1, 0)
  const rows = takeWeighted(buckets, buckets.map((b) => pageOf(b, 8)), [])
  assert.deepEqual(totals(rows), [8, 2, 2, 0])
  buckets[0].done = true
  assert.equal(fetchable(buckets, rows).length, 0)
})

test('a short empty first scan holds partial matches until the leading source settles', () => {
  const buckets = bucketsFor(2, 1)
  applyPage(buckets[0], { siteStatus: 'paused_budget', more: true, nextCursor: 'next' })
  const rows = takeWeighted(buckets, [pageOf(buckets[1], 8)], [])
  assert.deepEqual(rows, [])
  assert.deepEqual(fetchable(buckets, rows).map((b) => b.site), ['pixiv'])
  assert.deepEqual(totals(takeWeighted(buckets, [pageOf(buckets[0], 4)], [])), [4, 2, 0, 0])
  const fallback = bucketsFor(2, 1)
  applyPage(fallback[0], { siteStatus: 'exhausted', more: false })
  assert.equal(takeWeighted(fallback, [pageOf(fallback[1], 3)], []).length, 3)
})

test('only real empty pages consume the per-site automatic scan budget', () => {
  const [slow, ordinary] = bucketsFor(2, 2)
  slow.page = 8
  slow.cursor = 'resume'
  const retryAt = Math.floor(Date.now() / 1000) + 60
  applyPage(slow, { siteStatus: 'cooling', nextRetryAt: retryAt, more: true })
  for (let i = 0; i < 20; i++) noteYield(slow, 0)
  assert.equal(slow.done, false)
  assert.equal(slow.nextRetryAt, retryAt * 1000)
  assert.equal(slow.page, 8)
  assert.equal(slow.cursor, 'resume')
  assert.equal(isRetryable(slow), false)
  for (let i = 0; i < 12; i++) {
    applyPage(ordinary, { more: true, items: [] })
    noteYield(ordinary, 0)
    assert.equal(ordinary.done, i === 11)
  }
  assert.equal(ordinary.status, 'scan_paused')
  assert.equal(isRetryable(ordinary), true)
  applyPage(slow, { more: false, siteStatus: 'exhausted' })
  assert.equal(slow.nextRetryAt, undefined)
  assert.equal(slow.reason, undefined)
})

test('verified mappings invalidate only the affected partial tier and its buffer', () => {
  const old = bucketsFor(2, 1, 1)
  const next = bucketsFor(2, 2, 1)
  next[1].buffered = pageOf(next[1], 4).items
  next[2].buffered = pageOf(next[2], 4).items
  assert.deepEqual([...changedCoverage(old, next)], ['danbooru'])
  assert.equal(next[1].buffered.length, 0)
  assert.equal(next[2].buffered.length, 4)
})

test('filter outcomes take precedence over unrelated skipped sites and restrictions', () => {
  const skipped = { site: 'yandere', status: 'missing_mapping' }
  const restricted = { site: 'safebooru', status: 'restricted' }
  const exhausted = { site: 'pixiv', status: 'exhausted' }
  assert.match(emptyFeedMessage([skipped, restricted, exhausted], true), /没有符合当前条件/)
  assert.match(emptyFeedMessage([skipped, restricted], true), /缺少对应标签/)
  assert.match(emptyFeedMessage([{ ...exhausted, filteredBy: ['内容分级'] }], true), /内容分级/)
  assert.match(emptyFeedMessage([{ ...exhausted, status: 'conflict' }, restricted], true), /冲突/)
  const failed = newBucket('pixiv')
  for (let i = 0; i < 3; i++) failPage(failed, new Error('timeout'))
  assert.equal(failed.done, true)
  assert.equal(isRetryable(failed), true)
  assert.match(emptyFeedMessage([failed, restricted], false), /超时/)
})

test('viewing history is read-only, archive updates preserve order and source', () => {
  state().recordOnlineHistory(a)
  state().recordOnlineHistory(b)
  state().setOnlineTab('history')
  const before = state()
  state().recordOnlineHistory({ ...a, tags: ['sky'] })
  assert.equal(state(), before)
  state().patchOnlineHistory(new Map([['safebooru-4673360', { favorite: true }]]))
  assert.deepEqual(state().onlineHistory, [b, { ...a, favorite: true }])
})

test('back from nested artist and related views restores the weekly ranking', () => {
  state().setOnlineTab('rank')
  state().setOnlinePeriod('week')
  state().enterOnlineArtist(123, 'author')
  state().enterOnlineRelated({ ...b, title: 'related' })
  state().backOnline()
  assert.equal(state().onlineArtistId, 123)
  assert.equal(state().onlineRelated, null)
  state().backOnline()
  assert.equal(state().onlineTab, 'rank')
  assert.equal(state().onlinePeriod, 'week')
  assert.equal(state().onlineArtistId, 0)
})

test('a dock selection discards the previous drill-down', () => {
  state().openOnlineTagBrowse()
  state().enterOnlineRelated({ ...b, title: 'related' })
  state().backOnline()
  assert.equal(state().onlineTagPanelOpen, true)
  state().enterOnlineArtist(123, 'author')
  state().setOnlineTab('favorites')
  state().backOnline()
  assert.equal(state().onlineTab, 'favorites')
  assert.equal(state().onlineTagPanelOpen, false)
})

test('late detail cannot replace the current source or work', () => {
  assert.equal(mergeOnlineWorkDetail(a, { ...b, title: 'other source' }), a)
  assert.equal(mergeOnlineWorkDetail(a, { ...a, remote: '1' }), a)
  assert.equal(mergeOnlineWorkDetail({ ...a, favorite: false }, { ...a, favorite: true }).favorite, false)
})

test('thumbnail slots follow the new viewport, drop unmounted cards and isolate sites', () => {
  const frames = []
  const order = []
  const enqueue = createThumbnailQueue((frame) => frames.push(frame), 1)
  const add = (id, distance, site = 'safebooru') =>
    enqueue({ site, distance, start: () => order.push(id) })
  const done = add('first', () => 0)
  let offset = 20
  add('was near', () => 10)
  const finishCurrent = add('now near', () => offset)
  add('other source', () => 7, 'danbooru')
  const cancel = add('gone', () => 1)
  frames.shift()()
  assert.deepEqual(order, ['first', 'other source'])
  offset = 3
  cancel()
  done()
  done()
  frames.shift()()
  assert.deepEqual(order, ['first', 'other source', 'now near'])
  finishCurrent()
  frames.shift()()
  assert.equal(order.at(-1), 'was near')
  assert.equal(frames.length, 0)
})

test('viewer navigation retains its list until the gallery changes', () => {
  const items = ['a', 'b', 'c'].map((key) => ({ key }))
  useAppStore.setState({ viewer: { items, index: 0, totalCount: 3 } })
  state().setViewerIndex(1)
  const before = state()
  state().updateViewerItems(items, 3)
  assert.equal(state(), before)
  state().updateViewerItems(items, 4)
  assert.deepEqual(state().viewer, { items, index: 1, totalCount: 4 })
  state().updateViewerItems([items[2], items[0], items[1]], 3)
  assert.equal(state().viewer.index, 2)
  state().updateViewerItems([items[2], items[0]], 2)
  assert.equal(state().viewer.index, 1)
})

const photos = Array.from({ length: 1024 }, (_, i) => ({
  key: String(i), width: 100, height: [10, 300, 58, 106, 500, 151, 0][i % 7],
}))

test('masonry window matches a full scan, including tall tiles and retained first screen', () => {
  for (const cols of [1, 5, 12]) {
    const wall = layoutMasonry(photos, 1280, cols, 6, 12)
    for (const box of [wall.boxes[0], wall.boxes[33], wall.boxes[819], wall.boxes.at(-1)]) {
      for (const min of [box.y - 900, box.y + box.h, box.y + box.h + 1]) {
        for (const retain of [false, true]) {
          const expected = wall.boxes.filter(({ y, h }, i) =>
            (retain && i < 24 && y < 900) || (y + h >= min && y <= min + 900))
          assert.deepEqual(visibleMasonryBoxes(wall, min, min + 900, retain, 900), expected)
        }
      }
    }
  }
})

test('masonry pins surviving photos across panel changes, zoom and prepend, and resets on scope change', () => {
  const layout = layoutMasonry(photos, 1280, 5, 6, 12)
  const prev = { layout, colCount: 5, containerWidth: 1304, insetRight: 12, scopeKey: 'photos', topOffset: 58 }
  const top = 31580
  const next = layoutMasonry(photos.filter((_, i) => i % 3), 900, 4, 6, 12)
  const panel = masonryTransition(prev, next, 'photos', 1304, 4, 12, 392, top, 900, null)
  const distance = (b) => Math.hypot(b.x + b.w / 2 - 652, 58 + b.y + b.h / 2 - (top + 900 * 0.36))
  const nearest = layout.boxes.filter((b) => next.byKey.has(b.item.key)).sort((a, b) => distance(a) - distance(b))[0]
  assert.equal(panel.anchor.key, nearest.item.key)
  const pointer = { key: '301', relYInBox: 0.25, viewportY: 220 }
  const zoom = masonryTransition(prev, next, 'photos', 1304, 4, 12, 12, top, 900, pointer)
  const box = next.byKey.get(pointer.key)
  assert.equal(anchoredScrollTop(zoom, next, top, 900, 58, 76), Math.round(58 + box.y + box.h / 4 - 220))
  const added = layoutMasonry([{ ...photos[0], key: 'fresh' }, ...photos], 1280, 5, 6, 12)
  const prepend = masonryTransition(prev, added, 'photos', 1304, 5, 12, 12, top, 900, null)
  const first = layout.boxes.find((b) => 58 + b.y + b.h >= top + 60)
  assert.equal(prepend.anchor.key, first.item.key)
  const reset = masonryTransition(prev, next, 'favorites', 1304, 4, 12, 12, top, 900, pointer)
  assert.equal(anchoredScrollTop(reset, next, top, 900, 58, 76), 0)
})


test('anchoredScrollTop restores saved scroll position on scope transition when provided', () => {
  const layout = layoutMasonry(photos, 1280, 5, 6, 12)
  const prev = { layout, colCount: 5, containerWidth: 1304, insetRight: 12, scopeKey: 'photos', topOffset: 58 }
  const next = layoutMasonry(photos, 1280, 5, 6, 12)
  const reset = masonryTransition(prev, next, 'favorites', 1280, 5, 12, 12, 0, 900, null)
  assert.equal(anchoredScrollTop(reset, next, 0, 900, 58, 76, 2400), 2400)
})

test('local folder enter -> tag jump -> nested back returns to folder then folders grid with scroll positions', () => {
  state().setLocalPage('folders')
  state().setLocalQuery('2026')
  state().enterLocalFolder('f-42', '旅行', { scrollTop: 640 })
  assert.equal(state().localPage, 'photos')
  assert.equal(state().localScopeFolder, 'f-42')
  assert.equal(state().localQuery, '')
  state().browseLocalWithTag({ id: 'sky', name: '天空' }, 'include', { openPanel: true, scrollTop: 1280 })
  assert.equal(state().localInclude.length, 1)
  assert.equal(state().localTagPanelOpen, true)

  const pop1 = state().backLocal()
  assert.equal(pop1.scrollTop, 1280)
  assert.equal(state().localScopeFolder, 'f-42')
  assert.equal(state().localInclude.length, 0)
  assert.equal(state().localTagPanelOpen, false)

  const pop2 = state().backLocal()
  assert.equal(pop2.scrollTop, 640)
  assert.equal(state().localPage, 'folders')
  assert.equal(state().localScopeFolder, '')
  assert.equal(state().localQuery, '2026')
})

test('opening tag browse from non-home tab returns cleanly on close if unfiltered, or via back if filtered', () => {
  state().setLocalPage('favorites')
  state().openLocalTagBrowse({ scrollTop: 520, fromDock: true })
  assert.equal(state().localPage, 'photos')
  assert.equal(state().localTagPanelOpen, true)
  const localRestored = state().setLocalTagPanelOpen(false)
  assert.equal(localRestored.scrollTop, 520)
  assert.equal(state().localPage, 'favorites')

  state().setOnlineTab('rank')
  state().setOnlinePeriod('week')
  state().openOnlineTagBrowse({ scrollTop: 980, fromDock: true })
  assert.equal(state().onlineTab, 'discover')
  state().toggleOnlineTagFilter({ id: 'starry_sky', name: '星空' }, 'include')
  const kept = state().setOnlineTagPanelOpen(false)
  assert.equal(kept, null)
  assert.equal(state().onlineTab, 'discover')
  assert.equal(state().onlineInclude.length, 1)
  const backRank = state().backOnline()
  assert.equal(backRank.scrollTop, 980)
  assert.equal(state().onlineTab, 'rank')
  assert.equal(state().onlinePeriod, 'week')
  assert.equal(state().onlineInclude.length, 0)
})

test('online viewer tag jump and stayInPage tag staging preserve parent context and full trail', () => {
  state().setOnlineTab('rank')
  state().setOnlinePeriod('month')
  state().enterOnlineArtist(99, 'mika', { scrollTop: 310 })
  state().enterOnlineRelated({ ...b, title: 'rel' }, { scrollTop: 420 })
  state().toggleOnlineTagFilter({ id: 'sky', name: '天空' }, 'include', { stayInPage: true })
  assert.equal(state().onlineRelated.remote, b.remote)

  state().browseOnlineWithTag({ id: 'night', name: '夜晚' }, 'include', { openPanel: true, scrollTop: 777 })
  assert.equal(state().onlineRelated, null)
  assert.equal(state().onlineInclude[0].id, 'night')

  const p1 = state().backOnline()
  assert.equal(p1.scrollTop, 777)
  assert.equal(state().onlineRelated.remote, b.remote)
  const p2 = state().backOnline()
  assert.equal(p2.scrollTop, 420)
  assert.equal(state().onlineArtistId, 99)
  const p3 = state().backOnline()
  assert.equal(p3.scrollTop, 310)
  assert.equal(state().onlineTab, 'rank')
  assert.equal(state().onlinePeriod, 'month')
})

test('unified online tags preserve provenance without locking siteScope, support OR groups, hyponyms, and clean clear', () => {
  state().toggleOnlineTagFilter(
    { id: 'c_headphones', cid: 'c_headphones', raw: 'headphones', name: '耳机', site: 'yandere' },
    'include'
  )
  state().toggleOnlineTagFilter(
    { id: 'c_kimono', cid: 'c_kimono', raw: '着物', name: '和服', site: 'pixiv' },
    'include'
  )
  assert.equal(state().onlineSiteFilter, '')
  assert.equal(state().onlineIncludeGroups.length, 2)
  assert.equal(state().onlineInclude[0].siteScope, null)
  assert.equal(state().onlineInclude[0].originSite, 'yandere')
  assert.equal(state().onlineInclude[1].siteScope, null)
  assert.equal(state().onlineInclude[1].originSite, 'pixiv')

  // Add OR branch onto second group -> (headphones) AND (kimono OR yukata)
  state().addOnlineOrBranch({ id: 'c_yukata', cid: 'c_yukata', raw: 'yukata', name: '浴衣', site: 'danbooru' })
  assert.equal(state().onlineIncludeGroups.length, 2)
  assert.equal(state().onlineIncludeGroups[1].items.length, 2)

  // Per-item hyponym toggle flips ONLY the target tag
  state().toggleOnlineTagHyponyms('c_kimono')
  assert.equal(state().onlineIncludeGroups[1].items[0].includeHyponyms, true)
  assert.equal(state().onlineIncludeGroups[1].items[1].includeHyponyms, false)
  assert.equal(state().onlineIncludeGroups[0].items[0].includeHyponyms, false)

  // Switching siteFilter keeps all active filter groups & hyponym flags intact!
  state().setOnlineSiteFilter('danbooru')
  assert.equal(state().onlineIncludeGroups.length, 2)
  assert.equal(state().onlineIncludeGroups[1].items[0].includeHyponyms, true)

  // Clear filters leaves ZERO stale query, tagSearchQuery, groups, or excludes
  state().setOnlineQuery('sky')
  state().setTagSearchQuery('cat')
  state().clearOnlineFilters()
  assert.equal(state().onlineQuery, '')
  assert.equal(state().tagSearchQuery, '')
  assert.equal(state().onlineInclude.length, 0)
  assert.equal(state().onlineIncludeGroups.length, 0)
  assert.equal(state().onlineExclude.length, 0)
  assert.equal(state().onlineTagPanelTab, 'catalog')
})

test('OnlineRelatedIndex is arrival-order invariant, includes post-#40 slow-site works, and keeps hover-freeze & intersection covers', () => {
  const works = []
  // 45 Danbooru works with long_hair + kimono
  for (let i = 1; i <= 45; i++) {
    works.push({
      site: 'danbooru',
      remote: String(1000 + i),
      width: 800,
      height: 1000,
      thumb: `dan_thumb_${i}`,
      tagsComplete: true,
      tags: [
        { cid: 'c_long_hair', raw: 'long_hair', name: '长发', category: '人物属性', sites: ['danbooru', 'pixiv'] },
        { cid: 'c_kimono', raw: 'kimono', name: '和服', category: '服装服饰', sites: ['danbooru', 'pixiv'] },
        { cid: 'c_highres', raw: 'highres', name: '高分辨率', category: '元信息', kind: 'meta' },
      ],
    })
  }
  // 5 slow Pixiv works arriving AFTER #40 carrying headphones (must appear!)
  for (let i = 1; i <= 5; i++) {
    works.push({
      site: 'pixiv',
      remote: String(5000 + i),
      width: 800,
      height: 1000,
      thumb: `pix_thumb_${i}`,
      tagsComplete: true,
      tags: [
        { cid: 'c_long_hair', raw: 'ロングヘア', name: '长发', category: '人物属性', sites: ['danbooru', 'pixiv'] },
        { cid: 'c_headphones', raw: 'ヘッドホン', name: '耳机', category: '物品道具', sites: ['danbooru', 'pixiv'] },
      ],
    })
  }

  const excludeKeys = new Set(['c_long_hair'])
  const fwd = buildRelatedTagsSnapshot(works, { excludeKeys })
  const rev = buildRelatedTagsSnapshot([...works].reverse(), { excludeKeys })

  // 100% arrival-order invariant!
  assert.deepEqual(fwd.map((x) => x.cid), rev.map((x) => x.cid))
  assert.deepEqual(fwd.map((x) => x.score), rev.map((x) => x.score))
  // Slow-site post-#40 tag c_headphones MUST appear, and selected c_long_hair + meta c_highres MUST NOT!
  assert.ok(fwd.some((x) => x.cid === 'c_headphones'))
  assert.ok(!fwd.some((x) => x.cid === 'c_long_hair'))
  assert.ok(!fwd.some((x) => x.cid === 'c_highres'))

  // Cover for c_headphones MUST come strictly from intersection Pixiv works (`pix_thumb_...`), NOT Danbooru!
  const hp = fwd.find((x) => x.cid === 'c_headphones')
  assert.equal(hp.coverSite, 'pixiv')
  assert.ok(hp.thumb.includes('pix_thumb_'))
  assert.deepEqual(hp.resultSites, ['pixiv'])

  // Hover-freeze keeps card order locked even when new works arrive!
  const idx = new OnlineRelatedIndex()
  idx.syncWorks(works)
  const initialOrder = idx.rank({ excludeKeys }).map((x) => x.cid)
  const reversedFreeze = [...initialOrder].reverse()
  const frozen = idx.rank({ excludeKeys, frozenOrder: reversedFreeze }).map((x) => x.cid)
  assert.deepEqual(frozen, reversedFreeze)
})
