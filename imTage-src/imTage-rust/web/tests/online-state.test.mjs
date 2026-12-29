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
const { createThumbnailQueue } = await vite.ssrLoadModule('/src/modules/gallery/thumbnailQueue.ts')
const { layoutMasonry, visibleMasonryBoxes, masonryTransition, anchoredScrollTop } =
  await vite.ssrLoadModule('/src/modules/gallery/masonryLayout.ts')
const state = useAppStore.getState
beforeEach(() => useAppStore.setState(useAppStore.getInitialState(), true))

const a = { site: 'safebooru', remote: '4673360', width: 1080, height: 1440 }
const b = { ...a, site: 'danbooru' }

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
