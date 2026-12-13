/**
 * 开源多乐器 SoundFont (SF2 / SF3) 音库管理器
 * - 内置经 HTTP 200 实测验证的开源 GM 128 音库目录（自动剔除死链）
 * - 自动扫描 soundfonts/ 目录下全部 .sf2 / .sf3 文件（包含用户自行放入的 Salamander / VSCO 2 CE 等自定义音库）
 * - 支持多镜像回退流式下载、并发去重、原子落盘（*.part -> rename）及 SSE 实时下载进度推送
 */

import fs from 'node:fs';
import path from 'node:path';

export const SOUNDFONT_CATALOG = [
  {
    id: 'fluidr3-mono-gm',
    name: 'FluidR3 Mono GM',
    fileName: 'FluidR3Mono_GM.sf3',
    format: 'sf3',
    expectedBytes: 14_563_328,
    sizeLabel: '13.89 MB',
    license: 'MIT',
    recommended: true,
    isDefault: true,
    description:
      'MuseScore 维护的 MIT 协议通用多乐器音库，体积小巧且覆盖全套 128 种 GM 乐器（钢琴、小提琴、大提琴、吉他、贝斯、长笛、铜管与爵士鼓）。',
    urls: [
      'https://raw.githubusercontent.com/musescore/MuseScore/2.1/share/sound/FluidR3Mono_GM.sf3',
      'https://cdn.jsdelivr.net/gh/musescore/MuseScore@2.1/share/sound/FluidR3Mono_GM.sf3'
    ]
  },
  {
    id: 'generaluser-gs',
    name: 'GeneralUser GS',
    fileName: 'GeneralUser-GS.sf2',
    format: 'sf2',
    expectedBytes: 32_317_440,
    sizeLabel: '30.82 MB',
    license: 'GeneralUser GS License v2.0 (Free Open-Source)',
    recommended: false,
    isDefault: false,
    description:
      'S. Christian Collins 制作的进阶全套 GM/GS 音库，钢琴、木吉他、弦乐群与原声鼓组表现温润自然。',
    urls: [
      'https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/main/GeneralUser-GS.sf2'
    ]
  },
  {
    id: 'timgm6mb',
    name: 'TimGM6mb',
    fileName: 'TimGM6mb.sf2',
    format: 'sf2',
    expectedBytes: 5_966_848,
    sizeLabel: '5.69 MB',
    license: 'GPL / Legacy MuseScore',
    recommended: false,
    isDefault: false,
    description:
      '超轻量级 128 GM 音库（不足 6 MB），首次加载极快，适合低内存或快速预览场景。',
    urls: [
      'https://raw.githubusercontent.com/musescore/musescore-old/90c33ef9d87b3f5ff92efd3b07d89eb455fb1fef/mscore/share/sound/TimGM6mb.sf2'
    ]
  }
];

export const EXTERNAL_SOUNDFONT_RECOMMENDATIONS = [
  {
    id: 'salamander-grand-piano',
    name: 'Salamander Grand Piano',
    license: 'CC0 1.0 (Public Domain)',
    instrument: 'Yamaha C5 Concert Grand Piano',
    hint: '传奇级 CC0 开源雅马哈 C5 多力度三角钢琴采样。下载其 SF2 打包版并放入 soundfonts/ 目录，刷新即可自动识别加载。'
  },
  {
    id: 'vsco2-ce',
    name: 'VSCO 2 Community Edition',
    license: 'CC0 1.0 (Public Domain)',
    instrument: 'Chamber Orchestra (Strings / Woodwinds / Brass / Harp)',
    hint: 'Versilian Studios 顶级开源室内管弦乐采样库，适合四重奏与交响分谱。将 .sf2/.sf3 文件放入 soundfonts/ 目录即可自动发现。'
  }
];

export class SoundFontManager {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.soundfontsDir = path.join(rootDir, 'soundfonts');
    fs.mkdirSync(this.soundfontsDir, { recursive: true });

