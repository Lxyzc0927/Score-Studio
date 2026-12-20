/**
 * Astra Score Studio 后端 HTTP + REST + SSE 应用工厂
 * - 100% 兼容托管 public/ 全部静态前端视觉资源（含精确字体、OSMD、SpessaSynth、参考帧等）
 * - 提供本地曲库导入分谱、SoundFont 音库管理、FL Studio 与 VST3 实时演奏接口
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { FlStudioBridge } from './fl-bridge.mjs';
import { LibraryStore } from './library-store.mjs';
import { parseMultipartRequest, readJsonBody } from './multipart.mjs';
import { GM_INSTRUMENTS } from './musicxml-tools.mjs';
import { SoundFontManager, SYNTH_PRESETS } from './soundfont-manager.mjs';
import { VstBridge } from './vst-bridge.mjs';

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

// 只加载本地监听地址和 FL Studio 路径，优先使用启动进程中已有的环境变量。
function loadLocalSettings(rootDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(rootDir, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(HOST|PORT|FL_STUDIO_DIR)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    const [, key, value] = match;
    process.env[key] = value.replace(/^(["'])(.*)\1$/, '$2');
  }
}

export function createApp({ rootDir }) {
  const publicDir = path.join(rootDir, 'public');
  const soundfontsDir = path.join(rootDir, 'soundfonts');
  const referencesDir = path.join(rootDir, 'references');

  loadLocalSettings(rootDir);
  const libraryStore = new LibraryStore(rootDir);
  const soundFontManager = new SoundFontManager(rootDir);
  const flStudioBridge = new FlStudioBridge(rootDir);
  const vstBridge = new VstBridge(rootDir);

  async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const pathname = url.pathname;

    // ------------------------------------------------------------------
    // 1. 健康检查与系统状态
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/health') {
      const sfStatus = soundFontManager.getCatalogAndStatus();
      const scores = libraryStore.listScores();

      return sendJson(res, 200, {
        ok: true,
        service: 'astra-score-studio',
        timestamp: new Date().toISOString(),
        soundfontsInstalled: sfStatus.installedCount,
        defaultSoundFont: sfStatus.defaultSoundFont,
        scoresCount: scores.length,
        capabilities: { nodeVersion: process.version }
      });
    }

    // ------------------------------------------------------------------
    // 2. GM 乐器列表
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/instruments') {
      return sendJson(res, 200, { instruments: GM_INSTRUMENTS });
    }

    // ------------------------------------------------------------------
    // 3. 本地曲库（预置与上传）与多乐器分谱文件服务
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
    // 4. 开源 SoundFont 与本机 VST3（Kontakt 8 / Ample）音库目录管理
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/soundfonts') {
      const sfStatus = soundFontManager.getCatalogAndStatus();
      return sendJson(res, 200, {
        ...sfStatus,
        vstBanks: vstBridge.getBanks()
      });
    }

    if (method === 'GET' && pathname === '/api/soundfonts/presets') {
      const file = url.searchParams.get('file') || url.searchParams.get('id') || '';
      if (file.startsWith('vst:')) {
        const vstData = vstBridge.getBankPresets(file);
        if (!vstData) {
          return sendJson(res, 404, { error: `未找到本地 VST3 音库: ${file}` });
        }
        return sendJson(res, 200, vstData);
      }
      if (!file) return sendJson(res, 200, SYNTH_PRESETS);
      const data = soundFontManager.getSoundFontPresets(file);
      if (!data) {
        return sendJson(res, 404, { error: `未找到音色库: ${file}` });
      }
      return sendJson(res, 200, data);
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

    // ------------------------------------------------------------------
    // 5. FL Studio 音库同步与直连桥接
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/fl-studio/status') {
      return sendJson(res, 200, flStudioBridge.getStatus());
    }

    if (method === 'POST' && pathname === '/api/fl-studio/sync-soundfont') {
      const body = await readJsonBody(req);
      const result = await flStudioBridge.syncSoundFont({
        flRoot: body?.flRoot || null
      });
      const catalog = soundFontManager.getCatalogAndStatus();
      return sendJson(res, 200, {
        ...result,
        soundfonts: catalog
      });
    }

    if (method === 'POST' && pathname === '/api/fl-studio/launch') {
      const launched = flStudioBridge.launchFlStudio();
      return sendJson(res, 200, {
        ...launched,
        status: flStudioBridge.getStatus()
      });
    }

    if (method === 'POST' && pathname === '/api/fl-studio/open-score') {
      const body = await readJsonBody(req);
      const scoreId = String(body?.scoreId || '').trim();
      if (!scoreId) {
        return sendJson(res, 400, { error: '请提供要发送到 FL Studio 的 scoreId' });
      }
      const score = libraryStore.getScore(scoreId);
      if (!score || !score.midiPath) {
        return sendJson(res, 404, { error: `曲目 ${scoreId} 没有可导出的 MIDI 文件` });
      }
      const midiAbs = libraryStore.resolveScoreFile(scoreId, score.midiPath);
      if (!midiAbs) {
        return sendJson(res, 404, { error: `曲目 ${scoreId} 的 MIDI 文件不存在` });
      }
      const launched = flStudioBridge.openMidiInFlStudio(midiAbs);
      return sendJson(res, 200, launched);
    }

    // ------------------------------------------------------------------
    // 6. 本地无头 VST3 / Kontakt 8 实时宿主接口（免开 FL Studio 直出）
    // ------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/vst/status') {
      return sendJson(res, 200, vstBridge.getStatus());
    }

    if (method === 'GET' && pathname === '/api/vst/presets') {
      const bank = url.searchParams.get('bank') || 'vst:kontakt8';
      const data = vstBridge.getBankPresets(bank);
      if (!data) return sendJson(res, 404, { error: `未找到 VST3 音库: ${bank}` });
      return sendJson(res, 200, data);
    }

    if (method === 'POST' && pathname === '/api/vst/ensemble') {
      return sendJson(res, 200, await vstBridge.ensemble.configure(await readJsonBody(req)));
    }
    if (method === 'GET' && pathname === '/api/vst/ensemble') {
      return sendJson(res, 200, await vstBridge.ensemble.status());
    }
    if (method === 'POST' && pathname === '/api/vst/ensemble/events') {
      return sendJson(res, 200, vstBridge.ensemble.send(await readJsonBody(req)));
    }

    if (method === 'POST' && pathname === '/api/vst/select') {
      const body = await readJsonBody(req);
      const result = await vstBridge.selectPreset({
        bankId: body?.bankId || 'vst:kontakt8',
        presetId: body?.presetId || ''
      });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/vst/midi') {
      const body = await readJsonBody(req);
      const sent = vstBridge.sendMidi(body?.events || [], {
        collapseChannel: body?.collapseChannel !== false,
        presetId: body?.presetId
      });
      return sendJson(res, 200, { ok: sent });
    }

    if (method === 'POST' && pathname === '/api/vst/all-notes-off') {
      const ok = vstBridge.allNotesOff();
      return sendJson(res, 200, { ok });
    }

    if (method === 'POST' && pathname === '/api/vst/volume') {
      const body = await readJsonBody(req);
      const result = await vstBridge.setVolume(body?.gain ?? 0.85);
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/vst/open-editor') {
      const body = await readJsonBody(req);
      const result = await vstBridge.openEditor({
        pluginId: body?.pluginId || 'kontakt8',
        presetName: body?.presetName || ''
      });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/vst/test-note') {
      const body = await readJsonBody(req);
      const result = await vstBridge.testNote({
        midi: Number(body?.midi ?? 60),
        vel: Number(body?.vel ?? 108),
        chord: body?.chord !== false
      });
      return sendJson(res, 200, result);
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
            Allow: 'GET, POST, DELETE, HEAD, OPTIONS'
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
    libraryStore,
    soundFontManager,
    flStudioBridge,
    vstBridge
  };
}
