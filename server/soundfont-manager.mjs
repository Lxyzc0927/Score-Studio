/**
 * 开源多乐器 SoundFont (SF2 / SF3) 音库管理器
 * - 内置经 HTTP 200 实测验证的开源 GM 128 音库目录（自动剔除死链）
 * - 自动扫描 soundfonts/ 目录下全部 .sf2 / .sf3 文件（包含用户自行放入的 Salamander / VSCO 2 CE 等自定义音库）
 * - 支持多镜像回退流式下载、并发去重、原子落盘（*.part -> rename）及 SSE 实时下载进度推送
 */

import fs from 'node:fs';
import path from 'node:path';

export const SYNTH_PRESETS = {
  soundfont: null,
  count: 1,
  presets: [
    {
      bank: 0,
      program: 0,
      name: 'Astra Harmonic Synth',
      cnName: '内置谐波合成器',
      displayName: '内置谐波合成器 · Astra Harmonic Synth',
      shortLabel: '内置谐波合成器',
      group: '内置合成器',
      isPercussion: false,
      isNativeFl: false,
      value: 'sf:0:0'
    }
  ]
};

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

const LOCAL_BRIDGE_META = {};

// GM 0..127 常用中文名对照（用于双语搜索与友好显示）
const GM_CN_NAMES = {
  0: '音乐会三角钢琴', 1: '明亮原声钢琴', 2: '电三角钢琴', 3: '酒吧钢琴',
  4: '罗德斯电钢琴', 5: '合唱电钢琴', 6: '羽管键琴', 7: '击弦古钢琴',
  8: '钢片琴', 9: '钟琴', 10: '八音盒', 11: '颤音琴',
  12: '马林巴', 13: '木琴', 14: '管钟', 15: '扬琴',
  16: '拉杆风琴', 17: '打击风琴', 18: '摇滚风琴', 19: '教堂管风琴',
  20: '簧风琴', 21: '手风琴', 22: '口琴', 23: '探戈手风琴',
  24: '古典尼龙弦吉他', 25: '原声钢弦吉他', 26: '爵士电吉他', 27: '清音电吉他',
  28: '闷音电吉他', 29: '过载电吉他', 30: '失真电吉他', 31: '吉他泛音',
  32: '原声低音贝斯', 33: '指弹电贝斯', 34: '拨片电贝斯', 35: '无品贝斯',
  36: '击弦贝斯 1', 37: '击弦贝斯 2', 38: '合成贝斯 1', 39: '合成贝斯 2',
  40: '独奏小提琴', 41: '中提琴', 42: '大提琴', 43: '低音提琴',
  44: '弦乐颤音', 45: '弦乐拨奏', 46: '管弦乐竖琴', 47: '定音鼓',
  48: '管弦乐弦乐群 1', 49: '管弦乐弦乐群 2', 50: '合成弦乐 1', 51: '合成弦乐 2',
  52: '人声合唱 Ahh', 53: '人声合唱 Ooh', 54: '合成人声', 55: '管弦齐奏',
  56: '小号', 57: '长号', 58: '大号', 59: '弱音小号',
  60: '圆号', 61: '铜管群', 62: '合成铜管 1', 63: '合成铜管 2',
  64: '高音萨克斯', 65: '中音萨克斯', 66: '次中音萨克斯', 67: '上低音萨克斯',
  68: '双簧管', 69: '英国管', 70: '巴松管', 71: '单簧管',
  72: '短笛', 73: '长笛', 74: '竖笛', 75: '排箫 / 木管群',
  76: '吹瓶笛', 77: '尺八', 78: '爱尔兰哨笛', 79: '陶笛',
  80: '方波主音', 81: '锯齿波主音', 82: '汽笛主音', 83: '气息主音',
  88: '新时代氛围', 89: '温暖铺底', 91: '人声合唱垫底', 92: '弓弦氛围',
  98: '水晶钟音', 105: '班卓琴', 107: '古筝 / 十三弦筝', 110: '民族提琴',
  114: '钢鼓', 115: '木鱼', 116: '太鼓'
};

