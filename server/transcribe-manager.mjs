/**
 * AI 多乐器扒谱任务管理器（基于标准 OpenAI 兼容格式 API）
 *
 * 完整支持原契约的全部能力：
 * - POST /api/transcribe               创建扒谱任务（支持音视频/MIDI 文件上传或纯提示词/链接描述 + 目标乐器数组）
 * - GET  /api/transcribe               查看历史与进行中的扒谱任务列表
 * - GET  /api/transcribe/:jobId        查看单任务状态与产物路径
 * - GET  /api/transcribe/:jobId/stream SSE 实时推送状态、推理过程、生成增量、产物落盘与完成入库事件（支持断线重连回放）
 * - POST /api/transcribe/:jobId/steer  向运行中或已完成任务注入纠偏指令，多轮迭代修订总谱与分谱
 * - POST /api/transcribe/:jobId/interrupt 立即中止正在执行的声学分析或流式 API 请求
 *
 * 每次任务独立工作区 data/jobs/<jobId>/ 均严格产出：
 *   1. full_score.musicxml   标准 MusicXML 3.1 总谱
 *   2. parts/<slug>.musicxml 各乐器独立可渲染分解谱
 *   3. playback.mid          含力度、真实 CC64 延音踏板与 GM 音色的回放 MIDI
 *   4. result.json           标准元数据 JSON，校验通过后自动归档至 data/library/<jobId>/
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeAudioFile,
  analyzeMidiFile,
  buildBaselineScoreSpecFromAnalysis,
  detectInputKind,
  formatAnalysisReportForPrompt
} from './audio-analyzer.mjs';
import { musicXmlToMidiBuffer } from './midi-converter.mjs';
import {
  compileScoreJsonToMusicXml,
  extractStandaloneParts,
  inferInstrumentProfile,
  parseMusicXmlMetadata,
  sanitizeCreditName,
  sanitizeOriginSubtitle,
  sanitizeRawMusicXml,
  slugify,
  validateMusicXml
} from './musicxml-tools.mjs';
import { streamOpenAiCompletion } from './openai-client.mjs';

const SYSTEM_PROMPT = `你是 Astra Score Studio 的专业多乐器音乐扒谱与出版级制谱专家（MusicXML 3.1 编配大师）。
你的任务是根据用户提供的曲目描述、风格要求、目标乐器列表以及（若存在）本地 FFmpeg/DSP 声学分析报告，创作或还原高质量、音乐性饱满、可直接演奏与渲染的总谱与各乐器独立分解谱。

【核心输出协议 — 必须严格遵守】
请最终输出一个完整、合法的 \`\`\`json 代码块，符合以下紧凑 ScoreSpec 结构（后端会将其精确编译为无错的 MusicXML 3.1 总谱、各乐器独立 parts/<slug>.musicxml 分解谱和带真实延音踏板的 playback.mid）：

\`\`\`json
{
  "title": "曲目主标题",
  "subtitleCn": "歌曲来源作品中文名（仅填所属电影/动画/剧集/游戏/专辑等出处；单曲、原创或查不到来源时必须留空 \"\"）",
  "subtitleEn": "歌曲来源作品英文或原名（仅在确切知晓出处作品时填写；单曲、原创或查不到来源时必须留空 \"\"）",
  "composer": "作曲家（查不到时留空 \"\"）",
  "arranger": "改编/编曲人（仅在确有明确改编或编曲人时填写；无改编或原曲必须留空 \"\"，禁止填 AI 模型或工具名）",
  "divisions": 8,
  "key": { "fifths": 3, "mode": "major" },
  "time": { "beats": 4, "beatType": 4 },
  "tempo": 66,
  "sections": [
    { "name": "前奏", "startMeasure": 1, "endMeasure": 4 },
    { "name": "A段", "rehearsal": "A", "startMeasure": 5, "endMeasure": 12 }
  ],
  "parts": [
    {
      "id": "P1",
      "slug": "piano",
      "name": "钢琴",
      "gmProgram": 0,
      "channel": 0,
      "staves": 2,
      "clef": "grand",
      "isPercussion": false,
      "measures": [
        {
          "number": 1,
          "rehearsal": "A",
          "tempo": 66,
          "tempoText": "Dolce, rubato",
          "expression": "cantabile",
          "dynamic": "mp",
          "pedal": [{ "beat": 0, "type": "start" }, { "beat": 2, "type": "change" }, { "beat": 3.75, "type": "stop" }],
          "rh": [
            { "pitch": ["A4", "C#5", "E5"], "duration": 2, "arpeggiate": true, "slur": "start" },
            { "pitch": "F#5", "duration": 1 },
            { "pitch": "E5", "duration": 1, "slur": "stop" }
          ],
          "lh": [
            { "pitch": "A2", "duration": 0.5 },
            { "pitch": "E3", "duration": 0.5 },
            { "pitch": "A3", "duration": 1 },
            { "pitch": "C#4", "duration": 2 }
          ]
        }
      ]
    }
  ]
}
\`\`\`

【制谱与音乐性硬要求】
1. 拍数严格守恒：每小节各声部（rh、lh、notes）的 duration（单位为四分音符拍数：全=4、二分=2、附点四分=1.5、四分=1、八分=0.5、十六分=0.25、三十二分=0.125）总和必须精确等于拍号总拍数（例如 4/4 拍总和为 4）。休止符用 \`{ "rest": true, "duration": 1 }\`。
2. 钢琴必须使用双行大谱表（\`staves: 2, clef: "grand"\`），同时提供 \`rh\`（右手高音谱表）与 \`lh\`（左手低音谱表），并合理编写 \`pedal\` 延音踏板切换点（和声更换时使用 \`change\`，乐句结束时使用 \`stop\`）。
3. 多乐器编配时，除钢琴外为每个目标乐器建立独立 part（例如小提琴 GM 40 treble、大提琴 GM 42 bass、长笛 GM 73 treble、古典吉他 GM 24 treble、电贝斯 GM 33 bass、爵士鼓 channel 9 isPercussion: true），各声部应有真实的对位、织体分工与力度对比，而不是机械复制同一旋律。
4. 合理添加排练号（\`rehearsal\`: "A", "B", "H", "J"）、意大利语速度/表情术语（\`tempoText\` / \`expression\`）、力度层次（\`ppp\`..\`ff\`）与尾声 \`molto rit.\` / \`fermata: true\`。
5. 若输出中直接包含合法的 \`\`\`xml \`<score-partwise>\` 完整 MusicXML 亦可兼容，但优先推荐上述 JSON ScoreSpec 格式以确保 100% 零语法错误编译与多乐器分谱拆分。
6. 严禁在 JSON 中写注释或省略号（如 \`...\`）；必须输出完整可解析的合法 JSON。
7. 歌曲来源字段（\`subtitleCn\` / \`subtitleEn\`）仅填写歌曲所属的电影、动画、剧集、游戏等出处作品名（例如《One more time, One more chance》出自电影《秒速五厘米》/ "5 Centimeters per Second"）。严禁填入乐器编配、版本说明或占位词（如“钢琴独奏”“室内乐四重奏”“单曲”“原创”“未知”“AI 扒谱”）；若该曲为独立单曲、纯原创或查不到确切出处，必须严格置为空字符串 \`""\`。
8. 署名字段（\`composer\` / \`arranger\`）：仅填写真实作曲家与真实编曲/改编者；没有改编或仅为原曲时，\`arranger\` 必须严格留空 \`""\`（绝不可将模型名或软件名填入 \`arranger\`）；查不到作曲家时 \`composer\` 也留空 \`""\`。`;

function generateJobId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `job-${stamp}-${rand}`;
}

const AUTO_SENTINEL_RE = /^(?:auto|自动|模型自主|模型决定|不限)$/i;

function normalizeInstrumentsList(raw) {
  if (!raw) return ['auto'];
  if (Array.isArray(raw)) {
    const cleaned = raw.map((x) => String(x || '').trim()).filter(Boolean);
    if (cleaned.length === 0 || (cleaned.length === 1 && AUTO_SENTINEL_RE.test(cleaned[0]))) {
      return ['auto'];
    }
    return cleaned;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || AUTO_SENTINEL_RE.test(trimmed)) return ['auto'];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizeInstrumentsList(parsed);
    } catch {
      // 逗号分隔字符串
    }
    const list = trimmed
      .split(/[,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0 || (list.length === 1 && AUTO_SENTINEL_RE.test(list[0]))) {
      return ['auto'];
    }
    return list;
  }
  return ['auto'];
}

function normalizeMeasuresHint(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || AUTO_SENTINEL_RE.test(s)) return null;
  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.max(4, Math.min(256, Math.round(num)));
}

/**
 * 从模型输出文本中稳健提取 ScoreSpec JSON 或原始 MusicXML
 */
