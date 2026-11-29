# imTage · v1.1.0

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

Windows x64 使用 `imTage-Setup-x64-v1.1.0.exe` 安装。组件附件可公开下载时，安装器会在用户同意模型许可后自动获取、校验并安装模型和 DirectML 运行库。私有仓库的测试用户可将两个组件 ZIP 与安装器放在同一目录，安装器会直接读取并校验。打标时程序会自动选用支持 Direct3D 12 的 AMD 或 NVIDIA 显卡，优先使用独显。模型的使用和分发遵循作者的独立许可。[官方模型页](https://huggingface.co/cella110n/cl_tagger_v2) · [模型许可](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md)

源码和便携目录的打标依赖如下。

- **CL Tagger v2**（`cella110n/cl_tagger_v2` `v2_00`）：`model.onnx`、`model.onnx.data`、`model_vocabulary.json`
- **Windows 推理运行库**：AMD 与 NVIDIA 可共用 [DirectML 组件](imTage-src/imTage-rust/windows-amd/README.md)。NVIDIA 也支持 ONNX Runtime CUDA 与对应的 CUDA / cuDNN 动态库。

未配置模型时，图片导入、浏览、收藏、人工标签管理与局域网共享功能均可正常使用。

## 从源码构建

在仓库根目录使用 PowerShell 执行打包脚本：

```powershell
# 构建 Windows x64 运行包
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# 构建 Windows x64 DirectML 组件
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd

# 构建联网安装器及同一 Release 的组件附件
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller

# 构建 Android arm64 APK
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Android
```

编译缓存默认写入仓库外层约定路径，完整打包产物输出至 `imTage-dist/`（已由 `.gitignore` 忽略）。

Windows 安装器的编译器、组件路径、Release 附件和本地使用方式见[构建与发布说明](imTage-src/imTage-rust/windows-installer/README.md)。
