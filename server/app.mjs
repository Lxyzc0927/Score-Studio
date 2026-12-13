/**
 * Astra Score Studio 后端 HTTP + REST + SSE 应用工厂
 * - 100% 兼容托管 public/ 全部静态前端视觉资源（含精确字体、OSMD、SpessaSynth、参考帧等）
 * - 完整提供 OpenAI 兼容 API 扒谱流水线、曲库导入分谱、开源 SoundFont 音库目录与下载接口
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ChatManager } from './chat-manager.mjs';
import { ConfigStore } from './config-store.mjs';
import { LibraryStore } from './library-store.mjs';
import { parseMultipartRequest, readJsonBody } from './multipart.mjs';
import { GM_INSTRUMENTS } from './musicxml-tools.mjs';
import { checkOpenAiHealth, listOpenAiModels } from './openai-client.mjs';
import { SoundFontManager } from './soundfont-manager.mjs';
import { TranscribeManager } from './transcribe-manager.mjs';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.musicxml': 'application/vnd.recordare.musicxml+xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.mxl': 'application/vnd.recordare.musicxml',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi',
  '.sf2': 'application/octet-stream',
  '.sf3': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function safeJoin(rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const resolved = path.resolve(rootDir, '.' + (decoded.startsWith('/') ? decoded : `/${decoded}`));
  if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) return null;
  return resolved;
}

function sendStaticFile(filePath, req, res) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const rangeHeader = req.headers.range;

    // 支持 Range 请求（便于大体积 .sf2/.sf3 或音频播放流式拖动）
    if (rangeHeader && req.method === 'GET') {
      const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        const start = m[1] ? Number.parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(stat.size - 1, Number.parseInt(m[2], 10)) : stat.size - 1;
        if (start <= end && start < stat.size) {
          res.writeHead(206, {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Cache-Control': 'no-cache',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          fs.createReadStream(filePath, { start, end })
            .on('error', () => res.destroy())
            .pipe(res);
          return;
        }
      }
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Cross-Origin-Resource-Policy': 'same-origin'
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    fs.createReadStream(filePath)
      .on('error', () => res.destroy())
      .pipe(res);
  });
}

function detectToolPresence(command, args = ['-version']) {
  try {
    execFileSync(command, args, { stdio: 'ignore', timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function createApp({ rootDir }) {
  const publicDir = path.join(rootDir, 'public');
  const soundfontsDir = path.join(rootDir, 'soundfonts');
  const referencesDir = path.join(rootDir, 'references');

  const configStore = new ConfigStore(rootDir);
  const libraryStore = new LibraryStore(rootDir);
  const soundFontManager = new SoundFontManager(rootDir);
  const chatManager = new ChatManager({ rootDir, configStore, libraryStore });
  const transcribeManager = new TranscribeManager({ rootDir, configStore, libraryStore, chatManager });

  const envCapabilities = {
    nodeVersion: process.version,
    ffmpegAvailable: detectToolPresence('ffmpeg', ['-version']),
    pythonAvailable: detectToolPresence('python', ['--version'])
  };

  async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const pathname = url.pathname;

    // ------------------------------------------------------------------
    // 1. 健康检查与系统状态
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/health') {
      const shouldProbe = url.searchParams.get('probe') !== '0';
      const runtimeCfg = configStore.getRuntimeConfig();
      const publicCfg = configStore.getPublicConfig();

      const aiHealth = shouldProbe
        ? await checkOpenAiHealth(runtimeCfg, { timeoutMs: 8000 })
        : {
            ok: publicCfg.configured,
            reachable: null,
            configured: publicCfg.configured,
            provider: 'openai-compatible',
            baseUrl: publicCfg.baseUrl,
            model: publicCfg.model,
            reasoningEffort: publicCfg.reasoningEffort,
            apiMode: publicCfg.apiMode,
            hasApiKey: publicCfg.hasApiKey,
            modelAvailable: null,
            modelsCount: 0,
            error: publicCfg.configured ? null : '未配置 API Key'
          };

      const sfStatus = soundFontManager.getCatalogAndStatus();
      const scores = libraryStore.listScores();

      return sendJson(res, 200, {
        ok: true,
        service: 'astra-score-studio',
        timestamp: new Date().toISOString(),
        ai: aiHealth,
        defaultModel: publicCfg.model,
        reasoningEffort: publicCfg.reasoningEffort,
        apiMode: publicCfg.apiMode,
        contextWindowTokens: publicCfg.contextWindowTokens,
        autoCompact: publicCfg.autoCompact,
        compactThresholdRatio: publicCfg.compactThresholdRatio,
        soundfontsInstalled: sfStatus.installedCount,
        defaultSoundFont: sfStatus.defaultSoundFont,
        scoresCount: scores.length,
        capabilities: envCapabilities
      });
    }

    // ------------------------------------------------------------------
    // 2. OpenAI 兼容 API 配置、连通性测试与模型列表
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/ai/config') {
      return sendJson(res, 200, configStore.getPublicConfig());
    }

    if (method === 'PUT' && pathname === '/api/ai/config') {
      const body = await readJsonBody(req);
      const updated = configStore.updateConfig(body);
      return sendJson(res, 200, { ok: true, config: updated });
    }

    if (method === 'POST' && pathname === '/api/ai/test') {
      const body = await readJsonBody(req);
      const runtimeCfg = configStore.getRuntimeConfig(body || {});
      const health = await checkOpenAiHealth(runtimeCfg, { timeoutMs: 8000 });
      return sendJson(res, 200, health);
    }

    if (method === 'GET' && pathname === '/api/ai/models') {
      const runtimeCfg = configStore.getRuntimeConfig();
      const list = await listOpenAiModels(runtimeCfg, { timeoutMs: 10_000 });
      return sendJson(res, 200, list);
    }

    // ------------------------------------------------------------------
    // 2.5 AI 制谱协作对话（272K 上下文 + 流式 SSE + 上下文压缩）
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/ai/chat') {
      const sessions = chatManager.listSessions();
      return sendJson(res, 200, { count: sessions.length, sessions });
    }

    if (method === 'POST' && pathname === '/api/ai/chat') {
      const body = await readJsonBody(req);
      const session = chatManager.createSession({
        scoreContext: body.scoreContext || null,
        contextWindowTokens: body.contextWindowTokens,
        autoCompact: body.autoCompact
      });
      return sendJson(res, 201, { ok: true, session });
    }

    const chatMsgMatch = pathname.match(/^\/api\/ai\/chat\/([^/]+)\/messages$/);
    if (method === 'POST' && chatMsgMatch) {
      const sessionId = decodeURIComponent(chatMsgMatch[1]);
      const body = await readJsonBody(req, 10 * 1024 * 1024);
      await chatManager.handleMessageStream(
        sessionId,
        {
          content: body.content || body.message || '',
          scoreContext: body.scoreContext || null,
          configOverrides: extractConfigOverrides(body)
        },
        res
      );
      return;
    }

    const chatCompactMatch = pathname.match(/^\/api\/ai\/chat\/([^/]+)\/compact$/);
    if (method === 'POST' && chatCompactMatch) {
      const sessionId = decodeURIComponent(chatCompactMatch[1]);
      const body = await readJsonBody(req);
      const result = await chatManager.compactSession(sessionId, {
        instructions: body.instructions || body.prompt || '',
        keepRecent: body.keepRecent,
        trigger: 'manual',
        configOverrides: extractConfigOverrides(body)
      });
      return sendJson(res, 200, result);
    }

    const chatAttachmentMatch = pathname.match(/^\/api\/ai\/chat\/([^/]+)\/attachment$/);
    if (chatAttachmentMatch) {
      const sessionId = decodeURIComponent(chatAttachmentMatch[1]);
      if (method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let filename = '';
        let buffer = null;
        if (contentType.includes('multipart/form-data')) {
          const parsed = await parseMultipartRequest(req, 100 * 1024 * 1024);
          const file = parsed.files[0];
          if (!file) {
            return sendJson(res, 400, { error: '请附带音频或 MIDI 文件（file）' });
          }
          filename = file.filename;
          buffer = file.buffer;
        } else {
          const body = await readJsonBody(req, 30 * 1024 * 1024);
          filename = body.filename || 'audio.mp3';
          if (typeof body.base64 === 'string') {
            buffer = Buffer.from(body.base64, 'base64');
          } else {
            return sendJson(res, 400, { error: '请提供 multipart 文件或 JSON base64 字段' });
          }
        }
        const result = await chatManager.attachMedia(sessionId, { filename, buffer });
        return sendJson(res, 200, result);
      }
      if (method === 'DELETE') {
        const result = chatManager.removeAttachment(sessionId);
        return sendJson(res, 200, result);
      }
    }

    const chatStopMatch = pathname.match(/^\/api\/ai\/chat\/([^/]+)\/stop$/);
    if (method === 'POST' && chatStopMatch) {
      const sessionId = decodeURIComponent(chatStopMatch[1]);
      const result = chatManager.stopSession(sessionId);
      return sendJson(res, 200, result);
    }

    const chatItemMatch = pathname.match(/^\/api\/ai\/chat\/([^/]+)$/);
    if (chatItemMatch) {
      const sessionId = decodeURIComponent(chatItemMatch[1]);
      if (method === 'GET') {
        const session = chatManager.getSession(sessionId);
        if (!session) return sendJson(res, 404, { error: `找不到对话会话: ${sessionId}` });
        return sendJson(res, 200, { ok: true, session });
      }
      if (method === 'DELETE') {
        const result = chatManager.deleteSession(sessionId);
        return sendJson(res, 200, result);
      }
    }

    if (method === 'GET' && pathname === '/api/instruments') {
      return sendJson(res, 200, { instruments: GM_INSTRUMENTS });
    }

    // ------------------------------------------------------------------
    // 3. 本地曲库（预置 + 上传 + 扒谱成品）与多乐器分谱文件服务
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/scores') {
      const scores = libraryStore.listScores();
      const hiddenPresets = libraryStore.listHiddenPresets();
      return sendJson(res, 200, {
        count: scores.length,
        scores,
        hiddenPresetsCount: hiddenPresets.length,
        hiddenPresets
      });
    }

    if (method === 'POST' && pathname === '/api/scores/restore-presets') {
      const body = await readJsonBody(req);
      const target = body.ids || body.id || null;
      const restored = libraryStore.restorePresets(target);
      return sendJson(res, 200, restored);
    }

    if (method === 'POST' && pathname === '/api/scores/upload') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let filename = '';
      let buffer = null;
      let metadataOverrides = {};

      if (contentType.includes('multipart/form-data')) {
        const parsed = await parseMultipartRequest(req);
        const file = parsed.files[0];
        if (!file) {
          return sendJson(res, 400, { error: '请在 multipart 表单中附带乐谱文件（file）' });
        }
        filename = file.filename;
        buffer = file.buffer;
        metadataOverrides = {
          title: parsed.fields.title,
          subtitleCn: parsed.fields.subtitleCn,
          subtitleEn: parsed.fields.subtitleEn,
          composer: parsed.fields.composer,
          arranger: parsed.fields.arranger
        };
      } else {
        const body = await readJsonBody(req, 30 * 1024 * 1024);
        filename = body.filename || 'upload.musicxml';
        if (typeof body.base64 === 'string') {
          buffer = Buffer.from(body.base64, 'base64');
        } else if (typeof body.content === 'string') {
          buffer = Buffer.from(body.content, 'utf8');
        } else {
          return sendJson(res, 400, { error: '请提供 multipart 文件或 JSON content/base64 字段' });
        }
        metadataOverrides = {
          title: body.title,
          subtitleCn: body.subtitleCn,
          subtitleEn: body.subtitleEn,
          composer: body.composer,
          arranger: body.arranger
        };
      }

      const saved = libraryStore.importUploadedFile({ filename, buffer, metadataOverrides });
      return sendJson(res, 201, { ok: true, score: saved });
    }

    // GET /api/scores/:id/files/*
    const scoreFileMatch = pathname.match(/^\/api\/scores\/([^/]+)\/files\/(.+)$/);
    if ((method === 'GET' || method === 'HEAD') && scoreFileMatch) {
      const id = decodeURIComponent(scoreFileMatch[1]);
      const rel = scoreFileMatch[2]
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/');
      const resolved = libraryStore.resolveScoreFile(id, rel);
      if (!resolved) {
        return sendJson(res, 404, { error: '找不到指定的乐谱或分谱文件' });
      }
      return sendStaticFile(resolved, req, res);
    }

    // GET / DELETE /api/scores/:id
    const scoreItemMatch = pathname.match(/^\/api\/scores\/([^/]+)$/);
    if (scoreItemMatch) {
      const id = decodeURIComponent(scoreItemMatch[1]);
      if (method === 'GET') {
        const score = libraryStore.getScore(id);
        if (!score) return sendJson(res, 404, { error: `找不到曲目: ${id}` });
        return sendJson(res, 200, score);
      }
      if (method === 'DELETE') {
        const result = libraryStore.deleteScore(id);
        return sendJson(res, 200, result);
      }
    }

    // ------------------------------------------------------------------
    // 4. OpenAI 兼容 AI 多乐器扒谱流水线 & SSE 流
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/transcribe') {
      const jobs = transcribeManager.listJobs();
      return sendJson(res, 200, { count: jobs.length, jobs });
    }

    if (method === 'POST' && pathname === '/api/transcribe') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let params = {};

      if (contentType.includes('multipart/form-data')) {
        const parsed = await parseMultipartRequest(req, 100 * 1024 * 1024);
        const f = parsed.fields;
        const uploadedFile = parsed.files[0] || null;
        params = {
          prompt: f.prompt,
          sourceUrl: f.sourceUrl,
          title: f.title,
          subtitleCn: f.subtitleCn,
          subtitleEn: f.subtitleEn,
          composer: f.composer,
          arranger: f.arranger,
          instruments: f.instruments,
          measuresHint: f.measuresHint,
          style: f.style,
          mode: f.mode,
          chatSessionId: f.chatSessionId,
          chatBrief: f.chatBrief,
          uploadedFile,
          configOverrides: extractConfigOverrides(f)
        };
      } else {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        params = {
          prompt: body.prompt,
          sourceUrl: body.sourceUrl,
          title: body.title,
          subtitleCn: body.subtitleCn,
          subtitleEn: body.subtitleEn,
          composer: body.composer,
          arranger: body.arranger,
          instruments: body.instruments,
          measuresHint: body.measuresHint,
          style: body.style,
          mode: body.mode,
          chatSessionId: body.chatSessionId,
          chatBrief: body.chatBrief,
          configOverrides: extractConfigOverrides(body)
        };
      }

      const jobSummary = transcribeManager.createJob(params);
      return sendJson(res, 202, { ok: true, job: jobSummary, ...jobSummary });
    }

    // GET /api/transcribe/:jobId/stream
    const streamMatch = pathname.match(/^\/api\/transcribe\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const jobId = decodeURIComponent(streamMatch[1]);
      return transcribeManager.subscribeStream(jobId, res);
    }

    // POST /api/transcribe/:jobId/steer
    const steerMatch = pathname.match(/^\/api\/transcribe\/([^/]+)\/steer$/);
    if (method === 'POST' && steerMatch) {
      const jobId = decodeURIComponent(steerMatch[1]);
      const body = await readJsonBody(req);
      const result = transcribeManager.steerJob(
        jobId,
        body.prompt || body.instruction || '',
        extractConfigOverrides(body)
      );
      return sendJson(res, 200, result);
    }

    // POST /api/transcribe/:jobId/interrupt
    const interruptMatch = pathname.match(/^\/api\/transcribe\/([^/]+)\/interrupt$/);
    if (method === 'POST' && interruptMatch) {
      const jobId = decodeURIComponent(interruptMatch[1]);
      const result = transcribeManager.interruptJob(jobId);
      return sendJson(res, 200, result);
    }

    // GET /api/transcribe/:jobId
    const jobItemMatch = pathname.match(/^\/api\/transcribe\/([^/]+)$/);
    if (method === 'GET' && jobItemMatch) {
      const jobId = decodeURIComponent(jobItemMatch[1]);
      const job = transcribeManager.getJob(jobId);
      if (!job) return sendJson(res, 404, { error: `找不到扒谱任务: ${jobId}` });
      return sendJson(res, 200, job);
    }

    // ------------------------------------------------------------------
    // 5. 开源 SoundFont 音库目录与下载管理
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/soundfonts') {
      return sendJson(res, 200, soundFontManager.getCatalogAndStatus());
    }

    if (method === 'POST' && pathname === '/api/soundfonts/download') {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim();
      if (!id) {
        return sendJson(res, 400, { error: '请提供要下载的音库 id（如 fluidr3-mono-gm）' });
      }
      const isAsync = body.async === true || url.searchParams.get('async') === '1';
      if (isAsync) {
        soundFontManager.downloadFromCatalog(id, { force: Boolean(body.force) }).catch(() => {});
        return sendJson(res, 202, {
          ok: true,
          id,
          status: 'downloading',
          progressStreamUrl: `/api/soundfonts/downloads/${encodeURIComponent(id)}/stream`
        });
      }
      const result = await soundFontManager.downloadFromCatalog(id, { force: Boolean(body.force) });
      return sendJson(res, 200, result);
    }

    const sfStreamMatch = pathname.match(/^\/api\/soundfonts\/downloads\/([^/]+)\/stream$/);
    if (method === 'GET' && sfStreamMatch) {
      const id = decodeURIComponent(sfStreamMatch[1]);
      return soundFontManager.subscribeDownloadProgress(id, res);
    }

    return sendJson(res, 404, { error: `未知的 API 路径: ${method} ${pathname}` });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

      // API 路由
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            Allow: 'GET, POST, PUT, DELETE, HEAD, OPTIONS'
          });
          res.end();
          return;
        }
        await handleApi(req, res, url);
        return;
      }

      // 静态资源仅允许 GET / HEAD
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method Not Allowed');
        return;
      }

      // /favicon.ico 零 404 内置樱花五线谱 SVG 图标
      if (url.pathname === '/favicon.ico') {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#F9F2EF"/><rect x="4" y="19" width="24" height="9" rx="2" fill="#2B282B"/><rect x="5" y="20" width="22" height="2" fill="#A63F5C"/><circle cx="14" cy="12" r="4" fill="#B93B5D"/><rect x="17" y="4" width="2" height="9" fill="#141011"/></svg>';
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': Buffer.byteLength(svg),
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(req.method === 'HEAD' ? undefined : svg);
        return;
      }

      // /soundfonts/* -> 项目根 soundfonts/
      if (url.pathname.startsWith('/soundfonts/')) {
        const rel = url.pathname.slice('/soundfonts'.length);
        const target = safeJoin(soundfontsDir, rel);
        if (!target) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        return sendStaticFile(target, req, res);
      }

      // /references/* -> 项目根 references/
      if (url.pathname.startsWith('/references/')) {
        const rel = url.pathname.slice('/references'.length);
        const target = safeJoin(referencesDir, rel);
        if (!target) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        return sendStaticFile(target, req, res);
      }

      // 其余全部走 public/（100% 兼容前端静态视觉页面与字体/vendor/probe 等资源）
      const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
      const filePath = safeJoin(publicDir, reqPath);
      if (!filePath) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
          if (!path.extname(filePath)) {
            const indexPath = path.join(publicDir, 'index.html');
            if (fs.existsSync(indexPath)) {
              return sendStaticFile(indexPath, req, res);
            }
          }
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`404 Not Found: ${url.pathname}`);
          return;
        }
        sendStaticFile(filePath, req, res);
      });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, {
        ok: false,
        error: err?.message || '服务端内部错误'
      });
    }
  });

  return {
    server,
    configStore,
    libraryStore,
    soundFontManager,
    chatManager,
    transcribeManager
  };
}

function extractConfigOverrides(source = {}) {
  const out = {};
  if (source.baseUrl) out.baseUrl = source.baseUrl;
  if (source.apiKey) out.apiKey = source.apiKey;
  if (source.model) out.model = source.model;
  if (source.reasoningEffort || source.effort) {
    out.reasoningEffort = source.reasoningEffort || source.effort;
  }
  if (source.apiMode) out.apiMode = source.apiMode;
  if (source.timeoutMs) out.timeoutMs = source.timeoutMs;
  if (source.maxTokens) out.maxTokens = source.maxTokens;
  if (source.contextWindowTokens) out.contextWindowTokens = source.contextWindowTokens;
  if (source.autoCompact !== undefined) out.autoCompact = source.autoCompact;
  if (source.compactThresholdRatio !== undefined) out.compactThresholdRatio = source.compactThresholdRatio;
  if (source.temperature !== undefined) out.temperature = source.temperature;
  if (source.sendAudioInput !== undefined) out.sendAudioInput = source.sendAudioInput;
  return out;
}