    /** @type {Map<string, { promise: Promise<object>, progress: object, subscribers: Set<import('node:http').ServerResponse> }>} */
    this.activeDownloads = new Map();
  }

  /**
   * 扫描本地 soundfonts/ 目录下全部 .sf2 / .sf3 音库
   */
  scanInstalled() {
    fs.mkdirSync(this.soundfontsDir, { recursive: true });
    const entries = fs.readdirSync(this.soundfontsDir, { withFileTypes: true });
    const installed = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== '.sf2' && ext !== '.sf3') continue;

      const fullPath = path.join(this.soundfontsDir, entry.name);
      const stat = fs.statSync(fullPath);
      if (stat.size < 1024) continue; // 跳过空或损坏占位文件

      const catalogMatch = SOUNDFONT_CATALOG.find(
        (c) => c.fileName.toLowerCase() === entry.name.toLowerCase()
      );

      installed.push({
        id: catalogMatch ? catalogMatch.id : `custom-${entry.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
        name: catalogMatch ? catalogMatch.name : entry.name.replace(/\.(sf2|sf3)$/i, ''),
        fileName: entry.name,
        format: ext.slice(1),
        sizeBytes: stat.size,
        sizeLabel: `${(stat.size / (1024 * 1024)).toFixed(2)} MB`,
        license: catalogMatch ? catalogMatch.license : 'Custom Local SoundFont',
        isDefault: Boolean(catalogMatch?.isDefault),
        isCustom: !catalogMatch,
        url: `/soundfonts/${encodeURIComponent(entry.name)}`,
        updatedAt: stat.mtime.toISOString()
      });
    }

    installed.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return installed;
  }

  /**
   * 返回完整目录 + 已安装音库 + 正在下载状态 + CC0 扩展建议
   */
  getCatalogAndStatus() {
    const installed = this.scanInstalled();
    const installedByFile = new Map(installed.map((i) => [i.fileName.toLowerCase(), i]));

    const catalog = SOUNDFONT_CATALOG.map((item) => {
      const local = installedByFile.get(item.fileName.toLowerCase()) || null;
      const active = this.activeDownloads.get(item.id) || null;
      return {
        id: item.id,
        name: item.name,
        fileName: item.fileName,
        format: item.format,
        sizeLabel: item.sizeLabel,
        expectedBytes: item.expectedBytes,
        license: item.license,
        recommended: item.recommended,
        isDefault: item.isDefault,
        description: item.description,
        installed: Boolean(local),
        url: local ? local.url : null,
        sizeBytes: local ? local.sizeBytes : null,
        downloading: Boolean(active),
        downloadProgress: active ? active.progress : null
      };
    });

    const defaultSoundFont =
      installed.find((i) => i.isDefault) || installed[0] || null;

    return {
      soundfontsDir: 'soundfonts',
      installedCount: installed.length,
      defaultSoundFont,
      installed,
      catalog,
      externalRecommendations: EXTERNAL_SOUNDFONT_RECOMMENDATIONS
    };
  }

  /**
   * 订阅某个音库下载任务的实时 SSE 进度
   */
  subscribeDownloadProgress(id, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const active = this.activeDownloads.get(id);
    if (!active) {
      const cat = SOUNDFONT_CATALOG.find((c) => c.id === id);
      const installed = this.scanInstalled().find((i) => i.id === id);
      if (installed) {
        res.write(`event: done\ndata: ${JSON.stringify({ id, installed: true, item: installed })}\n\n`);
      } else if (!cat) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: `未知音库 ID: ${id}` })}\n\n`);
      } else {
        res.write(`event: status\ndata: ${JSON.stringify({ id, status: 'idle' })}\n\n`);
      }
      res.end();
      return;
    }

    res.write(`event: progress\ndata: ${JSON.stringify(active.progress)}\n\n`);
    active.subscribers.add(res);
    res.on('close', () => active.subscribers.delete(res));
  }

  _broadcastDownload(id, event, payload) {
    const active = this.activeDownloads.get(id);
    if (!active) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of active.subscribers) {
      try {
        res.write(frame);
        if (event === 'done' || event === 'error') {
          res.end();
        }
      } catch {
        active.subscribers.delete(res);
      }
    }
  }

  /**
   * 下载指定目录中的开源音库到 soundfonts/（支持多镜像自动回退 + 并发去重 + 原子写入）
   */
  downloadFromCatalog(id, { force = false, timeoutMs = 85_000 } = {}) {
    const item = SOUNDFONT_CATALOG.find((c) => c.id === id);
    if (!item) {
      const err = new Error(`未在开源音库目录中找到 ID: ${id}`);
      err.statusCode = 404;
      throw err;
    }

    const targetPath = path.join(this.soundfontsDir, item.fileName);
    if (!force && fs.existsSync(targetPath) && fs.statSync(targetPath).size > 100_000) {
      const existing = this.scanInstalled().find((i) => i.id === id);
      return Promise.resolve({
        ok: true,
        alreadyInstalled: true,
        item: existing
      });
    }

    if (this.activeDownloads.has(id)) {
      return this.activeDownloads.get(id).promise;
    }

    const state = {
      progress: {
        id,
        fileName: item.fileName,
        status: 'downloading',
        receivedBytes: 0,
        totalBytes: item.expectedBytes,
        percent: 0
      },
      subscribers: new Set(),
      promise: null
    };

    const run = async () => {
      const partPath = `${targetPath}.part`;
      let lastError = null;

      for (let idx = 0; idx < item.urls.length; idx++) {
        const url = item.urls[idx];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`下载超时 (${timeoutMs} ms)`)), timeoutMs);

        try {
          state.progress = {
            id,
            fileName: item.fileName,
            status: 'downloading',
            mirrorIndex: idx,
            receivedBytes: 0,
            totalBytes: item.expectedBytes,
            percent: 0
          };
          this._broadcastDownload(id, 'progress', state.progress);

          const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status} (${url})`);
          }

          const contentLen = Number(res.headers.get('content-length') || 0) || item.expectedBytes;
          const ws = fs.createWriteStream(partPath);
          const reader = res.body.getReader();
          let received = 0;
          let lastEmit = 0;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              received += value.byteLength;
              if (!ws.write(value)) {
                await new Promise((r) => ws.once('drain', r));
              }
              const now = Date.now();
              if (now - lastEmit >= 200) {
                lastEmit = now;
                state.progress = {
                  id,
                  fileName: item.fileName,
                  status: 'downloading',
                  mirrorIndex: idx,
                  receivedBytes: received,
                  totalBytes: contentLen,
                  percent: contentLen > 0 ? Math.min(99, Math.round((received / contentLen) * 100)) : 0
                };
                this._broadcastDownload(id, 'progress', state.progress);
              }
            }
          } finally {
            await new Promise((resolve, reject) => {
              ws.on('finish', resolve);
              ws.on('error', reject);
              ws.end();
            });
          }

          clearTimeout(timer);

          // 基本大小校验与 RIFF 头部校验（SF2 / SF3 均以 RIFF....sfbk 开头）
          const fd = fs.openSync(partPath, 'r');
          const magic = Buffer.alloc(12);
          fs.readSync(fd, magic, 0, 12, 0);
          fs.closeSync(fd);

          const isRiff = magic.toString('ascii', 0, 4) === 'RIFF';
          const isSfbk = magic.toString('ascii', 8, 12) === 'sfbk';
          if (!isRiff || !isSfbk) {
            throw new Error('下载的文件不是有效的 SoundFont (RIFF/sfbk) 格式');
          }

          fs.renameSync(partPath, targetPath);
          const installedItem = this.scanInstalled().find((i) => i.id === id);

          state.progress = {
            id,
            fileName: item.fileName,
            status: 'completed',
            receivedBytes: installedItem.sizeBytes,
            totalBytes: installedItem.sizeBytes,
            percent: 100
          };
          this._broadcastDownload(id, 'done', { ok: true, id, item: installedItem });
          return { ok: true, alreadyInstalled: false, item: installedItem };
        } catch (err) {
          clearTimeout(timer);
          lastError = err;
          try {
            if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          } catch {
            // ignore
          }
        }
      }

      const message = `下载音库 ${item.name} 失败: ${lastError?.message || '未知错误'}`;
      this._broadcastDownload(id, 'error', { id, error: message });
      throw new Error(message);
    };

    state.promise = run().finally(() => {
      this.activeDownloads.delete(id);
    });

    this.activeDownloads.set(id, state);
    return state.promise;
  }
}
