/* Windows 主机管理。页面只获得相册数据，桌面壳负责认证与原生文件夹选择。 */
(() => {
  "use strict";
  const key = "imtage.browsing";
  const FALLBACK_VERSION = document.documentElement.dataset.appVersion || "1.1.6";
  const REPO_URL = "https://github.com/luckily-lu/imTage";
  let pendingDrop, presentDrop;
  window.addEventListener("imtage-folder-drop", event => {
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
    return {
      seconds: [3, 5, 10].includes(saved.seconds) ? saved.seconds : 5,
      reduceMotion: saved.reduceMotion ?? matchMedia("(prefers-reduced-motion: reduce)").matches,
      density: ["large", "standard", "small"].includes(saved.density) ? saved.density : "standard",
    };
  }
  function savePreference(name, value) {
    try { localStorage.setItem(key, JSON.stringify({ ...preferences(), [name]: value })); } catch {}
  }

  async function request(path, body, signal) {
    const options = body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    };
    const response = await fetch(path, { ...options, signal, cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "无法连接本机相册");
    return data;
  }

  const numFmt = new Intl.NumberFormat("zh-CN");
  const fmtNum = n => numFmt.format(Number(n) || 0);
  const fmtPath = p => {
    const s = String(p || "");
    if (s.startsWith("\\\\?\\UNC\\")) return "\\\\" + s.slice(8);
    if (s.startsWith("\\\\?\\")) return s.slice(4);
    return s;
  };
  const fmtBytes = bytes => {
    const b = Number(bytes) || 0;
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + " GiB";
    if (b >= 1048576) return (b / 1048576).toFixed(1) + " MiB";
    if (b >= 1024) return (b / 1024).toFixed(1) + " KiB";
    return fmtNum(b) + " B";
  };
  const fmtDuration = sec => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60), remS = s % 60;
    if (m < 60) return m + " 分" + (remS ? " " + remS + " 秒" : "");
    const h = Math.floor(m / 60), remM = m % 60;
    return h + " 小时" + (remM ? " " + remM + " 分" : "");
  };

  const scanLabels = {
    queued: "等待中",
    counting: "统计文件",
    running: "扫描中",
    completed: "已完成",
    partial: "部分完成",
    cancelled: "已取消",
    interrupted: "已中断",
    failed: "失败",
  };
  const phaseLabels = {
    queued: "准备扫描…",
    counting: "正在统计图片数量…",
    scanning: "正在生成缩略图并同步索引…",
    finalizing: "正在核对缺失与收尾…",
  };
  const tagStateMeta = {
    idle: { text: "空闲", tone: "neutral" },
    loading_model: { text: "加载模型", tone: "active" },
    running: { text: "标注中", tone: "active" },
    stopping: { text: "正在停止", tone: "warn" },
    paused: { text: "已暂停", tone: "warn" },
    error: { text: "推理异常", tone: "danger" },
  };

  function make(tag, className, label) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (label !== undefined) element.textContent = label;
    return element;
  }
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
  function switchRow(label, detail, checked, onChange, switchKey) {
    const toggle = make("button", "settings-row");
    toggle.type = "button";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(checked));
    if (switchKey) toggle.dataset.switchKey = switchKey;
    toggle.append(...row(label, detail, make("span", "settings-switch")).childNodes);
    toggle.onclick = e => {
      if (e.detail > 0) toggle.blur();
      onChange(toggle.getAttribute("aria-checked") !== "true", toggle);
    };
    return toggle;
  }
  function badge(text, tone = "neutral") {
    return make("span", "status-badge is-" + tone, text);
  }
  function errorList(items, summaryLabel) {
    const details = make("details", "error-details");
    const summary = make("summary", "", summaryLabel);
    const list = make("ul", "error-list");
    for (const item of items) {
      const li = make("li");
      const name = item.name || fmtPath(item.path) || "未知文件";
      li.append(make("span", "error-path host-mono", name), make("span", "error-msg", item.message || item.error || "处理失败"));
      list.append(li);
    }
    details.append(summary, list);
    return details;
  }

  function mount(dialog, signal) {
    const library = dialog.querySelector("#settings-library");
    const taggingEl = dialog.querySelector("#settings-tagging");
    const host = dialog.querySelector("#settings-host");
    const aboutEl = dialog.querySelector("#settings-about");
    const importButton = dialog.querySelector(".settings-import");
    const libDot = dialog.querySelector("#settings-library-tab .settings-tab-dot");
    const tagDot = dialog.querySelector("#settings-tagging-tab .settings-tab-dot");
    dialog.classList.add("desktop-settings");
    importButton.lastChild.textContent = "导入文件夹";

    const feedback = make("p", "host-feedback");
    feedback.hidden = true;
    feedback.setAttribute("role", "status");
    const settingsGroups = dialog.querySelector(".settings-groups");
    settingsGroups.parentElement.insertBefore(feedback, settingsGroups);

    let status, tasks, tagging, pair, revision;
    let busy = false, fetching = false, autoTag = true, checkingUpdate = false;
    let timer, expiry, copyTimer, missingPollTimer;
    let confirmRevoke, confirmRemove, confirmPurge = false, confirmClearHistory = false, confirmClearThumbs = false;
    let confirmMissing = false, cleaningMissing = false, missingCleanupNotice = "";
    let sourcesExpanded = false, historyExpanded = false, tagSourcesExpanded = false;
    let confirmRetag = null; // null | "all" | sourceId
    let renaming = null; // null | { id, value }
    let updateState = null; // null | { checking: true } | { checking: false, data } | { checking: false, error }
    let copiedUrl = false;
    let drawnLib = "", drawnTagStruct = "", drawnHost = "", drawnAbout = "";
    let tagRefs = null;

    function say(message) {
      feedback.textContent = message;
      feedback.hidden = !message;
    }
    function action(label, id, run, extraClass = "") {
      const button = make("button", ("host-action " + extraClass).trim(), label);
      button.type = "button";
      button.dataset.hostAction = id;
      button.disabled = busy;
      button.onclick = e => {
        if (e.detail > 0) button.blur();
        run(e, button);
      };
      return button;
    }
    function iconAction(iconName, label, id, run) {
      const button = make("button", "host-icon-btn");
      button.type = "button";
      button.dataset.hostAction = id;
      window.AlbumTooltip?.set(button, label);
      button.setAttribute("aria-label", label);
      button.disabled = busy;
      button.innerHTML = window.albumIcon(iconName, 17);
      button.onclick = e => {
        if (e.detail > 0) button.blur();
        run(e, button);
      };
      return button;
    }
    function refreshWall() {
      window.dispatchEvent(new Event("imtage-library-refresh"));
    }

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
      const scanning = Boolean(status?.activeScans);
      const taggingActive = ["loading_model", "running", "stopping"].includes(status?.tagging?.state);
      if (libDot) libDot.hidden = !scanning;
      if (tagDot) tagDot.hidden = !taggingActive;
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
        if (!signal.aborted && cleaningMissing) {
          missingPollTimer = setTimeout(tick, 700);
        }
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
      const totalMissing = Number(status.missingCount) || 0;

      if (running) {
        const card = make("div", "settings-row missing-clean-card");
        const top = make("div", "missing-clean-top");
        const titleWrap = make("div", "missing-clean-title");
        titleWrap.append(make("span", "settings-label", title), badge("清理中", "active"));
        const btn = action("清理中…", "clear-missing-running", () => {});
        btn.disabled = true;
        btn.dataset.keepDisabled = "true";
        top.append(titleWrap, btn);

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
          const pct = Math.min(95, Math.max(4, Math.round((processedPacks / totalPacks) * 100)));
          fill.style.width = pct + "%";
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

      const toggle = value => { confirmMissing = value; drawHost(); };
      const confirming = confirmMissing && reclaimable > 0 && !scanning;
      const button = confirming
        ? action("确认清理", "confirm-missing-all", () => submit(async () => {
            cleaningMissing = true;
            confirmMissing = false;
            missingCleanupNotice = "";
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
          }), "is-danger")
        : action("清理…", "clear-missing-all", () => toggle(true));
      button.setAttribute("aria-label", confirming ? "确认清理缺失原图的缩略图" : title);
      if (!reclaimable || scanning) {
        button.disabled = true;
        button.dataset.keepDisabled = "true";
      }
      const controls = make("div", "host-choices");
      if (confirming) controls.append(action("取消", "cancel-missing-all", () => toggle(false)));
      controls.append(button);

      let detail;
      if (scanning) {
        detail = "请等待重新扫描完成后再清理";
      } else if (confirming) {
        detail = "标签和收藏会保留。原图放回后，重新扫描即可自动生成缩略图。";
      } else if (reclaimable > 0) {
        const sizeHint = reclaimableBytes > 0 ? `（约 ${fmtBytes(reclaimableBytes)}）` : "";
        detail = `发现 ${fmtNum(reclaimable)} 张原图缺失的残留缓存${sizeHint}，可释放它们的缩略图和高清预览空间。`;
      } else if (totalMissing > 0) {
        detail = `已无残留缩略图或高清预览缓存（保留 ${fmtNum(totalMissing)} 条原图缺失索引，原图放回后重扫即可恢复标签与收藏）`;
      } else {
        detail = "当前无缺失原图的残留缩略图或高清预览缓存";
      }
      const el = row(title, detail, controls);
      if (missingCleanupNotice) {
        el.firstElementChild.append(make("span", "settings-detail missing-clean-result host-num", "最近清理：" + missingCleanupNotice));
      }
      return el;
    }

    function drawLibrary() {
      if (!status || !tasks || signal.aborted) return;
      // Avoid tearing down the inline rename input while the user is typing.
      if (renaming && library.contains(document.activeElement) && document.activeElement.classList.contains("source-rename-input")) {
        return;
      }
      const stamp = JSON.stringify([tasks, pendingDrop, autoTag, confirmRemove, confirmPurge, confirmClearHistory, status.activeScans, sourcesExpanded, historyExpanded, renaming?.id]);
      if (stamp === drawnLib) {
        syncDisabled();
        return;
      }
      drawnLib = stamp;
      const focusKey = library.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const groups = [];
      // 1. Import / drop card
      const setup = [
        switchRow("自动加入标签标注", "扫描到新图后自动调用 CL Tagger v2 生成标签", autoTag, (value, el) => {
          autoTag = value;
          el.setAttribute("aria-checked", String(value));
          drawnLib = "";
        }, "autoTag"),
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

      // 2. Active scanning progress
      const activeTasks = tasks.items.filter(t => ["queued", "counting", "running"].includes(t.state));
      if (activeTasks.length) {
        const activeRows = activeTasks.map(task => {
          const card = make("div", "settings-row scan-card");
          const top = make("div", "scan-card-top");
          const titleWrap = make("div", "scan-card-title");
          titleWrap.append(
            make("span", "settings-label", task.label || fmtPath(task.path)),
            badge(scanLabels[task.phase] || scanLabels[task.state] || "扫描中", "active")
          );
          top.append(titleWrap, action("取消", "cancel-scan-" + task.id, () => submit(async () => {
            await request("/v1/admin/tasks/cancel", { taskId: task.id });
            say("正在取消扫描…");
          })));

          const track = make("div", "progress-track");
          const fill = make("div", "progress-fill");
          const total = Number(task.total) || 0;
          const scanned = Number(task.scanned) || 0;
          let statsText = phaseLabels[task.phase] || "准备扫描…";
          if (task.phase === "counting" || (task.state === "running" && total === 0 && scanned === 0)) {
            fill.classList.add("is-indeterminate");
            if (total > 0) statsText = `正在统计文件… 已发现 ${fmtNum(total)} 张图片`;
          } else {
            const pct = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 100;
            fill.style.width = pct + "%";
            statsText = [
              `${fmtNum(scanned)} / ${fmtNum(total)}（${pct}%）`,
              `新增 ${fmtNum(task.imported)}`,
              task.restored ? `唤醒 ${fmtNum(task.restored)}` : "",
              `缩略图 ${fmtNum(task.thumbs)}`,
              `跳过 ${fmtNum(task.skipped)}`,
              task.failed ? `失败 ${fmtNum(task.failed)}` : "",
            ].filter(Boolean).join(" · ");
          }
          track.append(fill);
          const detail = make("div", "scan-card-stats host-num", statsText);
          card.append(top, track, detail);
          return card;
        });
        groups.push(group("正在扫描", activeRows));
      }

      // 3. Managed imported folders
      const sources = tasks.sources || [];
      const rescanAllBtn = sources.length > 1 ? action("全部重扫", "rescan-all", () => submit(async () => {
        const res = await request("/v1/admin/rescan", { all: true });
        say(res.queued ? `已为 ${res.queued} 个文件夹加入扫描队列` : "所有在线文件夹均已在扫描或不可达");
        refreshWall();
      })) : null;
      if (rescanAllBtn && sources.every(s => s.scanning || !s.online)) {
        rescanAllBtn.disabled = true;
        rescanAllBtn.dataset.keepDisabled = "true";
      }

      const sourceRows = sources.length ? sources.map(s => {
        const card = make("div", "settings-row source-card");
        const head = make("div", "source-card-head");
        const titleWrap = make("div", "source-card-title");
        titleWrap.append(make("span", "settings-label", s.label));
        if (s.scanning) titleWrap.append(badge("扫描中", "active"));
        else if (!s.online) titleWrap.append(badge("目录不可达", "danger"));
        else titleWrap.append(badge("在线", "ok"));
        titleWrap.append(badge(s.autoTag ? "自动标注" : "手动标注", "neutral"));

        const controls = make("div", "source-card-actions");
        if (s.scanning) {
          controls.append(action("取消扫描", "cancel-src-" + s.id, () => submit(async () => {
            await request("/v1/admin/tasks/cancel", { sourceId: s.id });
            say("已请求取消扫描");
          })));
        } else {
          const rescanBtn = action("重新扫描", "rescan-" + s.id, () => submit(async () => {
            await request("/v1/admin/rescan", { sourceId: s.id, autoTag: s.autoTag });
            say(`已将「${s.label}」加入扫描队列`);
            refreshWall();
          }));
          if (!s.online) {
            rescanBtn.disabled = true;
            rescanBtn.dataset.keepDisabled = "true";
          }
          controls.append(rescanBtn);
        }

        const menuBtn = iconAction("more", "管理文件夹「" + s.label + "」", "src-menu-" + s.id, (_e, anchor) => {
          window.AlbumPopover.open({
            anchor,
            container: dialog,
            label: s.label,
            items: [
              {
                label: "在资源管理器打开",
                icon: "external",
                run: () => submit(() => request("/desktop/open-folder", { sourceId: s.id }), false),
              },
              {
                label: "重命名显示名称",
                icon: "edit",
                run: () => {
                  confirmRemove = undefined;
                  renaming = { id: s.id, value: s.label };
                  drawLibrary();
                  const input = library.querySelector(".source-rename-input");
                  input?.focus();
                  input?.select();
                },
              },
              {
                label: "更改文件夹路径…",
                icon: "folder",
                run: () => submit(async () => {
                  const res = await request("/desktop/relocate-source", { sourceId: s.id });
                  if (!res.cancelled) {
                    say(res.unchanged ? "文件夹路径未变化" : "已重绑文件夹路径并开始校验扫描");
                    refreshWall();
                  }
                }),
              },
              {
                label: s.autoTag ? "关闭自动标注" : "开启自动标注",
                icon: "tags",
                run: () => submit(async () => {
                  await request("/v1/admin/sources/update", { sourceId: s.id, autoTag: !s.autoTag });
                  say(s.autoTag ? "已关闭该文件夹的自动标注" : "已开启自动标注并加入队列");
                }),
              },
              { separator: true },
              {
                label: "移出图库…",
                icon: "trash",
                run: () => {
                  renaming = null;
                  confirmRemove = s.id;
                  drawLibrary();
                },
              },
            ],
          });
        });
        menuBtn.setAttribute("aria-haspopup", "menu");
        menuBtn.setAttribute("aria-expanded", "false");
        controls.append(menuBtn);
        head.append(titleWrap, controls);

        const pathLine = make("div", "settings-detail host-mono source-path", fmtPath(s.path));
        const statsParts = [
          `${fmtNum(s.photoCount)} 张照片`,
          `已标注 ${fmtNum(s.taggedCount)}`,
          s.pendingTagCount ? `待标 ${fmtNum(s.pendingTagCount)}` : "",
          s.failedTagCount ? `标注失败 ${fmtNum(s.failedTagCount)}` : "",
          s.trashCount ? `回收站 ${fmtNum(s.trashCount)}` : "",
          s.missingCount ? `原图缺失 ${fmtNum(s.missingCount)}` : "",
        ].filter(Boolean);
        const statsLine = make("div", "settings-detail host-num source-stats", statsParts.join(" · "));

        card.append(head, pathLine, statsLine);

        if (renaming?.id === s.id) {
          const form = make("form", "source-inline-edit");
          const input = make("input", "source-rename-input");
          input.type = "text";
          input.maxLength = 120;
          input.value = renaming.value;
          input.setAttribute("aria-label", "显示名称");
          input.oninput = () => { if (renaming) renaming.value = input.value; };
          input.onkeydown = e => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              renaming = null;
              drawLibrary();
            }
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
          form.append(input, saveBtn, action("取消", "cancel-rename-" + s.id, () => {
            renaming = null;
            drawLibrary();
          }));
          card.append(form);
        }

        if (confirmRemove === s.id) {
          const warn = make("div", "source-confirm-danger");
          const msg = make("span", "", "移出后图库将隐藏此文件夹，绝不删除硬盘原图；收藏、标签与缩略图缓存会封存保留，再次导入时自动唤醒。");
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
          warn.append(msg, btns);
          card.append(warn);
        }

        return card;
      }) : [row("尚未导入文件夹", "导入后可在此重新扫描、重命名、更换路径或移出图库")];
      const SOURCE_COLLAPSE_LIMIT = 5;
      let displaySourceRows = sourceRows;
      if (sources.length > SOURCE_COLLAPSE_LIMIT + 1 && !sourcesExpanded) {
        const keepIndices = new Set();
        for (let i = 0; i < SOURCE_COLLAPSE_LIMIT; i++) keepIndices.add(i);
        sources.forEach((s, idx) => {
          if (renaming?.id === s.id || confirmRemove === s.id || s.scanning) keepIndices.add(idx);
        });
        displaySourceRows = [...keepIndices].sort((a, b) => a - b).map(i => sourceRows[i]);
        const hiddenCount = sources.length - displaySourceRows.length;
        if (hiddenCount > 0) {
          displaySourceRows.push(row(
            `还有 ${fmtNum(hiddenCount)} 个文件夹已折叠`,
            "",
            action(`展开全部 (${fmtNum(sources.length)})`, "expand-sources", () => {
              sourcesExpanded = true;
              drawLibrary();
            })
          ));
        }
      } else if (sources.length > SOURCE_COLLAPSE_LIMIT + 1 && sourcesExpanded) {
        displaySourceRows = [
          ...sourceRows,
          row(
            `已展开全部 ${fmtNum(sources.length)} 个文件夹`,
            "",
            action("收起列表", "collapse-sources", () => {
              sourcesExpanded = false;
              drawLibrary();
            })
          ),
        ];
      }
      groups.push(group(`已导入文件夹 (${fmtNum(sources.length)})`, displaySourceRows, rescanAllBtn));

      // 4. Recent finished scans
      const historyTasks = tasks.items.filter(t => !["queued", "counting", "running"].includes(t.state));
      const HISTORY_COLLAPSE_LIMIT = 3;
      const visibleHistory = historyExpanded ? historyTasks : historyTasks.slice(0, HISTORY_COLLAPSE_LIMIT);
      const jobRows = visibleHistory.length ? visibleHistory.map(task => {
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
        left.append(
          make("span", "settings-label", task.label || fmtPath(task.path)),
          make("span", "settings-detail host-num", summary + (task.error ? "　" + task.error : ""))
        );
        const stateText = scanLabels[task.state] || task.state;
        const tone = task.state === "completed" ? "ok" : task.state === "cancelled" ? "neutral" : "danger";
        top.append(left, badge(stateText, tone));
        container.append(top);
        if (task.errors?.length) {
          container.append(errorList(task.errors, `查看 ${task.errors.length} 条跳过/失败明细`));
        }
        return container;
      }) : [row("尚无扫描历史")];
      if (historyTasks.length > HISTORY_COLLAPSE_LIMIT) {
        jobRows.push(row(
          historyExpanded
            ? `已展开全部 ${fmtNum(historyTasks.length)} 条扫描记录`
            : `还有 ${fmtNum(historyTasks.length - HISTORY_COLLAPSE_LIMIT)} 条历史记录已折叠`,
          "",
          action(
            historyExpanded ? "收起记录" : `展开全部 (${fmtNum(historyTasks.length)})`,
            "toggle-history",
            () => { historyExpanded = !historyExpanded; drawLibrary(); }
          )
        ));
      }
      let historyHeaderAction;
      if (historyTasks.length > 0) {
        if (confirmClearHistory) {
          const box = make("div", "host-choices");
          box.append(
            action("取消", "cancel-clear-history", () => { confirmClearHistory = false; drawLibrary(); }),
            action("确认清空", "confirm-clear-history", () => submit(async () => {
              const res = await request("/v1/admin/tasks/clear", {});
              confirmClearHistory = false;
              historyExpanded = false;
              say(`已清空 ${fmtNum(res.cleared)} 条扫描记录`);
            }), "is-danger")
          );
          historyHeaderAction = box;
        } else {
          historyHeaderAction = action("清空记录…", "clear-history", () => {
            confirmClearHistory = true;
            drawLibrary();
          });
        }
      }
      groups.push(group(`最近扫描记录 (${fmtNum(historyTasks.length)})`, jobRows, historyHeaderAction));

      // 5. Archived cache notice & manual purge (no one-click restore per user choice)
      const archived = tasks.archived;
      if (archived && archived.photoCount > 0) {
        const detail = `原图保留在磁盘，重新导入原目录或移位后的图片将自动唤醒；仅在确认不再需要这些历史索引时再清理。`;
        const ctrl = confirmPurge
          ? (() => {
              const box = make("div", "host-choices");
              box.append(
                action("保留", "keep-archive", () => { confirmPurge = false; drawLibrary(); }),
                action("确认清理", "confirm-purge", () => submit(async () => {
                  const res = await request("/v1/admin/archived/purge", { confirmed: true });
                  confirmPurge = false;
                  say(`已清理 ${fmtNum(res.purged)} 条归档索引记录（未删除任何硬盘原图）`);
                }), "is-danger")
              );
              return box;
            })()
          : action("清理归档缓存…", "purge-archive", () => { confirmPurge = true; drawLibrary(); });
        groups.push(group("归档索引缓存", [
          row(
            `已封存 ${fmtNum(archived.photoCount)} 张照片缓存（已标注 ${fmtNum(archived.taggedCount)} · 收藏 ${fmtNum(archived.favoriteCount)}）`,
            detail,
            ctrl
          ),
        ]));
      }

      library.replaceChildren(...groups);
      syncDisabled();
      if (focusKey) [...library.querySelectorAll("[data-host-action]")].find(b => b.dataset.hostAction === focusKey)?.focus({ preventScroll: true });
    }

    function applyTaggingInPlace(t) {
      if (!tagRefs) return;
      const tot = t.totals;
      const sess = t.session;
      const doneAndFailed = tot.tagged + tot.failed;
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
      void doneAndFailed;
    }

    function drawTagging() {
      if (!tagging || signal.aborted) return;
      const t = tagging;
      const structKey = JSON.stringify([
        t.state,
        t.userPaused,
        t.workerRunning,
        t.clReady,
        t.clDetails,
        t.lastError,
        t.totals.total > 0,
        t.totals.pending > 0,
        t.totals.autoPending > 0,
        t.totals.failed > 0,
        t.sources.map(s => [s.id, s.label, s.autoTag, s.total > 0, s.pending > 0, s.failed > 0]),
        t.recentErrors.length,
        confirmRetag,
        tagSourcesExpanded,
      ]);

      if (structKey === drawnTagStruct && tagRefs) {
        applyTaggingInPlace(t);
        return;
      }
      drawnTagStruct = structKey;
      const focusKey = taggingEl.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      // 1. Hero progress card
      const hero = make("div", "settings-row tag-hero");
      const heroTop = make("div", "tag-hero-top");
      const heroTitle = make("div", "tag-hero-title");
      const statusBadge = badge("", "neutral");
      const scopeSpan = make("span", "settings-detail tag-scope");
      heroTitle.append(make("span", "settings-label", "CL Tagger v2 后台标注"), statusBadge);
      heroTop.append(heroTitle, scopeSpan);

      const readout = make("div", "tag-readout host-num");
      const pctEl = make("span", "tag-pct");
      const fracEl = make("span", "tag-frac");
      readout.append(pctEl, fracEl);

      const track = make("div", "progress-track is-large");
      const fill = make("div", "progress-fill");
      const fillFail = make("div", "progress-fill-fail");
      track.append(fill, fillFail);

      const metricGrid = make("div", "metric-grid");
      const makeMetric = label => {
        const box = make("div", "metric-cell");
        const val = make("span", "metric-val host-num", "—");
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

      if (t.lastError) {
        hero.append(make("p", "tag-error-banner", "推理异常：" + t.lastError));
      }
      if (!t.clReady) {
        hero.append(make("p", "tag-error-banner", "缺少模型或 GPU 运行时，无法启动自动打标（不影响浏览与人工整理）。"));
      }

      const actionsBar = make("div", "tag-actions");
      const activeRun = ["loading_model", "running"].includes(t.state);
      if (activeRun) {
        actionsBar.append(action("暂停标注", "tag-pause", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/pause", {});
        })));
      } else if (t.state === "stopping") {
        const stoppingBtn = action("正在停止（等待当前图片完成）…", "tag-stopping", () => {});
        stoppingBtn.disabled = true;
        stoppingBtn.dataset.keepDisabled = "true";
        actionsBar.append(stoppingBtn);
      } else if (t.totals.pending > 0) {
        const startLabel = t.userPaused ? "继续标注" : "开始标注全部待处理";
        const startBtn = action(startLabel, "tag-start-all", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/start", { scope: "all" });
        }), "is-primary");
        if (!t.clReady) {
          startBtn.disabled = true;
          startBtn.dataset.keepDisabled = "true";
        }
        actionsBar.append(startBtn);
      }

      if (t.totals.failed > 0 && t.state !== "stopping") {
        const retryBtn = action(`重试失败 (${fmtNum(t.totals.failed)})`, "tag-retry-all", () => submit(async () => {
          tagging = await request("/v1/admin/tagging/retry-failed", {});
        }));
        if (!t.clReady) {
          retryBtn.disabled = true;
          retryBtn.dataset.keepDisabled = "true";
        }
        actionsBar.append(retryBtn);
      }

      if (t.totals.total > 0 && !activeRun && t.state !== "stopping") {
        if (confirmRetag === "all") {
          actionsBar.append(
            action("取消", "cancel-retag-all", () => { confirmRetag = null; drawTagging(); }),
            action("确认全部重标", "confirm-retag-all", () => submit(async () => {
              confirmRetag = null;
              tagging = await request("/v1/admin/tagging/retag", { confirmed: true });
              say("已加入全部重标队列（保留人工添加与屏蔽）");
            }), "is-danger")
          );
        } else {
          const retagBtn = action("全部重标…", "retag-all", () => { confirmRetag = "all"; drawTagging(); });
          if (!t.clReady) {
            retagBtn.disabled = true;
            retagBtn.dataset.keepDisabled = "true";
          }
          actionsBar.append(retagBtn);
        }
      }
      hero.append(actionsBar);
      if (confirmRetag === "all") {
        hero.append(make("div", "settings-detail", "将对全部活跃图片重新生成 AI 标签，已人工添加或屏蔽的标签会完整保留。"));
      }

      const groups = [group("全局标注进度", [hero])];

      // 2. Per-folder tagging progress
      const srcRefs = new Map();
      const srcRows = t.sources.length ? t.sources.map(s => {
        const card = make("div", "settings-row tag-source-row");
        const top = make("div", "tag-source-top");
        const title = make("div", "tag-source-title");
        title.append(make("span", "settings-label", s.label), badge(s.autoTag ? "自动" : "手动", "neutral"));
        const btns = make("div", "host-choices");
        if (s.pending > 0) {
          const runBtn = action("标注", "tag-src-" + s.id, () => submit(async () => {
            tagging = await request("/v1/admin/tagging/start", { sourceId: s.id });
          }));
          if (!t.clReady) { runBtn.disabled = true; runBtn.dataset.keepDisabled = "true"; }
          btns.append(runBtn);
        }
        if (s.failed > 0) {
          const retryBtn = action("重试", "retry-src-" + s.id, () => submit(async () => {
            tagging = await request("/v1/admin/tagging/retry-failed", { sourceId: s.id });
          }));
          if (!t.clReady) { retryBtn.disabled = true; retryBtn.dataset.keepDisabled = "true"; }
          btns.append(retryBtn);
        }
        if (s.total > 0) {
          if (confirmRetag === s.id) {
            btns.append(
              action("取消", "cancel-retag-" + s.id, () => { confirmRetag = null; drawTagging(); }),
              action("确认重标", "confirm-retag-" + s.id, () => submit(async () => {
                confirmRetag = null;
                tagging = await request("/v1/admin/tagging/retag", { sourceId: s.id, confirmed: true });
                say(`已开始重标「${s.label}」（保留人工修改）`);
              }), "is-danger")
            );
          } else {
            const reBtn = action("重标…", "retag-src-" + s.id, () => { confirmRetag = s.id; drawTagging(); });
            if (!t.clReady) { reBtn.disabled = true; reBtn.dataset.keepDisabled = "true"; }
            btns.append(reBtn);
          }
        }
        top.append(title, btns);

        const sTrack = make("div", "progress-track");
        const sFill = make("div", "progress-fill");
        const sFail = make("div", "progress-fill-fail");
        sTrack.append(sFill, sFail);
        const sCounts = make("div", "settings-detail host-num");
        card.append(top, sTrack, sCounts);
        srcRefs.set(s.id, { fill: sFill, fillFail: sFail, counts: sCounts });
        return card;
      }) : [row("尚无已导入文件夹")];
      const TAG_SRC_COLLAPSE_LIMIT = 5;
      let displayTagSrcRows = srcRows;
      if (t.sources.length > TAG_SRC_COLLAPSE_LIMIT + 1 && !tagSourcesExpanded) {
        const keep = new Set();
        t.sources.forEach((s, idx) => {
          if (s.pending > 0 || s.failed > 0 || confirmRetag === s.id) keep.add(idx);
        });
        for (let i = 0; i < t.sources.length && keep.size < TAG_SRC_COLLAPSE_LIMIT; i++) keep.add(i);
        displayTagSrcRows = [...keep].sort((a, b) => a - b).map(i => srcRows[i]);
        const hiddenCount = t.sources.length - displayTagSrcRows.length;
        if (hiddenCount > 0) {
          displayTagSrcRows.push(row(
            `还有 ${fmtNum(hiddenCount)} 个文件夹已折叠`,
            "",
            action(`展开全部 (${fmtNum(t.sources.length)})`, "expand-tag-sources", () => {
              tagSourcesExpanded = true;
              drawTagging();
            })
          ));
        }
      } else if (t.sources.length > TAG_SRC_COLLAPSE_LIMIT + 1 && tagSourcesExpanded) {
        displayTagSrcRows = [
          ...srcRows,
          row(
            `已展开全部 ${fmtNum(t.sources.length)} 个文件夹`,
            "",
            action("收起列表", "collapse-tag-sources", () => {
              tagSourcesExpanded = false;
              drawTagging();
            })
          ),
        ];
      }
      groups.push(group(`按文件夹进度 (${fmtNum(t.sources.length)})`, displayTagSrcRows));

      // 3. Recent errors
      if (t.recentErrors?.length) {
        const errRow = make("div", "settings-row");
        errRow.append(errorList(t.recentErrors, `查看最近 ${t.recentErrors.length} 条标注异常`));
        groups.push(group("标注异常明细", [errRow]));
      }

      // 4. Engine & runtime
      const d = t.clDetails || {};
      const provider = {
        "directml-auto": "DirectML · 自动选择显卡",
        directml: "AMD DirectML",
        "directml-nvidia": "NVIDIA DirectML",
        cuda: "NVIDIA CUDA",
      }[d.backend] || "GPU 推理";
      groups.push(group("推理引擎", [
        row("CL Tagger v2 模型", "model.onnx 与词表文件", d.model ? "就绪" : "缺失"),
        row("GPU 运行时", `ONNX Runtime · ${provider}`, d.runtime ? "已安装" : "缺失"),
        row("推理进程状态", "空闲或暂停后会自动退出以释放显存", t.workerRunning ? "运行中（GPU 已加载）" : "休眠中"),
      ]));

      tagRefs = {
        badge: statusBadge,
        scope: scopeSpan,
        pct: pctEl,
        frac: fracEl,
        fill,
        fillFail,
        mPending,
        mFailed,
        mRate,
        mEta,
        current: currentLine,
        sources: srcRefs,
      };
      taggingEl.replaceChildren(...groups);
      applyTaggingInPlace(t);
      if (focusKey) [...taggingEl.querySelectorAll("[data-host-action]")].find(b => b.dataset.hostAction === focusKey)?.focus({ preventScroll: true });
    }

    function drawHost() {
      if (!status || signal.aborted) return;
      const stamp = JSON.stringify([status, pair, confirmRevoke, confirmClearThumbs, confirmMissing, cleaningMissing, missingCleanupNotice]);
      if (stamp === drawnHost) {
        syncDisabled();
        return;
      }
      drawnHost = stamp;
      const focusKey = host.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const update = (name, value, el) => {
        el?.setAttribute("aria-checked", String(value));
        submit(async () => {
          status = await request("/v1/admin/settings", { [name]: value });
          if (!status.sharing) pair = undefined;
        });
      };
      const sharing = [
        switchRow("允许局域网访问", "已配对的手机可以浏览此相册", status.sharing, (value, el) => update("sharing", value, el), "sharing"),
        switchRow("关窗后继续运行", "保留主机和系统托盘入口（后台扫描与标注继续）", status.keepRunning, (value, el) => update("keepRunning", value, el), "keepRunning"),
      ];
      if (status.sharing) {
        const addrRow = row("主机地址", status.addresses?.join("　") || "等待可用的网络地址");
        addrRow.querySelector(".settings-detail")?.classList.add("host-mono");
        const fpRow = row("证书指纹", status.fingerprint?.replace(/:/g, ":\u200b"));
        fpRow.querySelector(".settings-detail")?.classList.add("host-mono");
        sharing.push(
          addrRow,
          fpRow,
          row("配对码", pair ? pair.code + " · 两分钟内有效" : "在 Android 客户端输入一次性配对码",
            action("生成配对码", "pair", () => submit(async () => {
              pair = await request("/v1/admin/pair-code", {});
              clearTimeout(expiry);
              expiry = setTimeout(() => { pair = undefined; drawHost(); }, Math.max(0, pair.expiresAt - Date.now()));
            })))
        );
      }
      const devices = status.devices.map(d => {
        if (confirmRevoke !== d.id) return row(d.name, "", action("撤销授权…", "revoke-" + d.id, () => { confirmRevoke = d.id; drawHost(); }));
        const choices = make("div", "host-choices");
        choices.append(
          action("保留", "keep-" + d.id, () => { confirmRevoke = undefined; drawHost(); }),
          action("确认撤销", "confirm-" + d.id, () => submit(async () => {
            await request("/v1/admin/revoke", { id: d.id });
            confirmRevoke = undefined;
          }), "is-danger")
        );
        return row(d.name, "撤销后需要重新配对", choices);
      });
      const dirRow = row("图库位置", fmtPath(status.dataDir), action("打开目录", "open-datadir", () => submit(() => request("/desktop/open-folder", { target: "dataDir" }), false)));
      dirRow.querySelector(".settings-detail")?.classList.add("host-mono");
      const thumbTotalBytes = (Number(status.packBytes) || 0) + (Number(status.previewBytes) || 0);
      const clearThumbsCtrl = confirmClearThumbs
        ? (() => {
            const box = make("div", "host-choices");
            box.append(
              action("保留", "keep-thumbs", () => { confirmClearThumbs = false; drawHost(); }),
              action("确认清理", "confirm-clear-thumbs", () => submit(async () => {
                const res = await request("/v1/admin/thumbs/clear", { confirmed: true });
                confirmClearThumbs = false;
                say(`已清理 ${fmtNum(res.removedPacks)} 个缩略图卷与封面缓存，释放 ${fmtBytes(res.reclaimedBytes)}（原图与标签均保留）`);
                refreshWall();
              }), "is-danger")
            );
            return box;
          })()
        : (() => {
            const btn = action("清理缩略图…", "clear-thumbs", () => { confirmClearThumbs = true; drawHost(); });
            if (thumbTotalBytes <= 0 || (status.activeScans || 0) > 0) {
              btn.disabled = true;
              btn.dataset.keepDisabled = "true";
            }
            return btn;
          })();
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
          clearThumbsCtrl
        ),
        row("索引数据库占用", "SQLite 索引与标签数据", fmtBytes(status.dbBytes)),
      ];
      const summaryDetail = `${fmtNum(status.sourceCount)} 个来源 · 回收站 ${fmtNum(status.trashCount)} 张`
        + (status.archivedCount ? ` · 归档封存 ${fmtNum(status.archivedCount)} 张` : "");
      host.replaceChildren(
        group("本机相册", [
          row("程序版本", "imTage Windows 原生桌面版", status.version ? "v" + status.version : "v" + FALLBACK_VERSION),
          row("照片", summaryDetail, `${fmtNum(status.photoCount)} 张`),
        ]),
        group("手机共享", sharing),
        group("已授权设备", devices.length ? devices : [row("尚无已配对设备")]),
        group("本机存储", storageRows)
      );
      syncDisabled();
      if (focusKey) [...host.querySelectorAll("[data-host-action]")].find(b => b.dataset.hostAction === focusKey)?.focus({ preventScroll: true });
    }

    function openUrl(url) {
      submit(() => request("/desktop/open-url", { url }), false);
    }

    async function copyRepoUrl() {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(REPO_URL);
        } else {
          const ta = document.createElement("textarea");
          ta.value = REPO_URL;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.append(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        copiedUrl = true;
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copiedUrl = false;
          drawAbout();
        }, 1800);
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
      if (stamp === drawnAbout) {
        syncDisabled();
        return;
      }
      drawnAbout = stamp;
      const focusKey = aboutEl.contains(document.activeElement) && document.activeElement.dataset?.hostAction;

      const hero = make("div", "about-hero");
      const mark = document.createElement("img");
      mark.className = "about-mark";
      mark.src = "/assets/app-icon.png";
      mark.alt = "imTage 图标";
      mark.width = 52;
      mark.height = 52;
      mark.draggable = false;
      const brand = make("div", "about-brand");
      const titleRow = make("div", "about-title-row");
      titleRow.append(make("h4", "about-title", "imTage"), badge("v" + version, "active"));
      brand.append(titleRow, make("p", "about-sub", "本地静态图片图库与标签管理"));
      hero.append(mark, brand);

      const updateInfo = make("div");
      const updateHead = make("div", "about-update-head");
      updateHead.append(make("span", "settings-label", "检查更新"));
      let updateDetail = "从 GitHub 源站检查是否有新版本";
      let notesText = "";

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
        const btn = action("正在检查…", "check-update", () => {}, "is-primary");
        btn.dataset.keepDisabled = "true";
        btn.disabled = true;
        updateCtrl = btn;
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
        group("版本与更新", [
          row("当前版本", "imTage Windows 原生桌面版", "v" + version),
          updateRow,
        ]),
        group("项目源站", [
          repoRow,
          row("imTage 源代码许可", "MIT License", action("查看许可", "source-license",
            () => openUrl(REPO_URL + "/blob/main/LICENSE"))),
        ]),
        group("自动打标模型", [
          row("CL Tagger v2.00", "作者 cella110n", action("模型主页", "model-source",
            () => openUrl("https://huggingface.co/cella110n/cl_tagger_v2"))),
          row("模型许可", "CL Tagger v2 Model License v1.0", action("查看许可", "model-license",
            () => openUrl("https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md"))),
        ])
      );
      syncDisabled();
      if (focusKey) [...aboutEl.querySelectorAll("[data-host-action]")].find(b => b.dataset.hostAction === focusKey)?.focus({ preventScroll: true });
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
        if (!job.cancelled) {
          say("已加入扫描队列");
          refreshWall();
        }
      });
    }

    library.replaceChildren(group("", [row("正在读取文件夹与扫描任务…")]));
    taggingEl.replaceChildren(group("", [row("正在读取标签标注状态…")]));
    host.replaceChildren(group("", [row("正在读取主机状态…")]));
    drawAbout();
    presentDrop = () => { dialog.querySelector("#settings-library-tab")?.click(); drawLibrary(); };
    if (pendingDrop) presentDrop();
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      clearTimeout(expiry);
      clearTimeout(copyTimer);
      clearTimeout(missingPollTimer);
      pendingDrop = undefined;
      presentDrop = undefined;
      tagRefs = null;
    }, { once: true });
    let tabChanged = false;
    dialog.addEventListener("settings-tab-changed", () => {
      if (fetching) tabChanged = true;
      else reload();
    }, {signal});
    reload();
    return importFolder;
  }

  window.DesktopSettings = { mount, preferences, savePreference };
})();
