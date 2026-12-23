> **提交归属说明**：关于近期提交作者归属显示错误的致歉与修正，请见[公开说明 Issue #1](https://github.com/Lxyzc0927/Score-Studio/issues/1)。

# Astra Score Studio

Astra Score Studio 在本机显示和播放乐谱。你可以跟随五线谱和 88 键钢琴练习，切换单乐器分谱，或为合奏中的每个声部选择音色、调节音量。

**版本说明**　AI 对话、音频分析和自动转谱让日常看谱与练习变得累赘，因此本版已移除 AI 模块。现在无需配置模型或 API 密钥，仍可导入 MusicXML 和 MIDI、查看分谱并调节各声部音色。

## 快速开始

使用 Node.js 20 或更高版本，在项目目录中运行 `npm start`，然后打开 [Astra Score Studio](http://127.0.0.1:4173)。Windows 用户也可以在 PowerShell 中运行 `.\start.ps1`，脚本会优先使用 Microsoft Edge Beta 最大化打开页面。

默认设置即可启动。要更改监听地址、端口或 FL Studio 安装目录，可参考 [`.env.example`](.env.example) 设置 `HOST`、`PORT` 和 `FL_STUDIO_DIR`。服务会读取项目根目录下的 `.env`，已有环境变量优先。若使用一键启动脚本和自定义地址，请在当前 PowerShell 会话中设置 `$env:HOST` 和 `$env:PORT`，让浏览器与服务使用相同的地址。

## 部署网页版

运行 `npm run build:web`，将新生成的 `dist/` 作为 HTTPS 站点根目录。构建脚本默认发布示范钢琴谱、前端资源及音色目录。构建时如已安装原版 `FluidR3Mono_GM.sf3`，会校验文件并附带该音库和许可说明。没有音库时，网页使用内置合成器。重新构建前请移走旧的 `dist/`。

发布选定的本地曲目时，使用 `npm run build:web -- --stage --score=曲目目录名`，多首曲目可重复传入 `--score=`。目录名取自 `data/library/`。网页会公开所选曲目的总谱、分谱、MIDI 和已有的分行与时间轴。原始采样和本机插件配置保留在私有曲库。网页版默认使用通用音库配器，也可手动选择云端音色。

网页版可以看谱、播放、定位、循环练习和试奏。导入、删除、下载音库以及连接 FL Studio 和 VST3 需要本地版。请将本地工作站的管理接口保留在回环地址。

如已安装 Python 和 `fonttools`，可在发布前运行 `python scripts/subset-web-fonts.py`，仅保留网页和曲谱用到的字形，减少首次加载流量。此步骤只修改构建目录中的字体。

### 可选的云端演奏

按 `S` 打开「音库」，从「云端演奏」选择一组乐器，再点「选择音色」搜索预设。服务器使用已渲染的采样演奏曲谱和键盘输入。首次读取音库和网络传输会增加等待时间。网页仅接收预设名称和演奏音频。浏览器仍然可以录制播放的声音。

运行 `npm ci --prefix server/stage --ignore-scripts` 安装独立服务的依赖。配置 `STAGE_ROOT` 为可读取音库和清单的私有目录，`STAGE_ORIGIN` 为站点的 HTTPS 来源，`STAGE_SOCKET` 为仅供反向代理连接的 Unix 套接字路径。使用 `node server/stage/index.mjs` 启动服务。服务读取 `catalog.json` 和可选的 `catalog-k8.json`，载入每个文件时校验大小与 SHA-256。

使用 `npm run build:web -- --stage` 构建启用云端演奏的页面。同源代理只需转发 `GET /api/stage/catalog` 和 WebSocket 路径 `/api/stage/play`，以及允许同源 WSS 连接。私有音库、原始清单和本机管理接口都应留在网站根目录之外。默认静态构建不依赖此服务。

## 导入与练习

- 窗口底部控制条有「分谱」「音库」「曲库」三个独立入口。按 `B` 打开曲库，选择或导入乐谱。打开面板后仍可直接切换工具和控制播放。
- 将 `.musicxml`、`.xml`、`.mxl`、`.mid` 或 `.midi` 文件拖到主画布，也可以在曲库中选择本地文件。导入后可查看总谱、独立分谱和回放 MIDI。
- 切换分谱或打开分谱链接时默认只播放该乐器。取消勾选「仅播放当前分谱」可听伴奏，切回总谱恢复之前的混音设置。
- [OpenSheetMusicDisplay](https://github.com/opensheetmusicdisplay/opensheetmusicdisplay) 在浏览器中显示乐谱，游标和符头跟随演奏位置。88 键钢琴区分左手、右手与踏板延音，支持鼠标和触控试奏。暂停时点击「延音踏板」可切换实时延音。
- 向左拖动谱面可翻到下一行，向右拖回上一行。总谱还可以上下拖动查看不同声部。点按音符或拖动红线可选择起播位置，右上角显示小节、拍数和时间。暂停时松手停在新位置，播放时松手继续演奏。拖动中按 `Esc` 可撤销。
- 按住 `Shift` 在谱面上沿任一方向拖选练习段，松手设置 A–B 循环。拖选或拖动红线时，在谱面左右边缘外停留可连续翻行。按 `L` 取消循环，或在谱面上定位到选区外继续演奏。
- 将鼠标移到窗口边缘可显示播放控制条。悬停提示和快捷键显示在窗口右上角。点击进度条上的段落刻度可跳转，速度范围是 `0.5×–1.6×`，音量支持拖动和滚轮微调。

## 本地音库与 FL Studio

按 `S` 打开「音库」，选择已安装的 SoundFont，或下载 `FluidR3Mono_GM.sf3`、`GeneralUser-GS.sf2`、`TimGM6mb.sf2`。点击「选择音色」可搜索当前音库的乐器。自有的 SF2、SF3 文件放在项目的 `soundfonts/` 目录，重新打开面板即可选择。浏览器通过 SpessaSynth AudioWorklet 播放采样，音库不可用时可使用内置 WebAudio 合成器。

安装 FL Studio 后，面板提供刷新 FL 音库、启动 FL Studio 和用 FL 打开当前乐谱 MIDI 的操作。需要实时联动时，可在 FL Studio 中启用 loopMIDI 输入，并在「音库」中展开「MIDI 直连与端口设置」选择对应的输出端口。

## 多声部 VST3 演奏

在多声部曲目中按 `M` 打开混音器。每一行都可以选择本地 SoundFont 或已就绪的 VST3 预设。点乐器名可用屏幕键盘试奏。总谱和分谱共享配器，浏览器会按曲目记住 VST3 分配。多标签页共用一台本机宿主，切回原标签页后按空格可接回音源。

本机宿主需要 Python 环境中的 `pedalboard`、`numpy` 和 `sounddevice`，以及已安装的插件和本机已采集的预设。Pedalboard 0.9.26 下，Kontakt 8 会跳过空实例的参数扫描，直接恢复已采集的音色。其他版本沿用默认初始化流程。加载期间可以用本地音库预听。同一页面会合并正在加载的相同配置，切换时只重新载入发生变化的插件实例。

曲库的 `meta.json` 可在声部记录中指定 `vstPreset`，值取自本机预设目录。演奏消息携带声部 ID 和从 0 开始的原通道号。每个声部有自己的插件实例、音量、延音踏板和弯音状态。未指定 VST3 的乐器继续使用 SoundFont。MusicXML 中同一小节内相邻的单音滑奏可用成对的 `slide` 标记，落点的 `<play><other-play type="vibrato">light</other-play></play>` 会在浏览器回放和导出的 MIDI 中加入轻颤。

本地曲库已有《月光的赞美诗》时，可以从[第 30 小节总谱](http://127.0.0.1:4173/?score=moonlight-air&bar=30)开始试听。在[弦乐分谱](http://127.0.0.1:4173/?score=moonlight-air&part=strings&bar=30)中能单独听到六个音的连弓上行，在[小提琴分谱](http://127.0.0.1:4173/?score=moonlight-air&part=violin&bar=30)中可以听到高音 C 保持到下一小节。[第 45 小节哨笛分谱](http://127.0.0.1:4173/?score=moonlight-air&part=tin-whistle&bar=45)保留了滑音与轻颤。

MusicXML 的 `note` 支持 `attack`、`release` 和 `dynamics`。前两项以当前 `divisions` 为单位微调起音和收音，符头位置不变。浏览器与 MIDI 导出的力度换算一致，100% 对应 MIDI 力度 90。

同一谱表中有多组演奏者时，可在声部的 `noteSamples` 数组中按 `instrumentId` 关联单音采样。`file` 是曲目目录内 `samples/` 下的 WAV 文件名，`root` 是原音高的 MIDI 编号，`offsetSeconds` 和 `gain` 分别控制采样起点和增益。只有注明相应 `instrument` 的音符会使用该采样。更换乐器或缺少文件时沿用普通声部音色。备份曲目时请连同 `meta.json` 和 `samples/` 一起保留。

声部的 `mix` 可配置按拍变化的增益。每个控制点为 `[累计四分音符数, 分贝]`，第一拍从 0 开始。曲线随播放位置和速度变化，保留用户的音量推子设置。`expressionDb` 控制乐句渐强和渐弱，`presetTrimDb` 仅用于匹配的原始插件预设，`soundFontDb` 校准本地 GM 乐器。传入带曲线的元数据生成 MIDI 时，通用音库曲线写为 CC11。

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `Space` | 播放 / 暂停 |
| `←` / `→` | 上一小节 / 下一小节 |
| `[` / `]` | 减速 / 加速（±0.05×） |
| `Shift` + 拖动谱面 | 自定义 A–B 循环范围 |
| `L` | 关闭当前循环，或从当前小节开启 4 小节循环 |
| `M` | 打开 / 关闭分谱与混音 |
| `S` | 打开 / 关闭音库 |
| `B` | 打开 / 关闭曲库 |
| `Esc` | 关闭当前抽屉 |

## 自动化测试

运行 `npm test` 检查后端、曲库导入、声部路由、分谱及播放时间轴。后端测试会创建临时曲库，并使用本地的预置乐谱、`FluidR3Mono_GM.sf3` 和 SpessaSynth 资源。

已采集 Piano Uno、Luminous Choir、Sordino Violins 的 Windows 机器还可运行 `python -B tests/ensemble-audio.py` 做三实例离线音频验证。

更多接口契约见 [docs/BACKEND_API.md](docs/BACKEND_API.md)。
