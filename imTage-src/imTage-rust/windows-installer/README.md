# Windows x64 安装器

两款安装包使用相同的应用标识、程序和 DirectML 运行库，支持 Windows x64 全新安装和原目录升级。用户只需下载其中一个包。升级前请完全退出程序和托盘主机，保留原目录，无需卸载。

| 文件 | 适用情形 | 安装行为 |
| --- | --- | --- |
| `imTage-Setup-NoModel-x64-v<版本>.exe` | 日常升级、已有模型、只需图库功能 | 保留本机模型，不下载、解包或替换模型。没有模型也能浏览、收藏和管理标签。 |
| `imTage-Setup-Full-x64-v<版本>.exe` | 首次使用自动打标，或需要修复模型 | 内置 AES-256 加密的 CL Tagger v2.00。明确同意模型许可后复用通过校验的模型，或解包并校验随附的模型。 |

两款安装包均按当前用户安装。新安装选择父目录后自动添加 `imTage`，已选择名为 `imTage` 的文件夹或含主程序和主机的旧安装目录时直接使用。桌面快捷方式默认关闭，开始菜单快捷方式默认开启，均可独立选择。无人值守时可用 `/TASKS="desktopicon,startmenuicon"` 同时选择两项，或用 `/TASKS=""` 跳过两项。电脑上缺少 WebView2 时，微软引导程序需要联网安装该运行库。

安装向导和安装目录中的许可文件先显示中文参考译文，再显示作者的英文参考译文。作者原文的校验值仍作为同意记录的依据。请留意[模型许可第 3 条](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md)对捆绑分发的限制，含模型的本地构建产物请勿擅自对外分发。

### 已有模型的处理

程序包检查安装目录下 `models/cl/` 中的 `model.onnx`、`model.onnx.data` 和 `model_vocabulary.json`，用 SHA-256 验证文件。中文标签词典属于程序资源，可随两个包更新。

- 文件完整且已有对应的 `licenses/model-consent.txt` 时，直接复用，无需再次同意。
- 文件完整但没有有效记录时，显示可选的许可页。勾选同意后启用自动打标，跳过则保留文件，日后可再次运行程序包启用。
- 模型缺失或校验失败时，程序包保留原文件，跳过模型许可和 GPU 自检。需要补装或修复模型时，请将完整版安装到相同目录。

安装版的图库主机和推理进程都会核对模型许可记录。启用模型后，安装器使用 DirectML 自动选择显卡并执行推理自检。优先使用支持 Direct3D 12 的独显，多张独显时优先选择专用显存较大的卡。

## 构建

使用 PowerShell 7、Rust/MSVC 工具链、支持 AES ZIP 的 Windows 系统 `tar.exe` 和 Inno Setup 7.1.1 x64。默认编译器路径为 `imTage-tools/imTage-inno/compiler/ISCC.exe`，其他位置用 `-Iscc` 指定。默认模型目录为 `imTage-models/imTage-cl-tagger-v2/v2_00`，可用 `-ModelDir` 指定。两款安装包均需要其上级目录的作者原始 `LICENSE.md`。单独构建 NoModel 不读取三个模型文件。

```powershell
# 一次编译，生成两款安装包和一份校验清单
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller

# 仅构建程序包。仅构建完整版时把 NoModel 改为 Full
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller -InstallerVariant NoModel
```

用 `-DirectMlWheel` 指定本地的固定版本 DirectML wheel。构建产物默认放到 `imTage-dist/rust/installer/` 下的新目录，可用 `-InstallerOutputDir` 指定空目录。构建脚本在输出前检查每个 EXE 小于 2 GiB，并生成 `SHA256SUMS.txt`。分发时只提供 EXE 和校验清单。加密载荷、含密码的清单及隔离测试版本仅限本地使用。

## 无人值守安装

程序包可直接传入 `/VERYSILENT`，无同意记录时默认不启用模型。只有在阅读并同意模型许可后才可传入 `/ACCEPTMODELLICENSE=1`。此参数对完整版的静默安装是必需的，对程序包仅在本机模型校验通过时生效。

返回码 0 表示安装成功，包含无需执行自检的情况。返回码 10 表示程序已安装但推理自检未通过。用 `/LOG="路径"` 保存诊断信息。

## DirectML 便携构建与诊断

如需单独构建应用和 DirectML 运行库，在仓库根目录运行以下命令。

```powershell
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd
```

产物位于 `imTage-dist/rust/windows-DML-x64/`。打包脚本校验固定版本的 ONNX Runtime DirectML 1.24.4 Windows x64 wheel，并将 DLL 和上游声明提取到 `runtime-amd/`。可用 `-DirectMlWheel` 指定已有的同版本 wheel。便携运行时将从官方仓库取得的 `model.onnx`、`model.onnx.data` 和 `model_vocabulary.json` 放在程序旁的 `models/cl/`。

在程序目录运行以下命令，把示例路径改成实际的 JPG 或 PNG 路径。便携构建请将 `runtime-directml` 改为 `runtime-amd`。`directml-auto` 自动选卡，调试时也可指定 `directml`（AMD）或 `directml-nvidia`（NVIDIA）。

```powershell
.\imtage-worker.exe --backend directml-auto --runtime-dir .\runtime-directml --model-root .\models\cl --image 'C:\path\sample.jpg' --profile-prefix "$env:TEMP\imtage-directml"
```

标准错误会显示选中的显卡。退出码为 0，且 JSON 中的 `provider` 为 `DmlExecutionProvider`、`directmlKernelEvents` 大于 0 时，表示 DirectML 已完成样图推理。
