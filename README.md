<div align="center">

<img src="imTage-assets/imTage-icon.png" width="76" alt="imTage Logo" />

<h1>imTage</h1>

<p>
  <strong>成人向（NSFW）图片的本地离线图库与 AI 标签工作台</strong><br />
  Rust 原生零复制索引 · 本地 CL Tagger v2 自动打标 · 通透毛玻璃相册与纯黑看图器<br />
  imTage 主要用于在本机浏览和整理成人向图片，自动打标与标签检索也围绕这一用途设计。
</p>

<p align="center">
  <img src="imTage-illustrate/badge-release.svg" alt="Release v1.1.5" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-stack.svg" alt="Engine Rust WebView2" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-gpu.svg" alt="DirectML AMD NVIDIA" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-offline.svg" alt="Windows x64 100% Offline" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-license.svg" alt="License MIT" height="26" />
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a> &nbsp;|&nbsp;
  <a href="https://github.com/luckily-lu/imTage/releases/latest"><strong>下载 Windows 安装器 (v1.1.5)</strong></a> ·
  <a href="#功能演示">功能演示</a> ·
  <a href="#核心优势">核心优势</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#从源码构建">从源码构建</a>
</p>

</div>

---

<a id="功能演示"></a>

## 功能演示

### 照片墙瀑布流 × 纯黑沉浸看图器

<table width="100%">
  <tr>
    <td colspan="2" align="center">
      <img src="imTage-illustrate/demo-gallery-viewer.gif" width="100%" alt="imTage 照片墙浏览与纯黑沉浸看图器演示" />
      <sub><strong>流畅逛图到沉浸看图</strong> · 瀑布流顺滑滚动，单击直接切入纯黑画布与分类标签侧栏</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/gallery-wall.webp" width="100%" alt="照片墙瀑布流" />
      <sub><strong>照片墙瀑布流</strong> · 多档密度、毛玻璃顶栏与双胶囊 Dock</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/dark-viewer.webp" width="100%" alt="纯黑沉浸看图器" />
      <sub><strong>纯黑沉浸看图器</strong> · 指针中心缩放、幻灯片与 AI 置信度侧栏</sub>
    </td>
  </tr>
</table>

- **高频顺手交互**：支持最新导入 / 匹配度 / 随机排序、方向键 `↑` / `↓` 顺滑翻页、双击多选 + `Shift` 连选批量收藏/回收，以及 `Ctrl+R` 刷新当前页。
- **双层删除保护**：`Delete` 移入应用内回收站并支持 `Ctrl+Z` 一键撤回（不碰原图），确认清理磁盘时再按需移至 Windows 系统回收站。

### 液态玻璃筛选 × 两级中文标签工作区

<table width="100%">
  <tr>
    <td colspan="2" align="center">
      <img src="imTage-illustrate/demo-overview.gif" width="100%" alt="imTage 液态玻璃标签筛选弹窗与标签工作区演示" />
      <sub><strong>实时筛选与多级下钻</strong> · 锚定式液态玻璃标签弹窗与标签工作区同屏联动</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/tag-workspace.webp" width="100%" alt="标签工作区一级分类总览" />
      <sub><strong>标签工作区</strong> · v3 一级分类横条与中英双行毛玻璃信息卡</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/tag-subcategories.webp" width="100%" alt="多选二级子分类筛选" />
      <sub><strong>二级子分类多选</strong> · 同屏展开叠加筛选，影院聚光微缩高亮</sub>
    </td>
  </tr>
</table>

- **多维组合检索**：支持包含 / 排除多标签交集筛选、目录范围限定，以及按文件名、中英文标签与别名即时搜索。
- **人工修正最高优先**：人工添加或屏蔽的标签在 AI 重跑时永不被覆盖，且在标签封面自动选图中享有最高权重。

---

<a id="核心优势"></a>