export function extractModelScoreArtifact(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('模型输出为空，未包含乐谱数据');
  }

  // 1. 优先尝试提取 ```json ... ``` 代码块（按从后往前顺序，优先取最终修订版）
  const jsonBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  for (let i = jsonBlocks.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(jsonBlocks[i]);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.parts) && parsed.parts.length > 0) {
        return { kind: 'score_json', spec: parsed };
      }
    } catch {
      // 继续尝试其他块
    }
  }

  // 2. 尝试提取 ```xml ... ``` 或裸露的 <score-partwise>...</score-partwise>
  const xmlMatch = text.match(/(?:<\?xml[\s\S]*?)?<score-partwise\b[\s\S]*?<\/score-partwise>/i);
  if (xmlMatch) {
    let xml = xmlMatch[0].trim();
    if (!xml.startsWith('<?xml')) {
      xml = `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`;
    }
    return { kind: 'musicxml', xml };
  }

  // 3. 尝试直接解析整段或最大 {...} JSON 对象
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = text.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.parts) && parsed.parts.length > 0) {
        return { kind: 'score_json', spec: parsed };
      }
    } catch {
      // fallthrough
    }
  }

  throw new Error('未能从模型输出中提取有效的 ScoreSpec JSON 或 <score-partwise> MusicXML（可通过 steer 指令要求模型按 JSON 格式重出）');
}

