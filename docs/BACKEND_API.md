# Astra Score Studio — 后端 REST & SSE 接口契约

> 服务默认监听 `http://127.0.0.1:4173`（支持 `HOST` / `PORT` 环境变量覆盖）。
> AI 扒谱后端采用标准 **OpenAI 兼容格式 API**（支持 `/v1/chat/completions` 与 `/v1/responses` 双协议流式 SSE，默认模型 `gpt-6.3-astra`，默认推理强度 `medium`）。

## 1. 系统健康检查与配置

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 返回后端状态、OpenAI 兼容端点探活结果（支持 `?probe=0` 快速读取）、默认模型与推理强度、已安装 SoundFont 数量、本地曲库数量及 FFmpeg/Python 可用状态 |
| `GET /api/ai/config` | 返回脱敏后的 OpenAI 兼容配置（永不返回明文 `apiKey`，仅返回 `hasApiKey` / `apiKeySource`） |
| `PUT /api/ai/config` | 更新并持久化 `baseUrl`、`apiKey`、`model`、`reasoningEffort`（`none`/`low`/`medium`/`high`/`xhigh`）、`apiMode`（`chat_completions`/`responses`/`auto`）、`timeoutMs`、`maxTokens`、`temperature`、`sendAudioInput` |
| `POST /api/ai/test` | 使用当前配置或请求体覆盖项实时测试 `{baseUrl}/models` 连通性与目标模型是否在线 |
| `GET /api/ai/models` | 拉取当前 OpenAI 兼容端点返回的可用模型列表 |
| `GET /api/instruments` | 返回常用乐器 GM Program 编号与爵士鼓通道映射表（供混音台下拉选择） |

## 1.5 272K 上下文 AI 协作对话与压缩

| 方法与路径 | 说明 |
|---|---|
| `GET /api/ai/chat` | 列出本地持久化协作对话会话及各会话的上下文统计 |
| `POST /api/ai/chat` | 创建新的 272K（默认 `272000` tokens）对话会话，可选绑定当前曲目上下文 `scoreContext` |
| `GET /api/ai/chat/:sessionId` | 获取指定会话的完整历史消息、压缩摘要与实时 `contextStats` |
| `POST /api/ai/chat/:sessionId/messages` | 发送对话消息并以 SSE 流式返回推理与正文（支持 `/compact` 命令与超阈值自动压缩；若回复含完整乐谱则自动编译入库） |
| `POST /api/ai/chat/:sessionId/attachment` | 上传音视频或 MIDI 附件并立即执行本地 FFmpeg/DSP 声学（或 MIDI）解析，将真实速度、调性、和弦与逐小节音高轮廓注入 272K 对话上下文，并供「开始扒谱」无缝复用 |
| `DELETE /api/ai/chat/:sessionId/attachment` | 移除当前对话会话已附加的音频/MIDI 附件 |
| `POST /api/ai/chat/:sessionId/compact` | 手动将早期对话折叠提炼为结构化音乐共识摘要，释放活跃上下文空间 |
| `POST /api/ai/chat/:sessionId/stop` | 立即中止当前正在流式生成的对话或压缩任务 |
| `DELETE /api/ai/chat/:sessionId` | 删除并清空指定对话会话 |

## 2. 本地曲库与多乐器独立分谱

| 方法与路径 | 说明 |
|---|---|
| `GET /api/scores` | 列出当前可见的预置示范曲 + 已导入曲目 + 历史 AI 扒谱成品，并返回可恢复的隐藏预置曲列表 |
| `GET /api/scores/:id` | 返回指定曲目完整 `meta.json`，含 `fullScoreUrl`、`midiUrl` 及每个乐器的独立 `parts[].scoreUrl` |
| `GET /api/scores/:id/files/*` | 获取总谱 `full_score.musicxml`、单乐器独立分解谱 `parts/<slug>.musicxml`、回放 `playback.mid` |
| `POST /api/scores/upload` | 导入 `.musicxml` / `.xml` / `.mxl` / `.mid` / `.midi`（支持 `multipart/form-data` 或 JSON `content`/`base64`），自动解压 `.mxl`、自动转换 `.mid` 为大谱表 MusicXML、自动拆分各乐器独立分谱并合成 `playback.mid` |
| `DELETE /api/scores/:id` | 删除指定曲目（用户导入与 AI 扒谱曲目从磁盘永久移除；内置预置示范曲从曲库隐藏并可随时恢复） |
| `POST /api/scores/restore-presets` | 恢复已从曲库移除的内置预置示范曲（支持传入 `id` / `ids` 或留空恢复全部） |

## 3. OpenAI 兼容 AI 多乐器扒谱流水线

| 方法与路径 | 说明 |
|---|---|
| `GET /api/transcribe` | 列出所有进行中及历史扒谱任务 |
| `POST /api/transcribe` | 创建扒谱任务：支持 `multipart/form-data` 上传音视频（`.mp3/.wav/.flac/.m4a/.ogg/.mp4/.webm`）或 `.mid` 文件，也支持纯 JSON 传入 `prompt` / `sourceUrl` / `title` / `instruments` / `measuresHint` / `style` 及单次覆盖参数（`model`, `reasoningEffort`, `baseUrl`, `apiMode`）。可选 `mode: "dsp_only"` 进行纯本地声学初稿生成 |
| `GET /api/transcribe/:jobId` | 查询单任务状态、声学分析摘要、产物清单与最近事件 |
| `GET /api/transcribe/:jobId/stream` | SSE 实时流（自动回放历史事件 + 15 秒心跳）：推送 `status`、`log`、`reasoning`、`delta`、`artifact`、`done`、`error` |
| `POST /api/transcribe/:jobId/steer` | 注入纠偏指令 `{ "prompt": "..." }`：任务运行中会立即安全中断旧轮并携带纠偏要求开启下一轮；任务已结束则在同一会话上下文中多轮迭代修订并更新曲库 |
| `POST /api/transcribe/:jobId/interrupt` | 立即中止当前正在执行的音频分析子进程或 OpenAI 流式 HTTP 请求 |

## 4. 开源多乐器 SoundFont 音库

| 方法与路径 | 说明 |
|---|---|
| `GET /api/soundfonts` | 返回开源音库目录（`FluidR3Mono_GM.sf3`、`GeneralUser-GS.sf2`、`TimGM6mb.sf2`）、本地 `soundfonts/` 自动扫描结果（含用户自放 CC0 音库）与下载进度 |
| `POST /api/soundfonts/download` | 下载目录中的指定开源音库 `{ "id": "fluidr3-mono-gm", "async": false }`，支持多镜像回退与 RIFF/sfbk 格式校验 |
| `GET /api/soundfonts/downloads/:id/stream` | SSE 订阅异步下载的实时字节进度与百分比 |

## 5. 静态资源路径

- `/` 及所有非 `/api/` 路径：托管 `public/`（含前端视觉页面、自托管字体、OSMD / SpessaSynth / ToneJS-MIDI 本地依赖）
- `/soundfonts/*`：托管本地 `soundfonts/` 下的 `.sf2` / `.sf3` 音库（支持 HTTP Range）
- `/references/*`：托管原视频参考帧
