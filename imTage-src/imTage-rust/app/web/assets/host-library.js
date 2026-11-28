(() => {
  'use strict';

  window.imTageDesktop = true;

  async function json(path, options) {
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

  function create(onChange) {
    const scopes = new Map();
    let active;
    let lastCategoryOrder = null;
    function photo(row, existing) {
      if (existing && existing.version > row.version) return existing;
      const target = existing || {tags:[]};
      if (target.version !== row.version) target.detailsVersion = undefined;
      return Object.assign(target, row, {
        w: row.width, h: row.height, title: row.name,
        sizeLabel: formatBytes(row.bytes),
        src: thumbnail(row.id, row.thumbnailVersion),
        originalSrc: photoPath(row.id) + '/original?v=' + row.thumbnailVersion
      });
    }
    function next(scope = active) {
      if (!scope || scope.done) return Promise.resolve([]);
      if (scope.loading) return scope.loading;
      const params = {...scope.params};
      async function read() {
        let result;
        if (scope.type === 'photos') {
          params.limit = 96;
          if (scope.cursor) params.cursor = scope.cursor;
          if (scope.seed) params.seed = scope.seed;
          try {
            result = await json(endpoint('/v1/photos', params), {signal:scope.abort.signal});
          } catch (error) {
            if (error.status !== 409 || !params.cursor) throw error;
            delete params.cursor;
            result = await json(endpoint('/v1/photos', params), {signal:scope.abort.signal});
            scope.rows.length = 0;
          }
          scope.cursor = result.nextCursor;
          scope.seed = result.seed || '';
          scope.done = !scope.cursor;
          const added = result.items.map(row => photo(row, scope.records.get(row.id)));
          added.forEach(row => scope.records.set(row.id, row));
          scope.rows.push(...added);
          scope.revision = result.revision;
          return added;
        }
        result = await json(endpoint('/v1/' + scope.type, params), {signal:scope.abort.signal});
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
      active = scopes.get(id);
      if (!active) {
        active = {...filter, id, rows:[], records:new Map(), abort:new AbortController(), done:false};
        if (scopes.size >= 8) {
          const oldest = scopes.keys().next().value;
          scopes.get(oldest).abort.abort();
          scopes.delete(oldest);
        }
        scopes.set(id, active);
        next(active);
      } else {
        scopes.delete(id);
        scopes.set(id, active);
      }
      return active;
    }
    async function refresh() {
      const previous = active;
      scopes.forEach(scope => scope.abort.abort());
      scopes.clear();
      if (!previous) return Promise.resolve();
      const scope = {...previous, loading:null, abort:new AbortController(), cursor:null, done:false, error:'',restoring:true};
      scope.records = new Map(previous.records);
      scope.rows = [];
      active = scope;
      scopes.set(scope.id,scope);
      const pages = Math.min(Math.max(1, Math.ceil(previous.rows.length / 96)), 4);
      for(let page=0;page<pages && active===scope && !scope.done && !scope.error;page++) await next(scope);
      scope.restoring=false;
      if(scope.error && !scope.rows.length)scope.rows=previous.rows;
      if(active===scope)onChange();
    }
    async function detail(item, force = false) {
      if (!force && item.detailsVersion === item.version) return item;
      const data = await json(photoPath(item.id));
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
      return {succeeded, failed};
    }
    async function loadMoreTags(scope = active) {
      if (!scope || scope.type !== 'tags' || !scope.catalog?.hasMore || scope.loadingMore) return false;
      scope.loadingMore = (async () => {
        const params = {
          ...scope.params,
          offset: String(scope.catalog.items.length),
          limit: '240',
        };
        const result = await json(endpoint('/v1/tags', params), {signal: scope.abort.signal});
        if (active !== scope || scope.abort.signal.aborted) return false;
        const seen = new Set(scope.catalog.items.map(t => t.id));
        scope.catalog.items.push(...(result.items || []).filter(t => !seen.has(t.id)));
        scope.catalog.hasMore = Boolean(result.hasMore);
        scope.catalog.total = result.total ?? scope.catalog.items.length;
        return true;
      })().catch(error => {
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

    return { ensure, refresh, next, detail, apply, loadMoreTags, countPhotos, current:() => active };
  }

  window.HostLibrary = {create, json, thumbnail, preview, key, endpoint};
})();
