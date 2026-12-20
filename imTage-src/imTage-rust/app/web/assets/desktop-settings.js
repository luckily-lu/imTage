/* Windows 主机管理。页面只获得相册数据，桌面壳负责认证与原生文件夹选择。 */
(() => {
  "use strict";
  const { el: make, fmtNum, fmtBytes: uiFmtBytes } = window.AlbumUI;
  const key = "imtage.browsing";
  const FALLBACK_VERSION = document.documentElement.dataset.appVersion || "2.0.1";
  const REPO_URL = "https://github.com/luckily-lu/imTage";
  let pendingDrop, presentDrop;
  window.addEventListener("imtage-folder-drop", event => {
    if (document.body.classList.contains("online-mode")) return;
    const drop = event.detail;
    if (!drop || typeof drop.id !== "string" || typeof drop.path !== "string") return;
    if (document.querySelector("dialog:modal:not(#settings-modal)")) return;
    pendingDrop = drop;
    if (!document.querySelector("#settings-modal")?.open) document.getElementById("settings-button")?.click();
    presentDrop?.();
  });

  function preferences() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(key)) || {}; } catch {}
    const rawCols = Number(saved.columns);
    return {
      seconds: [3, 5, 10].includes(saved.seconds) ? saved.seconds : 5,
      reduceMotion: saved.reduceMotion ?? window.albumReducedMotion(),
      density: ["large", "standard", "small"].includes(saved.density) ? saved.density : "standard",
      columns: Number.isInteger(rawCols) && rawCols >= 1 && rawCols <= 12 ? rawCols : null,
    };
  }
  function savePreference(name, value) {
    try { localStorage.setItem(key, JSON.stringify({ ...preferences(), [name]: value })); } catch {}
  }

  function request(path, body, signal) {
    const opts = body === undefined
      ? { signal }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
    return window.HostLibrary.json(path, opts);
  }

  const fmtPath = p => {
    const s = String(p || "");
    if (s.startsWith("\\\\?\\UNC\\")) return "\\\\" + s.slice(8);
    if (s.startsWith("\\\\?\\")) return s.slice(4);
    return s;
  };
  const fmtBytes = bytes => uiFmtBytes(bytes, { giB: true });
  const fmtDuration = sec => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60), remS = s % 60;
    if (m < 60) return m + " 分" + (remS ? " " + remS + " 秒" : "");
    const h = Math.floor(m / 60), remM = m % 60;
    return h + " 小时" + (remM ? " " + remM + " 分" : "");
  };

  const scanLabels = {
    queued: "等待中", counting: "统计文件", running: "扫描中", completed: "已完成",
    partial: "部分完成", cancelled: "已取消", interrupted: "已中断", failed: "失败",
  };
  const phaseLabels = {
    queued: "准备扫描…", counting: "正在统计图片数量…",
    scanning: "正在生成缩略图并同步索引…", finalizing: "正在核对缺失与收尾…",
  };
  const tagStateMeta = {
    idle: { text: "空闲", tone: "neutral" },
    loading_model: { text: "加载模型", tone: "active" },
    running: { text: "标注中", tone: "active" },
    stopping: { text: "正在停止", tone: "warn" },
    paused: { text: "已暂停", tone: "warn" },
    error: { text: "推理异常", tone: "danger" },
  };
  const activeScanStates = new Set(["queued", "counting", "running"]);

  function row(label, detail, value) {
    const element = make("div", "settings-row"), title = make("div");
    title.append(make("span", "settings-label", label));
    if (detail) title.append(make("span", "settings-detail", detail));
    element.append(title);
    if (value !== undefined) element.append(typeof value === "string" ? make("span", "settings-value", value) : value);
    return element;
  }
  function group(title, rows, headerAction) {
    const section = make("div", "host-group"), content = make("div", "settings-group");
    if (title || headerAction) {
      const head = make("div", "host-group-head");
      if (title) head.append(make("h4", "host-group-title", title));
      if (headerAction) head.append(headerAction);
      section.append(head);
    }
    content.append(...rows);
    section.append(content);
    return section;
  }
  function switchRow(label, detail, checked, onChange) {
    const toggle = make("button", "settings-row");
    toggle.type = "button";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(checked));
    toggle.append(...row(label, detail, make("span", "settings-switch")).childNodes);
    toggle.onclick = e => {
      if (e.detail > 0) toggle.blur();
      onChange(toggle.getAttribute("aria-checked") !== "true", toggle);
    };
    return toggle;
  }
  const badge = (text, tone = "neutral") => make("span", "status-badge is-" + tone, text);
  function errorList(items, summaryLabel) {
    const details = make("details", "error-details");
    const list = make("ul", "error-list");
    for (const item of items) {
      const li = make("li");
      li.append(make("span", "error-path host-mono", item.name || fmtPath(item.path) || "未知文件"),
        make("span", "error-msg", item.message || item.error || "处理失败"));
      list.append(li);
    }
    details.append(make("summary", "", summaryLabel), list);
    return details;
  }
  function scanProgressText(task) {
    const total = Number(task.total) || 0, scanned = Number(task.scanned) || 0;
    if (task.phase === "counting" || (task.state === "running" && total === 0 && scanned === 0)) {
      return { indeterminate: true, pct: 0, text: total > 0 ? `正在统计文件… 已发现 ${fmtNum(total)} 张图片` : (phaseLabels[task.phase] || "准备扫描…") };
    }
    const pct = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 100;
    const text = [
      `${fmtNum(scanned)} / ${fmtNum(total)}（${pct}%）`,
      `新增 ${fmtNum(task.imported)}`,
      task.restored ? `唤醒 ${fmtNum(task.restored)}` : "",
      `缩略图 ${fmtNum(task.thumbs)}`,
      `跳过 ${fmtNum(task.skipped)}`,
      task.failed ? `失败 ${fmtNum(task.failed)}` : "",
    ].filter(Boolean).join(" · ");
    return { indeterminate: false, pct, text };
  }

  function mount(dialog, signal) {
    const library = dialog.querySelector("#settings-library");
    const taggingEl = dialog.querySelector("#settings-tagging");
    const host = dialog.querySelector("#settings-host");
    const aboutEl = dialog.querySelector("#settings-about");
    const libDot = dialog.querySelector("#settings-library-tab .settings-tab-dot");
    const tagDot = dialog.querySelector("#settings-tagging-tab .settings-tab-dot");
    dialog.classList.add("desktop-settings");

    let status, tasks, tagging, pair, revision;
    let busy = false, fetching = false, autoTag = true, checkingUpdate = false;
    let timer, expiry, copyTimer, missingPollTimer;
    let confirmRevoke, confirmRemove, confirmPurge = false, confirmClearHistory = false, confirmClearThumbs = false;
    let confirmMissing = false, cleaningMissing = false, missingCleanupNotice = "";
    let sourcesExpanded = false, historyExpanded = false, tagSourcesExpanded = false;
    let confirmRetag = null;
    let renaming = null;
    let updateState = null;
    let copiedUrl = false;
    let drawnLib = "", drawnTagStruct = "", drawnHost = "", drawnAbout = "";
    let tagRefs = null, scanRefs = new Map();

    function say(message) {
      window.AlbumSettings?.toast?.(message);
    }
    function action(label, id, run, extraClass = "", disabled = false) {
      const button = make("button", ("host-action " + extraClass).trim(), label);
      button.type = "button";
      button.dataset.hostAction = id;
      if (disabled) button.dataset.keepDisabled = "true";
      button.disabled = busy || disabled;
      button.onclick = e => {
        if (e.detail > 0) button.blur();
        run(e, button);
      };
      return button;
    }
    function confirmControl({ confirming, triggerLabel, triggerId, cancelLabel = "取消", cancelId, confirmLabel, confirmId, onOpen, onCancel, onConfirm, disabled = false }) {
      if (!confirming) return action(triggerLabel, triggerId, onOpen, "", disabled);
      const box = make("div", "host-choices");
      box.append(
        action(cancelLabel, cancelId, onCancel),
        action(confirmLabel, confirmId, onConfirm, "is-danger")
      );
      return box;
    }
    function collapsibleRows({ items, rows, limit, expanded, unit, toggleId, onToggle, keepFn, slack = 1 }) {
      if (items.length <= limit + slack) return rows;
      if (!expanded) {
        const keep = new Set();
        if (keepFn) items.forEach((item, idx) => { if (keepFn(item, idx)) keep.add(idx); });
        for (let i = 0; i < items.length && keep.size < limit; i++) keep.add(i);
        const shown = [...keep].sort((a, b) => a - b).map(i => rows[i]);
        const hiddenCount = items.length - shown.length;
        if (hiddenCount > 0) {
          shown.push(row(`还有 ${fmtNum(hiddenCount)} ${unit}已折叠`, "",
            action(`展开全部 (${fmtNum(items.length)})`, "expand-" + toggleId, () => onToggle(true))));
        }
        return shown;
      }
      return [...rows, row(`已展开全部 ${fmtNum(items.length)} ${unit}`, "",
        action("收起列表", "collapse-" + toggleId, () => onToggle(false)))];
    }
    function iconAction(iconName, label, id, run) {
      const button = make("button", "host-icon-btn");
      button.type = "button";
      button.dataset.hostAction = id;
      window.AlbumTooltip?.set(button, label);
      button.setAttribute("aria-label", label);
      button.disabled = busy;
      button.append(window.albumIconNode(iconName, 17));
      button.onclick = e => {
        if (e.detail > 0) button.blur();
        run(e, button);
      };
      return button;
    }
    const refreshWall = () => window.dispatchEvent(new Event("imtage-library-refresh"));
    const restoreFocusKey = (container, focusKey) => {
      if (focusKey) [...container.querySelectorAll("[data-host-action]")].find(b => b.dataset.hostAction === focusKey)?.focus({ preventScroll: true });
    };

    function syncDisabled() {
      for (const b of dialog.querySelectorAll(".host-group button, .tag-hero button")) {
        b.disabled = busy || b.dataset.keepDisabled === "true";
      }
    }

    async function submit(work, refreshAfter = true) {
      if (busy) return;
      busy = true;
      say("");
      syncDisabled();
      try {
        await work();
      } catch (error) {
        if (!signal.aborted) say(error.message);
      } finally {
        busy = false;
        if (!signal.aborted) {
          syncDisabled();
          if (refreshAfter) await reload();
        }
      }
    }

    function updateTabDots() {
      if (libDot) libDot.hidden = !status?.activeScans;
      if (tagDot) tagDot.hidden = !["loading_model", "running", "stopping"].includes(status?.tagging?.state);
    }

    function startMissingPoll() {
      clearTimeout(missingPollTimer);
      const tick = async () => {
        if (signal.aborted || !cleaningMissing) return;
        try {
          const next = await request("/v1/admin/status", undefined, signal);
          if (!signal.aborted && cleaningMissing) {
            status = next;
            if (!host.hidden) drawHost();
          }
        } catch {}
        if (!signal.aborted && cleaningMissing) missingPollTimer = setTimeout(tick, 700);
      };
      missingPollTimer = setTimeout(tick, 500);
    }

    function missingThumbRow() {
      const title = "清理缺失原图的缩略图";
      const scanning = Boolean(status.activeScans);
      const prog = status.missingCleanup || {};
      const running = cleaningMissing || Boolean(prog.running);
      const reclaimable = Number(status.missingReclaimableCount ?? status.missingCount) || 0;
      const reclaimableBytes = Number(status.missingReclaimableBytes) || 0;

      if (running) {
        const card = make("div", "settings-row missing-clean-card");
        const top = make("div", "missing-clean-top");
        const titleWrap = make("div", "missing-clean-title");
        titleWrap.append(make("span", "settings-label", title), badge("清理中", "active"));
        top.append(titleWrap, action("清理中…", "clear-missing-running", () => {}, "", true));

        const track = make("div", "progress-track");
        const fill = make("div", "progress-fill");
        const totalPacks = Number(prog.totalPacks) || 0;
        const processedPacks = Number(prog.processedPacks) || 0;
        let statsText = "正在核对缺失原图并准备整理缩略图卷…";
        if (prog.phase === "previews") {
          fill.style.width = "96%";
          statsText = [
            "正在清理高清预览缓存…",
            prog.clearedThumbs ? `已清理缩略图 ${fmtNum(prog.clearedThumbs)} 张` : "",
            prog.reclaimedBytes ? `已释放 ${fmtBytes(prog.reclaimedBytes)}` : "",
          ].filter(Boolean).join(" · ");
        } else if (totalPacks > 0) {
          fill.style.width = Math.min(95, Math.max(4, Math.round((processedPacks / totalPacks) * 100))) + "%";
          statsText = [
            `正在整理缩略图卷 ${fmtNum(processedPacks)} / ${fmtNum(totalPacks)}`,
            prog.clearedThumbs ? `已清理 ${fmtNum(prog.clearedThumbs)} 张` : "",
            prog.reclaimedBytes ? `已释放 ${fmtBytes(prog.reclaimedBytes)}` : "",
          ].filter(Boolean).join(" · ");
        } else {
          fill.classList.add("is-indeterminate");
        }
        track.append(fill);
        card.append(top, track, make("div", "settings-detail host-num", statsText));
        return card;
      }

      const confirming = confirmMissing && reclaimable > 0 && !scanning;
      const controls = confirmControl({
        confirming,
        triggerLabel: "清理…", triggerId: "clear-missing-all",
        cancelId: "cancel-missing-all", confirmLabel: "确认清理", confirmId: "confirm-missing-all",
        disabled: !reclaimable || scanning,
        onOpen: () => { confirmMissing = true; drawHost(); },
        onCancel: () => { confirmMissing = false; drawHost(); },
        onConfirm: () => submit(async () => {
          cleaningMissing = true; confirmMissing = false; missingCleanupNotice = "";
          drawHost();
          say("正在清理缺失原图的缩略图与高清预览，请稍候…");
          startMissingPoll();
          try {
            const res = await request("/v1/admin/thumbs/clear-missing", { confirmed: true });
            const skipped = res.skipped ? `，跳过 ${fmtNum(res.skipped)} 张已找回或无法确认的原图` : "";
            const msg = `已清理 ${fmtNum(res.clearedThumbs)} 张缩略图、${fmtNum(res.clearedPreviews)} 个高清预览，释放 ${fmtBytes(res.reclaimedBytes)}${skipped}`;
            missingCleanupNotice = msg;
            say(msg);
            refreshWall();
          } finally {
            cleaningMissing = false;
            clearTimeout(missingPollTimer);
          }
        }),
      });
      const detail = scanning ? "请等待重新扫描完成后再清理"
        : confirming ? "标签和收藏会保留。原图放回后，重新扫描即可自动生成缩略图。"
        : reclaimable > 0 ? `发现 ${fmtNum(reclaimable)} 张原图缺失的残留缓存${reclaimableBytes > 0 ? `（约 ${fmtBytes(reclaimableBytes)}）` : ""}，可释放它们的缩略图和高清预览空间。`
        : "当前无缺失原图的残留缩略图或高清预览缓存";
      const el = row(title, detail, controls);
      if (missingCleanupNotice) {
        el.firstElementChild.append(make("span", "settings-detail missing-clean-result host-num", "最近清理：" + missingCleanupNotice));
      }
      return el;
    }

    function patchActiveScansInPlace(activeTasks) {
      for (const task of activeTasks) {
        const ref = scanRefs.get(task.id);
        if (!ref) continue;
        ref.badge.textContent = scanLabels[task.phase] || scanLabels[task.state] || "扫描中";
        const p = scanProgressText(task);
        ref.fill.classList.toggle("is-indeterminate", p.indeterminate);
        ref.fill.style.width = p.indeterminate ? "" : p.pct + "%";
        ref.detail.textContent = p.text;
      }
    }

    function drawLibrary() {
      if (!status || !tasks || signal.aborted) return;
      if (renaming && library.contains(document.activeElement) && document.activeElement.classList.contains("source-rename-input")) return;

      const activeTasks = tasks.items.filter(t => activeScanStates.has(t.state));
      const historyTasks = tasks.items.filter(t => !activeScanStates.has(t.state));
      const structStamp = JSON.stringify([
        activeTasks.map(t => [t.id, t.label, t.path]),
        historyTasks, tasks.sources, tasks.archived,
        pendingDrop, autoTag, confirmRemove, confirmPurge, confirmClearHistory,
        status.activeScans, sourcesExpanded, historyExpanded, renaming?.id,
      ]);
      if (structStamp === drawnLib && scanRefs.size === activeTasks.length) {
        patchActiveScansInPlace(activeTasks);
        syncDisabled();
        return;
      }
      drawnLib = structStamp;
      scanRefs = new Map();
      const focusKey = library.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const groups = [];
      const setup = [
        switchRow("自动加入标签标注", "扫描到新图后自动调用 CL Tagger v2 生成标签", autoTag, (value, el) => {
          autoTag = value;
          el.setAttribute("aria-checked", String(value));
          drawnLib = "";
        }),
      ];
      if (pendingDrop) {
        const drop = pendingDrop;
        const choices = make("div", "host-choices");
        choices.append(
          action("取消", "cancel-drop", () => { pendingDrop = undefined; drawLibrary(); }),
          action("开始导入", "accept-drop", () => submit(async () => {
            await request("/desktop/import-drop", { id: drop.id, autoTag });
            if (pendingDrop === drop) pendingDrop = undefined;
            say("已加入扫描队列");
            refreshWall();
          }), "is-primary")
        );
        setup.push(row("拖入的文件夹", fmtPath(drop.path), choices));
      } else {
        setup.push(row("图片文件夹", "包含子文件夹中的静态 PNG / JPEG；移出后重导会自动唤醒已有缓存",
          action("选择文件夹…", "choose", importFolder, "is-primary")));
      }
      groups.push(group("导入新文件夹", setup));

      if (activeTasks.length) {
        const activeRows = activeTasks.map(task => {
          const card = make("div", "settings-row scan-card");
          const top = make("div", "scan-card-top");
          const titleWrap = make("div", "scan-card-title");
          const b = badge(scanLabels[task.phase] || scanLabels[task.state] || "扫描中", "active");
          titleWrap.append(make("span", "settings-label", task.label || fmtPath(task.path)), b);
          top.append(titleWrap, action("取消", "cancel-scan-" + task.id, () => submit(async () => {
            await request("/v1/admin/tasks/cancel", { taskId: task.id });
            say("正在取消扫描…");
          })));
          const track = make("div", "progress-track");
          const fill = make("div", "progress-fill");
          track.append(fill);
          const detail = make("div", "scan-card-stats host-num");
          card.append(top, track, detail);
          scanRefs.set(task.id, { badge: b, fill, detail });
          return card;
        });
        patchActiveScansInPlace(activeTasks);
        groups.push(group("正在扫描", activeRows));
      }

      const sources = tasks.sources || [];
      const rescanAllBtn = sources.length > 1
        ? action("全部重扫", "rescan-all", () => submit(async () => {
            const res = await request("/v1/admin/rescan", { all: true });
            say(res.queued ? `已为 ${res.queued} 个文件夹加入扫描队列` : "所有在线文件夹均已在扫描或不可达");
            refreshWall();
          }), "", sources.every(s => s.scanning || !s.online))
        : null;

      const sourceRows = sources.length ? sources.map(s => {
        const card = make("div", "settings-row source-card");
        const head = make("div", "source-card-head");
        const titleWrap = make("div", "source-card-title");
        titleWrap.append(
          make("span", "settings-label", s.label),
          s.scanning ? badge("扫描中", "active") : !s.online ? badge("目录不可达", "danger") : badge("在线", "ok"),
          badge(s.autoTag ? "自动标注" : "手动标注", "neutral")
        );

        const controls = make("div", "source-card-actions");
        if (s.scanning) {
          controls.append(action("取消扫描", "cancel-src-" + s.id, () => submit(async () => {
            await request("/v1/admin/tasks/cancel", { sourceId: s.id });
            say("已请求取消扫描");
          })));
        } else {
          controls.append(action("重新扫描", "rescan-" + s.id, () => submit(async () => {
            await request("/v1/admin/rescan", { sourceId: s.id, autoTag: s.autoTag });
            say(`已将「${s.label}」加入扫描队列`);
            refreshWall();
          }), "", !s.online));
        }

        const menuBtn = iconAction("more", "管理文件夹「" + s.label + "」", "src-menu-" + s.id, (_e, anchor) => {
          window.AlbumPopover.open({
            anchor, container: dialog, label: s.label,
            items: [
              { label: "在资源管理器打开", icon: "external", run: () => submit(() => request("/desktop/open-folder", { sourceId: s.id }), false) },
              { label: "重命名显示名称", icon: "edit", run: () => {
                confirmRemove = undefined;
                renaming = { id: s.id, value: s.label };
                drawLibrary();
                const input = library.querySelector(".source-rename-input");
                input?.focus(); input?.select();
              }},
              { label: "更改文件夹路径…", icon: "folder", run: () => submit(async () => {
                const res = await request("/desktop/relocate-source", { sourceId: s.id });
                if (!res.cancelled) { say(res.unchanged ? "文件夹路径未变化" : "已重绑文件夹路径并开始校验扫描"); refreshWall(); }
              })},
              { label: s.autoTag ? "关闭自动标注" : "开启自动标注", icon: "tags", run: () => submit(async () => {
                await request("/v1/admin/sources/update", { sourceId: s.id, autoTag: !s.autoTag });
                say(s.autoTag ? "已关闭该文件夹的自动标注" : "已开启自动标注并加入队列");
              })},
              { separator: true },
              { label: "移出图库…", icon: "trash", run: () => { renaming = null; confirmRemove = s.id; drawLibrary(); } },
            ],
          });
        });
        menuBtn.setAttribute("aria-haspopup", "menu");
        menuBtn.setAttribute("aria-expanded", "false");
        controls.append(menuBtn);
        head.append(titleWrap, controls);

        const missingCache = Number(s.missingReclaimableCount ?? 0) || 0;
        const statsParts = [
          `${fmtNum(s.photoCount)} 张照片`,
          `已标注 ${fmtNum(s.taggedCount)}`,
          s.pendingTagCount ? `待标 ${fmtNum(s.pendingTagCount)}` : "",
          s.failedTagCount ? `标注失败 ${fmtNum(s.failedTagCount)}` : "",
          s.trashCount ? `回收站 ${fmtNum(s.trashCount)}` : "",
          missingCache ? `原图缺失 ${fmtNum(missingCache)}` : "",
        ].filter(Boolean);
        card.append(head, make("div", "settings-detail host-mono source-path", fmtPath(s.path)),
          make("div", "settings-detail host-num source-stats", statsParts.join(" · ")));

        if (renaming?.id === s.id) {
          const form = make("form", "source-inline-edit");
          const input = make("input", "source-rename-input");
          input.type = "text"; input.maxLength = 120; input.value = renaming.value;
          input.setAttribute("aria-label", "显示名称");
          input.oninput = () => { if (renaming) renaming.value = input.value; };
          input.onkeydown = e => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); renaming = null; drawLibrary(); }
          };
          const saveBtn = make("button", "host-action is-primary", "保存");
          saveBtn.type = "submit";
          form.onsubmit = e => {
            e.preventDefault();
            const label = input.value.trim();
            if (!label) { input.focus(); return; }
            renaming = null;
            submit(async () => {
              await request("/v1/admin/sources/update", { sourceId: s.id, label });
              say("已重命名文件夹显示名称");
              refreshWall();
            });
          };
          form.append(input, saveBtn, action("取消", "cancel-rename-" + s.id, () => { renaming = null; drawLibrary(); }));
          card.append(form);
        }

        if (confirmRemove === s.id) {
          const warn = make("div", "source-confirm-danger");
          const btns = make("div", "host-choices");
          btns.append(
            action("保留", "keep-src-" + s.id, () => { confirmRemove = undefined; drawLibrary(); }),
            action("确认移出", "confirm-rm-src-" + s.id, () => submit(async () => {
              await request("/v1/admin/sources/remove", { sourceId: s.id });
              confirmRemove = undefined;
              say("已移出文件夹（原图保留在磁盘，索引已封存）");
              refreshWall();
            }), "is-danger")
          );
          warn.append(make("span", "", "移出后图库将隐藏此文件夹，绝不删除硬盘原图；收藏、标签与缩略图缓存会封存保留，再次导入时自动唤醒。"), btns);
          card.append(warn);
        }
        return card;
      }) : [row("尚未导入文件夹", "导入后可在此重新扫描、重命名、更换路径或移出图库")];

      const displaySourceRows = collapsibleRows({
        items: sources, rows: sourceRows, limit: 5, expanded: sourcesExpanded, unit: "个文件夹",
        toggleId: "sources", onToggle: v => { sourcesExpanded = v; drawLibrary(); },
        keepFn: s => renaming?.id === s.id || confirmRemove === s.id || s.scanning,
      });
      groups.push(group(`已导入文件夹 (${fmtNum(sources.length)})`, displaySourceRows, rescanAllBtn));

      const jobRows = historyTasks.length ? historyTasks.map(task => {
        const container = make("div", "settings-row history-row");
        const top = make("div", "history-row-top");
        const summary = [
          `扫描 ${fmtNum(task.scanned)}`,
          `新增 ${fmtNum(task.imported)}`,
          task.restored ? `唤醒 ${fmtNum(task.restored)}` : "",
          `缩略图 ${fmtNum(task.thumbs)}`,
          `跳过 ${fmtNum(task.skipped)}`,
          task.failed ? `失败 ${fmtNum(task.failed)}` : "",
        ].filter(Boolean).join(" · ");
        const left = make("div");
        left.append(make("span", "settings-label", task.label || fmtPath(task.path)),
          make("span", "settings-detail host-num", summary + (task.error ? "　" + task.error : "")));
        const tone = task.state === "completed" ? "ok" : task.state === "cancelled" ? "neutral" : "danger";
        top.append(left, badge(scanLabels[task.state] || task.state, tone));
        container.append(top);
        if (task.errors?.length) container.append(errorList(task.errors, `查看 ${task.errors.length} 条跳过/失败明细`));
        return container;
      }) : [row("尚无扫描历史")];

      const displayJobRows = collapsibleRows({
        items: historyTasks, rows: jobRows, limit: 3, expanded: historyExpanded, unit: "条历史记录",
        toggleId: "history", slack: 0, onToggle: v => { historyExpanded = v; drawLibrary(); },
      });
      const historyHeaderAction = historyTasks.length > 0 ? confirmControl({
        confirming: confirmClearHistory,
        triggerLabel: "清空记录…", triggerId: "clear-history",
        cancelId: "cancel-clear-history", confirmLabel: "确认清空", confirmId: "confirm-clear-history",
        onOpen: () => { confirmClearHistory = true; drawLibrary(); },
        onCancel: () => { confirmClearHistory = false; drawLibrary(); },
        onConfirm: () => submit(async () => {
          const res = await request("/v1/admin/tasks/clear", {});
          confirmClearHistory = false; historyExpanded = false;
          say(`已清空 ${fmtNum(res.cleared)} 条扫描记录`);
        }),
      }) : undefined;
      groups.push(group(`最近扫描记录 (${fmtNum(historyTasks.length)})`, displayJobRows, historyHeaderAction));

      const archived = tasks.archived;
      if (archived && archived.photoCount > 0) {
        groups.push(group("归档索引缓存", [
          row(
            `已封存 ${fmtNum(archived.photoCount)} 张照片缓存（已标注 ${fmtNum(archived.taggedCount)} · 收藏 ${fmtNum(archived.favoriteCount)}）`,
            "原图保留在磁盘，重新导入原目录或移位后的图片将自动唤醒；仅在确认不再需要这些历史索引时再清理。",
            confirmControl({
              confirming: confirmPurge,
              triggerLabel: "清理归档缓存…", triggerId: "purge-archive",
              cancelLabel: "保留", cancelId: "keep-archive", confirmLabel: "确认清理", confirmId: "confirm-purge",
              onOpen: () => { confirmPurge = true; drawLibrary(); },
              onCancel: () => { confirmPurge = false; drawLibrary(); },
              onConfirm: () => submit(async () => {
                const res = await request("/v1/admin/archived/purge", { confirmed: true });
                confirmPurge = false;
                say(`已清理 ${fmtNum(res.purged)} 条归档索引记录（未删除任何硬盘原图）`);
              }),
            })
          ),
        ]));
      }

      library.replaceChildren(...groups);
      syncDisabled();
      restoreFocusKey(library, focusKey);
    }

    function applyTaggingInPlace(t) {
      if (!tagRefs) return;
      const tot = t.totals, sess = t.session;
      const pct = tot.total > 0 ? Math.min(100, (tot.tagged / tot.total) * 100) : 0;
      const failPct = tot.total > 0 ? Math.min(100 - pct, (tot.failed / tot.total) * 100) : 0;
      const meta = (t.state === "idle" && tot.total > 0 && tot.pending === 0 && tot.failed === 0)
        ? { text: "全部完成", tone: "ok" }
        : (tagStateMeta[t.state] || { text: t.state, tone: "neutral" });

      tagRefs.badge.textContent = meta.text;
      tagRefs.badge.className = "status-badge is-" + meta.tone;
      tagRefs.scope.textContent = ["loading_model", "running", "stopping"].includes(t.state) ? "范围：" + t.scopeLabel : "";
      tagRefs.scope.hidden = !tagRefs.scope.textContent;
      tagRefs.pct.textContent = tot.total > 0 ? pct.toFixed(1) + "%" : "0%";
      tagRefs.frac.textContent = `${fmtNum(tot.tagged)} / ${fmtNum(tot.total)} 张已标注`;
      tagRefs.fill.style.width = pct.toFixed(2) + "%";
      tagRefs.fillFail.style.width = failPct.toFixed(2) + "%";
      tagRefs.mPending.textContent = fmtNum(tot.pending);
      tagRefs.mFailed.textContent = fmtNum(tot.failed);
      tagRefs.mRate.textContent = sess.ratePerSec ? sess.ratePerSec.toFixed(2) + " 张/秒" : "—";
      tagRefs.mEta.textContent = sess.etaSeconds != null
        ? fmtDuration(sess.etaSeconds)
        : (t.state === "loading_model" ? "正在加载模型…" : t.state === "running" ? "计算中…" : "—");
      if (t.current) {
        tagRefs.current.textContent = `正在处理：${t.current.folder ? t.current.folder + " / " : ""}${t.current.name}`;
        tagRefs.current.hidden = false;
      } else if (t.state === "loading_model") {
        const provider = t.clDetails?.backend?.startsWith("directml") ? "DirectML" : "CUDA";
        tagRefs.current.textContent = `正在启动 CL Tagger v2 ${provider} 推理会话…`;
        tagRefs.current.hidden = false;
      } else {
        tagRefs.current.hidden = true;
      }
      for (const s of t.sources) {
        const r = tagRefs.sources.get(s.id);
        if (!r) continue;
        const spct = s.total > 0 ? Math.min(100, (s.tagged / s.total) * 100) : 0;
        const sfail = s.total > 0 ? Math.min(100 - spct, (s.failed / s.total) * 100) : 0;
        r.fill.style.width = spct.toFixed(2) + "%";
        r.fillFail.style.width = sfail.toFixed(2) + "%";
        r.counts.textContent = [
          `${fmtNum(s.tagged)} / ${fmtNum(s.total)}（${spct.toFixed(1)}%）`,
          s.pending ? `待标 ${fmtNum(s.pending)}` : "",
          s.failed ? `失败 ${fmtNum(s.failed)}` : "",
        ].filter(Boolean).join(" · ");
      }
      for (const b of taggingEl.querySelectorAll("button")) {
        b.disabled = busy || b.dataset.keepDisabled === "true";
      }
    }

    function drawTagging() {
      if (!tagging || signal.aborted) return;
      const t = tagging;
      const structKey = JSON.stringify([
        t.state, t.userPaused, t.workerRunning, t.clReady, t.clDetails, t.lastError,
        t.totals.total > 0, t.totals.pending > 0, t.totals.autoPending > 0, t.totals.failed > 0,
        t.sources.map(s => [s.id, s.label, s.autoTag, s.total > 0, s.pending > 0, s.failed > 0]),
        t.recentErrors.length, confirmRetag, tagSourcesExpanded,
      ]);
      if (structKey === drawnTagStruct && tagRefs) {
        applyTaggingInPlace(t);
        return;
      }
      drawnTagStruct = structKey;
      const focusKey = taggingEl.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const hero = make("div", "settings-row tag-hero");
      const heroTop = make("div", "tag-hero-top");
      const heroTitle = make("div", "tag-hero-title");
      const statusBadge = badge("", "neutral");
      const scopeSpan = make("span", "settings-detail tag-scope");
      heroTitle.append(make("span", "settings-label", "CL Tagger v2 后台标注"), statusBadge);
      heroTop.append(heroTitle, scopeSpan);

      const readout = make("div", "tag-readout host-num");
      const pctEl = make("span", "tag-pct"), fracEl = make("span", "tag-frac");
      readout.append(pctEl, fracEl);

      const track = make("div", "progress-track is-large");
      const fill = make("div", "progress-fill"), fillFail = make("div", "progress-fill-fail");
      track.append(fill, fillFail);

      const metricGrid = make("div", "metric-grid");
      const makeMetric = label => {
        const box = make("div", "metric-cell"), val = make("span", "metric-val host-num", "—");
        box.append(make("span", "metric-label", label), val);
        return [box, val];
      };
      const [cPending, mPending] = makeMetric("待标注");
      const [cFailed, mFailed] = makeMetric("标注失败");
      const [cRate, mRate] = makeMetric("实时速率");
      const [cEta, mEta] = makeMetric("预计剩余");
      metricGrid.append(cPending, cFailed, cRate, cEta);

      const currentLine = make("div", "settings-detail host-mono tag-current");
      hero.append(heroTop, readout, track, metricGrid, currentLine);
      if (t.lastError) hero.append(make("p", "tag-error-banner", "推理异常：" + t.lastError));
      if (!t.clReady) {
        const reason = t.clDetails?.model === false
          ? "缺少打标模型。如需自动打标，请将完整版安装到当前目录。"
          : t.clDetails?.consent === false
            ? "尚未启用已有模型。请重新运行安装包，选择当前目录并同意模型许可。"
            : "缺少推理程序或 GPU 运行库，无法启动自动打标。";
        hero.append(make("p", "tag-error-banner", reason + "浏览与手动整理不受影响。"));
      }

      const actionsBar = make("div", "tag-actions");
      const activeRun = ["loading_model", "running"].includes(t.state);
      if (activeRun) {
        actionsBar.append(action("暂停标注", "tag-pause", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/pause", {});
        })));
      } else if (t.state === "stopping") {
        actionsBar.append(action("正在停止（等待当前图片完成）…", "tag-stopping", () => {}, "", true));
      } else if (t.totals.pending > 0) {
        actionsBar.append(action(t.userPaused ? "继续标注" : "开始标注全部待处理", "tag-start-all", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/start", { scope: "all" });
        }), "is-primary", !t.clReady));
      }
      if (t.totals.failed > 0 && t.state !== "stopping") {
        actionsBar.append(action(`重试失败 (${fmtNum(t.totals.failed)})`, "tag-retry-all", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/retry-failed", {});
        }), "", !t.clReady));
      }
      if (t.totals.total > 0 && !activeRun && t.state !== "stopping") {
        actionsBar.append(confirmControl({
          confirming: confirmRetag === "all",
          triggerLabel: "全部重标…", triggerId: "retag-all",
          cancelId: "cancel-retag-all", confirmLabel: "确认全部重标", confirmId: "confirm-retag-all",
          disabled: !t.clReady,
          onOpen: () => { confirmRetag = "all"; drawTagging(); },
          onCancel: () => { confirmRetag = null; drawTagging(); },
          onConfirm: () => submit(async () => {
            confirmRetag = null;
            tagging = await request("/v1/admin/tagging/retag", { confirmed: true });
            say("已加入全部重标队列（保留人工添加与屏蔽）");
          }),
        }));
      }
      hero.append(actionsBar);
      if (confirmRetag === "all") {
        hero.append(make("div", "settings-detail", "将对全部活跃图片重新生成 AI 标签，已人工添加或屏蔽的标签会完整保留。"));
      }
      const groups = [group("全局标注进度", [hero])];

      const srcRefs = new Map();
      const srcRows = t.sources.length ? t.sources.map(s => {
        const card = make("div", "settings-row tag-source-row");
        const top = make("div", "tag-source-top");
        const title = make("div", "tag-source-title");
        title.append(make("span", "settings-label", s.label), badge(s.autoTag ? "自动" : "手动", "neutral"));
        const btns = make("div", "host-choices");
        if (s.pending > 0) {
          btns.append(action("标注", "tag-src-" + s.id, () => submit(async () => {
            tagging = await request("/v1/admin/tagging/start", { sourceId: s.id });
          }), "", !t.clReady));
        }
        if (s.failed > 0) {
          btns.append(action("重试", "retry-src-" + s.id, () => submit(async () => {
            tagging = await request("/v1/admin/tagging/retry-failed", { sourceId: s.id });
          }), "", !t.clReady));
        }
        if (s.total > 0) {
          btns.append(confirmControl({
            confirming: confirmRetag === s.id,
            triggerLabel: "重标…", triggerId: "retag-src-" + s.id,
            cancelId: "cancel-retag-" + s.id, confirmLabel: "确认重标", confirmId: "confirm-retag-" + s.id,
            disabled: !t.clReady,
            onOpen: () => { confirmRetag = s.id; drawTagging(); },
            onCancel: () => { confirmRetag = null; drawTagging(); },
            onConfirm: () => submit(async () => {
              confirmRetag = null;
              tagging = await request("/v1/admin/tagging/retag", { sourceId: s.id, confirmed: true });
              say(`已开始重标「${s.label}」（保留人工修改）`);
            }),
          }));
        }
        top.append(title, btns);
        const sTrack = make("div", "progress-track");
        const sFill = make("div", "progress-fill"), sFail = make("div", "progress-fill-fail");
        sTrack.append(sFill, sFail);
        const sCounts = make("div", "settings-detail host-num");
        card.append(top, sTrack, sCounts);
        srcRefs.set(s.id, { fill: sFill, fillFail: sFail, counts: sCounts });
        return card;
      }) : [row("尚无已导入文件夹")];

      const displayTagSrcRows = collapsibleRows({
        items: t.sources, rows: srcRows, limit: 5, expanded: tagSourcesExpanded, unit: "个文件夹",
        toggleId: "tag-sources", onToggle: v => { tagSourcesExpanded = v; drawTagging(); },
        keepFn: s => s.pending > 0 || s.failed > 0 || confirmRetag === s.id,
      });
      groups.push(group(`按文件夹进度 (${fmtNum(t.sources.length)})`, displayTagSrcRows));

      if (t.recentErrors?.length) {
        const errRow = make("div", "settings-row");
        errRow.append(errorList(t.recentErrors, `查看最近 ${t.recentErrors.length} 条标注异常`));
        groups.push(group("标注异常明细", [errRow]));
      }

      const d = t.clDetails || {};
      const provider = {
        "directml-auto": "DirectML · 自动选择显卡", directml: "AMD DirectML",
        "directml-nvidia": "NVIDIA DirectML", cuda: "NVIDIA CUDA",
      }[d.backend] || "GPU 推理";
      groups.push(group("推理引擎", [
        row("CL Tagger v2 模型", "model.onnx 与词表文件", !d.model ? "缺失" : d.consent === false ? "未启用" : "就绪"),
        row("GPU 运行时", `ONNX Runtime · ${provider}`, d.runtime ? "已安装" : "缺失"),
        row("推理进程状态", "空闲或暂停后会自动退出以释放显存", t.workerRunning ? "运行中（GPU 已加载）" : "休眠中"),
      ]));

      tagRefs = { badge: statusBadge, scope: scopeSpan, pct: pctEl, frac: fracEl, fill, fillFail, mPending, mFailed, mRate, mEta, current: currentLine, sources: srcRefs };
      taggingEl.replaceChildren(...groups);
      applyTaggingInPlace(t);
      restoreFocusKey(taggingEl, focusKey);
    }

    function drawHost() {
      if (!status || signal.aborted) return;
      const stamp = JSON.stringify([status, pair, confirmRevoke, confirmClearThumbs, confirmMissing, cleaningMissing, missingCleanupNotice]);
      if (stamp === drawnHost) { syncDisabled(); return; }
      drawnHost = stamp;
      const focusKey = host.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const update = (name, value, el) => {
        el?.setAttribute("aria-checked", String(value));
        submit(async () => {
          status = await request("/v1/admin/settings", { [name]: value });
          if (!status.sharing) pair = undefined;
        });
      };
      const copyText = (label, text) => async () => {
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          say("已复制" + label);
        } catch {
          say("复制失败，请检查剪贴板权限");
        }
      };
      const sharing = [
        switchRow("允许局域网访问", "已配对的手机可以浏览此相册", status.sharing, (value, el) => update("sharing", value, el)),
        switchRow("关窗后继续运行", "保留主机和系统托盘入口（后台扫描与标注继续）", status.keepRunning, (value, el) => update("keepRunning", value, el)),
      ];
      if (status.sharing) {
        const addrText = status.addresses?.join("  ") || "";
        const addrRow = row(
          "主机地址",
          addrText || "等待可用的网络地址",
          addrText ? action("复制", "copy-addr", copyText("主机地址", status.addresses[0])) : undefined
        );
        addrRow.querySelector(".settings-detail")?.classList.add("host-mono");
        const fpText = status.fingerprint || "";
        const fpRow = row(
          "证书指纹",
          fpText.replace(/:/g, ":\u200b"),
          fpText ? action("复制", "copy-fp", copyText("证书指纹", fpText)) : undefined
        );
        fpRow.querySelector(".settings-detail")?.classList.add("host-mono");
        sharing.push(addrRow, fpRow,
          row("配对码", pair ? pair.code + " · 两分钟内有效" : "在 Android 客户端输入一次性配对码",
            action("生成配对码", "pair", () => submit(async () => {
              pair = await request("/v1/admin/pair-code", {});
              clearTimeout(expiry);
              expiry = setTimeout(() => { pair = undefined; drawHost(); }, Math.max(0, pair.expiresAt - Date.now()));
            }))));
      }
      const devices = status.devices.map(d => row(
        d.name,
        confirmRevoke === d.id ? "撤销后需要重新配对" : "",
        confirmControl({
          confirming: confirmRevoke === d.id,
          triggerLabel: "撤销授权…", triggerId: "revoke-" + d.id,
          cancelLabel: "保留", cancelId: "keep-" + d.id, confirmLabel: "确认撤销", confirmId: "confirm-" + d.id,
          onOpen: () => { confirmRevoke = d.id; drawHost(); },
          onCancel: () => { confirmRevoke = undefined; drawHost(); },
          onConfirm: () => submit(async () => {
            await request("/v1/admin/revoke", { id: d.id });
            confirmRevoke = undefined;
          }),
        })
      ));
      const dataDirText = fmtPath(status.dataDir);
      const dirActions = make("div", "host-choices");
      dirActions.append(
        action("复制路径", "copy-datadir", copyText("图库位置", dataDirText)),
        action("打开目录", "open-datadir", () => submit(() => request("/desktop/open-folder", { target: "dataDir" }), false))
      );
      const dirRow = row("本地图库数据目录", dataDirText, dirActions);
      dirRow.querySelector(".settings-detail")?.classList.add("host-mono");
      const thumbTotalBytes = (Number(status.packBytes) || 0) + (Number(status.previewBytes) || 0);
      const storageRows = [
        dirRow,
        row("缩略图 pack 占用", "WebP 缩略图数据卷", fmtBytes(status.packBytes)),
        row("高清封面缓存", "标签与文件夹按需预览缓存（上限 300 MB）", fmtBytes(status.previewBytes || 0)),
        missingThumbRow(),
        row(
          "清理缩略图缓存",
          confirmClearThumbs
            ? "确认后将删除全部 .pack 缩略图卷与封面缓存；绝不删除硬盘原图、AI 标签与收藏，后续浏览时按需自动重建或重新扫描批量生成。"
            : "删除全部缩略图卷与封面缓存以释放磁盘空间（保留原图、标签与收藏）",
          confirmControl({
            confirming: confirmClearThumbs,
            triggerLabel: "清理缩略图…", triggerId: "clear-thumbs",
            cancelLabel: "保留", cancelId: "keep-thumbs", confirmLabel: "确认清理", confirmId: "confirm-clear-thumbs",
            disabled: thumbTotalBytes <= 0 || (status.activeScans || 0) > 0,
            onOpen: () => { confirmClearThumbs = true; drawHost(); },
            onCancel: () => { confirmClearThumbs = false; drawHost(); },
            onConfirm: () => submit(async () => {
              const res = await request("/v1/admin/thumbs/clear", { confirmed: true });
              confirmClearThumbs = false;
              say(`已清理 ${fmtNum(res.removedPacks)} 个缩略图卷与封面缓存，释放 ${fmtBytes(res.reclaimedBytes)}（原图与标签均保留）`);
              refreshWall();
            }),
          })
        ),
        row("索引数据库占用", "SQLite 索引与标签数据", fmtBytes(status.dbBytes)),
      ];
      const summaryDetail = `${fmtNum(status.sourceCount)} 个来源 · 回收站 ${fmtNum(status.trashCount)} 张`
        + (status.archivedCount ? ` · 归档封存 ${fmtNum(status.archivedCount)} 张` : "");
      const onlineRootSlot = make("div");
      onlineRootSlot.id = "settings-host-online-slot";
      host.replaceChildren(
        group("本机图库概览", [
          row("已索引照片", summaryDetail, `${fmtNum(status.photoCount)} 张`),
        ]),
        group("本地存储与缓存", storageRows),
        onlineRootSlot,
        group("手机局域网共享", sharing),
        group("已授权设备", devices.length ? devices : [row("尚无已配对设备")])
      );
      window.ImtageOnline?.settings?.(dialog, "settings-host-tab");
      syncDisabled();
      restoreFocusKey(host, focusKey);
    }

    const openUrl = url => submit(() => request("/desktop/open-url", { url }), false);

    async function copyRepoUrl() {
      try {
        await navigator.clipboard.writeText(REPO_URL);
        copiedUrl = true;
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copiedUrl = false; drawAbout(); }, 1800);
        drawAbout();
      } catch {
        say("复制失败，请手动选中源站链接复制");
      }
    }

    async function checkUpdate() {
      if (checkingUpdate || signal.aborted) return;
      checkingUpdate = true;
      say("");
      updateState = { checking: true };
      drawAbout();
      try {
        const data = await request("/desktop/check-update", {}, signal);
        if (!signal.aborted) updateState = { checking: false, data };
      } catch (error) {
        if (!signal.aborted) updateState = { checking: false, error: error.message };
      } finally {
        checkingUpdate = false;
        if (!signal.aborted) drawAbout();
      }
    }

    function drawAbout() {
      if (!aboutEl || signal.aborted) return;
      const version = status?.version || FALLBACK_VERSION;
      const stamp = JSON.stringify([version, updateState, copiedUrl]);
      if (stamp === drawnAbout) { syncDisabled(); return; }
      drawnAbout = stamp;
      const focusKey = aboutEl.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const hero = make("div", "about-hero");
      const mark = make("img", "about-mark");
      mark.src = "/assets/app-icon.png"; mark.alt = "imTage 图标"; mark.width = 52; mark.height = 52; mark.draggable = false;
      const brand = make("div", "about-brand");
      const titleRow = make("div", "about-title-row");
      titleRow.append(make("h4", "about-title", "imTage"), badge("v" + version, "active"));
      brand.append(titleRow, make("p", "about-sub", "本地静态图片图库与标签管理"));
      hero.append(mark, brand);

      const updateInfo = make("div");
      const updateHead = make("div", "about-update-head");
      updateHead.append(make("span", "settings-label", "检查更新"));
      let updateDetail = "从 GitHub 源站检查是否有新版本", notesText = "";
      if (updateState?.checking) {
        updateHead.append(badge("检查中", "active"));
        updateDetail = "正在连接 GitHub 获取最新版本信息…";
      } else if (updateState?.error) {
        updateHead.append(badge("检查失败", "warn"));
        updateDetail = updateState.error;
      } else if (updateState?.data) {
        const d = updateState.data;
        if (d.hasUpdate) {
          const pub = String(d.publishedAt || "").slice(0, 10);
          updateHead.append(badge("有新版本", "active"));
          updateDetail = `发现新版本 v${d.latestVersion}` + (pub ? ` · ${pub}` : "");
          notesText = String(d.notes || "");
        } else if (d.noRelease) {
          updateHead.append(badge("暂无发行版", "neutral"));
          updateDetail = d.message || "源站暂未发布发行版";
        } else {
          updateHead.append(badge("已是最新", "ok"));
          updateDetail = `当前已是最新版本（v${version}）`;
        }
      }
      updateInfo.append(updateHead, make("span", "settings-detail", updateDetail));
      if (notesText) updateInfo.append(make("p", "about-update-notes", notesText));

      let updateCtrl;
      if (updateState?.checking) {
        updateCtrl = action("正在检查…", "check-update", () => {}, "is-primary", true);
      } else if (updateState?.data?.hasUpdate) {
        updateCtrl = make("div", "host-choices");
        updateCtrl.append(
          action("重新检查", "check-update", checkUpdate),
          action("前往下载", "open-release", () => openUrl(updateState.data.releaseUrl || REPO_URL), "is-primary")
        );
      } else {
        updateCtrl = action(updateState ? "重新检查" : "检查更新", "check-update", checkUpdate, "is-primary");
      }
      const updateRow = make("div", "settings-row");
      updateRow.append(updateInfo, updateCtrl);

      const repoChoices = make("div", "host-choices");
      repoChoices.append(
        action(copiedUrl ? "已复制" : "复制链接", "copy-repo", copyRepoUrl),
        action("打开源站", "open-repo", () => openUrl(REPO_URL), "is-primary")
      );
      const repoRow = row("GitHub 仓库", REPO_URL, repoChoices);
      repoRow.querySelector(".settings-detail")?.classList.add("host-mono", "about-link-text");

      aboutEl.replaceChildren(
        group("", [hero]),
        group("版本与更新", [row("当前版本", "imTage Windows 原生桌面版", "v" + version), updateRow]),
        group("项目源站", [repoRow, row("imTage 源代码许可", "MIT License", action("查看许可", "source-license", () => openUrl(REPO_URL + "/blob/main/LICENSE")))]),
        group("自动打标模型", [
          row("CL Tagger v2.00", "作者 cella110n", action("模型主页", "model-source", () => openUrl("https://huggingface.co/cella110n/cl_tagger_v2"))),
          row("模型许可", "CL Tagger v2 Model License v1.0", action("查看许可", "model-license", () => openUrl("https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md"))),
        ])
      );
      syncDisabled();
      restoreFocusKey(aboutEl, focusKey);
    }

    function draw() {
      updateTabDots();
      if (!library.hidden) drawLibrary();
      if (!taggingEl.hidden) drawTagging();
      if (!host.hidden) drawHost();
      if (!aboutEl.hidden) drawAbout();
    }

    async function reload() {
      if (signal.aborted || fetching || busy) return;
      fetching = true;
      clearTimeout(timer);
      try {
        const [next, jobs, tagInfo] = await Promise.all([
          request("/v1/admin/status", undefined, signal),
          library.hidden ? undefined : request("/v1/admin/tasks", undefined, signal),
          taggingEl.hidden ? undefined : request("/v1/admin/tagging", undefined, signal),
        ]);
        if (signal.aborted || busy) return;
        if (revision !== undefined && revision !== next.revision) refreshWall();
        revision = next.revision;
        status = next;
        if (jobs) tasks = jobs;
        if (tagInfo) tagging = tagInfo;
        draw();
      } catch (error) {
        if (!signal.aborted) say(error.message);
      } finally {
        fetching = false;
        if (!signal.aborted) {
          const fast = (!library.hidden && status?.activeScans)
            || (!host.hidden && status?.missingCleanup?.running)
            || (!taggingEl.hidden && ["loading_model", "running", "stopping"].includes(status?.tagging?.state));
          timer = setTimeout(reload, tabChanged ? 0 : fast ? 800 : 4000);
          tabChanged = false;
        }
      }
    }

    function importFolder() {
      if (busy) return;
      const libTab = dialog.querySelector("#settings-library-tab");
      if (libTab?.getAttribute("aria-selected") !== "true") libTab?.click();
      submit(async () => {
        const job = await request("/desktop/import-folder", { autoTag });
        if (!job.cancelled) { say("已加入扫描队列"); refreshWall(); }
      });
    }

    library.replaceChildren(group("", [row("正在读取文件夹与扫描任务…")]));
    taggingEl.replaceChildren(group("", [row("正在读取标签标注状态…")]));
    host.replaceChildren(group("", [row("正在读取主机状态…")]));
    drawAbout();
    presentDrop = () => { dialog.querySelector("#settings-library-tab")?.click(); drawLibrary(); };
    if (pendingDrop) presentDrop();
    signal.addEventListener("abort", () => {
      clearTimeout(timer); clearTimeout(expiry); clearTimeout(copyTimer); clearTimeout(missingPollTimer);
      pendingDrop = undefined; presentDrop = undefined; tagRefs = null; scanRefs.clear();
    }, { once: true });
    let tabChanged = false;
    dialog.addEventListener("settings-tab-changed", () => {
      if (fetching) tabChanged = true;
      else reload();
    }, { signal });
    reload();
    return importFolder;
  }

  window.DesktopSettings = { mount, preferences, savePreference };
})();
