/**
 * AI 制谱协作对话管理器（272K 上下文窗口 + 自动/手动上下文压缩 + 流式 SSE 对话）
 *
 * 能力概览：
 * - 多轮持久化对话会话（data/chats/<sessionId>/session.json），让用户在正式扒谱前/后与模型充分沟通细节
 * - 默认 272,000 tokens（272K）上下文窗口，结合真实 API usage 与中英双语 token 估算实时跟踪上下文占用
 * - 支持手动触发与阈值自动触发上下文压缩（调用模型提炼结构化音乐共识摘要，异常时自动降级为本地结构化压缩）
 * - 压缩后旧消息仍保留在前端可见历史中（标记 inContext: false），仅向模型发送「系统提示 + 压缩摘要 + 活跃消息」
 * - 若模型在对话中直接产出完整 ScoreSpec JSON 或 MusicXML，可自动编译校验并归档至曲库供一键载入画布
 * - 导出精炼的沟通共识摘要给 TranscribeManager，使「开始扒谱」无缝继承全部已确认的音乐细节
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeAudioFile,
  analyzeMidiFile,
  detectInputKind,
  formatAnalysisHumanSummary,
  formatAnalysisReportForPrompt
} from './audio-analyzer.mjs';
import { DEFAULT_COMPACT_THRESHOLD_RATIO, DEFAULT_CONTEXT_WINDOW_TOKENS } from './config-store.mjs';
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
import { extractModelScoreArtifact } from './transcribe-manager.mjs';

const CHAT_SYSTEM_PROMPT = `你是 Astra Score Studio 的专业 AI 制谱与编配协作顾问。
你的任务是在正式扒谱/编配前、或对已有乐谱进行修订时，与用户通过自然、专业、简洁的中文对话确认音乐细节，帮助用户把模糊想法落到可精确制谱的方案上。

【你可以协助用户敲定的细节】
1. 曲目元信息：曲名、歌曲来源作品（电影/动画/剧集/游戏等；独立单曲或查不到则留空）、作曲与改编/编曲署名（无改编则留空）。
2. 编制与乐器分配：判断适合钢琴独奏还是室内乐/乐队多乐器编配，确定各声部织体分工、音域与主副旋律层次。
3. 曲式结构与小节规划：前奏、主歌、副歌、桥段、高潮、尾声的段落划分、排练号、小节长度与情绪推进。
4. 记谱与演奏表现：调性（含转调）、拍号、基础速度 BPM 与 rubato/rit. 弹性速度、延音踏板策略、力度层次与声部平衡。

【对话原则】
- 回复直接、有条理，每次聚焦最关键的 2~4 个决策点，主动给出推荐默认方案供用户快速拍板。
- 当上下文中出现「【已解码并提取的上传音频/MIDI 真实内容报告】」时，说明后端 FFmpeg + 声学 DSP / MIDI 引擎已经完成了用户上传文件的真实解码与逐小节提取（含时长、BPM、调性、和弦走向、高低音轮廓、力度起伏、频谱织体线索与曲式段落）。你必须直接基于这份真实解析数据回答用户的音乐问题、指出具体小节/和声/速度细节并协助制定扒谱方案，绝不可声称“只能看到文件名”或“无法读取音频内容”。
- 普通讨论阶段不要输出冗长的原始 JSON 或整段 MusicXML，等细节明确后提示用户可直接点击「开始扒谱」生成并自动入库（届时你的完整对话共识与已解析的音频都会自动传入扒谱流水线）。
- 如果用户在对话中明确要求你「现在直接输出完整乐谱 JSON / MusicXML」，则按 ScoreSpec JSON 协议输出完整可编译的 \`\`\`json 代码块（必须含 parts 与每小节精确守恒的拍数），后端会自动编译校验并生成「载入画布」按钮。
- 严禁编造或泄露任何 API Key、令牌或不存在的曲目出处。`;

const COMPACT_SYSTEM_PROMPT = `你是上下文压缩引擎。请将历史对话（以及可能存在的上一版压缩摘要）高密度提炼为一份结构化、无损关键决策的中文工作记忆，以便在 272K 上下文窗口内持续高质量协作制谱。

【必须完整保留】
1. 已确认的曲目信息：曲名、出处作品（如有）、作曲/编曲（如有）、已载入画布或上传的音频/MIDI 关键特征（BPM、调性、时长、小节数）。
2. 已敲定的编配与制谱决策：乐器清单与各声部分工、调性/转调、拍号、速度曲线、段落结构、小节规划、织体密度、延音踏板与表情力度要求。
3. 用户的明确偏好、硬约束与否决项（绝不遗漏用户反对或纠正过的方案）。
4. 已产出的乐谱版本/曲库 ID 及待修订项。
5. 当前未决问题与下一步具体动作。

【必须丢弃】
- 寒暄、重复措辞、已被推翻的旧草案以及冗长中间 JSON/XML 原文（只保留核心音乐参数结论）。

【长度与格式硬要求】
- 摘要篇幅必须显著短于原始待压缩对话：短对话仅输出 2~4 条极简要点（总字数不超过原对话的 60%）；长对话控制在 400~900 字以内。
- 直接输出精炼的 Markdown 要点，不要添加额外开场白或无信息量的空条目。`;

function generateId(prefix) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${stamp}-${rand}`;
}

/**
 * 中英双语混合文本 Token 估算（面向 cl100k/o200k 分词器特征）
 */
