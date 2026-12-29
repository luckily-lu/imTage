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
