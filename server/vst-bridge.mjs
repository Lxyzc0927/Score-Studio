/**
 * Astra Score Studio — 本地无头 VST3 / Kontakt 8 宿主桥接管理器（免开 FL Studio 直出真声）
 *
 * - 懒启动持久化 Python 音频守护进程 scripts/vst_host.py（pedalboard + sounddevice 512 采样低延迟直出）
 * - 支持直接托管本机 Kontakt 8.vst3、Ample Guitar M Lite (AGML.vst3)、Ample Bass P Lite (ABPL.vst3)
 * - 自动扫描本机全部 Kontakt 音色库（The Free Orchestra / Kontakt Factory Selection 2 / Krimh Drums Free / Piano Uno）
 *   以及已缓存的 .k8state 零窗口无头即刻直出预设，并支持「打开 Kontakt 8 窗口任选音色 -> 关闭自动收藏为永久直出预设」
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EnsembleMixer } from './ensemble.mjs';

const VST3_CANDIDATES = {
  kontakt8: {
    id: 'kontakt8',
    bankId: 'vst:kontakt8',
    name: 'Kontakt 8 (本机 VST3 · 免开 FL Studio)',
    shortName: 'Kontakt 8',
    vendor: 'Native Instruments',
    filePath: 'C:\\Program Files\\Common Files\\VST3\\Kontakt 8.vst3',
    standaloneExe: 'C:\\Program Files\\Native Instruments\\Kontakt 8\\Kontakt 8.exe'
  },
  agml: {
    id: 'agml',
    bankId: 'vst:agml',
    name: 'Ample Guitar M Lite (本机 VST3 · 免开 FL)',
    shortName: 'Ample Guitar M Lite',
    vendor: 'Ample Sound',
    filePath: 'C:\\Program Files\\Common Files\\VST3\\AGML.vst3\\Contents\\x86_64-win\\AGML.vst3'
  },
  abpl: {
    id: 'abpl',
    bankId: 'vst:abpl',
    name: 'Ample Bass P Lite (本机 VST3 · 免开 FL)',
    shortName: 'Ample Bass P Lite',
    vendor: 'Ample Sound',
    filePath: 'C:\\Program Files\\Common Files\\VST3\\ABPL.vst3\\Contents\\x86_64-win\\ABPL.vst3'
  }
};

const AMPLE_PRESET_CONFIG = {
  agml: {
    dir: 'C:\\ProgramData\\Ample Sound\\AGML\\Presets4',
    ext: '.agmlstate',
    program: 25,
    group: 'Ample Guitar M Lite · 官方预设（Martin D-41）',
    library: 'Ample Guitar M Lite',
    cnMap: {
      default: '马丁 D-41 默认原声吉他',
      'all in best': '马丁吉他 · 全能均衡',
      'blues ag': '马丁吉他 · 布鲁斯原声',
      'blues ag(mute)': '马丁吉他 · 布鲁斯闷音',
      'bypass fxs': '马丁吉他 · 纯干声（关闭效果器）',
      'dear ben': '马丁吉他 · 抒情指弹 (Dear Ben)',
      'prairie wind': '马丁吉他 · 草原清风',
      return: '马丁吉他 · 温润回响 (Return)',
      'rock-em-85': '马丁吉他 · 摇滚扫弦 Em',
      'the leaf boat': '马丁吉他 · 一叶轻舟'
    }
  },
  abpl: {
    dir: 'C:\\ProgramData\\Ample Sound\\ABPL\\Presets4',
    ext: '.abplstate',
    program: 33,
    group: 'Ample Bass P Lite · 官方预设（Fender Precision）',
    library: 'Ample Bass P Lite',
    cnMap: {
      default: '精密电贝司 · 默认音色',
      'mellow di': '精密电贝司 · 温暖 DI 直录',
      'funk line cm': '精密电贝司 · 放克律动 Cm',
      'rock line em': '精密电贝司 · 摇滚贝司 Em',
      'blues line g': '精密电贝司 · 布鲁斯贝司 G',
      'mute g': '精密电贝司 · 闷音贝司 G',
      'by the way': '精密电贝司 · 流行朋克 (By the Way)',
      'pentatonica groove': '精密电贝司 · 五声音阶律动',
      'pentatonica groove 2': '精密电贝司 · 五声音阶律动 2',
      'prison break': '精密电贝司 · 紧张脉冲 (Prison Break)',
      'bypass fxs': '精密电贝司 · 纯干声（关闭效果器）'
    }
  }
};

const KONTAKT_LIBRARY_ROOTS = [
  {
    id: 'tfo',
    name: 'The Free Orchestra',
    groupPrefix: 'Kontakt · The Free Orchestra',
    dir: 'C:\\Users\\Public\\Documents\\The Free Orchestra\\Snapshots',
    exts: new Set(['.nksn'])
  },
  {
    id: 'piano-uno',
    name: 'Piano Uno',
    groupPrefix: 'Kontakt · Piano Uno',
    dir: 'C:\\Program Files\\Common Files\\Native Instruments\\Kontakt 8\\Content\\Presets\\Piano Uno\\Instruments',
    exts: new Set(['.nki'])
  },
  {
    id: 'kfs2-inst',
    name: 'Kontakt Factory Selection 2',
    groupPrefix: 'Kontakt · Factory Selection 2',
    dir: 'C:\\Users\\Public\\Documents\\Kontakt Factory Selection 2 Library\\Instruments',
    exts: new Set(['.nki'])
  },
  {
    id: 'kfs2-multi',
    name: 'Kontakt Factory Selection 2 Multis',
    groupPrefix: 'Kontakt · Factory Selection 2 合奏',
    dir: 'C:\\Users\\Public\\Documents\\Kontakt Factory Selection 2 Library\\Multis',
    exts: new Set(['.nkm'])
  },
  {
    id: 'krimh',
    name: 'Krimh Drums Free',
    groupPrefix: 'Kontakt · Krimh Drums Free',
    dir: 'C:\\Users\\Public\\Documents\\Krimh Drums Free\\Instruments',
    exts: new Set(['.nki'])
  }
];

const KONTAKT_CN_HINTS = [
  [/luminous choir/i, '圣咏混声合唱'],
  [/sordino violins/i, '弱音小提琴群'],
  [/short strings/i, '短弓弦乐群'],
  [/symphonic strings/i, '交响弦乐群'],
  [/heroic horns/i, '英雄圆号'],
  [/wild winds/i, '灵动木管'],
  [/bombastic basses/i, '磅礴低音提琴'],
  [/organ mystique/i, '神秘管风琴'],
  [/power strike/i, '重击管弦打击乐'],
  [/tutti hits/i, '交响全奏强击'],
  [/pandora bursts/i, '潘多拉铜管爆发'],
  [/dystopian drones/i, '暗黑电影铺底'],
  [/ghostly clusters/i, '幽灵弦乐音簇'],
  [/glockenspiel/i, '钟琴'],
  [/harp/i, '竖琴'],
  [/celesta/i, '钢片琴'],
  [/piano uno\s*-\s*bright/i, 'Piano Uno 明亮原声钢琴'],
  [/piano uno\s*-\s*celestial/i, 'Piano Uno 空灵天籁钢琴'],
  [/piano uno\s*-\s*concert/i, 'Piano Uno 音乐会大钢琴'],
  [/piano uno\s*-\s*dark/i, 'Piano Uno 深沉柔和钢琴'],
  [/piano uno\s*-\s*outer space/i, 'Piano Uno 星际氛围钢琴'],
  [/^piano uno$/i, 'Piano Uno 原声钢琴'],
  [/ragtime piano/i, '拉格泰姆立式钢琴'],
  [/seaside piano/i, '海滨钢琴合奏'],
  [/mark ii classic/i, '经典电钢琴 Mark II'],
  [/clavinet/i, '击弦古钢琴'],
  [/jazz organ/i, '爵士风琴'],
  [/jazz guitar/i, '爵士吉他'],
  [/rock guitar/i, '摇滚电吉他'],
  [/acoustic fingered 12/i, '12弦指弹木吉他'],
  [/classic bass/i, '经典电贝司'],
  [/funk bass/i, '放克贝司'],
  [/upright bass/i, '原声立式贝司'],
  [/trumpet mute/i, '弱音小号'],
  [/shakuhachi/i, '尺八'],
  [/duduk/i, '杜读管'],
  [/persian ney/i, '波斯奈伊笛'],
  [/oud/i, '乌德琴'],
  [/pipes \(uilleann\)/i, '爱尔兰风笛'],
  [/african shakers/i, '非洲沙锤'],
  [/ominous lows/i, '暗沉低音管弦'],
  [/pandora panic/i, '潘多拉紧迫惊悚'],
  [/tongue in cheek/i, '诙谐俏皮拨奏'],
  [/wretched risers/i, '电影渐强推升'],
  [/a sign of hope/i, '希望之光合奏'],
  [/bloodtrail/i, '悬疑史诗合奏'],
  [/braving the waves/i, '破浪交响合奏'],
  [/climbing the tree/i, '林间跃动合奏'],
  [/curious birds/i, '灵鸟轻鸣合奏'],
  [/dancing daggers/i, '利刃狂舞合奏'],
  [/haunting holos/i, '幽影全息合奏'],
  [/resistance/i, '史诗抗争合奏'],
  [/stardust/i, '星尘梦幻合奏'],
  [/transylvanian teeth/i, '暗夜哥特合奏'],
  [/kroboto.*kidi/i, '西非手鼓组'],
  [/street knowledge kit/i, '街头嘻哈鼓组'],
  [/colour\s*-\s*fever/i, '电子律动 · Fever'],
  [/colour\s*-\s*lethal/i, '电子律动 · Lethal'],
  [/distorted\s*-\s*neo/i, '失真节拍 · Neo'],
  [/distorted\s*-\s*sunset/i, '失真节拍 · Sunset'],
  [/arp\s*-\s*creamy drops/i, '柔滑琶音合成器'],
  [/bass\s*-\s*monster/i, '重低音合成贝司'],
  [/bass\s*-\s*pure pulse/i, '脉冲合成贝司'],
  [/kit\s*-\s*april fools/i, '电子鼓组 · April Fools'],
  [/kit\s*-\s*suburban/i, '电子鼓组 · Suburban'],
  [/kit\s*-\s*ultraviolet/i, '电子鼓组 · Ultraviolet'],
  [/lead\s*-\s*hard'n dirty/i, '粗砺合成主音'],
  [/lead\s*-\s*retro mono/i, '复古单音合成主音'],
  [/mallet\s*-\s*startup/i, '清脆电子敲击键琴'],
  [/pad\s*-\s*bowgart/i, '弦乐感氛围铺底'],
  [/pad\s*-\s*chrystal/i, '水晶氛围铺底'],
  [/pad\s*-\s*lesotho/i, '宽广温暖铺底'],
  [/pad\s*-\s*noir/i, '暗调电影铺底'],
  [/seq\s*-\s*fm melodies/i, 'FM 旋律音序合成器'],
  [/soundscapes\s*-\s*polarisation/i, '极光声景氛围'],
  [/contemp analog\s*-\s*melody/i, '现代模拟旋律合成器'],
  [/contemp analog\s*-\s*sub bass/i, '现代模拟超低音贝司'],
  [/contemp digital\s*-\s*phuture bell/i, '未来数字钟琴'],
  [/drum machines\s*-\s*606/i, '复古鼓机 TR-606'],
  [/drum machines\s*-\s*cr-78/i, '复古鼓机 CR-78'],
  [/drum machines\s*-\s*drumtraks/i, '复古鼓机 DrumTraks'],
  [/f 100\s*-\s*flutes/i, '复古磁带长笛'],
  [/fm\s*-\s*lately bass/i, '经典 FM Lately 贝司'],
  [/micro\s*-\s*angry wavetables/i, '波表合成器'],
  [/mini\s*-\s*lead 14/i, '复古 Mini 合成主音'],
  [/piano\s*-\s*ep10/i, '复古电钢琴 EP10'],
  [/string melody\s*-\s*orchestra/i, '复古模拟弦乐合奏'],
  [/toys\s*-\s*rapman drum kit/i, '复古玩具鼓机'],
  [/toys\s*-\s*rapman vibraphone/i, '复古玩具颤音琴'],
  [/12 string moments/i, '12弦吉他时光合奏'],
  [/classic electric/i, '经典电钢合奏'],
  [/emerald vibraphone/i, '翡翠颤音琴合奏'],
  [/firefly jazz/i, '萤火虫爵士合奏'],
  [/jassmine plays the shakuhachi/i, '尺八意境合奏'],
  [/lantern/i, '灯笼东方氛围合奏'],
  [/midnight clavi/i, '午夜古钢琴合奏'],
  [/park lead/i, '复古主音合奏'],
  [/pleaser lead/i, '电音主音合奏'],
  [/polar station/i, '极地空间站氛围'],
  [/quiet mallet/i, '静谧马林巴敲击合奏'],
  [/raise your string synth/i, '交响合成弦乐合奏'],
  [/road to oud/i, '丝路乌德琴合奏'],
  [/rock power/i, '摇滚力量合奏'],
  [/say it to my bass/i, '重低音律动合奏'],
  [/skyline organ/i, '天际线风琴合奏'],
  [/stommed arp/i, '节奏琶音合奏'],
  [/the unity chrystal/i, '水晶交响铺底合奏'],
  [/voices in my trumpet/i, '弱音小号人声合奏'],
  [/krimh drums/i, 'Krimh 现代套鼓'],
  [/pop kit/i, '流行爵士鼓组'],
  [/funk kit/i, '放克鼓组']
];

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72) || 'preset';
}

function cleanKontaktLabel(rawName) {
  let s = String(rawName || '').replace(/\.(nki|nkm|nksn)$/i, '').trim();
  // ProjectSAM - TFO 1 - Instr - Luminous Choir -> Luminous Choir
  s = s.replace(/^ProjectSAM\s*-\s*TFO\s*1\s*-\s*(?:Instr|Multi)\s*-\s*/i, '');
  return s.trim();
}