## 核心优势

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <strong>零复制本地索引 · 100% 离线隐私</strong><br />
      原图始终留在原始磁盘路径，一个真实文件夹即对应一个图库目录，绝不复制或改动源文件。所有索引、缩略图与推理均在本地完成，无账号、无云上传、无遥测。
    </td>
    <td width="50%" valign="top">
      <strong>一键本地 AI 打标 · AMD / NVIDIA DirectML</strong><br />
      单文件安装器内置 CL Tagger v2 与 DirectML 运行库，自动优先选用支持 Direct3D 12 的独显。打标队列支持 <code>8 → 4 → 2 → 1</code> 动态缩批。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>借助 CL Tagger 模型拥有 106,536 个不同标签</strong><br />
      CL Tagger v2.00 的词表涵盖画面内容、角色和作品等类别。整理 NSFW 图库时，可以用自动生成的标签分类浏览，用中英文关键词搜索，也可以组合包含与排除条件缩小范围。
    </td>
    <td width="50%" valign="top">
      <strong>百万张图库的标签注入浏览</strong><br />
      在百万张图片的测试图库中，注入标签后依然可以流畅浏览。按标签分类查看，或组合多个包含和排除条件，快速缩小找图范围。
    </td>
  </tr>
</table>

---

<a id="快速开始"></a>

## 快速开始

Windows 单文件安装器包含应用、DirectML 和加密模型。

