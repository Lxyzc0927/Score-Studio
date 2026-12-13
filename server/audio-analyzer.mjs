/**
 * 本地音频/MIDI 预分析桥接器：
 * - 对音频/视频文件调用 Python (scripts/audio_analyzer.py + FFmpeg) 提取 BPM、调性、和弦、逐小节高低音轮廓
 * - 对 MIDI 文件直接调用纯 JS MIDI 解析器提取精确音符与乐轨摘要
 * - 支持 90 秒默认超时控制与 AbortSignal 即时中断
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseMidiBuffer } from './midi-binary.mjs';
import { midiToPitchParts } from './musicxml-tools.mjs';

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.opus', '.mp4', '.webm', '.mkv', '.mov']);
const MIDI_EXTS = new Set(['.mid', '.midi']);

export function detectInputKind(fileName = '') {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (MIDI_EXTS.has(ext)) return 'midi';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'unknown';
}

/**
 * 调用本地 Python + FFmpeg 声学分析脚本
 */
export async function analyzeAudioFile(inputPath, outputJsonPath, { rootDir, signal, timeoutMs = 85_000, maxMeasures = 160 } = {}) {
  const scriptPath = path.join(rootDir, 'scripts', 'audio_analyzer.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`找不到音频分析脚本: ${scriptPath}`);
  }

  return await new Promise((resolve, reject) => {
    const child = spawn('python', [scriptPath, inputPath, outputJsonPath, String(maxMeasures)], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });

    let stderr = '';
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(data);
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(new Error('音频分析已被用户中断'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(new Error(`音频声学分析超过 ${Math.round(timeoutMs / 1000)} 秒上限，已自动中止`));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish(new Error(`启动 Python 音频分析失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`音频声学分析失败 (exit ${code}): ${stderr.trim().slice(0, 400)}`));
        return;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(outputJsonPath, 'utf8'));
        finish(null, parsed);
      } catch (err) {
        finish(new Error(`读取音频分析结果失败: ${err.message}`));
      }
    });
  });
}

/**
 * 分析 MIDI 文件并生成可供 OpenAI 兼容模型重编配/扒谱的紧凑乐谱摘要
 */
export function analyzeMidiFile(inputPath, outputJsonPath) {
  const buf = fs.readFileSync(inputPath);
  const parsed = parseMidiBuffer(buf);
  const ppq = parsed.ppq || 480;
  const ts0 = parsed.timeSignatures[0] || { numerator: 4, denominator: 4 };
  const ks0 = parsed.keySignatures[0] || { fifths: 0, mode: 'major' };
  const bpm = Math.round(parsed.tempos[0]?.bpm || 100);
  const beatsPerMeasure = ts0.numerator * (4 / ts0.denominator);
  const ticksPerMeasure = Math.max(1, Math.round(ppq * beatsPerMeasure));
  const totalMeasures = Math.max(1, Math.min(96, Math.ceil(Math.max(1, parsed.totalTicks) / ticksPerMeasure)));

  const pitchStr = (m) => {
    const p = midiToPitchParts(m, ks0.fifths);
    const acc = p.alter > 0 ? '#'.repeat(p.alter) : p.alter < 0 ? 'b'.repeat(-p.alter) : '';
    return `${p.step}${acc}${p.octave}`;
  };

  const trackSummaries = parsed.tracks
    .filter((t) => t.notes.length > 0)
    .map((t, idx) => ({
      index: idx,
      name: t.name || `Track ${idx + 1}`,
      channel: t.channels[0] ?? 0,
      program: t.program ?? 0,
      noteCount: t.notes.length,
      minPitch: pitchStr(Math.min(...t.notes.map((n) => n.midi))),
      maxPitch: pitchStr(Math.max(...t.notes.map((n) => n.midi)))
    }));

  const allNotes = parsed.tracks.flatMap((t) => t.notes);
  const measures = [];
  for (let m = 0; m < totalMeasures; m++) {
    const mStart = m * ticksPerMeasure;
    const mEnd = mStart + ticksPerMeasure;
    const inM = allNotes.filter((n) => n.startTick >= mStart && n.startTick < mEnd);
    const lh = [];
    const rh = [];
    for (const n of inM.slice(0, 24)) {
      const beat = Number(((n.startTick - mStart) / ppq).toFixed(2));
      const dur = Number((n.durationTicks / ppq).toFixed(2));
      const item = { beat, pitch: pitchStr(n.midi), dur };
      if (n.midi < 60) lh.push(item);
      else rh.push(item);
    }
    measures.push({
      measure: m + 1,
      noteCount: inM.length,
      density: inM.length >= 16 ? 'dense' : inM.length >= 6 ? 'moderate' : 'sparse',
      lh: lh.slice(0, 12),
      rh: rh.slice(0, 12)
    });
  }

  const report = {
    sourceFile: path.basename(inputPath),
    sourceType: 'midi',
    durationSeconds: Number(parsed.durationSeconds.toFixed(2)),
    estimatedBpm: bpm,
    timeSignature: { beats: ts0.numerator, beatType: ts0.denominator },
    keySignature: { fifths: ks0.fifths, mode: ks0.mode, name: `fifths=${ks0.fifths} ${ks0.mode}` },
    totalMeasures,
    tracks: trackSummaries,
    measures
  };

  fs.mkdirSync(path.dirname(outputJsonPath), { recursive: true });
  fs.writeFileSync(outputJsonPath, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

/**
 * 将本地 DSP 声学分析直接转为一份可演奏的兜底 ScoreSpec（供纯离线 dsp_only 模式使用）
 */
export function buildBaselineScoreSpecFromAnalysis(analysis, options = {}) {
  const key = analysis.keySignature || { fifths: 0, mode: 'major' };
  const time = analysis.timeSignature || { beats: 4, beatType: 4 };
  const bpm = Math.round(analysis.estimatedBpm || 76);

  const measures = (analysis.measures || []).map((m, idx) => {
    const sectionStart = (analysis.suggestedSections || []).find((s) => s.startMeasure === idx + 1);
    const rh = [];
    const lh = [];

    for (let b = 0; b < time.beats; b++) {
      const rhEv = (m.rh || []).find((e) => e.beat === b);
      const lhEv = (m.lh || []).find((e) => e.beat === b);
      if (rhEv?.pitches?.length) {
        rh.push({ pitch: rhEv.pitches.length === 1 ? rhEv.pitches[0] : rhEv.pitches, duration: 1 });
      } else {
        rh.push({ rest: true, duration: 1 });
      }
      if (lhEv?.pitches?.length) {
        lh.push({ pitch: lhEv.pitches.length === 1 ? lhEv.pitches[0] : lhEv.pitches, duration: 1 });
      } else {
        lh.push({ rest: true, duration: 1 });
      }
    }

    return {
      number: idx + 1,
      rehearsal: sectionStart?.rehearsal,
      tempo: idx === 0 ? bpm : undefined,
      tempoText: idx === 0 ? 'Moderato' : undefined,
      dynamic: m.dynamic || (idx === 0 ? 'mp' : undefined),
      pedal: idx % 2 === 0 ? [{ beat: 0, type: 'start' }, { beat: time.beats - 0.25, type: 'stop' }] : [{ beat: 0, type: 'change' }],
      rh,
      lh
    };
  });

  return {
    title: options.title || analysis.sourceFile?.replace(/\.[^.]+$/, '') || 'DSP Transcribed Score',
    subtitleCn: options.subtitleCn || '',
    subtitleEn: options.subtitleEn || '',
    composer: options.composer || '',
    arranger: options.arranger || '',
    divisions: 8,
    key: { fifths: key.fifths ?? 0, mode: key.mode || 'major' },
    time,
    tempo: bpm,
    sections: analysis.suggestedSections || [],
    parts: [
      {
        id: 'P1',
        slug: 'piano',
        name: '钢琴',
        gmProgram: 0,
        channel: 0,
        staves: 2,
        clef: 'grand',
        measures
      }
    ]
  };
}

function fmtMmSs(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * 将本地 DSP 声学分析或 MIDI 解析 JSON 格式化为高信息密度、极省 Token 的乐理报告，
 * 供 272K 协作对话与正式扒谱模型直接读取音频/MIDI 的真实音乐内容。
 */
export function formatAnalysisReportForPrompt(analysis, { maxMeasures = 120, fileNameOverride = '' } = {}) {
  if (!analysis || typeof analysis !== 'object') return '';
  const isMidi = analysis.sourceType === 'midi' || Array.isArray(analysis.tracks);
  const fileName = fileNameOverride || analysis.sourceFile || (isMidi ? 'uploaded.mid' : 'uploaded-audio');
  const durationSec = Number(analysis.durationSeconds || 0);
  const bpm = analysis.estimatedBpm || '未知';
  const ts = analysis.timeSignature
    ? `${analysis.timeSignature.beats || 4}/${analysis.timeSignature.beatType || 4}`
    : '4/4';
  const ks = analysis.keySignature?.name || 'C major';
  const ksConf =
    analysis.keySignature?.confidence !== undefined
      ? `（置信度 ${(Number(analysis.keySignature.confidence) * 100).toFixed(0)}%）`
      : '';
  const totalMeasures = Number(analysis.totalMeasures || (analysis.measures || []).length || 0);

  const lines = [];
  lines.push(
    `【已解码并提取的上传${isMidi ? ' MIDI ' : '音频'}真实内容报告（本地 ${isMidi ? 'MIDI 解析器' : 'FFmpeg + STFT/色度 DSP 声学引擎'}）】`
  );
  lines.push(`- 文件名：${fileName}`);
  lines.push(
    `- 基础参数：时长 ${fmtMmSs(durationSec)}（${durationSec.toFixed(1)}s） | 估计速度 ${bpm} BPM | 拍号 ${ts} | 估计调性 ${ks}${ksConf} | 总计约 ${totalMeasures} 小节`
  );

  // 内嵌音频标签（标题、艺术家、专辑等）
  const tags = analysis.mediaInfo?.tags;
  if (tags && Object.keys(tags).length > 0) {
    const tagBits = Object.entries(tags).map(([k, v]) => `${k}=${v}`);
    lines.push(`- 音频内嵌标签：${tagBits.join(' | ')}`);
  }

  // 音域、常用和弦与频谱编制线索
  if (analysis.pitchRange?.lowest && analysis.pitchRange?.highest) {
    lines.push(`- 检出有效音域：${analysis.pitchRange.lowest} ~ ${analysis.pitchRange.highest}`);
  }
  if (Array.isArray(analysis.topChords) && analysis.topChords.length > 0) {
    lines.push(`- 高频主和弦：${analysis.topChords.join('、')}`);
  }
  if (analysis.timbreProfile) {
    const tp = analysis.timbreProfile;
    lines.push(
      `- 声学织体线索：${tp.textureHint || ''}（频谱质心 ${tp.spectralCentroidHz}Hz，高频占比 ${Math.round((tp.highBandRatio || 0) * 100)}%，平均每小节起音 ${tp.avgOnsetsPerMeasure} 次，鼓点倾向：${tp.percussionLikely ? '是' : '否'}）`
    );
  }

  // MIDI 音轨清单
  if (Array.isArray(analysis.tracks) && analysis.tracks.length > 0) {
    lines.push('- MIDI 音轨列表：');
    for (const t of analysis.tracks) {
      lines.push(
        `  * Track ${t.index + 1}「${t.name}」Ch${(t.channel ?? 0) + 1} GM${t.program ?? 0}：${t.noteCount} 音符（${t.minPitch}~${t.maxPitch}）`
      );
    }
  }

  // 建议段落切分
  if (Array.isArray(analysis.suggestedSections) && analysis.suggestedSections.length > 0) {
    const secStr = analysis.suggestedSections
      .map((s) => `${s.name}${s.rehearsal ? `[${s.rehearsal}]` : ''}(m.${s.startMeasure}-${s.endMeasure})`)
      .join(' → ');
    lines.push(`- 建议曲式段落：${secStr}`);
  }

  // 逐小节紧凑时间线（音频：和弦+力度+密度+每拍LH/RH显著音高；MIDI：每小节LH/RH精确音符）
  const measures = Array.isArray(analysis.measures) ? analysis.measures : [];
  if (measures.length > 0) {
    const slice = measures.slice(0, maxMeasures);
    lines.push(
      `- 逐小节声学/音符轮廓（共展示 ${slice.length}/${measures.length} 小节，格式为 小节[起止秒] | 和弦 | 力度 | 密度 | LH低音 | RH旋律/和声）：`
    );
    for (const m of slice) {
      const mNo = String(m.measure).padStart(2, '0');
      if (isMidi) {
        const fmtNotes = (arr) =>
          (arr || [])
            .slice(0, 10)
            .map((n) => `b${n.beat}:${n.pitch}(${n.dur})`)
            .join(' ');
        const lhStr = fmtNotes(m.lh) || '—';
        const rhStr = fmtNotes(m.rh) || '—';
        lines.push(`  m.${mNo} | notes=${m.noteCount} | ${m.density || 'moderate'} | LH: ${lhStr} | RH: ${rhStr}`);
      } else {
        const fmtBeats = (arr) =>
          (arr || [])
            .map((ev) => `b${ev.beat}[${(ev.pitches || []).join(',')}]`)
            .join(' ');
        const lhStr = fmtBeats(m.lh) || '—';
        const rhStr = fmtBeats(m.rh) || '—';
        const span = m.startSec !== undefined ? `[${m.startSec}s-${m.endSec}s]` : '';
        lines.push(
          `  m.${mNo}${span} | ${m.chord || 'N.C.'} | ${m.dynamic || 'mf'} | ${m.density || 'moderate'} | LH: ${lhStr} | RH: ${rhStr}`
        );
      }
    }
    if (measures.length > slice.length) {
      lines.push(`  …（后续尚有 ${measures.length - slice.length} 小节未展开，可按需聚焦特定片段）`);
    }
  }

  return lines.join('\n');
}

/**
 * 构建面向前端通知卡片展示的精炼人类可读声学摘要
 */
export function formatAnalysisHumanSummary(analysis, fileNameOverride = '') {
  if (!analysis || typeof analysis !== 'object') return '';
  const isMidi = analysis.sourceType === 'midi' || Array.isArray(analysis.tracks);
  const fileName = fileNameOverride || analysis.sourceFile || '';
  const dur = fmtMmSs(analysis.durationSeconds || 0);
  const bpm = analysis.estimatedBpm || '—';
  const ks = analysis.keySignature?.name || 'C major';
  const bars = analysis.totalMeasures || (analysis.measures || []).length || 0;
  const parts = [
    `文件：${fileName}`,
    `时长：${dur}（约 ${bars} 小节）`,
    `估计速度：${bpm} BPM`,
    `估计调性：${ks}`
  ];
  if (analysis.pitchRange?.lowest && analysis.pitchRange?.highest) {
    parts.push(`检出音域：${analysis.pitchRange.lowest} ~ ${analysis.pitchRange.highest}`);
  }
  if (Array.isArray(analysis.topChords) && analysis.topChords.length > 0) {
    parts.push(`主要和弦：${analysis.topChords.slice(0, 6).join('、')}`);
  }
  if (analysis.timbreProfile?.textureHint) {
    parts.push(`声学特征：${analysis.timbreProfile.textureHint}`);
  }
  if (isMidi && Array.isArray(analysis.tracks) && analysis.tracks.length > 0) {
    parts.push(`MIDI 音轨：${analysis.tracks.map((t) => `${t.name}(${t.noteCount}音)`).join('、')}`);
  }
  if (Array.isArray(analysis.suggestedSections) && analysis.suggestedSections.length > 0) {
    parts.push(
      `段落参考：${analysis.suggestedSections.map((s) => `${s.name}(m.${s.startMeasure}-${s.endMeasure})`).join(' → ')}`
    );
  }
  return parts.join('\n');
}