function translateKontaktName(cleanName) {
  for (const [re, cn] of KONTAKT_CN_HINTS) {
    if (re.test(cleanName)) return cn;
  }
  return '';
}

function walkFiles(dirPath, exts) {
  const out = [];
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (exts.has(ext)) out.push(full);
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export class VstBridge {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.ensemble = new EnsembleMixer(this);
    this.hostScriptPath = path.join(rootDir, 'scripts', 'vst_host.py');
    this.captureScriptPath = path.join(rootDir, 'scripts', 'vst_capture_editor.py');
    this.presetsRoot = path.join(rootDir, 'data', 'vst-presets', 'kontakt8');
    this.capturedDir = path.join(this.presetsRoot, 'captured');
    this.manifestPath = path.join(this.presetsRoot, 'manifest.json');

    this.proc = null;
    this.captureProc = null;
    this.readyPromise = null;
    this.reqSeq = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.stdoutBuf = '';

    this.hostRunning = false;
    this.activePluginId = null;
    this.activePresetId = null;
    this.activePresetName = '';
    this.outputDevice = '';
    this.loadingMessage = '';
    this.editorOpen = false;
    this.lastError = '';
    this.volumeGain = 0.85;

    this._catalogCache = null;
    this._catalogCachedAt = 0;
  }

  detectPlugins() {
    const list = [];
    for (const cfg of Object.values(VST3_CANDIDATES)) {
      const installed = fs.existsSync(cfg.filePath);
      list.push({
        ...cfg,
        installed,
        hasStandalone: Boolean(cfg.standaloneExe && fs.existsSync(cfg.standaloneExe))
      });
    }
    return list;
  }

  getBanks() {
    const plugins = this.detectPlugins().filter((p) => p.installed);
    return plugins.map((p) => {
      let presetCount = 1;
      let instantCount = 1;
      let unlinkedCount = 0;
      if (p.id === 'kontakt8') {
        const cat = this.getKontaktPresets();
        presetCount = cat.length;
        instantCount = cat.filter((x) => x.ready).length;
        unlinkedCount = this.getUnlinkedKontaktCount();
      } else if (p.id === 'agml' || p.id === 'abpl') {
        const cat = this.getAmplePresets(p.id);
        presetCount = cat.length;
        instantCount = cat.length;
      }
      return {
        id: p.bankId,
        pluginId: p.id,
        url: p.bankId, // 兼容 #soundfontSelect value 语义
        name: p.name,
        shortName: p.shortName,
        vendor: p.vendor,
        isVst: true,
        presetCount,
        instantCount,
        unlinkedCount,
        sizeLabel:
          p.id === 'kontakt8'
            ? `${instantCount} 套即刻直出${unlinkedCount > 0 ? ` · 另有 ${unlinkedCount} 音色待采集` : ' · 全库已采集'}`
            : `${presetCount} 套官方预设直出`
      };
    });
  }

  getAmplePresets(pluginId) {
    const cfg = AMPLE_PRESET_CONFIG[pluginId];
    if (!cfg) return [];
    const files = walkFiles(cfg.dir, new Set([cfg.ext]));
    const presets = files.map((full) => {
      const rawName = path.basename(full, cfg.ext).trim();
      const key = rawName.toLowerCase();
      const isDefault = key === 'default';
      const id = isDefault ? `${pluginId}-default` : `${pluginId}-${slugify(rawName)}`;
      const cnName = cfg.cnMap[key] || `${pluginId === 'agml' ? 'Ample 木吉他' : 'Ample 电贝司'} · ${rawName}`;
      return {
        value: `vst:${pluginId}:${isDefault ? 'default' : slugify(rawName)}`,
        id,
        pluginId,
        bank: 0,
        program: cfg.program,
        isPercussion: false,
        isVst: true,
        ready: true,
        badge: isDefault ? '默认' : '预设',
        statePath: full,
        name: rawName,
        cnName,
        shortLabel: cnName,
        displayName: `${cnName} · ${rawName}`,
        group: cfg.group,
        library: cfg.library,
        _isDefault: isDefault
      };
    });

    if (!presets.length) {
      return [
        {
          value: `vst:${pluginId}:default`,
          id: `${pluginId}-default`,
          pluginId,
          bank: 0,
          program: cfg.program,
          isPercussion: false,
          isVst: true,
          ready: true,
          badge: 'VST3',
          name: pluginId === 'agml' ? 'Ample Guitar M Lite (Martin D-41)' : 'Ample Bass P Lite (Fender Precision)',
          cnName: pluginId === 'agml' ? 'Ample 马丁原声木吉他' : 'Ample 精密电贝司',
          shortLabel: pluginId === 'agml' ? 'Ample 马丁木吉他' : 'Ample 精密电贝司',
          displayName: pluginId === 'agml' ? 'Ample 马丁原声木吉他 · Martin D-41' : 'Ample 精密电贝司 · Fender Precision',
          group: cfg.group,
          library: cfg.library
        }
      ];
    }

    presets.sort((a, b) => {
      if (a._isDefault !== b._isDefault) return a._isDefault ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return presets.map(({ _isDefault, ...rest }) => rest);
  }

  _readSavedManifest() {
    if (!fs.existsSync(this.manifestPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
      return Array.isArray(parsed?.presets) ? parsed.presets : [];
    } catch {
      return [];
    }
  }

  _readCapturedIndex() {
    const idxPath = path.join(this.capturedDir, 'index.json');
    if (!fs.existsSync(idxPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return Array.isArray(parsed?.presets) ? parsed.presets : [];
    } catch {
      return [];
    }
  }

  _writeSavedManifest(presets) {
    fs.mkdirSync(this.presetsRoot, { recursive: true });
    fs.writeFileSync(this.manifestPath, JSON.stringify({ presets }, null, 2), 'utf8');
    this._catalogCache = null;
  }

  getDiskKontaktLibraryCount() {
    if (this._diskLibCount != null && Date.now() - this._diskLibCountAt < 30_000) {
      return this._diskLibCount;
    }
    let total = 0;
    for (const lib of KONTAKT_LIBRARY_ROOTS) {
      total += walkFiles(lib.dir, lib.exts).length;
    }
    this._diskLibCount = total;
    this._diskLibCountAt = Date.now();
    return total;
  }

  getUnlinkedKontaktCount() {
    const total = this.getDiskKontaktLibraryCount();
    const capturedIdx = this._readCapturedIndex();
    let capturedValid = 0;
    for (const item of capturedIdx) {
      const full = path.join(this.capturedDir, item.stateFile || '');
      if (item.stateFile && fs.existsSync(full) && fs.statSync(full).size > 8000) {
        capturedValid++;
      }
    }
    return Math.max(0, total - capturedValid);
  }

  getKontaktPresets({ force = false } = {}) {
    if (!force && this._catalogCache && Date.now() - this._catalogCachedAt < 8000) {
      return this._catalogCache;
    }

    const presets = [];
    const seenIds = new Set();
    const seenStateFiles = new Set();
    const seenCleanNames = new Set();

    // 1. 优先加载已全量采集并写入 captured/index.json 的本机 Kontakt 8 官方库音色（按库分组）
    const capturedEntries = this._readCapturedIndex();
    for (const item of capturedEntries) {
      if (!item.stateFile) continue;
      const absState = path.join(this.capturedDir, item.stateFile);
      if (!fs.existsSync(absState)) continue;
      const st = fs.statSync(absState);
      if (st.size < 6000) continue;
      const id = item.id || `k8cap-${slugify(item.name || item.stateFile)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seenStateFiles.add(absState.toLowerCase());

      const clean = cleanKontaktLabel(item.name || path.basename(item.stateFile, '.k8state'));
      seenCleanNames.add(clean.toLowerCase());
      const cnHint = translateKontaktName(clean);
      const cnName = cnHint || clean;
      presets.push({
        value: `vst:kontakt8:${id}`,
        id,
        pluginId: 'kontakt8',
        bank: 0,
        program: 0,
        isPercussion: /drum|kit|perc|shaker|kroboto|strike|hits/i.test(`${clean} ${item.group || ''}`),
        isVst: true,
        ready: true,
        badge: '直出',
        statePath: absState,
        filePath: item.sourceFile || '',
        name: clean,
        cnName,
        shortLabel: cnHint || clean,
        displayName: cnHint ? `${cnHint} · ${clean}` : clean,
        group: item.group || `Kontakt · ${item.library || '已采集音色'}`,
        library: item.library || 'Kontakt 8'
      });
    }

    // 2. 补充 manifest.json 中的自定义收藏（自动跳过已包含在全量库中的同名预设，保留用户手工叠加音色）
    const manifestEntries = this._readSavedManifest();
    for (const item of manifestEntries) {
      const absState = path.isAbsolute(item.file || '')
        ? item.file
        : path.join(this.presetsRoot, item.file || '');
      if (!fs.existsSync(absState)) continue;
      const id = item.id || `k8-${slugify(item.name || item.file)}`;
      if (seenIds.has(id) || seenStateFiles.has(absState.toLowerCase())) continue;
      const cleanName = cleanKontaktLabel(item.name || '');
      if (cleanName && seenCleanNames.has(cleanName.toLowerCase())) continue;
      seenIds.add(id);
      seenStateFiles.add(absState.toLowerCase());

      const cn = item.cnName || item.name || id;
      const en = item.name || cn;
      presets.push({
        value: `vst:kontakt8:${id}`,
        id,
        pluginId: 'kontakt8',
        bank: 0,
        program: 0,
        isPercussion: /drum|kit/i.test(`${cn} ${en}`),
        isVst: true,
        ready: true,
        badge: '直出',
        statePath: absState,
        filePath: item.sourceFile || '',
        name: en,
        cnName: cn,
        shortLabel: cn.replace(/^Kontakt 8\s*·\s*/i, ''),
        displayName: `${cn}${en && en !== cn ? ` · ${en}` : ''}`,
        group: item.group || 'Kontakt 8 · 收藏音色',
        library: item.library || 'Kontakt 8'
      });
    }

    // 3. 兜底扫描 captured/ 目录下未登记到 index.json 的 .k8state 文件
    if (fs.existsSync(this.capturedDir)) {
      const capturedFiles = walkFiles(this.capturedDir, new Set(['.k8state']));
      for (const full of capturedFiles) {
        if (seenStateFiles.has(full.toLowerCase())) continue;
        const base = path.basename(full, '.k8state');
        const id = `k8cap-${slugify(base)}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const clean = cleanKontaktLabel(base.replace(/[-_]+/g, ' '));
        const cnHint = translateKontaktName(clean);
        const cnName = cnHint ? `Kontakt 8 · ${cnHint}` : `Kontakt 8 · ${clean}`;
        presets.push({
          value: `vst:kontakt8:${id}`,
          id,
          pluginId: 'kontakt8',
          bank: 0,
          program: 0,
          isPercussion: /drum|kit|perc/i.test(clean),
          isVst: true,
          ready: true,
          badge: '直出',
          statePath: full,
          filePath: full,
          name: clean,
          cnName,
          shortLabel: cnHint || clean,
          displayName: cnHint ? `${cnName} · ${clean}` : cnName,
          group: 'Kontakt 8 · 已采集直出音色',
          library: '用户采集 (Kontakt 8)'
        });
      }
    }

    this._catalogCache = presets;
    this._catalogCachedAt = Date.now();
    return presets;
  }

  getBankPresets(bankId) {
    const id = String(bankId || '').trim();
    if (id === 'vst:kontakt8' || id === 'kontakt8') {
      const cfg = VST3_CANDIDATES.kontakt8;
      const presets = this.getKontaktPresets();
      const unlinkedLibraryCount = this.getUnlinkedKontaktCount();
      return {
        soundfont: {
          id: cfg.bankId,
          name: cfg.name,
          shortName: cfg.shortName,
          url: cfg.bankId,
          isVst: true
        },
        isVst: true,
        pluginId: 'kontakt8',
        count: presets.length,
        instantCount: presets.filter((p) => p.ready).length,
        unlinkedLibraryCount,
        presets
      };
    }

    if (id === 'vst:agml' || id === 'agml') {
      const cfg = VST3_CANDIDATES.agml;
      const presets = this.getAmplePresets('agml');
      return {
        soundfont: { id: cfg.bankId, name: cfg.name, shortName: cfg.shortName, url: cfg.bankId, isVst: true },
        isVst: true,
        pluginId: 'agml',
        count: presets.length,
        instantCount: presets.length,
        presets
      };
    }

    if (id === 'vst:abpl' || id === 'abpl') {
      const cfg = VST3_CANDIDATES.abpl;
      const presets = this.getAmplePresets('abpl');
      return {
        soundfont: { id: cfg.bankId, name: cfg.name, shortName: cfg.shortName, url: cfg.bankId, isVst: true },
        isVst: true,
        pluginId: 'abpl',
        count: presets.length,
        instantCount: presets.length,
        presets
      };
    }

    return null;
  }

  getStatus() {
    const plugins = this.detectPlugins();
    const kontaktPresets = plugins.find((p) => p.id === 'kontakt8')?.installed ? this.getKontaktPresets() : [];
    return {
      supported: fs.existsSync(this.hostScriptPath),
      running: this.hostRunning,
      ensembleParts: this.ensemble.routes,
      activePluginId: this.activePluginId,
      activePresetId: this.activePresetId,
      activePresetName: this.activePresetName,
      outputDevice: this.outputDevice,
      loadingMessage: this.loadingMessage,
      editorOpen: this.editorOpen,
      lastError: this.lastError,
      plugins,
      banks: this.getBanks(),
      kontaktPresetCount: kontaktPresets.length,
      kontaktInstantCount: kontaktPresets.filter((p) => p.ready).length,
      kontaktLibraryCount: plugins.find((p) => p.id === 'kontakt8')?.installed
        ? this.getUnlinkedKontaktCount()
        : 0
    };
  }

  async ensureHost() {
    if (this.proc && this.hostRunning) return;
    if (this.readyPromise) return this.readyPromise;

    if (!fs.existsSync(this.hostScriptPath)) {
      throw new Error(`缺少本地 VST3 宿主脚本: ${this.hostScriptPath}`);
    }

    this.readyPromise = new Promise((resolve, reject) => {
      const child = spawn('python', ['-u', '-X', 'utf8', this.hostScriptPath], {
        cwd: this.rootDir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      this.proc = child;
      this.stdoutBuf = '';

      let settled = false;
      const bootTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.readyPromise = null;
          reject(new Error('启动本地 VST3 音频宿主超时'));
        }
      }, 15_000);

      child.stdout.on('data', (chunk) => {
        this.stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }

          if (msg.event === 'ready') {
            this.hostRunning = true;
            this.lastError = '';
            if (!settled) {
              settled = true;
              clearTimeout(bootTimer);
              resolve();
            }
            continue;
          }
          if (msg.event === 'fatal') {
            this.lastError = msg.error || 'VST3 宿主启动失败';
            if (!settled) {
              settled = true;
              clearTimeout(bootTimer);
              reject(new Error(this.lastError));
            }
            continue;
          }
          if (msg.event === 'loading') {
            this.loadingMessage = msg.message || '';
            continue;
          }
          if (msg.event === 'editor_opened') {
            this.editorOpen = true;
            continue;
          }
          if (msg.event === 'editor_closed') {
            this.editorOpen = false;
            this._catalogCache = null;
            if (msg.sizeBytes > 0 && msg.savePath) {
              this._onEditorCaptured(msg);
            }
            continue;
          }

          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve(msg);
            else p.reject(new Error(msg.error || 'VST3 宿主命令失败'));
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        const txt = chunk.toString('utf8').trim();
        if (txt) {
          // 仅记录关键错误，忽略 Ample Sound C++ 构造日志
          if (!/^processor (const|dest)$/i.test(txt)) {
            console.info(`[vst-host] ${txt}`);
          }
        }
      });

      child.on('exit', (code) => {
        this.hostRunning = false;
        this.activePluginId = null;
        this.activePresetId = null;
        this.activePresetName = '';
        this.ensemble.clear();
        this.editorOpen = false;
        this.proc = null;
        this.readyPromise = null;
        const err = new Error(`本地 VST3 宿主已退出 (code=${code})`);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          clearTimeout(bootTimer);
          reject(err);
        }
      });

      child.on('error', (err) => {
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          clearTimeout(bootTimer);
          reject(err);
        }
      });
    });

    return this.readyPromise;
  }

  _onEditorCaptured(msg) {
    // 若用户从抽屉自定义保存了新音色（非已映射的 Tier 2 capturePath），追加到 manifest.json
    const savePath = String(msg.savePath || '');
    const presetName = String(msg.presetName || '').trim();
    if (!savePath || !fs.existsSync(savePath)) return;
    if (savePath.startsWith(this.capturedDir)) {
      // Tier 2 目录音色自动晋升为直出，无需写入 manifest
      this._catalogCache = null;
      return;
    }
    const existing = this._readSavedManifest();
    const relFile = path.relative(this.presetsRoot, savePath);
    const id = msg.presetId || `k8-user-${slugify(presetName || path.basename(savePath, '.k8state'))}`;
    const filtered = existing.filter((x) => x.id !== id);
    filtered.unshift({
      id,
      file: relFile,
      name: presetName || path.basename(savePath, '.k8state'),
      cnName: `Kontakt 8 · ${presetName || path.basename(savePath, '.k8state')}`,
      library: '用户收藏 (Kontakt 8)',
      group: 'Kontakt 8 · 即刻直出音色',
      sizeBytes: msg.sizeBytes || 0
    });
    this._writeSavedManifest(filtered);
  }

  async call(cmd, params = {}, timeoutMs = 70_000) {
    await this.ensureHost();
    const id = this.reqSeq++;
    const payload = { id, cmd, ...params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`VST3 宿主执行 ${cmd} 超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  sendMidi(events, { collapseChannel = true, presetId } = {}) {
    // 宿主重启或另一页面切换了音色时，让原页面回到本地播放。
    if (presetId && presetId !== this.activePresetId) return false;
    if (!this.proc || !this.hostRunning || !Array.isArray(events) || !events.length) {
      return false;
    }
    try {
      this.proc.stdin.write(
        JSON.stringify({ cmd: 'midi', events, collapseChannel }) + '\n'
      );
      return true;
    } catch {
      return false;
    }
  }

  allNotesOff() {
    if (!this.proc || !this.hostRunning) return false;
    try {
      this.proc.stdin.write(JSON.stringify({ cmd: 'all_notes_off' }) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  async setVolume(gain) {
    this.volumeGain = Math.max(0, Math.min(1.5, Number(gain) || 0));
    if (!this.proc || !this.hostRunning) return { ok: true, gain: this.volumeGain };
    return this.call('set_volume', { gain: this.volumeGain }, 5000);
  }

  async selectPreset({ bankId, presetId } = {}) {
    const bank = this.getBankPresets(bankId || 'vst:kontakt8');
    if (!bank) {
      const err = new Error(`未知的本地 VST3 音库: ${bankId}`);
      err.statusCode = 404;
      throw err;
    }

    const pluginId = bank.pluginId;
    const preset =
      (presetId && bank.presets.find((p) => p.value === presetId || p.id === presetId)) ||
      bank.presets.find((p) => p.ready) ||
      bank.presets[0];

    if (!preset) {
      const err = new Error(`音库 ${bankId} 中没有可用音色`);
      err.statusCode = 404;
      throw err;
    }

    this.loadingMessage = `正在载入 ${preset.cnName || preset.name}…`;
    try {
      // 1. Ample Guitar / Ample Bass 直接加载 VST3 并应用官方 XML 预设 (.agmlstate / .abplstate)
      if (pluginId === 'agml' || pluginId === 'abpl') {
        const res =
          preset.statePath && fs.existsSync(preset.statePath)
            ? await this.call('load_state', {
                pluginId,
                presetId: preset.value,
                statePath: preset.statePath,
                pluginPath: VST3_CANDIDATES[pluginId]?.filePath
              })
            : await this.call('load_plugin', {
                pluginId,
                presetId: preset.value,
                pluginPath: VST3_CANDIDATES[pluginId]?.filePath
              });
        await this.call('set_volume', { gain: this.volumeGain }, 5000).catch(() => {});
        this.activePluginId = pluginId;
        this.activePresetId = preset.value;
        this.activePresetName = preset.cnName || preset.name;
        this.outputDevice = res.device || this.outputDevice;
        this.loadingMessage = '';
        return {
          ok: true,
          ready: true,
          needsEditorPick: false,
          preset,
          elapsedSec: res.elapsedSec,
          device: this.outputDevice,
          status: this.getStatus()
        };
      }

      // 2. Kontakt 首次启动和读取采样可能花费一分钟以上，给状态载入单独留出时间。
      if (preset.ready && preset.statePath && fs.existsSync(preset.statePath)) {
        const res = await this.call('load_state', {
          pluginId: 'kontakt8',
          presetId: preset.value,
          statePath: preset.statePath,
          pluginPath: VST3_CANDIDATES.kontakt8.filePath
        }, 120_000);
        await this.call('set_volume', { gain: this.volumeGain }, 5000).catch(() => {});
        this.activePluginId = 'kontakt8';
        this.activePresetId = preset.value;
        this.activePresetName = preset.cnName || preset.name;
        this.outputDevice = res.device || this.outputDevice;
        this.loadingMessage = '';
        return {
          ok: true,
          ready: true,
          needsEditorPick: false,
          preset,
          elapsedSec: res.elapsedSec,
          device: this.outputDevice,
          status: this.getStatus()
        };
      }

      // 3. Kontakt 8 磁盘原生 .nki/.nkm/.nksn 首次使用：免开 FL Studio，直接弹出 Kontakt 8 插件窗让用户双击载入一次并自动缓存为 .k8state！
      fs.mkdirSync(this.capturedDir, { recursive: true });
      const res = await this.call('open_editor', {
        pluginId: 'kontakt8',
        presetId: preset.value,
        presetName: preset.cnName || preset.name,
        savePath: preset.capturePath
      });
      await this.call('set_volume', { gain: this.volumeGain }, 5000).catch(() => {});
      this.activePluginId = 'kontakt8';
      this.activePresetId = preset.value;
      this.activePresetName = preset.cnName || preset.name;
      this.loadingMessage = '';
      return {
        ok: true,
        ready: false,
        needsEditorPick: true,
        opened: Boolean(res.opened),
        preset,
        filePath: preset.filePath || '',
        message: `已免开 FL Studio 弹出 Kontakt 8 窗口：请在 Kontakt 8 左侧音色库中双击「${preset.name}」，关窗后将自动缓存，以后点击即可 1.5 秒无头直出！`,
        status: this.getStatus()
      };
    } catch (err) {
      this.loadingMessage = '';
      this.lastError = err.message;
      throw err;
    }
  }

  async openEditor({ pluginId = 'kontakt8', presetName = '' } = {}) {
    const pid = String(pluginId || 'kontakt8').trim();
    if (!fs.existsSync(this.captureScriptPath)) {
      throw new Error(`缺少独立采集脚本: ${this.captureScriptPath}`);
    }
    if (this.captureProc) {
      return {
        ok: true,
        opened: true,
        alreadyOpen: true,
        message: 'Kontakt 8 音色采集窗口已在运行中，请在弹出的 Kontakt 8 窗口里加载任意音色并关闭窗口保存。',
        status: this.getStatus()
      };
    }

    const cleanName =
      String(presetName || '').trim() ||
      `Kontakt 收藏音色 ${new Date().toTimeString().slice(0, 5).replace(':', '')}`;
    const slug = slugify(cleanName) + '-' + Date.now().toString(36).slice(-4);
    const savePath = path.join(this.presetsRoot, `user-${slug}.k8state`);
    const resultPath = path.join(this.presetsRoot, `.capture-${slug}.json`);
    const presetId = `k8-user-${slug}`;
    const pluginPath = VST3_CANDIDATES[pid]?.filePath || '';

    fs.mkdirSync(this.presetsRoot, { recursive: true });
    this.editorOpen = true;
    this.lastError = '';

    // 使用 pythonw.exe + windowsHide=false 独立弹出可见的 Kontakt 8 窗口，绝不阻塞主音频宿主 vst_host.py！
    const pyBin = process.platform === 'win32' ? 'pythonw' : 'python';
    const child = spawn(
      pyBin,
      [
        '-X', 'utf8',
        this.captureScriptPath,
        '--plugin-id', pid,
        '--plugin-path', pluginPath,
        '--save-path', savePath,
        '--result-path', resultPath,
        '--preset-name', cleanName
      ],
      {
        cwd: this.rootDir,
        windowsHide: false,
        stdio: 'ignore'
      }
    );
    this.captureProc = child;

    child.on('exit', () => {
      this.captureProc = null;
      this.editorOpen = false;
      this._catalogCache = null;
      try {
        if (fs.existsSync(resultPath)) {
          const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
          fs.unlinkSync(resultPath);
          if (parsed?.changed && parsed?.sizeBytes > 256 && fs.existsSync(savePath)) {
            this._onEditorCaptured({
              savePath,
              presetId,
              presetName: cleanName,
              sizeBytes: parsed.sizeBytes
            });
            // 若主音频宿主当前正处于 kontakt8，自动热切到新采集的音色！
            if (this.activePluginId === 'kontakt8' && this.hostRunning) {
              this.selectPreset({ bankId: 'vst:kontakt8', presetId }).catch(() => {});
            }
          } else if (parsed?.error) {
            this.lastError = parsed.error;
          }
        }
      } catch (err) {
        this.lastError = err.message;
      }
    });

    child.on('error', (err) => {
      this.captureProc = null;
      this.editorOpen = false;
      this.lastError = err.message;
    });

    return {
      ok: true,
      opened: true,
      pluginId: pid,
      presetId,
      message: '已独立启动本机 Kontakt 8 窗口（不影响当前播谱与试音）：请在弹出窗口双击加载任意音色后关闭窗口，系统将自动收藏为永久「直出」音色！',
      status: this.getStatus()
    };
  }

  async testNote({ midi = 60, vel = 108, chord = true } = {}) {
    if (!this.activePluginId) {
      // 默认先载入 Kontakt 8 · Piano Uno
      await this.selectPreset({ bankId: 'vst:kontakt8', presetId: 'k8-piano-uno' });
    }
    const res = await this.call('test_note', { midi, vel, chord, duration: 0.45 }, 15_000);
    return { ok: true, ...res, status: this.getStatus() };
  }

  shutdown() {
    if (this.captureProc) {
      try {
        this.captureProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.captureProc = null;
    }
    if (!this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify({ id: 999999, cmd: 'shutdown' }) + '\n');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (this.proc) this.proc.kill();
      } catch {
        // ignore
      }
    }, 600);
  }
}