1. **下载安装器**。从 [最新 Release](https://github.com/luckily-lu/imTage/releases/latest) 下载 `imTage-Setup-x64-v1.1.5.exe`（约 1.93 GiB）。同页提供 `SHA256SUMS.txt`。
2. **自动部署与自检**。同意 **CL Tagger v2** 模型许可并选择安装路径后，安装器会解包并按 SHA-256 校验随附模型，安装随附的 DirectML，再执行一次 GPU 推理自检。
3. **导入文件夹即看**：打开 `imTage`，点击「导入文件夹」选择你的本地图库目录即可开始使用。

> [!TIP]
> - **离线安装**。系统已有 WebView2 时可断网安装。缺少 WebView2 时，安装器会联网获取微软运行库。
> - **无模型基础模式**：未配置 AI 模型时，图片导入、浏览、收藏、人工标签与回收站均可正常使用。

| 运行环境 | 要求 / 说明 |
| --- | --- |
| **操作系统** | Windows 10 / 11（64 位 x64） |
| **界面运行库** | Microsoft Edge WebView2（Windows 11 默认自带，缺失时安装器自动补齐） |
| **GPU 加速（推荐）** | 支持 Direct3D 12 的 AMD Radeon 或 NVIDIA GeForce 独显（源码/便携版亦支持 CUDA） |
| **支持格式** | 静态 `PNG`、`JPEG`（`.jpg` / `.jpeg`） |

---

<a id="ai-自动打标与硬件说明"></a>

## AI 自动打标与硬件说明

- **默认模型**：[CL Tagger v2 (`cella110n/cl_tagger_v2`, `v2_00`)](https://huggingface.co/cella110n/cl_tagger_v2)（`model.onnx`、`model.onnx.data`、`model_vocabulary.json`），搭配仓库内置中文词表 `imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv`。
- **推理运行库**：独立 Rust Worker（`imtage-worker.exe`）驱动，默认使用 AMD / NVIDIA 共用的 DirectML（`directml-auto`），源码与便携运行亦支持 NVIDIA CUDA。
- **独立模型许可**：CL Tagger v2 由 **cella110n** 独立授权，使用与分发遵循 [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md)。

---

<a id="常见问题"></a>

## 使用边界与常见问题

<details>
<summary><strong>支持哪些格式？会支持视频或云盘同步吗？</strong></summary>

当前专注于本地静态图片（`PNG`、`JPEG`），不包含视频播放/转码、公网访问或云盘同步，确保核心浏览与本地检索足够轻量稳定。

</details>

<details>
<summary><strong>导入后原图在资源管理器中被移动、替换或删除怎么办？</strong></summary>

在磁盘上增删改文件后，打开「设置 → 图库与文件夹」，对相应文件夹选择「重新扫描」即可同步索引。导入了多个文件夹时，可以选择「全部重扫」。

</details>

<details>
<summary><strong>覆盖升级新版本会丢失现有图库、收藏或人工标签吗？</strong></summary>

不会。升级安装会自动预填原有目录，校验复用已下载的模型文件与中文词表，并完整保留图库数据、收藏记录与人工标签修正。

</details>

<details>
<summary><strong>支持手机局域网看图吗？</strong></summary>

Windows 主机已内置局域网 HTTPS 共享、UDP 发现与一次性配对码机制；配套 Android arm64 客户端已完成基础构建，目前仍处于开发与待真机验收阶段。

</details>

---

<a id="路线图"></a>

## 路线图与跨端状态

- [x] **Windows x64 原生桌面端**：照片墙、两级中文标签工作区、纯黑看图器、增量重扫与双层回收站
- [x] **单文件安装与跨厂商 GPU 推理**：CL Tagger v2 + DirectML（AMD / NVIDIA 独显自适应）+ 安装期自检
- [x] **双通道存储架构**：`.pack` 缩略图归档 + 按需中高清封面 300 MB LRU 磁盘缓存
- [ ] **Android arm64 局域网客户端**：完成真机全流程验收（局域网发现、配对同步、手势交互与视觉对齐）

---

<a id="从源码构建"></a>

## 架构与从源码构建

<details>
<summary><strong>展开查看仓库结构与 PowerShell 构建命令（面向开发者）</strong></summary>

### 仓库结构

- `imTage-src/imTage-rust/`：Rust 工作区源码
  - `app/`：Windows WebView2 桌面壳（内嵌前端资源）及 Android 原生壳
  - `host/`：SQLite 图库索引、`.pack` 缩略图存储、按需高清预览缓存与 HTTP/HTTPS 服务（见 [host/README.md](imTage-src/imTage-rust/host/README.md)）
  - `worker/`：CL Tagger v2 ONNX Runtime（DirectML / CUDA）推理 Worker
  - `client/`：局域网增量同步与离线缓存客户端库
  - `android/`：Android APK 清单配置
  - `package.ps1`：Windows / DirectML / Windows 安装器 / Android 统一构建脚本
- `imTage-assets/`：应用图标、v3 标签分类规则、标签别名及 CL Tagger v2 中文词表

### 构建命令

在已配置 Rust / MSVC 工具链的仓库根目录使用 PowerShell 7 执行：

```powershell
# 构建 Windows x64 运行包
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# 构建 Windows x64 DirectML 组件（AMD / NVIDIA 共用）
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd

# 构建内置模型和 DirectML 的 Windows 安装器（需 Inno Setup 7.1.1 x64）
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller

# 构建 Android arm64 APK（实验性）
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Android
```

完整构建产物默认输出至 `imTage-dist/`（已由 `.gitignore` 忽略）。更多细节见 [主机服务文档](imTage-src/imTage-rust/host/README.md) · [Windows 安装器与 DirectML 说明](imTage-src/imTage-rust/windows-installer/README.md)。

</details>

---

## 特别致谢

本项目利用了 [cella110n](https://huggingface.co/cella110n) 训练的优秀标注模型 [CL Tagger v2](https://huggingface.co/cella110n/cl_tagger_v2)。如果没有此模型，这个应用是不可能实现的。在此我衷心感谢。

本项目最初受到 **[illuTag](https://github.com/YazawaSunrise/illuTag)** 的灵感启发构建，它提供很重要的想法与思路，在此非常的感谢。

---

## 开源协议

- **imTage 源代码** 采用 [MIT License](LICENSE) 开源许可（Copyright © 2026 luckily-lu）。
- **CL Tagger v2.00** 模型由 [cella110n](https://huggingface.co/cella110n/cl_tagger_v2) 发布，适用 [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md)，经[作者特别授权](https://huggingface.co/cella110n/cl_tagger_v2/discussions/2)随本项目的 Windows 安装器免费分发。安装器提供许可全文，明确同意后才解包和启用模型。
- **ONNX Runtime DirectML** 等上游运行库适用各自的许可，随安装包提供声明文件。
