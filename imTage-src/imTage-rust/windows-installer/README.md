# Windows x64 安装器

用户从 Release 下载 `imTage-Setup-x64-v<应用版本>.exe`。EXE 内含应用、DirectML 和经过 AES-256 加密的 CL Tagger v2.00 模型。安装器内嵌 cella110n 的模型许可全文。用户明确同意并确认安装位置后，安装器才解包、校验并放置三个原始模型文件。AMD 和 NVIDIA 共用一套 DirectML，程序优先使用支持 Direct3D 12 的独显，有多张时优先使用专用显存较大的卡。

新装和升级都会显示安装位置页，可以直接输入路径或点击“浏览”。升级时会预填原目录。确认页会显示实际路径、随附组件和预计占用空间，点击“更改位置”可返回修改。继续使用现有图库时可沿用原安装目录。安装完成后，会在当前用户的桌面和开始菜单创建 imTage 快捷方式。

缺少 WebView2 时，安装器会通过随附的微软引导程序联网获取。升级时会校验三个模型文件，匹配后直接复用。安装器在模型就位后写入对应模型许可的同意记录。随安装器交付的 worker 在执行模型前会检查这条记录。安装结束前会在自动选中的显卡上运行一次推理检查。检查结果显示在结束页，具体诊断写入安装日志。程序安装到当前用户目录，保留图库数据。

## 构建

使用 PowerShell 7、项目的 Windows Rust/MSVC 工具链、支持 AES ZIP 的 Windows 系统 `tar.exe`，以及 Inno Setup 7.1.1 x64。默认编译器路径为 `imTage-tools/imTage-inno/compiler/ISCC.exe`，其他位置用 `-Iscc` 指定。准备 CL Tagger v2_00 模型目录及其上一级的作者原始 `LICENSE.md`。构建会编译主程序并提取固定版本的 DirectML 运行库。

```powershell
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller
```

用 `-ModelDir` 和 `-DirectMlWheel` 指定本地模型目录和所需版本的 DirectML wheel。构建产物默认放入 `imTage-dist/rust/installer/` 下的新目录，也可用 `-InstallerOutputDir` 指定一个空目录。

## 分发

按作者的书面许可，将以下文件免费发布到 `luckily-lu/imTage` 的 GitHub Releases。

- `imTage-Setup-x64-v<应用版本>.exe`
- `SHA256SUMS.txt`

构建脚本检查单文件 EXE 小于 2 GiB，再移入最终产物目录。加密载荷和带构建密码的清单只留在忽略的本机编译缓存。

使用无人值守安装时，先阅读模型许可，明确同意后传 `/VERYSILENT /ACCEPTMODELLICENSE=1`。返回码 0 表示安装及模型推理检查成功。返回码 10 表示程序已安装，显卡检查失败。`/LOG="路径"` 可保存诊断信息。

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