// FL 工程原配音色（Kontakt 8 真声多采样 + DirectWave + FLP 校准实录管弦）
const FL_PROJECT_CN = {
  'K8 Piano Uno': 'Kontakt 8 · Piano Uno 原声钢琴',
  'K8 Sordino Vln': 'Kontakt 8 · 弱音小提琴群',
  'K8 Luminous Chr': 'Kontakt 8 · 圣咏混声合唱',
  'FL Strings Inner': 'FL 工程 · 内声部弦乐 (DirectWave)',
  'FL Choir Soprano': 'FL 工程 · 女高音合唱 Ahh',
  'FL Felt Piano': 'FL 工程 · 羊毛毡柔音钢琴',
  'FL Glass Crystal': 'FL 工程 · 水晶玻璃钟琴',
  'FL Arco Strings': 'FL 工程 · 弓弦弦乐群',
  'FL Upper Divisi': 'FL 工程 · 高音分部弦乐',
  'FL Cello Bass': 'FL 工程 · 校准大提琴',
  'FL Double Bass': 'FL 工程 · 校准低音提琴',
  'FL Concert Harp': 'FL 工程 · 音乐会竖琴',
  'FL French Horn': 'FL 工程 · 校准圆号',
  'FL Oboe': 'FL 工程 · 校准双簧管',
  'FL Bassoon': 'FL 工程 · 校准巴松',
  'FL Clarinet': 'FL 工程 · 校准单簧管',
  'FL Flute': 'FL 工程 · 校准长笛',
  'FL Wind Ensemble': 'FL 工程 · 校准木管合奏',
  'FL Tin Whistle': 'FL 工程 · 凯尔特哨笛 (4层实录)'
};

// FL Studio 2026 原厂 26 套乐器的中文说明
const FL_NATIVE_CN = {
  'FL Close Grand': 'FL 近场三角钢琴',
  'FL Stage Grand': 'FL 舞台三角钢琴',
  'FL Grand Piano': 'FL 经典三角钢琴',
  'FL Rhodes': 'FL 罗德斯电钢',
  'FL Electric': 'FL 电钢琴',
  'FL Classical Gtr': 'FL 古典尼龙吉他',
  'FL Piezo Guitar': 'FL 压电原声吉他',
  'FL Jazz Guitar': 'FL 爵士吉他',
  'FL Strat Pos A': 'FL Strat 电吉他 A',
  'FL Strat Pos B': 'FL Strat 电吉他 B',
  'FL Strat Mute': 'FL Strat 闷音吉他',
  'FL Pignose Gtr': 'FL Pignose 过载吉他',
  'FL Picked Humb': 'FL 双线圈失真吉他',
  'FL Strat Tremelo': 'FL Strat 颤音吉他',
  'FL Acoustic Bass': 'FL 原声木贝斯',
  'FL Ibanez Bass': 'FL Ibanez 电贝斯',
  'FL Classic 80': 'FL Classic 80 贝斯',
  'FL Temptated Bass': 'FL 无品贝斯',
  'FL Slap Bass': 'FL 击弦贝斯',
  'FL Strings Solo': 'FL 独奏弦乐',
  'FL Strings Sect': 'FL 管弦乐弦乐群',
  'FL STR Ensemble': 'FL 弦乐合奏 (SF2)',
  'FL Choir Ahh': 'FL 女声合唱 Ahh',
  'FL Choir Ooh': 'FL 人声合唱 Ooh',
  'FL Brass Section': 'FL 管弦乐铜管群',
  'FL Woodwind Sect': 'FL 管弦乐木管群'
};

function classifyPresetGroup(bank, program, name, isNativeFl, isFlProject) {
  if (isFlProject) return 'FL 工程原配音色（Kontakt 8 + 实录管弦）';
  if (isNativeFl) return 'FL Studio 2026 原厂直出';
  if (bank === 128) return '打击乐与鼓组';
  if (bank > 0) return `扩展音色 Bank ${bank}`;
  if (program <= 7) return '钢琴与键盘';
  if (program <= 15) return '色彩打击乐';
  if (program <= 23) return '风琴与手风琴';
  if (program <= 31) return '吉他与拨弦';
  if (program <= 39) return '贝斯';
  if (program <= 55) return '弦乐与合唱';
  if (program <= 63) return '铜管';
  if (program <= 79) return '木管与哨笛';
  if (program <= 103) return '合成音色与氛围';
  return '民族与特殊乐器';
}