export function estimateTextTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjkCount = 0;
  let nonCjkCount = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const isCjk =
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    if (isCjk) cjkCount++;
    else nonCjkCount++;
  }
  return Math.max(1, Math.ceil(cjkCount * 0.85 + nonCjkCount / 4.0));
}

export function estimateMessagesTokens(messages = []) {
  let sum = 3;
  for (const m of messages) {
    const content =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => p?.text || '').join('\n')
          : '';
    sum += 4 + estimateTextTokens(content);
  }
  return sum;
}

function buildLocalFallbackSummary(previousSummary, messagesToFold, extraInstructions = '') {
  const lines = [];
  if (previousSummary) {
    lines.push('### 既有压缩共识');
    lines.push(previousSummary.slice(0, 1400));
  }
  lines.push('### 本轮归档要点（本地结构化压缩）');
  if (extraInstructions) {
    lines.push(`- 压缩侧重：${extraInstructions.slice(0, 160)}`);
  }
  for (const m of messagesToFold) {
    const label = m.role === 'user' ? '用户' : '模型';
    // 剥离巨型 JSON/XML 代码块，避免摘要膨胀
    const stripped = String(m.content || '')
      .replace(/```(?:json|xml)?[\s\S]*?```/gi, '[已归档结构化谱面代码块]')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) continue;
    const snippet = stripped.length > 260 ? `${stripped.slice(0, 260)}…` : stripped;
    lines.push(`- **${label}**：${snippet}`);
  }
  const merged = lines.join('\n');
  return merged.length > 3600 ? `${merged.slice(0, 3600)}\n…（更早细节已折叠）` : merged;
}

function writeSse(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch {
    // 客户端已断开
  }
}

export class ChatManager {
  constructor({ rootDir, configStore, libraryStore }) {
    this.rootDir = rootDir;
    this.configStore = configStore;
    this.libraryStore = libraryStore;
    this.chatsDir = path.join(rootDir, 'data', 'chats');
    fs.mkdirSync(this.chatsDir, { recursive: true });

    /** @type {Map<string, object>} */
    this.sessions = new Map();
    /** @type {Map<string, AbortController>} */
    this.controllers = new Map();

    this._loadExistingSessions();
  }

