/**
 * FL Studio 2026 音库与实时 MIDI 桥接管理器
 * - 自动探测本机 FL Studio 安装目录、25 套 DirectWave 乐器包、原厂 SF2、VST3 音源与 loopMIDI 运行状态
 * - 支持一键将 FL Studio 已校准的 DirectWave 多采样乐器 + STR_Ensemble.sf2 编译为 SpessaSynth 可直出的 SF3 音库
 * - 支持一键将当前曲目 MIDI 发送至 FL Studio 2026 打开编配/试听
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const FL_CANDIDATES = [
  'C:\\Program Files\\Image-Line\\FL Studio 2026',
  'C:\\Program Files\\Image-Line\\FL Studio 2025',
  'C:\\Program Files\\Image-Line\\FL Studio 2024',
  'C:\\Program Files\\Image-Line\\FL Studio 21'
];

const VST3_DIR = 'C:\\Program Files\\Common Files\\VST3';
export const FL_SOUNDFONT_FILENAME = 'FL-Studio-2026-GM.sf3';

function countFilesByExt(dirPath, exts) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let count = 0;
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
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (exts.has(ext)) count++;
      }
    }
  }
  return count;
}

function listFilesByExt(dirPath, exts) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!exts.has(ext)) continue;
    const full = path.join(dirPath, ent.name);
    try {
      const st = fs.statSync(full);
      out.push({
        name: ent.name,
        sizeBytes: st.size,
        sizeLabel: `${(st.size / (1024 * 1024)).toFixed(2)} MB`
      });
    } catch {
      // ignore
    }
  }
  return out;
}

function detectProcessRunning(imageName) {
  if (process.platform !== 'win32') return false;
  try {
    const res = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/NH'], {
      encoding: 'utf8',
      timeout: 1800,
      windowsHide: true
    });
    if (res.status !== 0 || !res.stdout) return false;
    return res.stdout.toLowerCase().includes(imageName.toLowerCase());
  } catch {
    return false;
  }
}

function detectInstalledVst3() {
  if (!fs.existsSync(VST3_DIR)) return [];
  try {
    return fs
      .readdirSync(VST3_DIR, { withFileTypes: true })
      .filter((e) => e.name.toLowerCase().endsWith('.vst3'))
      .map((e) => e.name.replace(/\.vst3$/i, ''))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function detectFlMidiInputs() {
  if (process.platform !== 'win32') return [];
  const keys = [
    'HKCU\\Software\\Image-Line\\FL Studio 26\\Devices\\MIDI input',
    'HKCU\\Software\\Image-Line\\FL Studio 25\\Devices\\MIDI input',
    'HKCU\\Software\\Image-Line\\FL Studio 24\\Devices\\MIDI input'
  ];
  for (const key of keys) {
    try {
      const res = spawnSync('reg', ['query', key], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true
      });
      if (res.status === 0 && res.stdout) {
        return res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.startsWith(key + '\\'))
          .map((line) => line.slice(key.length + 1).trim())
          .filter(Boolean);
      }
    } catch {
      // ignore
    }
  }
  return [];
}

export class FlStudioBridge {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.soundfontsDir = path.join(rootDir, 'soundfonts');
    this.scriptPath = path.join(rootDir, 'scripts', 'build_fl_soundfont.py');
    this._syncPromise = null;
  }

  findFlStudioRoot() {
    const envDir = process.env.FL_STUDIO_DIR;
    if (envDir && fs.existsSync(envDir)) return envDir;
    for (const cand of FL_CANDIDATES) {
      if (fs.existsSync(cand)) return cand;
    }
    return null;
  }

  getStatus() {
    const flRoot = this.findFlStudioRoot();
    const flExe = flRoot ? path.join(flRoot, 'FL64.exe') : null;
    const hasFlExe = Boolean(flExe && fs.existsSync(flExe));
    const instDir = flRoot ? path.join(flRoot, 'Data', 'Patches', 'Packs', 'Instruments') : null;
    const sfDir = flRoot ? path.join(flRoot, 'Data', 'Patches', 'Soundfonts') : null;
    const flexDir = flRoot ? path.join(flRoot, 'Data', 'Patches', 'Packs', 'FLEX') : null;

    const directWaveCount = countFilesByExt(instDir, new Set(['.fst']));
    const nativeSoundFonts = listFilesByExt(sfDir, new Set(['.sf2', '.sf3']));
    const flexPacksCount = countFilesByExt(flexDir, new Set(['.flexpack', '.flex2pack']));
    const vst3Plugins = detectInstalledVst3();

    const sf3Path = path.join(this.soundfontsDir, FL_SOUNDFONT_FILENAME);
    let builtSoundFont = null;
    if (fs.existsSync(sf3Path)) {
      const st = fs.statSync(sf3Path);
      builtSoundFont = {
        id: 'fl-studio-2026-gm',
        name: 'FL Studio 2026 Packs (GM)',
        fileName: FL_SOUNDFONT_FILENAME,
        url: `/soundfonts/${encodeURIComponent(FL_SOUNDFONT_FILENAME)}`,
        sizeBytes: st.size,
        sizeLabel: `${(st.size / (1024 * 1024)).toFixed(2)} MB`,
        updatedAt: st.mtime.toISOString()
      };
    }

    const loopMidiRunning = detectProcessRunning('loopMIDI.exe');
    const flStudioRunning = detectProcessRunning('FL64.exe');
    const flMidiInputPorts = detectFlMidiInputs();
    const loopMidiRegisteredInFl = flMidiInputPorts.some((name) => /loopmidi|virtual\s*midi/i.test(name));

    return {
      detected: Boolean(flRoot),
      flRoot,
      hasFlExe,
      flStudioRunning,
      loopMidiRunning,
      flMidiInputPorts,
      loopMidiRegisteredInFl,
      directWaveCount,
      nativeSoundFonts,
      flexPacksCount,
      vst3Plugins,
      builtSoundFont,
      syncing: Boolean(this._syncPromise),
      midiSetupHint:
        '免开 FL 即可直接选上方「FL Studio 2026 Packs」发声；若需实时直连 Kontakt 8 / FLEX，请先启动 FL Studio 并在 Options → MIDI Settings → Input 中启用 loopMIDI Port。'
    };
  }

  /**
   * 调用 scripts/build_fl_soundfont.py 编译/刷新 FL Studio 2026 SF3 音色库
   */
  syncSoundFont({ flRoot = null, timeoutMs = 88_000 } = {}) {
    if (this._syncPromise) return this._syncPromise;

    const targetFlRoot = flRoot || this.findFlStudioRoot();
    if (!targetFlRoot) {
      const err = new Error('未在本机检测到 FL Studio 安装目录，无法同步音库');
      err.statusCode = 404;
      return Promise.reject(err);
    }
    if (!fs.existsSync(this.scriptPath)) {
      const err = new Error(`缺少 FL 音库编译脚本: ${this.scriptPath}`);
      err.statusCode = 500;
      return Promise.reject(err);
    }

    const run = new Promise((resolve, reject) => {
      const args = [
        '-X', 'utf8',
        this.scriptPath,
        '--fl-root', targetFlRoot,
        '--json'
      ];
      const child = spawn('python', args, {
        cwd: this.rootDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error(`同步 FL Studio 音库超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`启动 Python 编译器失败: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const msg = stderr.trim() || stdout.trim() || `退出码 ${code}`;
          reject(new Error(`FL Studio 音库同步失败: ${msg}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve({
            ok: true,
            summary: parsed,
            status: this.getStatus()
          });
        } catch {
          resolve({
            ok: true,
            rawOutput: stdout.trim(),
            status: this.getStatus()
          });
        }
      });
    });

    this._syncPromise = run.finally(() => {
      this._syncPromise = null;
    });
    return this._syncPromise;
  }

  /**
   * 启动本机 FL Studio 2026 主程序
   */
  launchFlStudio() {
    const flRoot = this.findFlStudioRoot();
    const flExe = flRoot ? path.join(flRoot, 'FL64.exe') : null;
    if (!flExe || !fs.existsSync(flExe)) {
      const err = new Error('未找到本机 FL64.exe');
      err.statusCode = 404;
      throw err;
    }
    const alreadyRunning = detectProcessRunning('FL64.exe');
    if (!alreadyRunning) {
      const child = spawn(flExe, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      });
      child.unref();
    }
    return { ok: true, alreadyRunning, flExe };
  }

  /**
   * 直接用本机 FL Studio 2026 打开指定 MIDI 文件
   */
  openMidiInFlStudio(midiFilePath) {
    const flRoot = this.findFlStudioRoot();
    const flExe = flRoot ? path.join(flRoot, 'FL64.exe') : null;
    if (!flExe || !fs.existsSync(flExe)) {
      const err = new Error('未找到本机 FL64.exe');
      err.statusCode = 404;
      throw err;
    }
    if (!midiFilePath || !fs.existsSync(midiFilePath)) {
      const err = new Error('未找到当前曲目的回放 MIDI 文件');
      err.statusCode = 404;
      throw err;
    }
    const child = spawn(flExe, [midiFilePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return { ok: true, flExe, midiFilePath };
  }
}
