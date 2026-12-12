# Rust 主机接口

Windows 客户端默认通过 `127.0.0.1:48760` 连接，用数据目录内的 `local-token` 作 Bearer 凭据。程序旁的 `local-port.txt` 可指定本机 HTTP 端口，客户端启动图库主机时会传入同一个端口。开启手机共享后，主机另开 HTTPS 48761 和 UDP 48762。手机核对主机证书指纹，用一次性配对码取得单设备 Bearer 凭据。主机管理接口仅对本机凭据开放。

## 浏览

- `GET /v1/photos` 和 `GET /api/v1/assets` 都返回 Rust 图片列表。顶层字段为 `items`、`nextCursor`、`revision` 和 `seed`。每项含字符串 `id`、文件名 `name`、`folderId`、相对展示路径 `folder`、像素宽高 `width` / `height`、`importedAt`（Unix 毫秒）、对象 `version`、`thumbnailVersion`、`favorite`、`trashed`、`format`、`bytes` 和可空的拟合分 `score`。
- 用 `folder` 指定含子目录的范围，用逗号分隔的 `include` 和 `exclude` 传入标签 ID。`favorites=true` 限定已收藏图片，`trash=true` 进入应用回收站，`q` 检索文件名及有效标签。`order=import_desc` 对应首次导入倒序，`order=tag_fit_desc` 按所选标签的最低有效权重倒序，`order=recycled_desc` 进入应用回收站并按移入时间倒序。`order=random` 建立范围内的随机序列。界面也可用 `sort=latest|fit|random`。
- 分页使用 `limit`（1–250）和服务端返回的 `nextCursor`，传回时参数名为 `cursor`。普通序列的修订已变化时返回 HTTP 409，客户端从首页重新读取。随机序列继续使用同一 `seed` 和范围。
- `GET /v1/photos/{id}` 返回图片对象及有效标签 `tags`。人工添加项的 `source` 为 `manual`、`score` 为空。AI 项的 `source` 为 `ai`，保留模型分数。`GET /v1/photos/{id}/thumb` 返回 WebP，`GET /v1/photos/{id}/original` 返回原图。
- `GET /v1/tags` 和 `GET /api/v1/tag-browser` 都返回 `items`、`categories`、`bookmarks` 和 `revision`。支持 `folder`、`category`、`subcategory` 及 `q`。标签或分类卡片含 `id`、`name`、范围内去重图片数 `count`、可空 `coverId` 与 `thumbnailVersion`。标签另有收藏状态 `bookmarked` 和对象 `version`。选中二级分类后，叶标签位于 `items`。
- `GET /v1/folders` 返回文件夹项和修订。每项有 `id`、`parentId`（来源根为 null）、完整显示路径 `name` 和末级名称 `label`。`count`、`coverId` 和 `thumbnailVersion` 包含子目录结果。`GET /v1/revision` 返回当前图库修订。两个 `/api/v1/` 读取别名沿用这里的 Rust 字段与游标格式。

## 修改和主机管理

`POST /v1/actions` 接受 `Idempotency-Key` 请求头，JSON 包含 `action`、图片 `ids` 以及按对象 ID 索引的 `versions`。收藏操作增加布尔值 `value`，标签操作传入 `tag`。标签收藏用标签 ID 对应的版本。逐项结果在 `items` 中，检查每项的 `ok` 和 `error`。系统回收站仅接受本机对已移入应用回收站的单图提交的 `confirmed=true` 请求。

`GET /v1/admin/status` 获取共享、继续运行、模型、存储和设备状态。`GET /v1/admin/tasks` 获取 `items` 任务和 `sources` 来源。`POST /v1/admin/import` 传入 `path` 和 `autoTag`，`POST /v1/admin/rescan` 支持已存来源 ID。`POST /v1/admin/settings` 接受 `sharing` 和 `keepRunning`。`POST /v1/admin/pair-code` 返回两分钟内有效的 `code`，手机通过 HTTPS `POST /v1/pair` 提交 `code` 和 `name`。`POST /v1/admin/revoke` 按设备 `id` 撤销授权。`POST /v1/admin/shutdown` 返回 `stopping`，启用关窗继续运行时该值为假。

## RTX 4070 SUPER 本地 TensorRT 版本

个人版输出到 `windows-RTX-x64`，在基础版本号后加上 `-RTX`，例如 `v1.1.0-RTX`。打包时会在 `local-port.txt` 写入 `48763`，以便和使用 `48760` 的标准桌面版同时运行。

用 `package.ps1 -Platform WindowsTensorRT -NativeLibraries <运行库目录> -ModelDir <v2_00 模型目录>` 构建个人版。已验证的组合是 ONNX Runtime GPU 1.29.0、TensorRT 10.16.1.11、CUDA 13 系列运行库和 Windows NVIDIA 驱动 616.92。运行库目录需要包含同一套 ONNX Runtime 的核心和两个 NVIDIA provider、TensorRT 推理库及解析器、CUDA 和 cuDNN DLL。

程序旁的 `tag-backend.txt` 接受 `tensorrt-mixed` 或 `tensorrt-fp32`，重启图库主机后生效。混合模式允许 FP16，两种模式均关闭 TF32。TensorRT 按精度分别缓存引擎，打包版默认使用 `runtime-tensorrt/engine-cache`。可用环境变量 `IMTAGE_TRT_CACHE` 指定其他目录。首次构建需要额外时间。

用 Python 运行 `worker/tools/compare_tensorrt.py`，传入 `--worker`、`--runtime`、`--model`、`--samples` 和一个尚未创建的 `--output` 目录即可复测。脚本先验证 TensorRT 执行跟踪，再以同一图片顺序交叉运行四轮，写出速度、逐图标签和差异明细。脚本计时覆盖图片预处理到接收标签结果，图库导入与 SQLite 写入需另行计时。
