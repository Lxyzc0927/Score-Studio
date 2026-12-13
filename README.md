# Astra Score Studio

本地优先的出版级动态乐谱演奏台、88 键同步可视化钢琴、多乐器分谱混音器与 **OpenAI 兼容 AI 协作制谱/扒谱工作站**。

## 核心特性

- **出版级五线谱与精确同步演奏**
  - 基于自托管 [OpenSheetMusicDisplay 3.0](https://github.com/opensheetmusicdisplay/opensheetmusicdisplay) 实现单行自适应系统翻页，零丢小节、游标与符头像素级同步、严格按记谱时值即时复黑（含延音线分段接力）。
  - 88 键可视化钢琴（左手青绿 `#0a7883` / 右手樱绯 `#b93b5d`）支持按压与延音双层衰减、真实延音踏板动画，以及鼠标/触控实时弹奏。
  - 状态栏内置全分类 GM 音色选择器（7 大乐器族 / 76 种乐器 + Ch 10 爵士鼓组），支持实时切换下方 88 键钢琴的演奏音色；暂停时点击「延音踏板」可切换实时延音。
  - 底部悬浮控制条支持段落刻度跳转、变速（`0.5×–1.6×`）、A–B 循环、滑动音量调节（含滚轮微调与静音恢复）。
- **多乐器总谱、独立分谱与 SoundFont 真实采样**
  - 内置两套预置曲目：82 小节钢琴独奏（*One more time, One more chance*）与 24 小节室内乐四重奏（钢琴 / 小提琴 / 大提琴 / 长笛）。
  - 支持自由切换「总谱 / 单乐器独立分解谱」，并支持「看单谱 + 听全合奏」或「仅独奏当前分谱」、声部 M/S/音量/GM 音色热切换。
  - 集成自包含 `SpessaSynth AudioWorklet` 引擎，支持在「分谱与曲库」抽屉中一键下载开源 SoundFont（`FluidR3Mono_GM.sf3`、`GeneralUser-GS.sf2`、`TimGM6mb.sf2`）或拖入自有 SF2/SF3；无音库时自动降级为内置 WebAudio 谐波合成器。
  - 支持直接拖拽或上传 `.musicxml` / `.xml` / `.mxl` / `.mid` / `.midi`，自动转换、拆分独立分谱并生成带 CC64 延音踏板的回放 MIDI。
- **272K 上下文 AI 制谱协作对话框与多乐器扒谱**
  - 采用标准 **OpenAI 兼容格式 API**（同时支持 `/v1/chat/completions` 与 `/v1/responses` 流式 SSE、推理强度 `reasoning_effort` 与参数自动降级适配）。
  - 内置 **272K（272,000 tokens）协作对话框**：可在正式扒谱前与模型充分交流编配风格、乐器配置、调性、段落与踏板细节；点击「开始扒谱」自动携带整段对话共识（小节数与目标乐器默认由模型自主决定）。
  - 支持**上下文压缩**（工具栏一键「压缩上下文」、对话框输入 `/compact`、以及接近阈值自动压缩），将早期对话提炼为结构化音乐共识摘要并保留可读历史。
  - 支持上传音视频（`.mp3/.wav/.flac/.m4a/.ogg/.mp4/.webm`）或 `.mid` 文件，结合本地 FFmpeg + Python DSP 声学分析与 AI 编配；亦支持纯离线 `dsp_only` 初稿模式。

## 快速开始

### 环境要求
- Node.js `>= 20`（零第三方后端运行时依赖）
- 可选：Python 3 + FFmpeg（用于音频上传时的本地 BPM / 调性 / 和声轮廓声学预分析）

### 启动服务

1. 复制环境配置文件（`.env` 已被 `.gitignore` 排除，切勿提交真实密钥）：

```bash
cp .env.example .env
```

2. 按需在 `.env` 中填写你的 OpenAI 兼容网关地址与密钥（也可启动后直接在右上角 AI 抽屉「网关、模型与上下文配置」中热配置）：

```env
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_API_KEY=your-api-key-here
OPENAI_MODEL=gpt-6.3-astra
OPENAI_REASONING_EFFORT=medium
OPENAI_CONTEXT_WINDOW_TOKENS=272000
```

3. 启动本地服务并打开浏览器：

```bash
npm start
# 或 Windows PowerShell 一键启动：
./start.ps1
```

访问 `http://127.0.0.1:4173`。

4. **安装开源音色库（推荐）**：按 `M` 打开「分谱、音库与曲库」抽屉，在「开源音库 (SpessaSynth SF2/SF3)」处点击下载 `FluidR3Mono_GM.sf3`（约 13.9 MB，MIT 协议）即可立即启用真实多乐器采样与延音踏板发声。

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `Space` | 播放 / 暂停 |
| `←` / `→` | 上一小节 / 下一小节 |
| `[` / `]` | 减速 / 加速（±0.05×） |
| `L` | 开启 / 关闭 4 小节 A–B 循环 |
| `M` | 打开 / 关闭「分谱、音库与曲库」抽屉 |
| `T` | 打开 / 关闭「AI 制谱协作与扒谱」抽屉 |
| `Esc` | 关闭当前抽屉 |

## 自动化测试

```bash
node --test tests/backend.test.mjs
```

更多接口契约见 [docs/BACKEND_API.md](docs/BACKEND_API.md)。