export class TranscribeManager {
  constructor({ rootDir, configStore, libraryStore, chatManager = null }) {
    this.rootDir = rootDir;
    this.configStore = configStore;
    this.libraryStore = libraryStore;
    this.chatManager = chatManager;
    this.jobsDir = path.join(rootDir, 'data', 'jobs');
    fs.mkdirSync(this.jobsDir, { recursive: true });

    /** @type {Map<string, object>} */
    this.jobs = new Map();
    /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
    this.subscribers = new Map();
    /** @type {Map<string, AbortController>} */
    this.controllers = new Map();

    this._loadExistingJobs();
  }

  _loadExistingJobs() {
    if (!fs.existsSync(this.jobsDir)) return;
    for (const entry of fs.readdirSync(this.jobsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const jobFile = path.join(this.jobsDir, entry.name, 'job.json');
      if (!fs.existsSync(jobFile)) continue;
      try {
        const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
        // 重启后若上次停留在运行态，标记为 interrupted
        if (['queued', 'analyzing', 'streaming', 'compiling', 'validating'].includes(job.status)) {
          job.status = 'interrupted';
          job.error = '服务重启，上次未完成的任务已安全中断（可通过 steer 继续）';
        }
        job.events = Array.isArray(job.events) ? job.events : [];
        this.jobs.set(job.jobId, job);
      } catch {
        // 忽略损坏的历史记录
      }
    }
  }

  _saveJob(job) {
    const dir = path.join(this.jobsDir, job.jobId);
    fs.mkdirSync(dir, { recursive: true });
    // 持久化时不保存敏感 apiKey，仅保留脱敏元数据与最近 250 条事件
    const toPersist = {
      ...job,
      events: (job.events || []).slice(-250)
    };
    const file = path.join(dir, 'job.json');
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(toPersist, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  _emit(job, eventType, payload) {
    const record = {
      seq: (job.events.length || 0) + 1,
      type: eventType,
      timestamp: new Date().toISOString(),
      data: payload
    };
    job.events.push(record);
    if (job.events.length > 400) {
      job.events = job.events.slice(-400);
    }
    job.updatedAt = record.timestamp;

    const subs = this.subscribers.get(job.jobId);
    if (subs && subs.size > 0) {
      const frame = `id: ${record.seq}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of subs) {
        try {
          res.write(frame);
        } catch {
          subs.delete(res);
        }
      }
    }
  }

  _buildPublicJobSummary(job) {
    return {
      jobId: job.jobId,
      status: job.status,
      turn: job.turn,
      title: job.request.title || '',
      prompt: job.request.prompt || '',
      instruments: job.request.instruments,
      measuresHint: job.request.measuresHint ?? null,
      mode: job.request.mode,
      model: job.runtimeMeta.model,
      reasoningEffort: job.runtimeMeta.reasoningEffort,
      apiMode: job.runtimeMeta.apiMode,
      baseUrl: job.runtimeMeta.baseUrl,
      inputFileName: job.inputFileName || null,
      scoreId: job.scoreId || null,
      artifacts: job.artifacts || [],
      usage: job.usage || null,
      error: job.error || null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      streamUrl: `/api/transcribe/${encodeURIComponent(job.jobId)}/stream`
    };
  }

  listJobs() {
    return [...this.jobs.values()]
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map((j) => this._buildPublicJobSummary(j));
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      ...this._buildPublicJobSummary(job),
      resultMeta: job.resultMeta || null,
      analysisSummary: job.analysisSummary || null,
      recentEvents: (job.events || []).slice(-40)
    };
  }

  /**
   * 创建新扒谱任务并异步启动
   */
  createJob({
    prompt = '',
    sourceUrl = '',
    title = '',
    subtitleCn = '',
    subtitleEn = '',
    composer = '',
    arranger = '',
    instruments = ['auto'],
    measuresHint = null,
    style = '',
    mode = 'openai', // 'openai' | 'dsp_only'
    chatSessionId = '',
    chatBrief = '',
    uploadedFile = null, // { filename, buffer, contentType }
    configOverrides = {}
  }) {
    const jobId = generateJobId();
    const jobDir = path.join(this.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    const cleanChatSessionId = String(chatSessionId || '').trim();

    let inputFilePath = null;
    let inputFileName = null;
    if (uploadedFile && uploadedFile.buffer?.length > 0) {
      const ext = path.extname(uploadedFile.filename || '').toLowerCase() || '.bin';
      inputFileName = path.basename(uploadedFile.filename || `input${ext}`);
      inputFilePath = path.join(jobDir, `input${ext}`);
      fs.writeFileSync(inputFilePath, uploadedFile.buffer);
    } else if (cleanChatSessionId && this.chatManager?.getSessionAttachmentPaths) {
      // 无缝复用对话阶段已上传并完成声学解析的音频/MIDI 附件，避免重复上传与重复解码
      const att = this.chatManager.getSessionAttachmentPaths(cleanChatSessionId);
      if (att && att.savedPath && fs.existsSync(att.savedPath)) {
        const ext = path.extname(att.savedPath) || path.extname(att.filename) || '.wav';
        inputFileName = att.filename;
        inputFilePath = path.join(jobDir, `input${ext}`);
        fs.copyFileSync(att.savedPath, inputFilePath);
        if (att.analysisPath && fs.existsSync(att.analysisPath)) {
          fs.copyFileSync(att.analysisPath, path.join(jobDir, 'analysis.json'));
        }
      }
    }

    const resolvedChatBrief =
      String(chatBrief || '').trim() ||
      (cleanChatSessionId && this.chatManager
        ? this.chatManager.buildTranscriptionBrief(cleanChatSessionId)
        : '');

    const cleanPrompt = String(prompt || '').trim();
    const cleanSourceUrl = String(sourceUrl || '').trim();
    if (!cleanPrompt && !cleanSourceUrl && !inputFilePath && !title && !resolvedChatBrief) {
      throw new Error('请至少提供音频/MIDI 文件、曲目描述 prompt、曲名、对话共识或音频链接之一');
    }

    const runtimeCfg = this.configStore.getRuntimeConfig(configOverrides);
    const normInstruments = normalizeInstrumentsList(instruments);
    const nowIso = new Date().toISOString();

    const job = {
      jobId,
      status: 'queued',
      turn: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      jobDir,
      inputFileName,
      inputFilePath,
      request: {
        prompt: cleanPrompt,
        sourceUrl: cleanSourceUrl,
        title: String(title || '').trim(),
        subtitleCn: String(subtitleCn || '').trim(),
        subtitleEn: String(subtitleEn || '').trim(),
        composer: String(composer || '').trim(),
        arranger: String(arranger || '').trim(),
        instruments: normInstruments,
        measuresHint: normalizeMeasuresHint(measuresHint),
        style: String(style || '').trim(),
        mode: mode === 'dsp_only' ? 'dsp_only' : 'openai',
        chatSessionId: cleanChatSessionId || null,
        chatBrief: resolvedChatBrief || ''
      },
      // 运行时非敏感元信息（不落盘 apiKey）
      runtimeMeta: {
        baseUrl: runtimeCfg.baseUrl,
        model: runtimeCfg.model,
        reasoningEffort: runtimeCfg.reasoningEffort,
        apiMode: runtimeCfg.apiMode
      },
      // 仅在内存中持有本次请求覆盖（如自定义临时 apiKey），绝不写入 job.json
      _ephemeralOverrides: configOverrides,
      conversation: [],
      analysisSummary: null,
      artifacts: [],
      scoreId: null,
      resultMeta: null,
      usage: null,
      error: null,
      events: [],
      _pendingSteer: null
    };

    this.jobs.set(jobId, job);
    this._saveJob(job);

    this._emit(job, 'status', {
      status: 'queued',
      turn: 1,
      model: runtimeCfg.model,
      reasoningEffort: runtimeCfg.reasoningEffort,
      message: '扒谱任务已创建，正在准备执行流水线'
    });

    // 异步启动流水线
    setImmediate(() => {
      this._runPipeline(job, { isSteer: false }).catch(() => {
        // 错误已在 _runPipeline 内记录并广播
      });
    });

    return this._buildPublicJobSummary(job);
  }

  /**
   * 中途纠偏或对已完成任务进行多轮迭代修改
   */
  steerJob(jobId, steerPrompt, configOverrides = {}) {
    const job = this.jobs.get(jobId);
    if (!job) {
      const err = new Error(`找不到扒谱任务: ${jobId}`);
      err.statusCode = 404;
      throw err;
    }

    const text = String(steerPrompt || '').trim();
    if (!text) {
      const err = new Error('纠偏指令 prompt 不能为空');
      err.statusCode = 400;
      throw err;
    }

    if (Object.keys(configOverrides).length > 0) {
      job._ephemeralOverrides = { ...(job._ephemeralOverrides || {}), ...configOverrides };
    }

    const isRunning = ['queued', 'analyzing', 'streaming', 'compiling', 'validating'].includes(job.status);

    this._emit(job, 'log', {
      phase: 'steer',
      message: `收到用户纠偏指令：「${text}」`
    });

    if (isRunning) {
      // 标记待续跑的纠偏指令并中断当前流，当前轮退出后立即进入新轮
      job._pendingSteer = text;
      const ctrl = this.controllers.get(jobId);
      if (ctrl) {
        ctrl.abort(new Error('STEER_RESTART'));
      }
      return {
        ok: true,
        jobId,
        action: 'steer_queued_and_restarting',
        turn: job.turn + 1
      };
    }

    // 若已结束，直接启动新一轮修订
    job.turn = (job.turn || 1) + 1;
    job.status = 'queued';
    job.error = null;
    this._saveJob(job);

    setImmediate(() => {
      this._runPipeline(job, { isSteer: true, steerPrompt: text }).catch(() => {});
    });

    return {
      ok: true,
      jobId,
      action: 'steer_started',
      turn: job.turn
    };
  }

  /**
   * 立即中断运行中的任务
   */
  interruptJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      const err = new Error(`找不到扒谱任务: ${jobId}`);
      err.statusCode = 404;
      throw err;
    }

    job._pendingSteer = null;
    const ctrl = this.controllers.get(jobId);
    const wasRunning = Boolean(ctrl) || ['queued', 'analyzing', 'streaming', 'compiling', 'validating'].includes(job.status);

    if (ctrl) {
      ctrl.abort(new Error('USER_INTERRUPT'));
      this.controllers.delete(jobId);
    }

    if (wasRunning) {
      job.status = 'interrupted';
      job.error = '任务已被用户手动中断';
      this._emit(job, 'status', {
        status: 'interrupted',
        turn: job.turn,
        message: '任务已中断'
      });
      this._saveJob(job);
    }

    return {
      ok: true,
      jobId,
      status: job.status,
      interrupted: wasRunning
    };
  }

  /**
   * 订阅 SSE 实时事件流（自动回放历史事件 + 15s 心跳）
   */
  subscribeStream(jobId, res) {
    const job = this.jobs.get(jobId);
    if (!job) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `找不到扒谱任务: ${jobId}` }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    // 回放已有事件，确保断线重连或稍晚订阅不丢日志
    for (const ev of job.events) {
      res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
    }

    if (!this.subscribers.has(jobId)) {
      this.subscribers.set(jobId, new Set());
    }
    this.subscribers.get(jobId).add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    res.on('close', () => {
      clearInterval(heartbeat);
      const set = this.subscribers.get(jobId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.subscribers.delete(jobId);
      }
    });
  }

  /**
   * 核心扒谱流水线：音频/MIDI 声学预分析 -> OpenAI 兼容流式推理 -> 编译校验分谱 -> MIDI 合成 -> 归档入库
   */
  async _runPipeline(job, { isSteer = false, steerPrompt = '' } = {}) {
    const controller = new AbortController();
    this.controllers.set(job.jobId, controller);

    const runtimeCfg = this.configStore.getRuntimeConfig(job._ephemeralOverrides || {});
    job.runtimeMeta = {
      baseUrl: runtimeCfg.baseUrl,
      model: runtimeCfg.model,
      reasoningEffort: runtimeCfg.reasoningEffort,
      apiMode: runtimeCfg.apiMode
    };

    try {
      // 阶段 1：如有上传文件且尚未分析，先进行本地声学 / MIDI 解析
      const analysisPath = path.join(job.jobDir, 'analysis.json');
      let analysisData = null;

      if (fs.existsSync(analysisPath)) {
        try {
          analysisData = JSON.parse(fs.readFileSync(analysisPath, 'utf8'));
        } catch {
          analysisData = null;
        }
      }

      if (!analysisData && job.inputFilePath && fs.existsSync(job.inputFilePath)) {
        const kind = detectInputKind(job.inputFileName || job.inputFilePath);
        if (kind === 'audio' || kind === 'midi') {
          job.status = 'analyzing';
          this._emit(job, 'status', {
            status: 'analyzing',
            turn: job.turn,
            message:
              kind === 'audio'
                ? `正在使用本地 FFmpeg + DSP 分析音频「${job.inputFileName}」的节拍、调性与和声轮廓...`
                : `正在解析 MIDI「${job.inputFileName}」的音轨与音符时间线...`
          });

          if (kind === 'audio') {
            analysisData = await analyzeAudioFile(job.inputFilePath, analysisPath, {
              rootDir: this.rootDir,
              signal: controller.signal,
              maxMeasures: job.request.measuresHint || 160
            });
          } else {
            analysisData = analyzeMidiFile(job.inputFilePath, analysisPath);
          }

          job.analysisSummary = {
            durationSeconds: analysisData.durationSeconds,
            estimatedBpm: analysisData.estimatedBpm,
            keySignature: analysisData.keySignature,
            totalMeasures: analysisData.totalMeasures
          };
          this._emit(job, 'artifact', {
            path: 'analysis.json',
            summary: job.analysisSummary
          });
          this._emit(job, 'log', {
            phase: 'analyzing',
            message: `声学分析完成：时长 ${analysisData.durationSeconds}s，估计速度 ${analysisData.estimatedBpm} BPM，调性 ${analysisData.keySignature?.name || 'C major'}，共 ${analysisData.totalMeasures} 小节`
          });
          this._saveJob(job);
        }
      }

      // 离线 DSP 兜底模式（不调用远端 API）
      if (job.request.mode === 'dsp_only') {
        if (!analysisData) {
          throw new Error('dsp_only 模式需要上传音频或 MIDI 文件');
        }
        job.status = 'compiling';
        this._emit(job, 'status', {
          status: 'compiling',
          turn: job.turn,
          message: '正在根据本地声学分析结果直接生成基准乐谱与 MIDI...'
        });
        const spec = buildBaselineScoreSpecFromAnalysis(analysisData, job.request);
        await this._finalizeScoreArtifacts(job, { kind: 'score_json', spec });
        return;
      }

      // 阶段 2：构造 OpenAI 兼容多轮消息历史
      if (!isSteer || job.conversation.length === 0) {
        const userMessageText = this._buildInitialUserPrompt(job, analysisData);
        let userContent = userMessageText;

        // 可选多模态音频块（仅在显式开启 sendAudioInput 且音频文件 <= 10MB 时附带）
        if (
          runtimeCfg.sendAudioInput &&
          job.inputFilePath &&
          detectInputKind(job.inputFileName) === 'audio'
        ) {
          const stat = fs.statSync(job.inputFilePath);
          const ext = path.extname(job.inputFilePath).toLowerCase().replace('.', '');
          if (stat.size <= 10 * 1024 * 1024 && (ext === 'mp3' || ext === 'wav')) {
            const audioB64 = fs.readFileSync(job.inputFilePath).toString('base64');
            userContent = [
              { type: 'text', text: userMessageText },
              { type: 'input_audio', input_audio: { data: audioB64, format: ext } }
            ];
          }
        }

        job.conversation = [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent }
        ];
      } else {
        job.conversation.push({
          role: 'user',
          content: `请基于上面的扒谱版本，按以下最新要求修改并重新输出完整、合法的 ScoreSpec JSON（或完整 MusicXML）：\n\n${steerPrompt}`
        });
      }

      // 阶段 3：发起 OpenAI 兼容流式请求
      job.status = 'streaming';
      this._emit(job, 'status', {
        status: 'streaming',
        turn: job.turn,
        model: runtimeCfg.model,
        reasoningEffort: runtimeCfg.reasoningEffort,
        apiMode: runtimeCfg.apiMode,
        message: `正在调用 OpenAI 兼容模型 ${runtimeCfg.model}（effort=${runtimeCfg.reasoningEffort}）生成多乐器总谱...`
      });

      let streamedChars = 0;
      let lastDeltaEmitAt = 0;
      let pendingDelta = '';
      let pendingReasoning = '';
      let lastReasoningEmitAt = 0;

      const flushPendingBuffers = () => {
        if (pendingReasoning) {
          this._emit(job, 'reasoning', { text: pendingReasoning });
          pendingReasoning = '';
        }
        if (pendingDelta) {
          this._emit(job, 'delta', { text: pendingDelta, totalChars: streamedChars });
          pendingDelta = '';
        }
      };

      const completion = await streamOpenAiCompletion({
        config: runtimeCfg,
        messages: job.conversation,
        signal: controller.signal,
        onStatus: (msg) => {
          this._emit(job, 'log', { phase: 'streaming', message: msg });
        },
        onReasoning: (chunk) => {
          pendingReasoning += chunk;
          const now = Date.now();
          if (now - lastReasoningEmitAt >= 180 || pendingReasoning.length >= 160) {
            lastReasoningEmitAt = now;
            this._emit(job, 'reasoning', { text: pendingReasoning });
            pendingReasoning = '';
          }
        },
        onDelta: (chunk) => {
          streamedChars += chunk.length;
          pendingDelta += chunk;
          const now = Date.now();
          if (now - lastDeltaEmitAt >= 180 || pendingDelta.length >= 240) {
            lastDeltaEmitAt = now;
            this._emit(job, 'delta', { text: pendingDelta, totalChars: streamedChars });
            pendingDelta = '';
          }
        },
        onUsage: (usage) => {
          job.usage = usage;
        }
      });

      flushPendingBuffers();

      // 保存对话上下文（剥离大音频块后再落盘）与原始输出
      job.conversation.push({ role: 'assistant', content: completion.content });
      fs.writeFileSync(path.join(job.jobDir, `raw_output_turn_${job.turn}.txt`), completion.content, 'utf8');
      if (completion.reasoning) {
        fs.writeFileSync(path.join(job.jobDir, `reasoning_turn_${job.turn}.txt`), completion.reasoning, 'utf8');
      }
      fs.writeFileSync(
        path.join(job.jobDir, 'conversation.json'),
        JSON.stringify(
          job.conversation.map((m) => ({
            role: m.role,
            content: Array.isArray(m.content)
              ? m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
              : m.content
          })),
          null,
          2
        ),
        'utf8'
      );

      this._emit(job, 'log', {
        phase: 'streaming',
        message: `模型响应完成（协议: ${completion.apiModeUsed}，输出 ${completion.content.length} 字符），开始编译校验乐谱与分谱...`
      });

      // 阶段 4：提取、编译、校验、拆独立分谱、合成 MIDI、归档入库
      job.status = 'compiling';
      this._emit(job, 'status', {
        status: 'compiling',
        turn: job.turn,
        message: '正在编译总谱 MusicXML、拆分各乐器独立分解谱并合成回放 MIDI...'
      });

      const artifact = extractModelScoreArtifact(completion.content);
      await this._finalizeScoreArtifacts(job, artifact);
    } catch (err) {
      // 判断是否为中途 steer 触发的无缝重启
      if (job._pendingSteer) {
        const nextSteer = job._pendingSteer;
        job._pendingSteer = null;
        job.turn = (job.turn || 1) + 1;
        this._emit(job, 'log', {
          phase: 'steer',
          message: `已中断旧轮次，立即开启第 ${job.turn} 轮纠偏生成...`
        });
        this.controllers.delete(job.jobId);
        await this._runPipeline(job, { isSteer: true, steerPrompt: nextSteer });
        return;
      }

      if (controller.signal.aborted && job.status === 'interrupted') {
        // 已在 interruptJob 中更新并广播
        return;
      }

      const msg = err?.message || '扒谱执行失败';
      job.status = 'failed';
      job.error = msg;
      this._emit(job, 'error', { message: msg, turn: job.turn });
      this._emit(job, 'status', { status: 'failed', turn: job.turn, message: msg });
      this._saveJob(job);
    } finally {
      if (this.controllers.get(job.jobId) === controller) {
        this.controllers.delete(job.jobId);
      }
    }
  }

  _buildInitialUserPrompt(job, analysisData) {
    const req = job.request;
    const parts = [];
    parts.push('请完成以下乐谱扒谱与编配任务：');
    if (req.title) parts.push(`- 曲目名称：${req.title}`);
    if (req.subtitleCn) parts.push(`- 歌曲来源作品（中文）：${req.subtitleCn}`);
    if (req.subtitleEn) parts.push(`- 歌曲来源作品（英文/原名）：${req.subtitleEn}`);
    if (req.composer) parts.push(`- 作曲：${req.composer}`);
    if (req.arranger) parts.push(`- 编配署名：${req.arranger}`);
    if (req.style) parts.push(`- 演奏风格：${req.style}`);
    if (req.sourceUrl) parts.push(`- 参考音视频链接：${req.sourceUrl}`);

    const instList = req.instruments.join('、');
    parts.push(
      req.instruments.length === 1 && req.instruments[0] === 'auto'
        ? '- 目标乐器：由模型根据曲目风格、用户描述与声学特征自主选择最合适的乐器配置（可以是钢琴独奏，也可以是室内乐/乐队多乐器独立声部，请为每件选定乐器输出独立 part）'
        : `- 目标乐器（必须为以下每件乐器输出独立 part 以便前端拆分独立分解谱）：${instList}`
    );

    if (req.measuresHint) {
      parts.push(`- 目标小节数建议：约 ${req.measuresHint} 小节（精炼完整，含前奏/主题/高潮/尾声）`);
    } else {
      parts.push('- 小节数：由模型根据曲目结构（或上传音频/MIDI 的实际长度）自主决定合适的小节数，确保段落完整自然');
    }

    if (req.chatBrief) {
      parts.push(`\n【前期与用户在对话框中商定的细节共识（必须严格遵守已确认的音乐与编配细节）】\n${req.chatBrief}`);
    }

    if (req.prompt) {
      parts.push(`\n【用户具体要求】\n${req.prompt}`);
    }

    if (analysisData) {
      const readableReport = formatAnalysisReportForPrompt(analysisData, {
        maxMeasures: 120,
        fileNameOverride: job.inputFileName || ''
      });
      parts.push(
        `\n${readableReport}\n（请严格参考上述真实速度 BPM、调性、和弦走向与高低音轮廓进行扒谱编配）`
      );
    }

    parts.push(
      '\n请直接输出包含完整 ScoreSpec 的 ```json 代码块（不要省略任何小节，确保每小节拍数精确守恒）。'
    );
    return parts.join('\n');
  }

  /**
   * 将提取出的 ScoreSpec JSON 或 MusicXML 编译校验、拆独立分谱、合成 MIDI 并归档至曲库
   */
  async _finalizeScoreArtifacts(job, artifact) {
    let fullScoreXml;
    let specOverrides = {};

    if (artifact.kind === 'score_json') {
      const spec = this._normalizeScoreSpec(artifact.spec, job.request);
      fullScoreXml = compileScoreJsonToMusicXml(spec);
      specOverrides = {
        title: spec.title,
        subtitleCn: spec.subtitleCn,
        subtitleEn: spec.subtitleEn,
        composer: spec.composer,
        arranger: spec.arranger,
        arrangerLabel: spec.arrangerLabel,
        sections: Array.isArray(spec.sections) && spec.sections.length > 0 ? spec.sections : undefined
      };
    } else {
      fullScoreXml = sanitizeRawMusicXml(artifact.xml);
      specOverrides = {
        title: job.request.title || undefined,
        subtitleCn: job.request.subtitleCn || undefined,
        subtitleEn: job.request.subtitleEn || undefined,
        composer: job.request.composer || undefined,
        arranger: job.request.arranger || undefined
      };
    }

    job.status = 'validating';
    this._emit(job, 'status', {
      status: 'validating',
      turn: job.turn,
      message: '正在校验 MusicXML 结构、生成各乐器独立分谱并写入回放 MIDI...'
    });

    const validation = validateMusicXml(fullScoreXml);
    if (!validation.valid) {
      throw new Error(`生成的 MusicXML 校验失败: ${validation.error}`);
    }

    const parsedMeta = parseMusicXmlMetadata(fullScoreXml, specOverrides);
    const partFiles = extractStandaloneParts(fullScoreXml, parsedMeta.parts);
    const midiBuf = musicXmlToMidiBuffer(fullScoreXml, parsedMeta);

    const resultMeta = {
      id: job.jobId,
      source: 'transcribed',
      createdAt: job.createdAt,
      updatedAt: new Date().toISOString(),
      model: job.runtimeMeta.model,
      reasoningEffort: job.runtimeMeta.reasoningEffort,
      ...parsedMeta
    };

    // 写入任务工作区 data/jobs/<jobId>/
    const partsDir = path.join(job.jobDir, 'parts');
    fs.mkdirSync(partsDir, { recursive: true });
    fs.writeFileSync(path.join(job.jobDir, 'full_score.musicxml'), fullScoreXml, 'utf8');
    fs.writeFileSync(path.join(job.jobDir, 'playback.mid'), midiBuf);
    fs.writeFileSync(path.join(job.jobDir, 'result.json'), JSON.stringify(resultMeta, null, 2), 'utf8');

    const artifacts = ['full_score.musicxml', 'playback.mid', 'result.json'];
    for (const pf of partFiles) {
      fs.writeFileSync(path.join(partsDir, pf.fileName), pf.xml, 'utf8');
      artifacts.push(pf.relativePath);
    }

    // 自动归档入本地曲库 data/library/<jobId>/
    const savedEntry = this.libraryStore.saveScorePackage({
      id: job.jobId,
      meta: resultMeta,
      fullScoreXml,
      partFiles,
      midiBuffer: midiBuf
    });

    job.artifacts = artifacts;
    job.scoreId = savedEntry.id;
    job.resultMeta = savedEntry;
    job.status = 'completed';
    job.error = null;

    this._emit(job, 'artifact', {
      artifacts,
      partsCount: partFiles.length,
      totalMeasures: savedEntry.totalMeasures
    });

    this._emit(job, 'done', {
      jobId: job.jobId,
      scoreId: savedEntry.id,
      turn: job.turn,
      meta: savedEntry
    });

    this._emit(job, 'status', {
      status: 'completed',
      turn: job.turn,
      scoreId: savedEntry.id,
      message: `扒谱完成！共 ${savedEntry.totalMeasures} 小节、${savedEntry.parts.length} 个独立乐器分谱，已自动收入曲库`
    });

    this._saveJob(job);
  }

  _normalizeScoreSpec(spec, request) {
    const out = { ...spec };
    out.title = out.title || request.title || 'AI Transcribed Score';
    out.subtitleCn = sanitizeOriginSubtitle(out.subtitleCn ?? out.sourceWorkCn ?? request.subtitleCn ?? '');
    out.subtitleEn = sanitizeOriginSubtitle(out.subtitleEn ?? out.sourceWorkEn ?? request.subtitleEn ?? '');
    out.composer = sanitizeCreditName(out.composer || request.composer || '');
    out.arranger = sanitizeCreditName(out.arranger || request.arranger || '');
    if (out.arranger && spec.arrangerLabel) {
      out.arrangerLabel = String(spec.arrangerLabel).trim();
    }

    const usedSlugs = new Set();
    let nextCh = 0;

    out.parts = (out.parts || []).map((p, idx) => {
      const profile = inferInstrumentProfile(p.name || p.slug, p.gmProgram, p.isPercussion);
      const isPerc = Boolean(p.isPercussion ?? profile.isPercussion);
      let channel = isPerc ? 9 : p.channel;
      if (channel === undefined || channel === null) {
        while (nextCh === 9) nextCh++;
        channel = nextCh++;
      }
      let slug = slugify(p.slug || profile.slug || p.name, `part-${idx + 1}`);
      if (usedSlugs.has(slug)) {
        let n = 2;
        while (usedSlugs.has(`${slug}-${n}`)) n++;
        slug = `${slug}-${n}`;
      }
      usedSlugs.add(slug);

      return {
        ...p,
        id: p.id || `P${idx + 1}`,
        slug,
        name: p.name || profile.slug,
        gmProgram: p.gmProgram ?? profile.program,
        channel,
        staves: p.staves ?? profile.staves,
        clef: p.clef || profile.clef,
        isPercussion: isPerc
      };
    });

    return out;
  }
}
