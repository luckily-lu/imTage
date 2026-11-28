# imTage · v1.0.12

imTage 是一款面向个人的本地静态图片图库与智能标签工作台，采用 Rust 原生后端、Windows WebView2 桌面端与 Android arm64 局域网客户端架构。原图始终保留在来源目录按路径索引，不自动复制。

## 核心特性

- **照片墙与多维筛选**：自适应瀑布流、多档网格密度、顶栏搜索、包含/排除标签组合筛选、最新导入 / 匹配度 / 随机排序、方向键 `↑`/`↓` 顺滑翻页，以及全库增量重扫。
- **标签工作区**：内置 v3 一/二级分类体系、标签收藏与同界面内联照片预览。
- **深色看图器**：纯黑画布阅读、自由拖拽与指针中心缩放、一级分类侧边标签栏、幻灯片播放、应用内回收站（支持 `Ctrl+Z` 撤回）及系统回收站接入。
- **局域网共享与 Android 客户端**：Windows 主机支持开启局域网 HTTPS 共享与 UDP 发现，Android 端通过证书指纹核对与一次性配对码安全连接。
- **版本与更新**：设置页内置“关于”面板，支持查看当前版本、访问项目源站与检查 GitHub 最新版本。

## 仓库结构

- `imTage-src/imTage-rust/`：Rust 工作区源码
  - `app/`：Windows WebView2 桌面壳（含前端页面与资源）及 Android 原生壳
  - `host/`：图库索引、缩略图 `.pack` 存储、HTTP/HTTPS 服务与调度主机（接口文档见 [host/README.md](imTage-src/imTage-rust/host/README.md)）
  - `client/`：局域网同步与离线缓存客户端库
  - `worker/`：CL Tagger v2 ONNX Runtime GPU 推理 Worker
  - `android/`：Android APK 清单配置
  - `package.ps1`：Windows / Android 打包脚本
- `imTage-assets/`：应用图标、v3 标签分类规则（`imTage-tag-categories.json`）、标签别名（`imTage-tag-aliases.json`）及 CL Tagger v2 中文词表（`imTage-tag-zh/imTage-cl-tagger-v2-zh.csv`）。

## 自动打标模型说明

仓库不包含模型权重与原生推理运行库。启用本地自动打标需自行准备以下文件：

- **CL Tagger v2**（`cella110n/cl_tagger_v2` `v2_00`）：`model.onnx`、`model.onnx.data`、`model_vocabulary.json`
- **ONNX Runtime CUDA 运行库**：`onnxruntime` 及对应 CUDA / cuDNN 动态库

未配置模型时，图片导入、浏览、收藏、人工标签管理与局域网共享功能均可正常使用。

## 从源码构建

在仓库根目录使用 PowerShell 执行打包脚本：

```powershell
# 构建 Windows x64 运行包
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# 构建 Android arm64 APK
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Android
```

编译缓存默认写入仓库外层约定路径，完整打包产物输出至 `imTage-dist/`（已由 `.gitignore` 忽略）。
