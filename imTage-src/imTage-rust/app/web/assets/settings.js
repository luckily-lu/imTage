(() => {
  'use strict';

  const intervals = [3, 5, 10];
  const densities = [['large', '大缩略图'], ['standard', '标准缩略图'], ['small', '小缩略图']];
  const densityLabels = Object.fromEntries(densities);
  let session, toastTimer = 0;

  function toast(message, { duration = 3200 } = {}) {
    const el = session?.dialog?.querySelector('.settings-toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.getAnimations?.().forEach(a => a.cancel());
    if (!message) {
      el.hidden = true;
      return;
    }
    el.textContent = message;
    el.hidden = false;
    toastTimer = setTimeout(() => {
      if (!el.isConnected) return;
      if (window.albumReducedMotion?.() || !el.animate) {
        el.hidden = true;
        return;
      }
      el.animate(
        [{ opacity: 1, transform: 'translate(-50%, 0) scale(1)' }, { opacity: 0, transform: 'translate(-50%, 6px) scale(.96)' }],
        { duration: 160, easing: 'ease-in' }
      ).finished.then(() => { el.hidden = true; }, () => { el.hidden = true; });
    }, duration);
  }

  function close(restoreFocus = false) {
    if (!session || session.closing) return;
    clearTimeout(toastTimer);
    const current = session;
    current.closing = true;
    if (window.AlbumPopover.isOpen()) window.AlbumPopover.close(false);
    const panel = current.dialog.querySelector('.settings-window');
    panel.inert = true;
    current.dialog.classList.remove('settings-entered');
    document.body.classList.remove('settings-visible');
    const finishes = panel.getAnimations().map(animation => animation.finished);
    Promise.allSettled(finishes).then(() => {
      if (session !== current) return;
      current.events.abort();
      current.dialog.close();
      current.dialog.replaceChildren();
      session = undefined;
      current.onClosed?.();
      if (restoreFocus && window.albumKeyboardModality?.() && current.trigger?.isConnected) current.trigger.focus({ preventScroll: true });
    });
  }

  function dismissTopLayer(event) {
    event.preventDefault();
    event.stopPropagation();
    if (window.AlbumPopover.isOpen()) window.AlbumPopover.close(true);
    else close(true);
  }

  const TAB_META = {
    'settings-browsing-tab': { title: '通用与浏览', sub: '幻灯片、照片墙密度、过渡动效与在线画质' },
    'settings-library-tab': { title: '文件夹与导入', sub: '管理本地图片目录、扫描任务与归档索引' },
    'settings-tagging-tab': { title: 'AI 标签标注', sub: 'CL Tagger v2 推理进度、按目录控制与引擎状态' },
    'settings-host-tab': { title: '存储与共享', sub: '本地存储缓存、在线保存目录与手机局域网共享' },
    'settings-online-tab': { title: '图源与筛选', sub: '启用在线站点、多选内容分级与全局标签屏蔽' },
    'settings-network-tab': { title: '账号与网络', sub: '站点登录凭据、代理访问方式与图片加速镜像' },
    'settings-downloads-tab': { title: '下载管理', sub: '按状态分组查看下载进度、重试失败与清理重复' },
    'settings-about-tab': { title: '关于与更新', sub: '版本信息、开源仓库与模型许可说明' },
  };

  function open({ settings, onSetting, onClosed, trigger = document.activeElement, initialTab }) {
    if (session) return;
    const dialog = document.getElementById('settings-modal');
    const events = new AbortController();
    const listener = { signal: events.signal };
    dialog.setAttribute('aria-labelledby', 'settings-title');
    dialog.tabIndex = -1;
    dialog.innerHTML = `
      <div class="settings-window liquid-glass">
        <div class="settings-sidebar">
          <h2 id="settings-title">设置</h2>
          <div class="settings-tabs" role="tablist" aria-label="设置分类" aria-orientation="vertical">
            <span class="settings-tab-pill" aria-hidden="true"></span>
            <div class="settings-nav-section" aria-hidden="true">通用</div>
            <button type="button" role="tab" id="settings-browsing-tab" aria-controls="settings-browsing" aria-selected="true">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="sliders"></span><span class="settings-nav-lbl">通用与浏览</span>
            </button>
            <div class="settings-nav-section" aria-hidden="true">本地图库</div>
            <button type="button" role="tab" id="settings-library-tab" aria-controls="settings-library" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="folder"></span><span class="settings-nav-lbl">文件夹与导入</span><span class="settings-tab-dot" hidden aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" id="settings-tagging-tab" aria-controls="settings-tagging" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="tags"></span><span class="settings-nav-lbl">AI 标签标注</span><span class="settings-tab-dot" hidden aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" id="settings-host-tab" aria-controls="settings-host" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="monitor"></span><span class="settings-nav-lbl">存储与共享</span>
            </button>
            <div class="settings-nav-section" aria-hidden="true">在线图库</div>
            <button type="button" role="tab" id="settings-online-tab" aria-controls="settings-online" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="globe"></span><span class="settings-nav-lbl">图源与筛选</span>
            </button>
            <button type="button" role="tab" id="settings-network-tab" aria-controls="settings-network" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="key"></span><span class="settings-nav-lbl">账号与网络</span>
            </button>
            <button type="button" role="tab" id="settings-downloads-tab" aria-controls="settings-downloads" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="download"></span><span class="settings-nav-lbl">下载管理</span><span class="settings-tab-dot" hidden aria-hidden="true"></span>
            </button>
            <div class="settings-nav-section" aria-hidden="true">系统</div>
            <button type="button" role="tab" id="settings-about-tab" aria-controls="settings-about" aria-selected="false" tabindex="-1">
              <span class="settings-nav-ico" aria-hidden="true" data-tab-icon="info"></span><span class="settings-nav-lbl">关于与更新</span>
            </button>
          </div>
        </div>
        <div class="settings-pane">
          <div class="settings-scroll-wrap lg-scroll" data-bar data-foot>
            <div class="settings-scroll">
              <div class="settings-groups">
              <section role="tabpanel" id="settings-browsing" aria-labelledby="settings-browsing-tab">
                <div class="host-group">
                  <div class="host-group-head"><h4 class="host-group-title">外观与浏览</h4></div>
                  <div class="settings-group">
                    <button class="settings-row" type="button" id="album-setting-seconds" aria-haspopup="menu" aria-expanded="false">
                      <span><span class="settings-label">播放间隔</span>
                        <span class="settings-detail">幻灯片播放时每张照片停留的时间</span></span>
                      <span class="settings-current"><span data-seconds></span>
                        <svg aria-hidden="true" viewBox="0 0 16 20"><path d="m4 7 4-4 4 4m-8 6 4 4 4-4"/></svg>
                      </span>
                    </button>
                    <button class="settings-row" type="button" id="album-setting-density" aria-haspopup="menu" aria-expanded="false">
                      <span><span class="settings-label">默认网格密度</span>
                        <span class="settings-detail">控制照片墙每行显示的缩略图尺寸</span></span>
                      <span class="settings-current"><span data-density></span>
                        <svg aria-hidden="true" viewBox="0 0 16 20"><path d="m4 7 4-4 4 4m-8 6 4 4 4-4"/></svg>
                      </span>
                    </button>
                    <button class="settings-row" type="button" id="album-setting-motion" role="switch" aria-labelledby="settings-motion-label" aria-describedby="settings-motion-detail">
                      <span><span class="settings-label" id="settings-motion-label">减少动态效果</span>
                        <span class="settings-detail" id="settings-motion-detail">减弱页面切换、液态形变与多页翻页动画</span></span>
                      <span class="settings-switch" aria-hidden="true"></span>
                    </button>
                  </div>
                </div>
                <div id="settings-browsing-online-slot"></div>
              </section>
              <section role="tabpanel" id="settings-library" aria-labelledby="settings-library-tab" hidden></section>
              <section role="tabpanel" id="settings-tagging" aria-labelledby="settings-tagging-tab" hidden></section>
              <section role="tabpanel" id="settings-host" aria-labelledby="settings-host-tab" hidden></section>
              <section role="tabpanel" id="settings-online" aria-labelledby="settings-online-tab" hidden></section>
              <section role="tabpanel" id="settings-network" aria-labelledby="settings-network-tab" hidden></section>
              <section role="tabpanel" id="settings-downloads" aria-labelledby="settings-downloads-tab" hidden></section>
              <section role="tabpanel" id="settings-about" aria-labelledby="settings-about-tab" hidden></section>
              </div>
            </div>
          </div>
          <header class="settings-head">
            <div class="settings-head-titles">
              <h3 data-panel-title>通用与浏览</h3>
              <p class="settings-head-sub" data-panel-sub>幻灯片、照片墙密度、过渡动效与在线画质</p>
            </div>
          </header>
        </div>
        <button class="settings-back liquid-glass" type="button" aria-label="关闭设置" data-tooltip="关闭设置" data-shortcut="Esc" data-tooltip-place="bottom">
          <span data-tab-icon="x" aria-hidden="true"></span>
        </button>
        <div class="settings-toast" role="status" aria-live="polite" hidden></div>
      </div>`;
    for (const mark of dialog.querySelectorAll('[data-tab-icon]')) {
      mark.replaceChildren(window.albumIconNode(mark.dataset.tabIcon, 16));
    }
    const scrollWrap = dialog.querySelector('.settings-scroll-wrap');
    const scroll = dialog.querySelector('.settings-scroll');
    const header = dialog.querySelector('.settings-head');
    window.attachWinDrag?.(header);
    const scrollSoften = window.Glisse?.attachScrollSoften?.(scrollWrap, scroll, { bar: 86, foot: 28 });
    events.signal.addEventListener('abort', () => scrollSoften?.destroy?.(), { once: true });
    const tablist = dialog.querySelector('.settings-tabs');
    const tabPill = tablist.querySelector('.settings-tab-pill');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const groupsEl = dialog.querySelector('.settings-groups');
    const compact = matchMedia('(max-width: 620px)');
    let currentTabIdx = 0;

    // Fluid spring pill indicator matching ReactDrops / FluidUI / Glisse feel
    const pillPos = { x: 0, y: 0, w: 0, h: 0 };
    const paintPill = () => {
      if (!tabPill) return;
      tabPill.style.width = pillPos.w.toFixed(1) + 'px';
      tabPill.style.height = pillPos.h.toFixed(1) + 'px';
      tabPill.style.transform = `translate3d(${pillPos.x.toFixed(2)}px, ${pillPos.y.toFixed(2)}px, 0)`;
    };
    const mkSpring = (key) => window.Glisse?.createSpring
      ? window.Glisse.createSpring(0, 460, 32, v => { pillPos[key] = v; paintPill(); }, { posEps: 0.08, velEps: 0.8 })
      : null;
    const spX = mkSpring('x'), spY = mkSpring('y'), spW = mkSpring('w'), spH = mkSpring('h');
    if (spX) tabPill.style.transition = 'none';

    function moveTabPill(active, instant = false) {
      if (!tabPill || !active) return;
      const w = active.offsetWidth, h = active.offsetHeight, x = active.offsetLeft, y = active.offsetTop;
      const snap = instant || window.albumReducedMotion?.() || !spX;
      if (spX) {
        spX.set(x, snap); spY.set(y, snap); spW.set(w, snap); spH.set(h, snap);
        if (snap) { pillPos.x = x; pillPos.y = y; pillPos.w = w; pillPos.h = h; paintPill(); }
        return;
      }
      if (snap) tabPill.style.transition = 'none';
      pillPos.x = x; pillPos.y = y; pillPos.w = w; pillPos.h = h;
      paintPill();
      if (snap) { void tabPill.offsetWidth; tabPill.style.transition = ''; }
    }
    function updateOrientation() {
      tablist.setAttribute('aria-orientation', compact.matches ? 'horizontal' : 'vertical');
      moveTabPill(tabs[currentTabIdx], true);
    }
    const tabObserver = new ResizeObserver(() => moveTabPill(tabs[currentTabIdx], true));
    tabObserver.observe(tablist);
    events.signal.addEventListener('abort', () => tabObserver.disconnect(), { once: true });
    function activateTab(active, instant = false) {
      if (!active) return;
      if (!instant && active === tabs[currentTabIdx] && active.getAttribute('aria-selected') === 'true') return;
      const nextIdx = Math.max(0, tabs.indexOf(active));
      groupsEl.style.setProperty('--panel-y', nextIdx >= currentTabIdx ? '8px' : '-8px');
      currentTabIdx = nextIdx;
      for (const tab of tabs) {
        const selected = tab === active;
        tab.tabIndex = selected ? 0 : -1;
        tab.setAttribute('aria-selected', String(selected));
        dialog.querySelector('#' + tab.getAttribute('aria-controls')).hidden = !selected;
      }
      moveTabPill(active, instant);
      window.ImtageOnline?.settings(dialog, active.id);
      if (tablist.contains(document.activeElement) && document.activeElement !== active) {
        active.focus({ preventScroll: true });
      }
      const meta = TAB_META[active.id];
      header.querySelector('[data-panel-title]').textContent = meta ? meta.title : active.textContent.trim();
      const subEl = header.querySelector('[data-panel-sub]');
      if (subEl) subEl.textContent = meta?.sub || '';
      scroll.scrollTop = 0;
      syncScrollEdge();
      dialog.dispatchEvent(new Event('settings-tab-changed'));
    }
    for (const tab of tabs) tab.addEventListener('click', event => {
      activateTab(tab);
      if (event.detail > 0) tab.blur();
    }, listener);
    tablist.addEventListener('keydown', event => {
      const index = tabs.indexOf(event.target);
      if (index < 0) return;
      const previous = compact.matches ? 'ArrowLeft' : 'ArrowUp';
      const next = compact.matches ? 'ArrowRight' : 'ArrowDown';
      let target;
      switch (event.key) {
        case previous: target = tabs.at(index - 1); break;
        case next: target = tabs[(index + 1) % tabs.length]; break;
        case 'Home': target = tabs[0]; break;
        case 'End': target = tabs.at(-1); break;
        default: return;
      }
      event.preventDefault();
      activateTab(target);
      target.focus({ preventScroll: true });
    }, listener);
    compact.addEventListener('change', updateOrientation, listener);
    updateOrientation();
    const durationRow = dialog.querySelector('#album-setting-seconds');
    const durationText = durationRow.querySelector('[data-seconds]');
    const densityRow = dialog.querySelector('#album-setting-density');
    const densityText = densityRow.querySelector('[data-density]');
    const motion = dialog.querySelector('#album-setting-motion');
    const current = {
      dialog, events, trigger, onClosed, closing: false,
      reduced: settings.reduceMotion, seconds: settings.seconds,
      density: densityLabels[settings.density] ? settings.density : 'standard',
      activateTabById: id => activateTab(dialog.querySelector('#' + id)),
    };
    session = current;
    durationText.textContent = current.seconds + ' 秒';
    densityText.textContent = densityLabels[current.density];
    motion.setAttribute('aria-checked', String(current.reduced));
    durationRow.addEventListener('click', e => {
      if (e.detail > 0) durationRow.blur();
      window.AlbumPopover.open({
        anchor: durationRow, label: '播放间隔', container: dialog,
        items: intervals.map(seconds => ({
          label: seconds + ' 秒', checked: current.seconds === seconds,
          run() { current.seconds = seconds; durationText.textContent = seconds + ' 秒'; onSetting('seconds', seconds); },
        })),
      });
    }, listener);
    densityRow.addEventListener('click', e => {
      if (e.detail > 0) densityRow.blur();
      window.AlbumPopover.open({
        anchor: densityRow, label: '默认网格密度', container: dialog,
        items: densities.map(([value, label]) => ({
          label, checked: current.density === value,
          run() { current.density = value; densityText.textContent = label; onSetting('density', value); },
        })),
      });
    }, listener);
    motion.addEventListener('click', e => {
      if (e.detail > 0) motion.blur();
      current.reduced = !current.reduced;
      motion.setAttribute('aria-checked', String(current.reduced));
      onSetting('reduceMotion', current.reduced);
    }, listener);
    dialog.querySelector('.settings-back').addEventListener('click', e => close(e.detail === 0), listener);
    window.DesktopSettings.mount(dialog, events.signal);
    let backdropDown = false;
    dialog.addEventListener('pointerdown', e => { backdropDown = e.target === dialog; }, listener);
    dialog.addEventListener('click', e => { if (backdropDown && e.target === dialog) close(false); backdropDown = false; }, listener);
    dialog.addEventListener('cancel', dismissTopLayer, listener);
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.defaultPrevented) dismissTopLayer(event);
    }, listener);
    function syncScrollEdge() {
      const top = scroll.scrollTop;
      const barH = compact.matches ? 0 : Math.max(86, Math.round((header.offsetHeight || 72) + 14));
      const footH = compact.matches ? 18 : 28;
      header.style.setProperty('--collapse', String(Math.min(1, Math.max(0, top / 48))));
      scrollSoften?.sync(barH, footH);
    }
    scroll.addEventListener('scroll', syncScrollEdge, { passive: true, signal: events.signal });
    const scrollEdgeObs = new ResizeObserver(syncScrollEdge);
    scrollEdgeObs.observe(scroll);
    scrollEdgeObs.observe(groupsEl);
    scrollEdgeObs.observe(header);
    events.signal.addEventListener('abort', () => scrollEdgeObs.disconnect(), { once: true });

    document.body.classList.add('settings-visible');
    dialog.showModal();
    window.ImtageOnline?.syncSettingsDot?.(dialog);
    const startTab = initialTab ? dialog.querySelector('#' + initialTab) : tabs[0];
    activateTab(startTab || tabs[0], true);
    dialog.focus({ preventScroll: true });
    dialog.querySelector('.settings-window').getBoundingClientRect();
    dialog.classList.add('settings-entered');
  }

  window.AlbumSettings = {
    open,
    toast,
    isOpen: () => Boolean(session),
    switchTab: id => session?.activateTabById?.(id),
  };
})();