function parseSfPhdrPresets(filePath) {
  const buf = fs.readFileSync(filePath);
  function findChunk(start, end, target) {
    let p = start;
    while (p + 8 <= end) {
      const id = buf.toString('ascii', p, p + 4);
      const sz = buf.readUInt32LE(p + 4);
      if (id === target) return { off: p + 8, sz };
      if (id === 'RIFF' || id === 'LIST') {
        const r = findChunk(p + 12, Math.min(end, p + 8 + sz), target);
        if (r) return r;
      }
      p += 8 + sz + (sz % 2);
    }
    return null;
  }
  const phdr = findChunk(0, buf.length, 'phdr');
  if (!phdr || phdr.sz < 76) return [];

  const presets = [];
  for (let i = 0; i + 38 <= phdr.sz - 38; i += 38) {
    const o = phdr.off + i;
    const raw = buf.subarray(o, o + 20);
    const z = raw.indexOf(0);
    const name = raw.subarray(0, z >= 0 ? z : 20).toString('latin1').trim();
    const program = buf.readUInt16LE(o + 20);
    const bank = buf.readUInt16LE(o + 22);
    if (!name || name === 'EOP') continue;
    const isPercussion = bank === 128;
    const isFlProject = Boolean(FL_PROJECT_CN[name]);
    const isNativeFl = Boolean(FL_NATIVE_CN[name]);
    const cnName = isFlProject
      ? FL_PROJECT_CN[name]
      : isNativeFl
      ? FL_NATIVE_CN[name]
      : isPercussion
      ? (program === 0 ? '标准爵士鼓组' : `鼓组 #${program}`)
      : bank === 0
      ? (GM_CN_NAMES[program] || '')
      : '';
    const group = classifyPresetGroup(bank, program, name, isNativeFl, isFlProject);
    presets.push({
      bank,
      program,
      name,
      cnName,
      displayName: cnName ? `${cnName} · ${name}` : name,
      shortLabel: isFlProject ? cnName.replace(/^FL 工程\s*·\s*/, '') : (isNativeFl ? cnName : (cnName || name)),
      group,
      isPercussion,
      isFlProject,
      isNativeFl,
      value: isPercussion ? `perc:${program}` : `sf:${bank}:${program}`
    });
  }

  // 排序：FL 工程原配置顶 -> FL 原厂置顶 -> Bank 0 (0..127) -> 扩展 Bank -> 鼓组 Bank 128
  presets.sort((a, b) => {
    if (a.isFlProject !== b.isFlProject) return a.isFlProject ? -1 : 1;
    if (a.isNativeFl !== b.isNativeFl) return a.isNativeFl ? -1 : 1;
    if (a.isPercussion !== b.isPercussion) return a.isPercussion ? 1 : -1;
    if (a.bank !== b.bank) return a.bank - b.bank;
    return a.program - b.program;
  });

  return presets;
}

export class SoundFontManager {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.soundfontsDir = path.join(rootDir, 'soundfonts');
    fs.mkdirSync(this.soundfontsDir, { recursive: true });

    /** @type {Map<string, { promise: Promise<object>, progress: object, subscribers: Set<import('node:http').ServerResponse> }>} */
    this.activeDownloads = new Map();
    /** @type {Map<string, { mtimeMs: number, size: number, presets: Array<object> }>} */
    this._presetCache = new Map();
  }

  /**
   * 读取指定已安装 SoundFont (.sf2 / .sf3) 内部的全部真实预置乐器（按 mtime + size 缓存）
   */
  getSoundFontPresets(fileOrId) {
    const installed = this.scanInstalled();
    const target = String(fileOrId || '').trim();
    const match =
      installed.find(
        (s) =>
          s.fileName.toLowerCase() === target.toLowerCase() ||
          s.id.toLowerCase() === target.toLowerCase() ||
          s.url === target
      ) || null;

    if (!match) {
      return null;
    }

    const fullPath = path.join(this.soundfontsDir, match.fileName);
    const stat = fs.statSync(fullPath);
    const cached = this._presetCache.get(match.fileName);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return {
        soundfont: match,
        count: cached.presets.length,
        presets: cached.presets
      };
    }

    const presets = parseSfPhdrPresets(fullPath);
    this._presetCache.set(match.fileName, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      presets
    });
    return {
      soundfont: match,
      count: presets.length,
      presets
    };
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
      const bridgeMatch = LOCAL_BRIDGE_META[entry.name.toLowerCase()] || null;

      installed.push({
        id:
          catalogMatch?.id ||
          bridgeMatch?.id ||
          `custom-${entry.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
        name:
          catalogMatch?.name ||
          bridgeMatch?.name ||
          entry.name.replace(/\.(sf2|sf3)$/i, ''),
        fileName: entry.name,
        format: ext.slice(1),
        sizeBytes: stat.size,
        sizeLabel: `${(stat.size / (1024 * 1024)).toFixed(2)} MB`,
        license: catalogMatch?.license || bridgeMatch?.license || 'Custom Local SoundFont',
        source: bridgeMatch?.source || (catalogMatch ? 'catalog' : 'custom'),
        isDefault: Boolean(catalogMatch?.isDefault || bridgeMatch?.preferDefault),
        preferDefault: Boolean(bridgeMatch?.preferDefault),
        priority: Number(bridgeMatch?.priority || 0),
        isCustom: !catalogMatch && !bridgeMatch,
        url: `/soundfonts/${encodeURIComponent(entry.name)}`,
        updatedAt: stat.mtime.toISOString()
      });
    }

    installed.sort((a, b) => {
      if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
      if (Boolean(a.preferDefault) !== Boolean(b.preferDefault)) return a.preferDefault ? -1 : 1;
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
      installed.find((i) => i.preferDefault) ||
      installed.find((i) => i.isDefault) ||
      installed[0] ||
      null;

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