  _loadExistingSessions() {
    if (!fs.existsSync(this.chatsDir)) return;
    for (const entry of fs.readdirSync(this.chatsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.chatsDir, entry.name, 'session.json');
      if (!fs.existsSync(file)) continue;
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!s || !s.sessionId) continue;
        s.status = 'idle';
        s.messages = Array.isArray(s.messages) ? s.messages : [];
        s.contextWindowTokens = Number(s.contextWindowTokens) || DEFAULT_CONTEXT_WINDOW_TOKENS;
        s.autoCompact = s.autoCompact !== false;
        s.compactThresholdRatio = Number(s.compactThresholdRatio) || DEFAULT_COMPACT_THRESHOLD_RATIO;
        this.sessions.set(s.sessionId, s);
      } catch {
        // 忽略损坏的历史会话
      }
    }
  }

  _saveSession(session) {
    const dir = path.join(this.chatsDir, session.sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.json');
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  _publicAttachment(att) {
    if (!att) return null;
    return {
      id: att.id,
      filename: att.filename,
      kind: att.kind,
      sizeBytes: att.sizeBytes,
      durationSeconds: att.durationSeconds,
      estimatedBpm: att.estimatedBpm,
      keySignature: att.keySignature,
      totalMeasures: att.totalMeasures,
      topChords: att.topChords || [],
      pitchRange: att.pitchRange || null,
      timbreProfile: att.timbreProfile || null,
      humanSummary: att.humanSummary || '',
      uploadedAt: att.uploadedAt
    };
  }

  _formatScoreContextBlock(scoreContext, attachedAudio = null) {
    if (!scoreContext || typeof scoreContext !== 'object') return '';
    const bits = [];
    if (scoreContext.title && scoreContext.title !== '暂无曲目') bits.push(`曲名：${scoreContext.title}`);
    if (scoreContext.subtitleCn || scoreContext.subtitleEn) {
      bits.push(`来源作品：${[scoreContext.subtitleCn, scoreContext.subtitleEn].filter(Boolean).join(' / ')}`);
    }
    if (scoreContext.composer) bits.push(`作曲：${scoreContext.composer}`);
    if (scoreContext.arranger) bits.push(`改编/编曲：${scoreContext.arranger}`);
    if (scoreContext.keySignature && scoreContext.keySignature !== '—') bits.push(`调性：${scoreContext.keySignature}`);
    if (scoreContext.timeSignature && scoreContext.timeSignature !== '—') bits.push(`拍号：${scoreContext.timeSignature}`);
    if (scoreContext.totalMeasures) bits.push(`小节数：${scoreContext.totalMeasures}`);
    if (Array.isArray(scoreContext.parts) && scoreContext.parts.length > 0) {
      bits.push(`当前声部：${scoreContext.parts.map((p) => p.name || p.slug || p).join('、')}`);
    }
    if (!attachedAudio && scoreContext.attachedAudioName) {
      bits.push(`待解析音频/MIDI 文件：${scoreContext.attachedAudioName}`);
    }
    if (bits.length === 0) return '';
    return `【当前画布与曲目参考上下文】\n${bits.join(' | ')}`;
  }

  /**
   * 构造发送给 OpenAI API 的有效消息数组（系统提示 + 已解析音频报告 + 压缩摘要 + 当前活跃消息）
   */
  _buildApiMessages(session, { scoreContext = null, includeMultimodalAudio = false, runtimeCfg = null } = {}) {
    const msgs = [];
    const ctxBlock = this._formatScoreContextBlock(scoreContext || session.scoreContext, session.attachedAudio);
    const sysParts = [CHAT_SYSTEM_PROMPT];
    if (ctxBlock) sysParts.push(ctxBlock);
    if (session.attachedAudio?.promptReport) {
      sysParts.push(session.attachedAudio.promptReport);
    }
    msgs.push({ role: 'system', content: sysParts.join('\n\n') });

    if (session.compactedSummary) {
      msgs.push({
        role: 'system',
        content: `【已压缩的历史对话共识摘要（第 ${session.compactionCount || 1} 次压缩）】\n${session.compactedSummary}`
      });
    }

    const active = session.messages.filter(
      (m) => m.inContext !== false && (m.role === 'user' || m.role === 'assistant')
    );

    // 可选多模态原生音频块（仅在显式开启 sendAudioInput 且为 <=10MB 的 wav/mp3 时附加到最新一条用户消息）
    let audioPart = null;
    if (
      includeMultimodalAudio &&
      runtimeCfg?.sendAudioInput &&
      session.attachedAudio?.kind === 'audio' &&
      session.attachedAudio?.savedPath &&
      fs.existsSync(session.attachedAudio.savedPath)
    ) {
      const ext = path.extname(session.attachedAudio.savedPath).toLowerCase().replace('.', '');
      if ((ext === 'mp3' || ext === 'wav') && fs.statSync(session.attachedAudio.savedPath).size <= 10 * 1024 * 1024) {
        audioPart = {
          type: 'input_audio',
          input_audio: {
            data: fs.readFileSync(session.attachedAudio.savedPath).toString('base64'),
            format: ext
          }
        };
      }
    }

    let lastUserIdx = -1;
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }

    for (let i = 0; i < active.length; i++) {
      const m = active[i];
      if (audioPart && i === lastUserIdx) {
        msgs.push({
          role: 'user',
          content: [{ type: 'text', text: String(m.content || '') }, audioPart]
        });
      } else {
        msgs.push({ role: m.role, content: m.content });
      }
    }
    return msgs;
  }

  /**
   * 计算实时 272K 上下文统计
   */
  computeContextStats(session) {
    const cfg = this.configStore.getRuntimeConfig();
    const limitTokens = Number(session.contextWindowTokens) || cfg.contextWindowTokens || DEFAULT_CONTEXT_WINDOW_TOKENS;
    const thresholdRatio = Number(session.compactThresholdRatio) || cfg.compactThresholdRatio || DEFAULT_COMPACT_THRESHOLD_RATIO;
    const apiMessages = this._buildApiMessages(session);
    const estimatedTokens = estimateMessagesTokens(apiMessages);

    // 若上一次 API 调用返回了真实 token 用量且之后无新增/压缩变动，采用更精确的实测值
    const activeMsgs = session.messages.filter((m) => m.inContext !== false && (m.role === 'user' || m.role === 'assistant'));
    const lastActiveId = activeMsgs.length ? activeMsgs[activeMsgs.length - 1].id : null;
    let usedTokens = estimatedTokens;
    if (
      session._usageAnchorMsgId &&
      session._usageAnchorMsgId === lastActiveId &&
      Number.isFinite(session._usageAnchorTokens) &&
      session._usageAnchorTokens > 0
    ) {
      usedTokens = session._usageAnchorTokens;
    }

    const ratio = limitTokens > 0 ? Math.min(1, usedTokens / limitTokens) : 0;
    const percent = Number((ratio * 100).toFixed(2));
    return {
      usedTokens,
      estimatedTokens,
      limitTokens,
      thresholdTokens: Math.round(limitTokens * thresholdRatio),
      thresholdRatio,
      ratio: Number(ratio.toFixed(4)),
      percent,
      autoCompact: session.autoCompact !== false,
      activeMessages: activeMsgs.length,
      archivedMessages: session.messages.filter((m) => m.inContext === false && (m.role === 'user' || m.role === 'assistant')).length,
      totalMessages: session.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
      compactionCount: session.compactionCount || 0,
      hasCompactedSummary: Boolean(session.compactedSummary),
      lastCompactedAt: session.lastCompactedAt || null,
      needsCompact: ratio >= thresholdRatio
    };
  }

  _serializeSession(session) {
    return {
      sessionId: session.sessionId,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      scoreContext: session.scoreContext || null,
      attachedAudio: this._publicAttachment(session.attachedAudio),
      compactedSummary: session.compactedSummary || '',
      compactionCount: session.compactionCount || 0,
      lastCompactedAt: session.lastCompactedAt || null,
      usage: session.usage || null,
      contextStats: this.computeContextStats(session),
      messages: session.messages
    };
  }

  listSessions() {
    return [...this.sessions.values()]
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .map((s) => ({
        sessionId: s.sessionId,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: s.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
        contextStats: this.computeContextStats(s)
      }));
  }

  createSession({ scoreContext = null, contextWindowTokens = null, autoCompact = null } = {}) {
    const cfg = this.configStore.getRuntimeConfig();
    const sessionId = generateId('chat');
    const nowIso = new Date().toISOString();
    const limit =
      contextWindowTokens && Number.isFinite(Number(contextWindowTokens))
        ? Math.max(8_192, Math.min(2_000_000, Math.round(Number(contextWindowTokens))))
        : cfg.contextWindowTokens || DEFAULT_CONTEXT_WINDOW_TOKENS;

    const session = {
      sessionId,
      status: 'idle',
      createdAt: nowIso,
      updatedAt: nowIso,
      contextWindowTokens: limit,
      customContextWindow: Boolean(contextWindowTokens),
      autoCompact: typeof autoCompact === 'boolean' ? autoCompact : cfg.autoCompact !== false,
      compactThresholdRatio: cfg.compactThresholdRatio || DEFAULT_COMPACT_THRESHOLD_RATIO,
      scoreContext: scoreContext || null,
      attachedAudio: null,
      compactedSummary: '',
      compactionCount: 0,
      lastCompactedAt: null,
      usage: null,
      _usageAnchorMsgId: null,
      _usageAnchorTokens: null,
      messages: []
    };

    this.sessions.set(sessionId, session);
    this._saveSession(session);
    return this._serializeSession(session);
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return this._serializeSession(s);
  }

  deleteSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) {
      const err = new Error(`找不到对话会话: ${sessionId}`);
      err.statusCode = 404;
      throw err;
    }
    this.stopSession(sessionId);
    this.sessions.delete(sessionId);
    const dir = path.join(this.chatsDir, sessionId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { ok: true, deleted: sessionId };
  }

  stopSession(sessionId) {
    const ctrl = this.controllers.get(sessionId);
    if (ctrl) {
      ctrl.abort(new Error('USER_STOP_CHAT'));
      this.controllers.delete(sessionId);
      const s = this.sessions.get(sessionId);
      if (s && s.status !== 'idle') {
        s.status = 'idle';
        s.updatedAt = new Date().toISOString();
        this._saveSession(s);
      }
      return { ok: true, sessionId, stopped: true };
    }
    return { ok: true, sessionId, stopped: false };
  }

  /**
   * 为当前对话会话上传并实时解析音频/视频/MIDI 文件，将真实声学/音符报告注入 272K 对话上下文
   */
  async attachMedia(sessionId, { filename = '', buffer = null } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const err = new Error(`找不到对话会话: ${sessionId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!buffer || buffer.length === 0) {
      const err = new Error('上传的音频或 MIDI 文件内容为空');
      err.statusCode = 400;
      throw err;
    }

    const cleanName = path.basename(String(filename || 'audio.mp3'));
    const kind = detectInputKind(cleanName);
    if (kind === 'unknown') {
      const err = new Error(`不支持的附件格式「${cleanName}」，支持 mp3 / wav / flac / m4a / ogg / mp4 / webm / mid / midi`);
      err.statusCode = 400;
      throw err;
    }

    const attDir = path.join(this.chatsDir, sessionId, 'attachment');
    fs.rmSync(attDir, { recursive: true, force: true });
    fs.mkdirSync(attDir, { recursive: true });

    const ext = path.extname(cleanName).toLowerCase() || (kind === 'midi' ? '.mid' : '.wav');
    const savedPath = path.join(attDir, `input${ext}`);
    const analysisPath = path.join(attDir, 'analysis.json');
    fs.writeFileSync(savedPath, buffer);

    let analysisData;
    if (kind === 'audio') {
      analysisData = await analyzeAudioFile(savedPath, analysisPath, {
        rootDir: this.rootDir,
        timeoutMs: 85_000,
        maxMeasures: 160
      });
    } else {
      analysisData = analyzeMidiFile(savedPath, analysisPath);
    }

    const promptReport = formatAnalysisReportForPrompt(analysisData, {
      maxMeasures: 120,
      fileNameOverride: cleanName
    });
    const humanSummary = formatAnalysisHumanSummary(analysisData, cleanName);
    const nowIso = new Date().toISOString();

    session.attachedAudio = {
      id: generateId('att'),
      filename: cleanName,
      kind,
      sizeBytes: buffer.length,
      ext,
      savedPath,
      analysisPath,
      durationSeconds: Number(analysisData.durationSeconds || 0),
      estimatedBpm: analysisData.estimatedBpm || null,
      keySignature: analysisData.keySignature || null,
      totalMeasures: Number(analysisData.totalMeasures || 0),
      topChords: Array.isArray(analysisData.topChords) ? analysisData.topChords : [],
      pitchRange: analysisData.pitchRange || null,
      timbreProfile: analysisData.timbreProfile || null,
      humanSummary,
      promptReport,
      uploadedAt: nowIso
    };

    const durSec = Math.max(0, Math.round(session.attachedAudio.durationSeconds));
    const durLabel = `${Math.floor(durSec / 60)}:${String(durSec % 60).padStart(2, '0')}`;
    const notice = {
      id: generateId('msg'),
      role: 'system_notice',
      kind: 'audio_attachment',
      summary: humanSummary,
      summaryLabel: '查看已提取的声学与乐理特征',
      content: `已解析${kind === 'midi' ? ' MIDI ' : '音频'}「${cleanName}」：时长 ${durLabel} · ${session.attachedAudio.estimatedBpm || '—'} BPM · ${session.attachedAudio.keySignature?.name || 'C major'} · 约 ${session.attachedAudio.totalMeasures} 小节（模型已可直接读取其和弦、旋律、力度与结构）`,
      createdAt: nowIso,
      inContext: false
    };

    session.messages.push(notice);
    session.updatedAt = nowIso;
    session._usageAnchorMsgId = null;
    session._usageAnchorTokens = null;
    this._saveSession(session);

    return {
      ok: true,
      sessionId,
      attachedAudio: this._publicAttachment(session.attachedAudio),
      notice,
      contextStats: this.computeContextStats(session)
    };
  }

  removeAttachment(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const err = new Error(`找不到对话会话: ${sessionId}`);
      err.statusCode = 404;
      throw err;
    }
    session.attachedAudio = null;
    session.updatedAt = new Date().toISOString();
    session._usageAnchorMsgId = null;
    session._usageAnchorTokens = null;
    const attDir = path.join(this.chatsDir, sessionId, 'attachment');
    try {
      fs.rmSync(attDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    this._saveSession(session);
    return {
      ok: true,
      sessionId,
      contextStats: this.computeContextStats(session)
    };
  }

  /**
   * 供 TranscribeManager 复用对话阶段已上传并解析完成的音频/MIDI 文件与分析结果
   */
  getSessionAttachmentPaths(sessionId) {
    const session = this.sessions.get(sessionId);
    const att = session?.attachedAudio;
    if (!att || !att.savedPath || !fs.existsSync(att.savedPath)) return null;
    return {
      filename: att.filename,
      kind: att.kind,
      savedPath: att.savedPath,
      analysisPath: att.analysisPath && fs.existsSync(att.analysisPath) ? att.analysisPath : null
    };
  }

  /**
   * 导出当前对话的压缩摘要与活跃消息，供 TranscribeManager 正式扒谱时完整继承沟通细节
   */
  buildTranscriptionBrief(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return '';
    const blocks = [];
    if (session.compactedSummary) {
      blocks.push(`【压缩后的前期讨论共识】\n${session.compactedSummary}`);
    }
    const active = session.messages.filter(
      (m) => m.inContext !== false && (m.role === 'user' || m.role === 'assistant')
    );
    if (active.length > 0) {
      const lines = active.map((m) => {
        const who = m.role === 'user' ? '用户' : '顾问模型';
        // 若历史回答含巨大 JSON 代码块，截取说明文字防止冲淡后续指令
        const cleaned = String(m.content || '').replace(/```(?:json|xml)?[\s\S]*?```/gi, '[先前草稿代码已省略]');
        return `${who}：${cleaned.trim()}`;
      });
      blocks.push(`【近期对话细节】\n${lines.join('\n\n')}`);
    }
    return blocks.join('\n\n').trim();
  }

  /**
   * 手动或自动压缩上下文（优先调用模型提炼结构化音乐摘要，异常自动降级为本地结构化压缩）
   */
  async compactSession(
    sessionId,
    { instructions = '', keepRecent = null, trigger = 'manual', configOverrides = {} } = {}
  ) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const err = new Error(`找不到对话会话: ${sessionId}`);
      err.statusCode = 404;
      throw err;
    }

    const active = session.messages.filter(
      (m) => m.inContext !== false && (m.role === 'user' || m.role === 'assistant')
    );
    const beforeStats = this.computeContextStats(session);

    if (active.length === 0) {
      return {
        ok: true,
        compacted: false,
        reason: '当前没有可压缩的对话消息',
        beforeTokens: beforeStats.usedTokens,
        afterTokens: beforeStats.usedTokens,
        savedTokens: 0,
        contextStats: beforeStats
      };
    }

    // 决定保留多少条最新原话：对话较短（<=2 条）手动压缩时全部折叠，长对话默认保留最近 2 条以维持衔接顺滑
    let keepCount;
    if (keepRecent !== null && keepRecent !== undefined && Number.isFinite(Number(keepRecent))) {
      keepCount = Math.max(0, Math.min(active.length - 1, Math.round(Number(keepRecent))));
    } else if (trigger === 'auto') {
      keepCount = active.length > 4 ? 4 : Math.max(0, active.length - 2);
    } else {
      keepCount = active.length <= 2 ? 0 : 2;
    }

    const toFold = active.slice(0, active.length - keepCount);
    if (toFold.length === 0) {
      return {
        ok: true,
        compacted: false,
        reason: '当前对话条数过少，暂无需压缩',
        beforeTokens: beforeStats.usedTokens,
        afterTokens: beforeStats.usedTokens,
        savedTokens: 0,
        contextStats: beforeStats
      };
    }

    const prevStatus = session.status;
    session.status = 'compacting';
    const controller = new AbortController();
    this.controllers.set(sessionId, controller);

    const runtimeCfg = this.configStore.getRuntimeConfig({
      ...configOverrides,
      reasoningEffort: 'low',
      maxTokens: 2048
    });

    const transcript = toFold
      .map((m, idx) => {
        const who = m.role === 'user' ? '用户' : '模型';
        const txt = String(m.content || '').slice(0, 12_000);
        return `[#${idx + 1} ${who}]\n${txt}`;
      })
      .join('\n\n');

    const userParts = [];
    if (session.compactedSummary) {
      userParts.push(`【已有历史压缩摘要】\n${session.compactedSummary}`);
    }
    userParts.push(`【待合并压缩的对话记录（共 ${toFold.length} 条）】\n${transcript}`);
    if (instructions) {
      userParts.push(`【用户额外指定的压缩侧重点】\n${instructions}`);
    }
    userParts.push('请输出合并提炼后的精炼中文工作记忆摘要。');

    let newSummary = '';
    let mode = 'model';
    let fallbackNote = null;

    try {
      const canCallModel = Boolean(runtimeCfg.apiKey) || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(runtimeCfg.baseUrl);
      if (canCallModel) {
        const res = await streamOpenAiCompletion({
          config: runtimeCfg,
          messages: [
            { role: 'system', content: COMPACT_SYSTEM_PROMPT },
            { role: 'user', content: userParts.join('\n\n') }
          ],
          signal: controller.signal
        });
        newSummary = String(res.content || '').trim();
      }
      if (!newSummary) {
        mode = 'local_fallback';
        newSummary = buildLocalFallbackSummary(session.compactedSummary, toFold, instructions);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        session.status = prevStatus === 'compacting' ? 'idle' : prevStatus;
        throw new Error('上下文压缩已中断');
      }
      mode = 'local_fallback';
      fallbackNote = err?.message || '远端压缩调用失败，已自动切换本地结构化压缩';
      newSummary = buildLocalFallbackSummary(session.compactedSummary, toFold, instructions);
    } finally {
      if (this.controllers.get(sessionId) === controller) {
        this.controllers.delete(sessionId);
      }
      session.status = 'idle';
    }

    const foldedTokens = estimateMessagesTokens(toFold);
    // 若对话本身极短导致模型摘要反而比原文更长，自动收敛为紧凑要点，确保压缩不膨胀上下文
    if (estimateTextTokens(newSummary) >= foldedTokens + estimateTextTokens(session.compactedSummary || '')) {
      const compactLocal = buildLocalFallbackSummary(session.compactedSummary, toFold, instructions);
      if (estimateTextTokens(compactLocal) < estimateTextTokens(newSummary)) {
        newSummary = compactLocal;
      }
    }

    const foldIds = new Set(toFold.map((m) => m.id));
    for (const m of session.messages) {
      if (foldIds.has(m.id)) {
        m.inContext = false;
      }
    }

    session.compactedSummary = newSummary;
    session.compactionCount = (session.compactionCount || 0) + 1;
    session.lastCompactedAt = new Date().toISOString();
    session._usageAnchorMsgId = null;
    session._usageAnchorTokens = null;

    const afterStats = this.computeContextStats(session);
    const beforeComparable = beforeStats.estimatedTokens;
    const afterComparable = afterStats.estimatedTokens;
    const savedTokens = Math.max(0, beforeComparable - afterComparable);

    const notice = {
      id: generateId('msg'),
      role: 'system_notice',
      kind: 'compaction',
      trigger,
      mode,
      foldedCount: toFold.length,
      keptCount: keepCount,
      beforeTokens: beforeComparable,
      afterTokens: afterComparable,
      savedTokens,
      summary: newSummary,
      note: fallbackNote,
      content: `已完成${trigger === 'auto' ? '自动' : '手动'}上下文压缩（折叠 ${toFold.length} 条历史消息，${beforeComparable} → ${afterComparable} tokens）`,
      createdAt: session.lastCompactedAt,
      inContext: false
    };
    session.messages.push(notice);
    session.updatedAt = session.lastCompactedAt;
    this._saveSession(session);

    return {
      ok: true,
      compacted: true,
      trigger,
      mode,
      foldedCount: toFold.length,
      keptCount: keepCount,
      beforeTokens: beforeComparable,
      afterTokens: afterComparable,
      savedTokens,
      summary: newSummary,
      note: fallbackNote,
      notice,
      contextStats: afterStats
    };
  }

  /**
   * 尝试将模型在对话中直接输出的 ScoreSpec JSON / MusicXML 自动编译入库
   */
  _tryCompileInlineScore(rawText) {
    const hasScoreMarker =
      /```(?:json)?[\s\S]*"parts"\s*:/i.test(rawText) || /<score-partwise\b[\s\S]*<\/score-partwise>/i.test(rawText);
    if (!hasScoreMarker) return null;

    try {
      const artifact = extractModelScoreArtifact(rawText);
      let fullScoreXml;
      let overrides = {};

      if (artifact.kind === 'score_json') {
        const spec = { ...artifact.spec };
        spec.title = spec.title || 'AI Chat Score';
        spec.subtitleCn = sanitizeOriginSubtitle(spec.subtitleCn ?? spec.sourceWorkCn ?? '');
        spec.subtitleEn = sanitizeOriginSubtitle(spec.subtitleEn ?? spec.sourceWorkEn ?? '');
        spec.composer = sanitizeCreditName(spec.composer || '');
        spec.arranger = sanitizeCreditName(spec.arranger || '');
        const usedSlugs = new Set();
        let nextCh = 0;
        spec.parts = (spec.parts || []).map((p, idx) => {
          const profile = inferInstrumentProfile(p.name || p.slug, p.gmProgram, p.isPercussion);
          const isPerc = Boolean(p.isPercussion ?? profile.isPercussion);
          let ch = isPerc ? 9 : p.channel;
          if (ch === undefined || ch === null) {
            while (nextCh === 9) nextCh++;
            ch = nextCh++;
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
            channel: ch,
            staves: p.staves ?? profile.staves,
            clef: p.clef || profile.clef,
            isPercussion: isPerc
          };
        });
        fullScoreXml = compileScoreJsonToMusicXml(spec);
        overrides = {
          title: spec.title,
          subtitleCn: spec.subtitleCn,
          subtitleEn: spec.subtitleEn,
          composer: spec.composer,
          arranger: spec.arranger,
          sections: Array.isArray(spec.sections) && spec.sections.length > 0 ? spec.sections : undefined
        };
      } else {
        fullScoreXml = sanitizeRawMusicXml(artifact.xml);
      }

      const validation = validateMusicXml(fullScoreXml);
      if (!validation.valid) return null;

      const parsedMeta = parseMusicXmlMetadata(fullScoreXml, overrides);
      const partFiles = extractStandaloneParts(fullScoreXml, parsedMeta.parts);
      const midiBuf = musicXmlToMidiBuffer(fullScoreXml, parsedMeta);
      const scoreId = generateId('chat-score');
      const nowIso = new Date().toISOString();

      const saved = this.libraryStore.saveScorePackage({
        id: scoreId,
        meta: {
          id: scoreId,
          source: 'transcribed',
          createdAt: nowIso,
          updatedAt: nowIso,
          ...parsedMeta
        },
        fullScoreXml,
        partFiles,
        midiBuffer: midiBuf
      });

      return {
        scoreId: saved.id,
        title: saved.title,
        totalMeasures: saved.totalMeasures,
        partsCount: (saved.parts || []).length
      };
    } catch {
      return null;
    }
  }

  /**
   * 接收用户对话消息并以 SSE 流式推送模型推理与回复（超 272K 阈值自动压缩）
   */
  async handleMessageStream(sessionId, { content = '', scoreContext = null, configOverrides = {} }, res) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `找不到对话会话: ${sessionId}` }));
      return;
    }

    const cleanContent = String(content || '').trim();
    if (!cleanContent) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '消息内容不能为空' }));
      return;
    }

    if (scoreContext && typeof scoreContext === 'object') {
      session.scoreContext = { ...(session.scoreContext || {}), ...scoreContext };
    }

    // 若未为本会话单独指定自定义上下文窗口，则跟随全局配置热更新（默认 272K）
    const runtimeCfg = this.configStore.getRuntimeConfig(configOverrides);
    if (configOverrides.contextWindowTokens) {
      session.contextWindowTokens = runtimeCfg.contextWindowTokens;
      session.customContextWindow = true;
    } else if (!session.customContextWindow) {
      session.contextWindowTokens = runtimeCfg.contextWindowTokens || DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    session.autoCompact = runtimeCfg.autoCompact !== false;
    session.compactThresholdRatio = runtimeCfg.compactThresholdRatio || DEFAULT_COMPACT_THRESHOLD_RATIO;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    // 支持在对话框内直接输入 /compact [侧重说明] 快速触发上下文压缩
    const compactCmd = /^\/compact(?:\s+([\s\S]*))?$/i.exec(cleanContent);
    if (compactCmd) {
      const extraInst = (compactCmd[1] || '').trim();
      writeSse(res, 'compact_start', { trigger: 'manual', message: '正在执行上下文压缩…' });
      try {
        const result = await this.compactSession(sessionId, {
          instructions: extraInst,
          trigger: 'manual',
          configOverrides
        });
        writeSse(res, 'compact_done', result);
        writeSse(res, 'done', {
          sessionId,
          command: 'compact',
          compacted: result.compacted,
          contextStats: result.contextStats
        });
      } catch (err) {
        writeSse(res, 'error', { message: err?.message || '上下文压缩失败' });
      }
      res.end();
      return;
    }

    // 若已存在同会话运行中的流，先安全中止
    if (this.controllers.has(sessionId)) {
      this.stopSession(sessionId);
    }

    // 检查是否触发自动上下文压缩（取实测用量与本地估算的较大值以防代理少报 usage 导致超窗）
    const curStats = this.computeContextStats(session);
    const projectedTokens =
      Math.max(curStats.usedTokens, curStats.estimatedTokens) + estimateTextTokens(cleanContent) + 8;
    const thresholdTokens = Math.round(session.contextWindowTokens * session.compactThresholdRatio);
    const activeCount = session.messages.filter(
      (m) => m.inContext !== false && (m.role === 'user' || m.role === 'assistant')
    ).length;

    if (session.autoCompact && activeCount >= 2 && projectedTokens >= thresholdTokens) {
      writeSse(res, 'compact_start', {
        trigger: 'auto',
        projectedTokens,
        thresholdTokens,
        message: `上下文即将达到阈值（${projectedTokens} / ${session.contextWindowTokens} tokens），正在自动压缩历史上下文…`
      });
      try {
        const autoRes = await this.compactSession(sessionId, {
          trigger: 'auto',
          configOverrides
        });
        writeSse(res, 'compact_done', autoRes);
      } catch (err) {
        writeSse(res, 'status', { message: `自动压缩跳过：${err?.message || '未知错误'}` });
      }
    }

    const userMsg = {
      id: generateId('msg'),
      role: 'user',
      content: cleanContent,
      tokens: estimateTextTokens(cleanContent),
      createdAt: new Date().toISOString(),
      inContext: true
    };
    session.messages.push(userMsg);
    session.status = 'streaming';
    session.updatedAt = userMsg.createdAt;
    session._usageAnchorMsgId = null;
    session._usageAnchorTokens = null;
    this._saveSession(session);

    writeSse(res, 'session', {
      sessionId,
      userMessage: userMsg,
      model: runtimeCfg.model,
      reasoningEffort: runtimeCfg.reasoningEffort,
      contextStats: this.computeContextStats(session)
    });

    const controller = new AbortController();
    this.controllers.set(sessionId, controller);
    res.on('close', () => {
      if (this.controllers.get(sessionId) === controller && !res.writableEnded) {
        controller.abort(new Error('CLIENT_DISCONNECTED'));
      }
    });

    let fullContent = '';
    let fullReasoning = '';
    let apiUsage = null;

    try {
      const apiMessages = this._buildApiMessages(session, {
        includeMultimodalAudio: true,
        runtimeCfg
      });
      const completion = await streamOpenAiCompletion({
        config: runtimeCfg,
        messages: apiMessages,
        signal: controller.signal,
        onStatus: (message) => {
          writeSse(res, 'status', { message });
        },
        onReasoning: (chunk) => {
          fullReasoning += chunk;
          writeSse(res, 'reasoning', { text: chunk });
        },
        onDelta: (chunk) => {
          fullContent += chunk;
          writeSse(res, 'delta', { text: chunk });
        },
        onUsage: (u) => {
          apiUsage = u;
        }
      });

      fullContent = completion.content || fullContent;
      fullReasoning = completion.reasoning || fullReasoning;
      apiUsage = completion.usage || apiUsage;

      const scoreCard = this._tryCompileInlineScore(fullContent);
      const assistantMsg = {
        id: generateId('msg'),
        role: 'assistant',
        content: fullContent,
        reasoning: fullReasoning || undefined,
        scoreCard: scoreCard || undefined,
        tokens: estimateTextTokens(fullContent),
        model: runtimeCfg.model,
        createdAt: new Date().toISOString(),
        inContext: true
      };
      session.messages.push(assistantMsg);
      session.status = 'idle';
      session.updatedAt = assistantMsg.createdAt;

      if (apiUsage) {
        const promptTk = Number(apiUsage.prompt_tokens ?? apiUsage.input_tokens ?? 0);
        const compTk = Number(apiUsage.completion_tokens ?? apiUsage.output_tokens ?? 0);
        const totalTk = Number(apiUsage.total_tokens ?? promptTk + compTk);
        session.usage = {
          promptTokens: promptTk,
          completionTokens: compTk,
          totalTokens: totalTk
        };
        if (totalTk > 0) {
          session._usageAnchorMsgId = assistantMsg.id;
          session._usageAnchorTokens = totalTk;
        }
      }

      this._saveSession(session);
      const contextStats = this.computeContextStats(session);

      if (scoreCard) {
        writeSse(res, 'score_ready', { scoreCard });
      }
      writeSse(res, 'done', {
        sessionId,
        assistantMessage: assistantMsg,
        usage: session.usage,
        contextStats
      });
    } catch (err) {
      session.status = 'idle';
      session.updatedAt = new Date().toISOString();

      // 若已生成部分文本后被用户中断，保留已生成的半段回复便于继续衔接
      if (controller.signal.aborted && fullContent.trim()) {
        const partialMsg = {
          id: generateId('msg'),
          role: 'assistant',
          content: `${fullContent}\n\n[已中断]`,
          reasoning: fullReasoning || undefined,
          tokens: estimateTextTokens(fullContent),
          model: runtimeCfg.model,
          createdAt: session.updatedAt,
          inContext: true
        };
        session.messages.push(partialMsg);
        this._saveSession(session);
        writeSse(res, 'done', {
          sessionId,
          interrupted: true,
          assistantMessage: partialMsg,
          contextStats: this.computeContextStats(session)
        });
      } else if (controller.signal.aborted) {
        this._saveSession(session);
        writeSse(res, 'done', {
          sessionId,
          interrupted: true,
          contextStats: this.computeContextStats(session)
        });
      } else {
        this._saveSession(session);
        writeSse(res, 'error', {
          message: err?.message || '对话请求失败',
          contextStats: this.computeContextStats(session)
        });
      }
    } finally {
      if (this.controllers.get(sessionId) === controller) {
        this.controllers.delete(sessionId);
      }
      if (!res.writableEnded) res.end();
    }
  }
}
