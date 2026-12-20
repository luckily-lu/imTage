<div align="center">

<img src="imTage-assets/imTage-icon.png" width="76" alt="imTage" />

<h1>imTage</h1>

<p>
  <strong>在线找图，本地整理</strong><br />
  从 Pixiv 等四个图源保存原图和标签。看图、检索和 AI 打标都能离线完成。
</p>

<p align="center">
  <a href="https://github.com/luckily-lu/imTage/releases" title="查看已发布的版本"><img src="imTage-illustrate/badge-release.svg" width="117" height="23" alt="Release v2.0.1" /></a>&nbsp;
  <a href="#build" title="从源码构建"><img src="imTage-illustrate/badge-stack.svg" width="156" height="23" alt="Engine · Rust · WebView2" /></a>&nbsp;
  <a href="#start" title="本地 AI 硬件要求"><img src="imTage-illustrate/badge-gpu.svg" width="161" height="23" alt="DirectML · AMD · NVIDIA" /></a>&nbsp;
  <a href="#accounts" title="本地离线功能与联网范围"><img src="imTage-illustrate/badge-offline.svg" width="175" height="23" alt="Windows x64 · 本地图库可完全离线使用" /></a>&nbsp;
  <a href="LICENSE" title="查看源码许可"><img src="imTage-illustrate/badge-license.svg" width="101" height="23" alt="License · MIT" /></a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a> &nbsp;|&nbsp;
  <a href="https://github.com/luckily-lu/imTage/releases"><strong>Windows 下载</strong></a> &nbsp;
  <a href="#tour">功能演示</a> ·
  <a href="#start">快速开始</a> ·
  <a href="#accounts">图源与账号</a> ·
  <a href="#faq">常见问题</a> ·
  <a href="#build">从源码构建</a>
</p>

</div>

<a id="tour"></a>

<p align="center">
  <a href="imTage-illustrate/03-local-tags.webp">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="imTage-illustrate/03-local-tags.webp" />
      <img src="imTage-illustrate/03-local-tags.gif" width="780" alt="按“蓝天”筛选本地照片，展开两级分类并查看对应标签" />
    </picture>
  </a>
</p>

<p align="center"><sub><strong>按标签找回</strong> · 用「蓝天」从 100 张照片中筛出 31 张。</sub></p>

## 从在线发现到本地图库

用底部 Dock 左侧的按钮切换**在线**和**本地**。两边共用看图器和设置，各自记住搜索条件和滚动位置。

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/01-online-search.gif"><img src="imTage-illustrate/01-online-search.gif" width="100%" alt="浏览 Pixiv 公开榜、切换图源，再用中文标签检索星空作品" /></a><br />
      <strong>在线找图</strong><br />
      <sub>从 Pixiv 日榜切到 Safebooru，搜「星空」。</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/02-view-and-save.gif"><img src="imTage-illustrate/02-view-and-save.gif" width="100%" alt="在胶片栏里切换星空作品，保存列车原图，再从在线卡片打开本地副本" /></a><br />
      <strong>保存原图</strong><br />
      <sub>保存后，从同一张卡片打开本地原图。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/03-local-tags.webp"><img src="imTage-illustrate/03-local-tags.webp" width="100%" alt="标签工作区展开“场景与物品”下的“天空与天气时间”" /></a><br />
      <strong>标签分类</strong><br />
      <sub>在「场景与物品」下浏览天空、天气和时间标签。</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/04-local-viewer.webp"><img src="imTage-illustrate/04-local-viewer.webp" width="100%" alt="本地看图器展示列车原图、站点标签和 AI 置信度" /></a><br />
      <strong>本地看大图</strong><br />
      <sub>放大原图，对照站点标签和本地 AI 标注。</sub>
    </td>
  </tr>
</table>

保存星空列车时，站点标签会随原图一起入库。你可以用本地 AI 补充标签，再用「列车」和「星空」同时筛选下载的作品和原有文件夹里的照片。

### 一件作品，多个页面

