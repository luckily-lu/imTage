# Windows x64 联网安装器

联网发布时，用户从 Release 下载 `imTage-Setup-x64-v<应用版本>.exe`。同意 cella110n 的 CL Tagger v2 模型许可并确认安装位置后，安装器自动获取、校验并安装模型和一套 DirectML 运行库。AMD 和 NVIDIA 共用这套组件。程序优先使用支持 Direct3D 12 的独显，有多张时优先使用专用显存较大的卡。

新装和升级都会显示安装位置页，可以直接输入路径或点击“浏览”。升级时会预填原目录。确认页会显示实际路径和各组件的下载大小，点击“更改位置”可返回修改。继续使用现有图库时可沿用原安装目录。安装完成后，会在当前用户的桌面和开始菜单创建 imTage 快捷方式。

安装器从指定 Release 下载模型和 DirectML ZIP，并按内置的 SHA-256 校验。手边已有同名 ZIP 时，可以放在 EXE 旁供安装器校验和读取。缺少 WebView2 时，安装器会通过随附的微软引导程序获取它。升级时会校验三个模型文件和中文词表，匹配后直接复用。安装结束前会在自动选中的显卡上运行一次推理检查。检查结果显示在结束页，具体诊断写入安装日志。程序安装到当前用户目录，保留图库数据。

## 构建

使用 PowerShell 7、项目的 Windows Rust/MSVC 工具链，以及 Inno Setup 7.1.1 x64。默认编译器路径为 `imTage-tools/imTage-inno/compiler/ISCC.exe`，其他位置用 `-Iscc` 指定。准备 CL Tagger v2_00 模型目录及其上一级的作者原始 `LICENSE.md`。构建会编译主程序并提取固定版本的 DirectML 运行库。

```powershell
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller
```

用 `-ModelDir` 和 `-DirectMlWheel` 指定本地模型目录和所需版本的 DirectML wheel。构建产物默认放入 `imTage-dist/rust/installer/` 下的新目录，也可用 `-InstallerOutputDir` 指定一个空目录。

## 分发

构建默认将组件地址固定到 `luckily-lu/imTage` 的 `v<应用版本>` Release。使用自定义发布标签时传入 `-ReleaseTag`，例如 `v1.1.0`。确认作者书面许可覆盖模型组件及中文词表的分发方式后，将以下附件以原名放入同一 Release。

- `imTage-Setup-x64-v1.1.0.exe`
- `imTage-v1.1.0-Model.zip`
- `imTage-DirectML-v1.zip`
- `SHA256SUMS.txt`

DirectML 的附件版本独立于应用版本。构建脚本检查每个 ZIP 小于 2 GiB。更换组件内容时一起重建安装器和校验文件。

私有仓库的 Release 附件需要 GitHub 登录。安装器自动获取组件的功能依赖可匿名访问的附件地址。私有测试时，将两个原名 ZIP 放在 EXE 同一目录，直接运行 EXE 即可。使用无人值守安装时，先阅读模型许可，明确同意后传 `/VERYSILENT /ACCEPTMODELLICENSE=1`。返回码 0 表示安装及模型推理检查成功。返回码 10 表示程序已安装，显卡检查失败。`/LOG="路径"` 可保存诊断信息。
