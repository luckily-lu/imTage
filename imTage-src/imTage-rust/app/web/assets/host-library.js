(() => {
  'use strict';

  async function json(path, options) {
    const signal = options?.signal;
    if (signal && window.ipc && /^\/v1\/(photos(?:\/count)?|tags)\?/.test(path)) {
      signal.throwIfAborted();
      const id = key();
      const cancel = () => {
        fetch('/v1/query/cancel', {method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({requestId:id})}).catch(() => {});
      };
      signal.addEventListener('abort', cancel, {once:true});
      try {return await readJson(path + '&requestId=' + id, options);}
      finally {signal.removeEventListener('abort', cancel);}
    }
    return readJson(path, options);
  }

  async function readJson(path, options) {
    const response = await fetch(path, { cache: 'no-store', ...options });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || '图库服务暂时不可用');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  const endpoint = (base, params) => base + '?' + new URLSearchParams(params).toString();
  const photoPath = id => '/v1/photos/' + encodeURIComponent(id);
  const thumbnail = (id, version) => photoPath(id) + '/thumb?v=' + encodeURIComponent(version || 0);
  const preview = (id, version) => photoPath(id) + '/preview?v=' + encodeURIComponent(version || 0);
  const key = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MiB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
    return Math.round(bytes) + ' B';
  }

  function scopeOf(state, grid) {
    const params = {};
    if (state.query.trim()) params.q = state.query.trim();
    if (grid) {
      params.sort = state.page === 'trash' ? 'recycled' : state.sort;
      if (state.scopeFolder) params.folder = state.scopeFolder;
      if (state.include.length) params.include = state.include.map(tag => tag.id).join(',');
      if (state.exclude.length) params.exclude = state.exclude.map(tag => tag.id).join(',');
      if (state.page === 'favorites') params.favorites = 'true';
      if (state.page === 'trash') params.trash = 'true';
      return {type:'photos', params, shuffle:params.sort==='random'?state.randomSeed:''};
    }
    if (state.page === 'folders') return {type:'folders', params};
    if (state.scopeFolder) params.folder = state.scopeFolder;
    if (state.savedTags) params.bookmarked = 'true';
    if (!state.savedTags && state.categoryPath[0]) params.category = state.categoryPath[0];
    if (!state.savedTags && state.categoryPath.length > 1) params.subcategory = state.categoryPath.slice(1).join(',');
    params.sort = state.tagSort === 'name' ? 'name' : 'count';
    params.limit = '240';
    params.offset = '0';
    return {type:'tags', params};
  }

  function create(onChange, visibleWallRows = () => 0) {
    const scopes = new Map();
    const tagPageIds = new WeakMap();
    let active;
    let refreshTail = Promise.resolve(), queuedRefresh;
    let lastCategoryOrder = null;
    function photo(row, existing) {
      if (existing && existing.version > row.version) return existing;
      const target = existing || {tags:[]};
      if (target.version !== row.version) target.detailsVersion = undefined;
      return Object.assign(target, row, {
        w: row.width, h: row.height, title: row.name,
        sizeLabel: formatBytes(row.bytes),
        src: thumbnail(row.id, row.thumbnailVersion),
        previewSrc: preview(row.id, row.thumbnailVersion),
        originalSrc: photoPath(row.id) + '/original?v=' + row.thumbnailVersion
      });
    }
    async function photoPage(scope, signal) {
      const params = {...scope.params, limit:96};
      if (scope.cursor) params.cursor = scope.cursor;
      if (scope.seed) params.seed = scope.seed;
      let result, restarted = false;
      try {
        result = await json(endpoint('/v1/photos', params), {signal});
      } catch (error) {
        if (error.status !== 409 || !params.cursor) throw error;
        delete params.cursor;
        result = await json(endpoint('/v1/photos', params), {signal});
        restarted = true;
      }
      scope.cursor = result.nextCursor;
      scope.seed = result.seed || '';
      scope.done = !scope.cursor;
      return {result, restarted};
    }
    function readerPages(scope) {
      if (scope.done) return;
      // The reader keeps its opening query even if the wall changes or evicts it.
      const page = {params:scope.params, cursor:scope.cursor, seed:scope.seed, revision:scope.revision};
      return async (known, signal) => {
        const ids = new Set(known.map(item => item.id));
        while (!page.done) {
          const nextPage = {...page};
          const {result, restarted} = await photoPage(nextPage, signal);
          signal?.throwIfAborted();
          if (restarted || (page.revision !== undefined && result.revision !== page.revision)) {
            throw Object.assign(new Error('图库结果已变更'), {code:'reader_changed'});
          }
          Object.assign(page, nextPage, {revision:result.revision});
          const unseen = result.items.filter(row => !ids.has(row.id));
          if (unseen.length) return unseen.map(row => photo(row));
        }
        return [];
      };
    }
    async function readerSequence(state, current, signal) {
      const filter = scopeOf(state, true);
      const seed = filter.shuffle || (active?.id === JSON.stringify(filter) ? active.seed : '');
      const page = {params:filter.params, seed};
      const tagIds = value => (value || '').split(',').map(id => id.trim()).filter(Boolean);
      const include = tagIds(page.params.include), exclude = tagIds(page.params.exclude);
      const items = [];
      let revision;
      if (current && filter.params.sort !== 'random') {
        const near = await json(endpoint('/v1/photos', {...page.params, anchor:current.id, limit:96}), {signal});
        signal?.throwIfAborted();
        if (near.anchored) {
          const previous = async (first, signal) => {
            try {
              const before = await json(endpoint('/v1/photos', {...page.params, previous:first.id,
                atRevision:near.revision, limit:96}), {signal});
              return {rows:before.items.map(row => photo(row)), hasPrevious:before.hasPrevious};
            } catch (error) {
              if (error.status === 409) error.code = 'reader_changed';
              throw error;
            }
          };
          return {items:near.items.map(row => photo(row, row.id === current.id ? current : undefined)),
            loadMore:readerPages({...page, cursor:near.nextCursor, done:!near.nextCursor, revision:near.revision}),
            loadPrevious:near.hasPrevious ? previous : undefined};
        }
        if (near.anchored === false) current = undefined;
      }
      while (!page.done) {
        signal?.throwIfAborted();
        const {result, restarted} = await photoPage(page, signal);
        signal?.throwIfAborted();
        if (restarted) items.length = 0;
        else if (revision !== undefined && result.revision !== revision) {
          // Random cursors can survive a revision, but the result set may have changed.
          items.length = 0;
          revision = undefined;
          page.cursor = null;
          page.done = false;
          continue;
        }
        revision = result.revision;
        const firstPage = !items.length;
        items.push(...result.items.map(row => photo(row, row.id === current?.id ? current : undefined)));
        if (!current || page.done || result.items.some(row => row.id === current.id)) break;
        if (firstPage && (include.length || exclude.length)) {
          try {
            await detail(current, false, signal);
          } catch (error) {
            if (error.name === 'AbortError') throw error;
            if (error.status === 404) break;
          }
          signal?.throwIfAborted();
          if (Array.isArray(current.tagRecords) && current.detailsVersion === current.version) {
            const ids = new Set(current.tagRecords.map(tag => tag.id));
            if (include.some(id => !ids.has(id)) || exclude.some(id => ids.has(id))) break;
          }
        }
      }
      return {items, loadMore:readerPages({...page, revision})};
    }
    function countParamsOf(params = {}) {
      const clean = {};
      for (const [k, v] of Object.entries(params)) {
        if (["sort", "seed", "cursor", "limit", "anchor", "previous", "atRevision"].includes(k)) continue;
        if (v !== undefined && v !== null && v !== '') clean[k] = String(v);
      }
      return clean;
    }
    function fetchTotalCount(scope) {
      if (!scope || scope.type !== 'photos') return;
      scope.countAbort?.abort();
      const ctrl = new AbortController();
      scope.countAbort = ctrl;
      scope.totalCountLoading = true;
      const onScopeAbort = () => ctrl.abort();
      scope.abort.signal.addEventListener('abort', onScopeAbort, {once: true});
      countPhotos(countParamsOf(scope.params), ctrl.signal).then(res => {
        if (ctrl.signal.aborted || scope.abort.signal.aborted) return;
        const n = Number(res?.count);
        if (Number.isFinite(n)) scope.totalCount = n;
        scope.totalCountLoading = false;
        if (active === scope && !scope.restoring) onChange();
      }).catch(error => {
        if (error?.name === 'AbortError' || ctrl.signal.aborted) return;
        scope.totalCountLoading = false;
        if (active === scope && !scope.restoring) onChange();
      }).finally(() => {
        scope.abort.signal.removeEventListener('abort', onScopeAbort);
        if (scope.countAbort === ctrl) scope.countAbort = null;
      });
    }
    function next(scope = active) {
      if (!scope || scope.done) return Promise.resolve([]);
      if (scope.loading) return scope.loading;
      async function read() {
        if (scope.type === 'photos') {
          const {result, restarted} = await photoPage(scope, scope.abort.signal);
          if (restarted) scope.rows.length = 0;
          const added = result.items.map(row => photo(row, scope.records.get(row.id)));
          added.forEach(row => scope.records.set(row.id, row));
          scope.rows.push(...added);
          scope.revision = result.revision;
          if (scope.done) {
            scope.countAbort?.abort();
            scope.totalCount = scope.rows.length;
            scope.totalCountLoading = false;
          }
          return added;
        }
        const result = await json(endpoint('/v1/' + scope.type, scope.params), {signal:scope.abort.signal});
        scope.catalog = result;
        scope.done = true;
        scope.revision = result.revision;
        return [];
      }
      scope.error = '';
      scope.loading = read().catch(error => {
        if (error.name !== 'AbortError') scope.error = error.message;
        return [];
      }).finally(() => {
        scope.loading = null;
        if (active === scope && !scope.abort.signal.aborted && !scope.restoring) onChange();
      });
      return scope.loading;
    }
    function ensure(state, grid) {
      const filter = scopeOf(state, grid), id = JSON.stringify(filter);
      if (active?.id === id) return active;
      if (active?.loading || active?.loadingMore) {
        active.abort.abort();
        scopes.delete(active.id);
      }
      active = scopes.get(id);
      if (!active) {
        active = {...filter, id, seed:filter.shuffle, rows:[], records:new Map(), abort:new AbortController(), done:false, totalCount:null, totalCountLoading:false, countAbort:null};
        if (scopes.size >= 8) {
          const oldest = scopes.keys().next().value;
          scopes.get(oldest).abort.abort();
          scopes.delete(oldest);
        }
        scopes.set(id, active);
        next(active);
        if (active.type === 'photos') fetchTotalCount(active);
      } else {
        scopes.delete(id);
        scopes.set(id, active);
      }
      return active;
    }
    function refresh() {
      // A write during a reload needs a subsequent read at its new revision.
      if (!queuedRefresh) {
        queuedRefresh = refreshTail.then(() => {
          queuedRefresh = undefined;
          return reloadActive();
        });
        refreshTail = queuedRefresh.catch(() => {});
      }
      return queuedRefresh;
    }
    async function reloadActive() {
      const previous = active;
      scopes.forEach(scope => scope.abort.abort());
      scopes.clear();
      if (!previous) return Promise.resolve();
      const scope = {...previous, abort:new AbortController(), loadingMore:null, restoring:true, countAbort:null};
      active = scope;
      scopes.set(scope.id,scope);
      if (scope.type === 'photos') fetchTotalCount(scope);
      // Keep the visible rows and scroll extent intact until the replacement is ready.
      const fresh = {...scope, rows:[], records:new Map(previous.records), loading:null, cursor:null, done:false, error:'', countAbort:null};
      const previousTagCount = previous.type === 'tags' ? (previous.catalog?.items?.length || 0) : 0;
      scope.loading = (async () => {
        do {
          await next(fresh);
        } while (active === scope && !fresh.done && !fresh.error &&
          fresh.rows.length < Math.min(previous.rows.length, visibleWallRows()));
        if (previous.type === 'tags' && previousTagCount > 240 && fresh.catalog && !fresh.error) {
          while (active === scope && !scope.abort.signal.aborted &&
            fresh.catalog.hasMore && fresh.catalog.items.length < previousTagCount) {
            try {
              if (!await appendTags(fresh, scope)) fresh.catalog.hasMore = false;
            } catch (error) {
              if (error.name !== 'AbortError') fresh.error = error.message;
              break;
            }
          }
        }
        if (!scope.abort.signal.aborted && !fresh.error) {
          Object.assign(scope, {rows:fresh.rows, records:fresh.records, cursor:fresh.cursor,
            seed:fresh.seed, done:fresh.done, catalog:fresh.catalog, revision:fresh.revision});
          if (fresh.type === 'photos' && fresh.done) {
            scope.countAbort?.abort();
            scope.totalCount = fresh.rows.length;
            scope.totalCountLoading = false;
          }
        }
        scope.error=fresh.error;
        scope.restoring=false;
        scope.loading=null;
        if(active===scope)onChange();
      })();
      await scope.loading;
    }
    async function detail(item, force = false, signal) {
      if (!force && item.detailsVersion === item.version) return item;
      const data = await json(photoPath(item.id), {signal});
      signal?.throwIfAborted();
      if (data.version < item.version) return item;
      const records = data.tags || [];
      if (Array.isArray(data.categoryOrder) && data.categoryOrder.length) {
        lastCategoryOrder = data.categoryOrder;
      }
      photo(data, item);
      item.tagRecords = records;
      item.categoryOrder = data.categoryOrder || lastCategoryOrder;
      item.tags = records.map(tag => tag.name);
      item.detailsVersion = data.version;
      return item;
    }
    // Keep successes from earlier chunks if a later request fails. Undo can act on exactly those revisions.
    async function apply(action, records, options = {}) {
      const succeeded = [], failed = [];
      let firstRevision, revision, contiguous = true;
      for (let offset = 0; offset < records.length; offset += 500) {
        const chunk = records.slice(offset, offset + 500);
        const versions = Object.fromEntries(chunk.map(row => [row.id, row.version]));
        const payload = {action, ids:chunk.map(row => row.id), versions, ...options};
        try {
          const request = {
            method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key()},
            body:JSON.stringify(payload)
          };
          let result;
          try { result=await json('/v1/actions',request); }
          catch(error){
            if(error.status && error.status<500)throw error;
            result=await json('/v1/actions',request);
          }
          const outcomes = new Map(result.items.map(row => [row.id, row]));
          if (offset === 0) firstRevision = result.previousRevision;
          else if (result.previousRevision !== revision) contiguous = false;
          revision = result.revision;
          for (const row of chunk) {
            const response = outcomes.get(row.id);
            if (response?.ok) succeeded.push({...row, version:response.version});
            else failed.push(response?.error || '主机未确认该项操作');
          }
        } catch (error) {
          for(let remaining=offset;remaining<records.length;remaining++)failed.push(error.message);
          break;
        }
      }
      return {succeeded, failed, firstRevision, revision, contiguous, action, options};
    }

    async function refreshAfter(change) {
      const scope = active;
      if (!change || !scope || scope.type !== 'photos' || scope.loading || scope.restoring ||
          scope.revision !== change.firstRevision || !Number.isInteger(change.firstRevision) ||
          !change.contiguous || change.failed.length || scope.params.sort === 'random') return refresh();
      const {action, options} = change;
      const sameOrder = action === 'bookmark' || (action === 'favorite' && !scope.params.favorites) ||
        (action.startsWith('tag_') && !scope.params.include && !scope.params.exclude && !scope.params.q);
      if (!sameOrder || !scope.rows.length) return refresh();
      // Only our own revision changed and this action preserves membership and ordering.
      // Resume from the last loaded photo without downloading the entire prefix again.
      const tail = scope.rows[scope.rows.length-1];
      const page = await json(endpoint('/v1/photos', {...scope.params, anchor:tail.id, limit:1}),
        {signal:scope.abort.signal}).catch(() => null);
      if (active !== scope) return refresh();
      if (!page?.anchored || page.revision !== change.revision || scope.loading ||
          scope.rows[scope.rows.length-1] !== tail) return refresh();
      for (const [id, other] of scopes) {
        if (other !== scope) {other.abort.abort(); scopes.delete(id);}
      }
      if (action !== 'bookmark') {
        for (const row of change.succeeded) {
          const known = scope.records.get(row.id);
          if (!known) continue;
          known.version = row.version;
          known.detailsVersion = undefined;
          if (action === 'favorite') known.favorite = options.value;
        }
      } else {
        // A tag bookmark affects tag details on any loaded photo.
        for (const known of scope.records.values()) known.detailsVersion = undefined;
      }
      Object.assign(scope,{revision:page.revision,cursor:page.nextCursor,done:!page.nextCursor});
      onChange();
    }
    async function appendTags(scope, owner) {
      const catalog = scope.catalog, start = catalog.items.length;
      const params = {...scope.params, offset:String(start), limit:'240'};
      const result = await json(endpoint('/v1/tags', params), {signal:owner.abort.signal});
      if (active !== owner || owner.abort.signal.aborted) return;
      let seen = tagPageIds.get(catalog);
      if (!seen) {
        seen = new Set(catalog.items.map(tag => tag.id));
        tagPageIds.set(catalog, seen);
      }
      for (const tag of result.items || []) {
        if (!seen.has(tag.id)) {
          seen.add(tag.id);
          catalog.items.push(tag);
        }
      }
      catalog.hasMore = Boolean(result.hasMore);
      catalog.total = result.total ?? catalog.items.length;
      return catalog.items.length - start;
    }
    async function loadMoreTags(scope = active) {
      if (!scope || scope.type !== 'tags' || !scope.catalog?.hasMore || scope.loadingMore) return false;
      scope.loadingMore = appendTags(scope, scope).then(added => added !== undefined).catch(error => {
        if (error.name !== 'AbortError') scope.error = error.message;
        return false;
      }).finally(() => {
        scope.loadingMore = null;
        if (active === scope && !scope.abort.signal.aborted) onChange();
      });
      return scope.loadingMore;
    }

    async function countPhotos(params = {}, signal) {
      const clean = {};
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') clean[k] = String(v);
      }
      return json(endpoint('/v1/photos/count', clean), {signal});
    }

    function hasCached(state, grid) {
      const id = JSON.stringify(scopeOf(state, grid));
      const scope = scopes.get(id);
      return Boolean(scope && (grid ? scope.rows.length > 0 || scope.done : Boolean(scope.catalog)));
    }

    return { ensure, hasCached, refresh, refreshAfter, next, readerPages, readerSequence, detail, apply, loadMoreTags, countPhotos, current:() => active };
  }

  window.HostLibrary = {create, json, thumbnail, preview, key, endpoint};
})();
