# Windows DirectML 组件

AMD Radeon 和 NVIDIA GeForce 可在 Windows x64 上共用这套 DirectML 运行库。联网安装器启用 `directml-auto`，自动优先选择支持 Direct3D 12 的独显。调试时仍可用 `directml` 指定 AMD，或用 `directml-nvidia` 指定 NVIDIA。CL Tagger v2 复用原始权重、图像预处理和标签阈值。

DirectML 与 CUDA 共用主机的批次规则。默认每批最多 8 张，队列余量不足时处理实际张数。批量推理失败时按 8、4、2、1 逐级缩批重试，稳定处理 64 张后尝试升一档，上限为 8 张。

DirectML 在内存中合并 CL v2_00 的注意力计算，并用等价的 FP32 表达式计算 GELU。CPU 提前解码下一张图，GPU 逐张复用同一个固定形状的会话，结果按请求顺序返回。最后一批只有一张时也能直接复用会话。驱动无法创建或执行优化图时，worker 在同一显卡上用原图重试。

## 构建

在配置好 Rust 与 MSVC 的 PowerShell 中，从仓库根目录执行：

```powershell
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd
```

打包脚本从 PyPI 获取指定的 ONNX Runtime DirectML 1.24.4 Windows x64 wheel，核对固定 SHA-256 后只提取 Windows DLL 和随附声明。已有同一个 wheel 时可以传 `-DirectMlWheel <路径>`。构建机器无需安装 Python。

## 接入 Windows 安装器

输出目录为 `imTage-dist/rust/windows-amd-x64/`。

- **Windows 共用文件**在输出根目录。将同一次构建的 `imtage.exe`、`imtage-host.exe`、`imtage-worker.exe` 和根目录的 MSVC DLL 放在程序根目录。
- **DirectML 运行库**从构建目录的 `runtime-amd/` 打包，安装器将其安装到程序旁的 `runtime-directml/`，保留三份 DLL 和上游许可及声明。
- **共用模型**由安装器按项目既有方式部署到程序旁的 `models/cl/`。打标需要 `model.onnx`、`model.onnx.data` 和 `model_vocabulary.json`。
- **自动选卡**由程序旁的 `tag-backend.txt` 启用，安装器会写入 `directml-auto`。仅部署 DirectML 运行库的便携目录也会自动选卡。

## 安装后验证

用一张本机 JPEG 或 PNG 调用 worker。以下命令从安装目录运行，将示例图片路径替换成实际路径：

```powershell
.\imtage-worker.exe --backend directml-auto --runtime-dir .\runtime-directml --model-root .\models\cl --image 'C:\path\sample.jpg' --profile-prefix "$env:TEMP\imtage-directml"
```

标准错误会显示实际选中的显卡。退出码为 0 且 JSON 中的 `provider` 为 `DmlExecutionProvider`、`directmlKernelEvents` 大于 0 时，代表样图产生了标签并有实际的 DirectML 执行记录。

在便携构建目录中直接运行时，可把运行库路径改为 `runtime-amd/`。调试批量通路时可将 `--image` 和图片路径替换为 `--serve`，向标准输入发送一行 JSON，例如 `{"images":["C:/path/one.jpg","C:/path/two.jpg"]}`。Worker 会返回同序的两个结果，标准错误显示显卡、GPU 输入形状及计算图类型。使用 `--profile-prefix` 时，在关闭标准输入后导出会话的执行记录。
