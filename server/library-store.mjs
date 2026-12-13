/**
 * 本地曲库持久化存储（预置示范曲 + 本地上传曲 + AI 扒谱成品）
 * - 预置曲目目录：public/scores/<id>/
 * - 用户导入与扒谱归档目录：data/library/<id>/
 * - 统一对外返回带完整可访问 URL 的 meta.json 结构，支持总谱、各乐器独立分解谱与回放 MIDI。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { midiBufferToScorePackage, musicXmlToMidiBuffer } from './midi-converter.mjs';
import {
  extractMxlToMusicXml,
  extractStandaloneParts,
  parseMusicXmlMetadata,
  sanitizeCreditName,
  sanitizeOriginSubtitle,
  slugify,
  validateMusicXml
} from './musicxml-tools.mjs';

function makeSafeId(baseName) {
  const slug = slugify(baseName, 'score').slice(0, 36);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${slug}-${suffix}`;
}

export class LibraryStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.presetsDir = path.join(rootDir, 'public', 'scores');
    this.libraryDir = path.join(rootDir, 'data', 'library');
    this.stateFile = path.join(rootDir, 'data', 'library-state.json');
    fs.mkdirSync(this.presetsDir, { recursive: true });
    fs.mkdirSync(this.libraryDir, { recursive: true });
  }

  _readHiddenPresets() {
    if (!fs.existsSync(this.stateFile)) return new Set();
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const list = Array.isArray(raw?.hiddenPresets) ? raw.hiddenPresets : [];
      return new Set(list.filter((id) => typeof id === 'string' && /^[a-zA-Z0-9._-]+$/.test(id)));
    } catch {
      return new Set();
    }
  }

  _writeHiddenPresets(hiddenSet) {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const payload = {
      hiddenPresets: [...hiddenSet],
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(this.stateFile, JSON.stringify(payload, null, 2), 'utf8');
  }

  /**
   * 将磁盘上的曲目目录格式化为带完整 URL 的标准响应对象
   */
  _decorateMeta(id, rawMeta, dirPath, isPreset) {
    const baseUrl = `/api/scores/${encodeURIComponent(id)}/files`;
    const scoreXmlPath = path.join(dirPath, 'score.musicxml');
    const fullScoreXmlPath = path.join(dirPath, 'full_score.musicxml');

    let fullPath = rawMeta.fullScorePath || null;
    if (!fullPath) {
      if (fs.existsSync(scoreXmlPath) && fs.existsSync(fullScoreXmlPath)) {
        // 若两者并存，优先选取更新时间较新的文件（兼容前端 82 小节示范谱与后端生成总谱）
        const sStat = fs.statSync(scoreXmlPath);
        const fStat = fs.statSync(fullScoreXmlPath);
        fullPath = sStat.mtimeMs >= fStat.mtimeMs ? 'score.musicxml' : 'full_score.musicxml';
      } else if (fs.existsSync(fullScoreXmlPath)) {
        fullPath = 'full_score.musicxml';
      } else {
        fullPath = 'score.musicxml';
      }
    }

    const candidateMidiPath = rawMeta.midiPath || 'playback.mid';
    const hasMidi = fs.existsSync(path.join(dirPath, candidateMidiPath));
    const hasTiming = fs.existsSync(path.join(dirPath, 'timing.json'));

    const totalMeasures = Number(rawMeta.totalMeasures ?? rawMeta.measureCount ?? 0) || 0;

    const sections = Array.isArray(rawMeta.sections)
      ? rawMeta.sections.map((s) => ({
          ...s,
          name: s.name || s.label || '',
          label: s.label || s.name || '',
          startMeasure: s.startMeasure ?? s.start ?? 1,
          start: s.start ?? s.startMeasure ?? 1,
          endMeasure: s.endMeasure ?? s.end ?? totalMeasures,
          end: s.end ?? s.endMeasure ?? totalMeasures
        }))
      : [];

    const parts = (rawMeta.parts || []).map((p, idx) => {
      const partRel = p.scorePath || `parts/${p.slug}.musicxml`;
      const exists = fs.existsSync(path.join(dirPath, partRel));
      const gmProgram =
        p.gmProgram !== undefined
          ? Number(p.gmProgram)
          : p.program !== undefined
            ? Math.max(0, Number(p.program) - 1)
            : 0;
      return {
        ...p,
        id: p.id || `P${idx + 1}`,
        gmProgram,
        channel: p.channel !== undefined ? Number(p.channel) : p.isPercussion ? 9 : idx,
        scorePath: partRel,
        scoreUrl: exists ? `${baseUrl}/${partRel.split('/').map(encodeURIComponent).join('/')}` : null
      };
    });

    return {
      ...rawMeta,
      id,
      isPreset,
      source: isPreset ? 'preset' : rawMeta.source || 'uploaded',
      subtitleCn: sanitizeOriginSubtitle(rawMeta.subtitleCn),
      subtitleEn: sanitizeOriginSubtitle(rawMeta.subtitleEn),
      composer: sanitizeCreditName(rawMeta.composer),
      arranger: sanitizeCreditName(rawMeta.arranger),
      totalMeasures,
      measureCount: totalMeasures,
      sections,
      fullScorePath: fullPath,
      fullScoreUrl: `${baseUrl}/${fullPath.split('/').map(encodeURIComponent).join('/')}`,
      midiPath: hasMidi ? candidateMidiPath : null,
      midiUrl: hasMidi ? `${baseUrl}/${candidateMidiPath.split('/').map(encodeURIComponent).join('/')}` : null,
      timingUrl: hasTiming ? `${baseUrl}/timing.json` : null,
      parts
    };
  }

  _scanDirectory(baseDir, isPreset) {
    if (!fs.existsSync(baseDir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(baseDir, entry.name);
      const metaPath = path.join(dirPath, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        results.push(this._decorateMeta(raw.id || entry.name, raw, dirPath, isPreset));
      } catch {
        // 忽略格式异常的目录
      }
    }
    return results;
  }

  listHiddenPresets() {
    const hidden = this._readHiddenPresets();
    if (hidden.size === 0) return [];
    const allPresets = this._scanDirectory(this.presetsDir, true);
    return allPresets
      .filter((p) => hidden.has(p.id))
      .map((p) => ({
        id: p.id,
        title: p.title || p.id,
        subtitleCn: p.subtitleCn || '',
        subtitleEn: p.subtitleEn || '',
        totalMeasures: p.totalMeasures,
        partsCount: (p.parts || []).length
      }));
  }

  listScores() {
    const hidden = this._readHiddenPresets();
    const presets = this._scanDirectory(this.presetsDir, true).filter((s) => !hidden.has(s.id));
    const userScores = this._scanDirectory(this.libraryDir, false);

    // 预置曲优先（默认钢琴独奏排第一，四重奏排第二），其后按更新时间倒序
    presets.sort((a, b) => {
      if (a.id === 'five-centimeters-piano') return -1;
      if (b.id === 'five-centimeters-piano') return 1;
      return a.id.localeCompare(b.id);
    });
    userScores.sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''));

    return [...presets, ...userScores];
  }

  _locateScoreDir(id, { includeHidden = false } = {}) {
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) return null;
    const presetDir = path.join(this.presetsDir, id);
    if (fs.existsSync(path.join(presetDir, 'meta.json'))) {
      if (!includeHidden && this._readHiddenPresets().has(id)) {
        return null;
      }
      return { dirPath: presetDir, isPreset: true };
    }
    const libDir = path.join(this.libraryDir, id);
    if (fs.existsSync(path.join(libDir, 'meta.json'))) {
      return { dirPath: libDir, isPreset: false };
    }
    return null;
  }

  getScore(id) {
    const loc = this._locateScoreDir(id);
    if (!loc) return null;
    const raw = JSON.parse(fs.readFileSync(path.join(loc.dirPath, 'meta.json'), 'utf8'));
    return this._decorateMeta(id, raw, loc.dirPath, loc.isPreset);
  }

  /**
   * 安全解析某曲目目录下的文件绝对路径（防目录穿越）
   */
  resolveScoreFile(id, relativeFilePath) {
    const loc = this._locateScoreDir(id);
    if (!loc) return null;
    const cleanRel = String(relativeFilePath || '').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('\0')) return null;
    const resolved = path.resolve(loc.dirPath, cleanRel);
    if (resolved !== loc.dirPath && !resolved.startsWith(loc.dirPath + path.sep)) {
      return null;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return null;
    }
    return resolved;
  }

  /**
   * 保存完整的乐谱包（总谱 + 各乐器独立分解谱 + MIDI + meta.json）到 data/library/<id>/
   */
  saveScorePackage({ id, meta, fullScoreXml, partFiles = [], midiBuffer = null }) {
    const safeId = id && /^[a-zA-Z0-9._-]+$/.test(id) ? id : makeSafeId(meta.title || 'score');
    const dirPath = path.join(this.libraryDir, safeId);
    const partsDir = path.join(dirPath, 'parts');
    fs.mkdirSync(partsDir, { recursive: true });

    fs.writeFileSync(path.join(dirPath, 'full_score.musicxml'), fullScoreXml, 'utf8');

    for (const pf of partFiles) {
      fs.writeFileSync(path.join(partsDir, pf.fileName), pf.xml, 'utf8');
    }

    let midiPath = null;
    if (midiBuffer && midiBuffer.length > 0) {
      fs.writeFileSync(path.join(dirPath, 'playback.mid'), midiBuffer);
      midiPath = 'playback.mid';
    }

    const nowIso = new Date().toISOString();
    const persistedMeta = {
      ...meta,
      id: safeId,
      fullScorePath: 'full_score.musicxml',
      midiPath,
      createdAt: meta.createdAt || nowIso,
      updatedAt: nowIso
    };

    fs.writeFileSync(path.join(dirPath, 'meta.json'), JSON.stringify(persistedMeta, null, 2), 'utf8');
    return this._decorateMeta(safeId, persistedMeta, dirPath, false);
  }

  /**
   * 导入用户上传的 .musicxml / .xml / .mxl / .mid / .midi 文件并自动生成独立分谱与回放 MIDI
   */
  importUploadedFile({ filename, buffer, metadataOverrides = {} }) {
    if (!buffer || buffer.length === 0) {
      const err = new Error('上传的文件内容为空');
      err.statusCode = 400;
      throw err;
    }

    const cleanName = path.basename(String(filename || 'upload.musicxml'));
    const ext = path.extname(cleanName).toLowerCase();
    const stem = cleanName.replace(/\.[^.]+$/, '');

    let fullScoreXml = '';
    let partFiles = [];
    let meta = null;
    let midiBuffer = null;

    if (ext === '.mid' || ext === '.midi') {
      midiBuffer = Buffer.from(buffer);
      const pkg = midiBufferToScorePackage(midiBuffer, {
        title: metadataOverrides.title || stem,
        subtitleCn: sanitizeOriginSubtitle(metadataOverrides.subtitleCn),
        subtitleEn: sanitizeOriginSubtitle(metadataOverrides.subtitleEn),
        composer: metadataOverrides.composer || '',
        arranger: metadataOverrides.arranger || ''
      });
      fullScoreXml = pkg.fullScoreXml;
      partFiles = pkg.partFiles;
      meta = { ...pkg.meta, source: 'uploaded-midi', originalFileName: cleanName };
    } else if (ext === '.mxl' || ext === '.musicxml' || ext === '.xml') {
      fullScoreXml =
        ext === '.mxl' ? extractMxlToMusicXml(buffer) : buffer.toString('utf8');
      const check = validateMusicXml(fullScoreXml);
      if (!check.valid) {
        const err = new Error(`无效的 MusicXML 文件: ${check.error}`);
        err.statusCode = 400;
        throw err;
      }
      meta = parseMusicXmlMetadata(fullScoreXml, {
        title: metadataOverrides.title || undefined,
        subtitleCn: metadataOverrides.subtitleCn || undefined,
        subtitleEn: metadataOverrides.subtitleEn || undefined,
        composer: metadataOverrides.composer || undefined,
        arranger: metadataOverrides.arranger || undefined
      });
      if (!meta.title || meta.title === 'Untitled Score') {
        meta.title = stem;
      }
      meta.source = 'uploaded-musicxml';
      meta.originalFileName = cleanName;
      partFiles = extractStandaloneParts(fullScoreXml, meta.parts);
      midiBuffer = musicXmlToMidiBuffer(fullScoreXml, meta);
    } else {
      const err = new Error(`不支持的乐谱文件格式 "${ext}"（仅支持 .musicxml / .xml / .mxl / .mid / .midi）`);
      err.statusCode = 400;
      throw err;
    }

    const id = makeSafeId(meta.title || stem);
    return this.saveScorePackage({
      id,
      meta,
      fullScoreXml,
      partFiles,
      midiBuffer
    });
  }

  deleteScore(id) {
    const loc = this._locateScoreDir(id, { includeHidden: false });
    if (!loc) {
      const err = new Error(`找不到曲目: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    if (loc.isPreset) {
      // 预置示范曲采用可逆隐藏（写入 data/library-state.json），不破坏仓库只读资产，支持随时一键恢复
      const hidden = this._readHiddenPresets();
      hidden.add(id);
      this._writeHiddenPresets(hidden);
      const hiddenPresets = this.listHiddenPresets();
      return {
        ok: true,
        deletedId: id,
        isPreset: true,
        hidden: true,
        remainingCount: this.listScores().length,
        hiddenPresetsCount: hiddenPresets.length,
        hiddenPresets
      };
    }
    fs.rmSync(loc.dirPath, { recursive: true, force: true });
    const hiddenPresets = this.listHiddenPresets();
    return {
      ok: true,
      deletedId: id,
      isPreset: false,
      hidden: false,
      remainingCount: this.listScores().length,
      hiddenPresetsCount: hiddenPresets.length,
      hiddenPresets
    };
  }

  restorePresets(targetIds = null) {
    const hidden = this._readHiddenPresets();
    const requested = Array.isArray(targetIds)
      ? targetIds.filter(Boolean)
      : typeof targetIds === 'string' && targetIds.trim()
        ? [targetIds.trim()]
        : null;

    const restoredIds = [];
    for (const id of [...hidden]) {
      if (!requested || requested.includes(id)) {
        hidden.delete(id);
        restoredIds.push(id);
      }
    }
    this._writeHiddenPresets(hidden);
    const scores = this.listScores();
    const hiddenPresets = this.listHiddenPresets();
    return {
      ok: true,
      restoredIds,
      count: scores.length,
      scores,
      hiddenPresetsCount: hiddenPresets.length,
      hiddenPresets
    };
  }
}