- **保存时选页。** 默认保存整件作品。看图器里的「选页保存」可以只存当前页、勾选几页，或补齐未保存的页面。切回本地后下载继续，关窗会暂停任务。重新打开后可在「下载管理」中继续或重试。
- **接着上次的位置看。** imTage 下载的多页作品在照片墙上只占一格。读到第 7 页退出，下次看到的封面和打开的位置就是第 7 页。原有文件夹里的照片仍按单个文件管理。
- **跨页筛选。** 比如第 2 页有「列车」，第 7 页有「星空」，同时包含两个标签仍能找到整件作品。排除条件也作用于整件作品。手动添加和屏蔽的标签在重新打标后保留。

<a id="start"></a>

## 快速开始

在 [GitHub Releases](https://github.com/luckily-lu/imTage/releases) 下载适用的 **v2.0.1** 安装包。两个包任选一个，校验值见 `SHA256SUMS.txt`。

- **已有模型或暂时不用 AI**，选 `imTage-Setup-NoModel-x64-v2.0.1.exe`。新装或升级都可以。升级时选择原目录，无需重新下载模型。
- **首次安装并使用 AI，或要修复模型**，选 `imTage-Setup-Full-x64-v2.0.1.exe`。接受许可后安装 CL Tagger v2.00。

| 环境 | 说明 |
| --- | --- |
| 系统 | Windows 10 / 11 x64，使用 WebView2。缺少运行库时，安装器会联网获取 |
| 图片 | v2.0.1 安装版支持静态 JPEG、PNG、WebP，每张最多 128 MiB、1 亿像素。当前源码构建的 Windows 版将本地基线 JPEG 上限提高至每张 256 MiB、3 亿像素，其他格式与在线保存限制不变。部分在线动图可预览，不能保存为完整动图 |
| 本地 AI | 两款安装包均内含 DirectML。自动打标需要 CL Tagger v2.00，推荐支持 Direct3D 12 的 AMD 或 NVIDIA 独显 |

1. **打开本地图库。** 启动后默认进入本地模式。把文件夹拖进窗口，或在「设置 → 文件夹与导入」中选择文件夹。imTage 在原路径建立索引，无需复制原图。
2. **试试在线搜索。** 首次进入在线模式时确认联网。在「设置 → 图源与筛选」选择站点、内容分级和 AI 作品偏好。图源可能包含成人内容（NSFW）。要复现演示，可只选「一般内容（全年龄）」，在 Safebooru 搜索 `no_humans starry_sky`。
3. **把原图存进图库。** 点「保存到本地」，首次选择父目录。imTage 会在其中建立 `imTageOL`，按图源存放原图，保留作品信息和站点标签。下载成功后就能在本地查看，无需手动重扫。
4. **补充 AI 标签。** `imTageOL` 默认关闭自动标注。在「设置 → AI 标签标注」找到这个文件夹，点「标注」。也可以在「文件夹与导入」开启自动标注。站点标签按人工标签处理，AI 推理在本机逐图进行，侧栏会显示置信度。

> 整理本地图库无需图源账号。未安装 AI 模型时，仍可浏览、收藏、编辑标签和使用回收站。

<a id="accounts"></a>

## 在线图源与账号

**本地图库可以完全离线使用。** 安装好模型后，AI 打标也不需要联网。首次进入在线模式时，imTage 会先征求联网许可。

| 图源 | 可以做什么 |
| --- | --- |
| Pixiv | 匿名查看公开日榜、周榜和月榜。登录后可看推荐、最新作品，搜索并浏览画师作品 |
| Danbooru | 按标签搜索、浏览热门和排行，可选配用户名与 API 密钥 |
| Yande.re | 浏览高清插画、标签搜索和排行 |
| Safebooru | 浏览全年龄图片，查看最新作品和搜索标签 |

> [!IMPORTANT]
> **登录 Pixiv 前请留意双向收藏同步。** 同意联网、启用 Pixiv 并登录后，即使停留在本地首页，imTage 也可能在后台同步。已有的本地 Pixiv 收藏可能被上传，新增的远端收藏默认为**公开**。取消收藏也可能同步到账号。配置保存目录后，账号的公开和非公开收藏都可能触发自动下载。
>
> 只想下载图片时，选「保存到本地」。爱心会保存并收藏，其他三个图源的收藏只保存在本地。

图库索引、缩略图和 AI 推理在本机完成。在线浏览会向启用的图源发送搜索词和图片请求。个性化推荐可能从本地收藏偏好中选取英文标签，作为查询词发送给 Booru 站点。查询无需上传本地原图或文件路径。

## 常用操作

| 操作 | 快捷方式 |
| --- | --- |
| 搜索当前范围 / 刷新视图 | `Ctrl+F` / `Ctrl+R`。随机排序下刷新会重新打乱顺序 |
| 多选 / 连选 | 双击进入多选，按住 `Shift` 连选 |
| 翻页 / 跳到相邻作品 | `←` / `→` 翻页，`Ctrl+←` / `Ctrl+→` 按作品切换 |
| 查看细节 | 滚轮围绕指针缩放，放大后拖动平移，双击切换适屏 |
| 标签侧栏 / 显隐工具 | `M` / `H` |
| 幻灯片 / 暂停或继续 | `F5` / 空格 |
| 本地回收 / 撤销 | `Delete` / `Ctrl+Z`。移至 Windows 系统回收站会改变磁盘上的原文件 |

<a id="faq"></a>

## 常见问题

<details>
<summary>为什么有的作品只保存了部分页面？</summary>

在「下载管理」查看任务。主动选页时，用「补齐未保存页」追加其余页面。下载失败时可以单独重试失败页，已入库的页面仍能打开。

</details>

<details>
<summary>如何重扫、升级或备份图库？</summary>

在资源管理器里增删或移动图片后，前往「设置 → 文件夹与导入」重扫相应来源。升级时沿用原安装目录。备份前请完全退出程序和托盘主机，保存 `imTage-rust-data`、各来源的原图和整个 `imTageOL`，包括隐藏的 `.imtage`。重新导入完整的 `imTageOL` 可以离线重建作品分组、阅读位置和人工修正。

</details>

<details>
<summary>可以从手机访问吗？</summary>

Windows 主机可在「存储与共享」中开启局域网 HTTPS 共享，并用一次性配对码授权设备。当前项目不提供 Android 安装包。

</details>

<a id="build"></a>

## 从源码构建

<details>
<summary>Rust 工作区、Windows 构建命令与模型文件</summary>

[Rust 工作区](imTage-src/imTage-rust/)包含 WebView2 桌面端 `app`、在线图源与下载引擎 `online`、管理 SQLite 和缩略图包的 `host`、本地推理进程 `worker`，以及局域网客户端库 `client`。

在配置好 Rust、MSVC 和 Windows SDK 的仓库根目录，用 PowerShell 7 按需运行以下命令。

```powershell
# Windows x64 应用
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# AMD / NVIDIA 共用的 DirectML 便携版
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd

# 同时构建两款安装包，需另备模型、原始许可和 Inno Setup 7.1.1 x64
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller
```

产物默认写入 `imTage-dist/rust/`。便携版运行 AI 时，将 `model.onnx`、`model.onnx.data` 和 `model_vocabulary.json` 放入程序旁的 `models/cl/`。

[主机接口](imTage-src/imTage-rust/host/README.md) · [安装器与 DirectML](imTage-src/imTage-rust/windows-installer/README.md) · [106,536 项中文标签词表](imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv)

</details>

## 特别致谢

[illuTag](https://github.com/YazawaSunrise/illuTag) 启发了 imTage 最初的图库设计，[PixOwO](https://github.com/Tumber-ZM/PixOwO) 则为在线浏览与本地保存的设计提供了灵感。衷心感谢这两个项目的作者。

感谢 Kelvin Zhang 的 [Glisse](https://github.com/0kzh/glisse)。imTage 的液态玻璃界面、导航选中动效和开关交互参考并改编了该项目的设计与实现。

感谢 [cella110n](https://huggingface.co/cella110n) 训练并授权使用 [CL Tagger v2](https://huggingface.co/cella110n/cl_tagger_v2)，让 imTage 能在本地为图片生成标签。

## 许可与演示素材

- imTage 源码采用 [MIT 许可](LICENSE)。Glisse 采用 MIT 许可，ONNX Runtime DirectML 等组件遵循各自的许可。
- CL Tagger v2.00 遵循 [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md)，经[作者特别授权](https://huggingface.co/cella110n/cl_tagger_v2/discussions/2)随 Windows 完整版安装包免费分发。
- 演示中的[星空列车](https://safebooru.org/index.php?page=post&s=view&id=4197114)和[暮色风景](https://safebooru.org/index.php?page=post&s=view&id=4197925)来自 Safebooru。画面中的作品归各自权利人所有。
