# Astra Score Studio 后端接口

默认地址为 `http://127.0.0.1:4173`。除文件传输和下载进度流外，接口使用 JSON。路径中的 `:id` 代表经过 URL 编码的实际标识符。未知 API 返回 HTTP 404 和包含 `error` 的 JSON 对象。

## 服务与乐器

| 方法与路径 | 返回内容 |
|---|---|
| `GET /api/health` | 服务状态 `ok`、服务名 `service`、时间戳 `timestamp`、`scoresCount`、`soundfontsInstalled`、`defaultSoundFont` 和 `capabilities.nodeVersion` |
| `GET /api/instruments` | `instruments` 数组，包含 GM 乐器目录 |

## 曲库和分谱

| 方法与路径 | 用途 |
|---|---|
| `GET /api/scores` | 返回可见曲目的 `count` 和 `scores`，以及可恢复的 `hiddenPresetsCount` 和 `hiddenPresets` |
| `GET /api/scores/:id` | 返回曲目元数据、段落、总谱地址 `fullScoreUrl`、`midiUrl`、`timingUrl` 和 `parts`。分谱地址为 `parts[].scoreUrl` |
| `GET /api/scores/:id/files/*` | 读取曲目下的总谱、分谱、MIDI 或其他乐谱文件。支持 `HEAD` 和字节范围请求 |
| `POST /api/scores/upload` | 导入乐谱，成功时返回 HTTP 201，响应包含 `ok` 和 `score` |
| `DELETE /api/scores/:id` | 隐藏预置曲目。对于用户导入的曲目，会永久删除对应的本地曲目文件 |
| `POST /api/scores/restore-presets` | 用 `id` 或 `ids` 指定要恢复的预置曲目。发送 `{}` 恢复所有隐藏的预置曲目 |

上传接口接受 `.musicxml`、`.xml`、`.mxl`、`.mid`、`.midi`，其他扩展名返回 HTTP 400。两种提交方式都可以附带 `title`、`subtitleCn`、`subtitleEn`、`composer`、`arranger`。

- `multipart/form-data` 使用 `file` 字段提交单个乐谱，请求体上限为 100 MiB。
- `application/json` 提交 `filename` 和 `content` 或 `base64`，请求体上限为 30 MiB。文本使用 UTF-8，二进制乐谱使用 Base64。

要直接打开演奏页面，可将曲目 ID、分谱的 `slug` 和从 1 开始的小节编号放进页面链接，例如 [钢琴独奏第 5 小节](http://127.0.0.1:4173/?score=five-centimeters-piano&part=piano&bar=5)。多声部曲目的分谱默认独奏，省略 `part` 可打开总谱。

## SoundFont 和音色目录

| 方法与路径 | 用途 |
|---|---|
| `GET /api/soundfonts` | 返回 `catalog`、本机 `installed`、`installedCount`、`defaultSoundFont`、`vstBanks` 与下载进度 |
| `GET /api/soundfonts/presets` | 查询参数 `file` 或 `id` 接受本机音库文件名、ID、音库 URL 或以 `vst:` 开头的音库标识。省略时返回内置合成器 |
| `POST /api/soundfonts/download` | 提交目录中的 `id`，如 `fluidr3-mono-gm`。可选 `force` 控制重新下载。设置 `async` 为 `true` 或使用 `?async=1` 时返回 HTTP 202 和 `progressStreamUrl` |
| `GET /api/soundfonts/downloads/:id/stream` | 订阅下载进度的 SSE 流，事件包括 `progress`、`done`、`error` 和 `status` |

## FL Studio

| 方法与路径 | 用途 |
|---|---|
| `GET /api/fl-studio/status` | 查看本机 FL Studio 安装情况、采样资源和已生成的音库 |
| `POST /api/fl-studio/sync-soundfont` | 从本地资源生成或更新音库。可传入安装目录 `flRoot`，响应包含更新后的 `soundfonts` |
| `POST /api/fl-studio/launch` | 启动本机 FL Studio 并返回状态 |
| `POST /api/fl-studio/open-score` | 传入 `scoreId`，用 FL Studio 打开对应 MIDI 文件。曲目或 MIDI 缺失时返回 HTTP 404 |

## VST3 宿主

| 方法与路径 | 用途 |
|---|---|
| `GET /api/vst/status` | 查看本机插件、音库和宿主状态 |
| `GET /api/vst/presets` | 按查询参数 `bank` 获取音色目录，默认使用 `vst:kontakt8` |
| `POST /api/vst/select` | 使用 `bankId` 和 `presetId` 选择单乐器音色 |
| `POST /api/vst/midi` | 发送单乐器 MIDI 消息数组 `events`。默认合并通道，设置 `collapseChannel` 为 `false` 可保留原通道 |
| `POST /api/vst/all-notes-off` | 停止当前发声 |
| `POST /api/vst/volume` | 设置宿主音量 `gain`，取值 0 至 1.5，默认 0.85 |
| `POST /api/vst/open-editor` | 打开插件编辑器，接受 `pluginId` 和 `presetName`，默认插件为 `kontakt8` |
| `POST /api/vst/test-note` | 试音。默认 `midi` 为 60，`vel` 为 108，`chord` 为 `true` |

### 多声部演奏

| 方法与路径 | 用途 |
|---|---|
| `GET /api/vst/ensemble` | 查看 `running` 和当前声部配置 |
| `POST /api/vst/ensemble` | 提交 `parts` 和可选的总音量 `gain`。成功后返回声部路由和新的会话 `token`。提交空数组释放声部 |
| `POST /api/vst/ensemble/events` | 提交当前 `token` 和包含 1 至 1024 个条目的 `events` 数组。成功时返回接受数量 `accepted`，会话失效时返回 HTTP 409 |

一次最多配置 16 个独立声部。每个声部都需提供唯一的 `partId`、从 0 至 15 的 `channel` 和本机已就绪的音色目录值 `presetId`。可选的声部音量 `volume` 和合奏总音量 `gain` 范围均为 0 至 1。

音符事件需提供 `partId` 和三字节 MIDI 数组 `data`，支持起音、松键、控制器和弯音，消息中的通道必须与声部配置一致。声部还可独立调整 `trimDb`，范围为 −48 至 +18 dB。`volume` 与 `stop` 可针对单个声部，也可省略 `partId` 作用于整个合奏。

## 静态文件

`/soundfonts/*` 和 `/references/*` 分别映射到项目的同名目录。其余非 API 路径由 `public/` 提供。静态文件支持 `GET` 和 `HEAD`，有效的字节范围请求返回 HTTP 206。
