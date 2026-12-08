(() => {
  'use strict';

  const intervals = [3, 5, 10];
  const densities = [['large', '大缩略图'], ['standard', '标准缩略图'], ['small', '小缩略图']];
  const densityLabels = Object.fromEntries(densities);
  let session;

  function close(restoreFocus = false) {
    if (!session || session.closing) return;
    const current = session;
    current.closing = true;
    if (window.AlbumPopover.isOpen()) window.AlbumPopover.close(false);
    const panel = current.dialog.querySelector('.settings-window');
    panel.inert = true;
    current.dialog.classList.remove('settings-entered');
    document.body.classList.remove('settings-visible');
    // 等真正呈现的离场过渡结束，包含打开途中反向收起及系统减少动态效果。
    // 在最后一帧之前保留原生模态隔离，避免焦点或顶层切换打断背景恢复。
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

  function open({ settings, onSetting, onClosed, trigger = document.activeElement }) {
    if (session) return;
    const dialog = document.getElementById('settings-modal');
    const events = new AbortController();
    const listener = { signal: events.signal };
    dialog.setAttribute('aria-labelledby', 'settings-title');
    dialog.tabIndex = -1;
    dialog.innerHTML = `
      <div class="settings-window">
        <div class="settings-sidebar">
          <h2 id="settings-title">设置</h2>
          <div class="settings-tabs" role="tablist" aria-label="设置分类" aria-orientation="vertical">
            <span class="settings-tab-pill" aria-hidden="true"></span>
            <button type="button" role="tab" id="settings-browsing-tab" aria-controls="settings-browsing" aria-selected="true">
              <span aria-hidden="true" data-tab-icon="sliders"></span>浏览与播放
            </button>
            <button type="button" role="tab" id="settings-library-tab" aria-controls="settings-library" aria-selected="false" tabindex="-1">
              <span aria-hidden="true" data-tab-icon="folder"></span>图库与文件夹<span class="settings-tab-dot" hidden aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" id="settings-tagging-tab" aria-controls="settings-tagging" aria-selected="false" tabindex="-1">
              <span aria-hidden="true" data-tab-icon="tags"></span>标签标注<span class="settings-tab-dot" hidden aria-hidden="true"></span>
            </button>
            <button type="button" role="tab" id="settings-host-tab" aria-controls="settings-host" aria-selected="false" tabindex="-1">
              <span aria-hidden="true" data-tab-icon="monitor"></span>主机与设备
            </button>
            <button type="button" role="tab" id="settings-about-tab" aria-controls="settings-about" aria-selected="false" tabindex="-1">
              <span aria-hidden="true" data-tab-icon="info"></span>关于
            </button>
          </div>
          <div class="settings-library-tools">
            <button class="settings-import liquid-glass" type="button">
              <span data-tab-icon="plus" aria-hidden="true"></span>导入文件夹
            </button>
          </div>
        </div>
        <div class="settings-scroll">
          <header class="settings-head">
            <h3 data-panel-title>浏览与播放</h3>
          </header>
          <div class="settings-groups">
            <section role="tabpanel" id="settings-browsing" aria-labelledby="settings-browsing-tab">
              <div class="settings-group">
                <button class="settings-row" type="button" id="album-setting-seconds" aria-haspopup="menu" aria-expanded="false">
                  <span><span class="settings-label">播放间隔</span>
                    <span class="settings-detail">播放时每张照片停留的时间</span></span>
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
                    <span class="settings-detail" id="settings-motion-detail">减少浏览照片时的过渡动画</span></span>
                  <span class="settings-switch" aria-hidden="true"></span>
                </button>
              </div>
            </section>
            <section role="tabpanel" id="settings-library" aria-labelledby="settings-library-tab" hidden></section>
            <section role="tabpanel" id="settings-tagging" aria-labelledby="settings-tagging-tab" hidden></section>
            <section role="tabpanel" id="settings-host" aria-labelledby="settings-host-tab" hidden></section>
            <section role="tabpanel" id="settings-about" aria-labelledby="settings-about-tab" hidden></section>
          </div>
        </div>
        <button class="settings-back liquid-glass" type="button" aria-label="关闭设置" data-tooltip="关闭设置" data-shortcut="Esc" data-tooltip-place="bottom">
          <span data-tab-icon="x" aria-hidden="true"></span>
        </button>
      </div>`;
    for (const mark of dialog.querySelectorAll('[data-tab-icon]')) {
      mark.innerHTML = window.albumIcon(mark.dataset.tabIcon, 18);
    }
    const scroll = dialog.querySelector('.settings-scroll');
    const header = dialog.querySelector('.settings-head');
    window.attachWinDrag?.(header);
    const tablist = dialog.querySelector('.settings-tabs');
    const tabPill = tablist.querySelector('.settings-tab-pill');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const groupsEl = dialog.querySelector('.settings-groups');
    const compact = matchMedia('(max-width: 580px)');
    let currentTabIdx = 0;
    function moveTabPill(active, instant = false) {
      if (!tabPill || !active) return;
      if (instant) tabPill.style.transition = 'none';
      tabPill.style.width = active.offsetWidth + 'px';
      tabPill.style.height = active.offsetHeight + 'px';
      tabPill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
      if (instant) {
        void tabPill.offsetWidth;
        tabPill.style.transition = '';
      }
    }
    function updateOrientation() {
      tablist.setAttribute('aria-orientation', compact.matches ? 'horizontal' : 'vertical');
      moveTabPill(tabs[currentTabIdx], true);
    }
    const tabObserver = new ResizeObserver(() => moveTabPill(tabs[currentTabIdx], true));
    tabObserver.observe(tablist);
    events.signal.addEventListener('abort', () => tabObserver.disconnect(), { once: true });
    function activateTab(active, instant = false) {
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
      if (tablist.contains(document.activeElement) && document.activeElement !== active) {
        active.focus({ preventScroll: true });
      }
      header.querySelector('[data-panel-title]').textContent = active.textContent.trim();
      scroll.scrollTop = 0;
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
    };
    session = current;
    durationText.textContent = current.seconds + ' 秒';
    densityText.textContent = densityLabels[current.density];
    motion.setAttribute('aria-checked', String(current.reduced));
    durationRow.addEventListener('click', e => {
      if (e.detail > 0) durationRow.blur();
      window.AlbumPopover.open({
        anchor: durationRow,
        label: '播放间隔',
        container: dialog,
        items: intervals.map(seconds => ({
          label: seconds + ' 秒', checked: current.seconds === seconds,
          run() {
            current.seconds = seconds;
            durationText.textContent = seconds + ' 秒';
            onSetting('seconds', seconds);
          },
        })),
      });
    }, listener);
    densityRow.addEventListener('click', e => {
      if (e.detail > 0) densityRow.blur();
      window.AlbumPopover.open({
        anchor: densityRow,
        label: '默认网格密度',
        container: dialog,
        items: densities.map(([value, label]) => ({
          label, checked: current.density === value,
          run() {
            current.density = value;
            densityText.textContent = label;
            onSetting('density', value);
          },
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
    const importFolder = window.DesktopSettings.mount(dialog, events.signal);
    dialog.querySelector('.settings-import').addEventListener('click', e => {
      if (e.detail > 0) e.currentTarget.blur();
      activateTab(dialog.querySelector('#settings-library-tab'));
      importFolder();
    }, listener);
    let backdropDown = false;
    dialog.addEventListener('pointerdown', e => { backdropDown = e.target === dialog; }, listener);
    dialog.addEventListener('click', e => { if (backdropDown && e.target === dialog) close(false); backdropDown = false; }, listener);
    dialog.addEventListener('cancel', dismissTopLayer, listener);
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.defaultPrevented) dismissTopLayer(event);
    }, listener);
    scroll.addEventListener('scroll', () => {
      header.style.setProperty('--collapse', String(Math.min(1, Math.max(0, scroll.scrollTop / 56))));
    }, { passive: true, signal: events.signal });

    document.body.classList.add('settings-visible');
    dialog.showModal();
    moveTabPill(tabs[0], true);
    dialog.focus({ preventScroll: true });
    // Commit the initial transform once so opening and closing follow the same curve.
    dialog.querySelector('.settings-window').getBoundingClientRect();
    dialog.classList.add('settings-entered');
  }

  window.AlbumSettings = { open, close, isOpen: () => Boolean(session) };
})();
