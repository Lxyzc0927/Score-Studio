/**
 * 双向 MIDI <-> MusicXML 转换引擎：
 * 1. midiBufferToScorePackage(): 将任意 .mid/.midi 转换为标准 MusicXML 3.1 总谱 + 各乐器独立分谱 + 元数据
 *    - 钢琴轨自动按音高与和弦连贯性拆分为高音谱表右手（staff 1）与低音谱表左手（staff 2）
 *    - 保留速度曲线、调号、拍号、CC64 延音踏板、GM 乐器程序号与第 10 通道鼓组
 * 2. musicXmlToMidiBuffer(): 将任意标准 MusicXML 3.1/4.0 编译为富有表现力的标准 Type-1 MIDI (playback.mid)
 *    - 完整还原多声部、延音线、力度（ppp~fff）、变速（tempo）、CC64 踏板（start/change/stop）与 GM 音色
 */

import { encodeMidiBuffer, parseMidiBuffer } from './midi-binary.mjs';
import { notePerformance, pairNoteSlides } from '../public/js/note-performance.js';
import { expressionEvents } from '../public/js/score-mix.js';
import {
  compileScoreJsonToMusicXml,
  extractStandaloneParts,
  inferInstrumentProfile,
  parseMusicXmlMetadata,
  slugify
} from './musicxml-tools.mjs';

const DYNAMIC_VELOCITY = {
  ppp: 24,
  pp: 38,
  p: 52,
  mp: 66,
  mf: 80,
  f: 96,
  ff: 110,
  fff: 122,
  fp: 92,
  sfz: 112
};

const STEP_TO_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/**
 * 将标准 MIDI 文件转换为完整 Score Package（fullScoreXml + partFiles + meta）
 */
export function midiBufferToScorePackage(midiBuffer, options = {}) {
  const parsed = parseMidiBuffer(midiBuffer);
  const ppq = parsed.ppq || 480;
  const divisions = 8; // 1 四分音符 = 8 ticks（最小支持 32 分音符）

  const ts0 = parsed.timeSignatures[0] || { numerator: 4, denominator: 4 };
  const ks0 = parsed.keySignatures[0] || { fifths: 0, mode: 'major' };
  const tempo0 = Math.round(parsed.tempos[0]?.bpm || 100);

  const beatsPerMeasure = ts0.numerator * (4 / ts0.denominator);
  const ticksPerMeasureMidi = Math.max(1, Math.round(ppq * beatsPerMeasure));
  const ticksPerMeasureXml = Math.max(1, Math.round(divisions * beatsPerMeasure));
  const gridTicksMidi = ppq / divisions; // 1/32 note grid

  // 过滤有效音轨（若为 Type 0 单轨多通道，则按 channel 自动拆轨）
  const activeTracks = [];
  for (const tr of parsed.tracks) {
    if (!tr.notes || tr.notes.length === 0) continue;
    const distinctCh = [...new Set(tr.notes.map((n) => n.channel))];
    if (distinctCh.length > 1) {
      for (const ch of distinctCh) {
        const progEv = tr.programChanges.find((p) => p.channel === ch);
        activeTracks.push({
          name: tr.name ? `${tr.name} (Ch ${ch + 1})` : ch === 9 ? 'Drum Kit' : `Track Ch ${ch + 1}`,
          channel: ch,
          program: progEv ? progEv.program : tr.program,
          notes: tr.notes.filter((n) => n.channel === ch),
          controlChanges: tr.controlChanges.filter((c) => c.channel === ch)
        });
      }
    } else {
      const ch = distinctCh[0] ?? tr.channels[0] ?? 0;
      activeTracks.push({
        name: tr.name || (ch === 9 ? 'Drum Kit' : `Track ${activeTracks.length + 1}`),
        channel: ch,
        program: tr.program ?? 0,
        notes: tr.notes,
        controlChanges: tr.controlChanges
      });
    }
  }

  if (activeTracks.length === 0) {
    throw new Error('MIDI 文件中未检测到任何音符事件');
  }

  // 若仅有两轨钢琴（常见 MIDI 左右手分轨，均为 GM 0~7 且未命名或命名为 Right/Left），合并为单架双行大谱表钢琴
  const normalizedTracks = mergeSplitPianoHandsIfDetected(activeTracks);

  const totalMeasures = Math.max(
    1,
    Math.min(
      512,
      Math.ceil(Math.max(1, parsed.totalTicks) / ticksPerMeasureMidi)
    )
  );

  // 将速度变更映射到小节索引
  const tempoByMeasure = new Map();
  for (const tp of parsed.tempos) {
    const mIdx = Math.floor(tp.tick / ticksPerMeasureMidi);
    if (!tempoByMeasure.has(mIdx)) {
      tempoByMeasure.set(mIdx, Math.round(tp.bpm));
    }
  }

  const usedSlugs = new Set();
  const scoreParts = normalizedTracks.map((tr, idx) => {
    const isPerc = tr.channel === 9;
    const profile = inferInstrumentProfile(tr.name, tr.program, isPerc);
    let slug = slugify(profile.slug || tr.name, `part-${idx + 1}`);
    if (usedSlugs.has(slug)) {
      let n = 2;
      while (usedSlugs.has(`${slug}-${n}`)) n++;
      slug = `${slug}-${n}`;
    }
    usedSlugs.add(slug);

    const isGrandStaff = profile.staves === 2 && !isPerc;
    const measures = [];

    // 预分配每小节的 RH / LH / Notes 与踏板事件
    const rhBuckets = Array.from({ length: totalMeasures }, () => []);
    const lhBuckets = Array.from({ length: totalMeasures }, () => []);
    const pedalBuckets = Array.from({ length: totalMeasures }, () => []);

    // 将 CC64 延音踏板事件映射到小节
    let pedalDown = false;
    for (const cc of tr.controlChanges || []) {
      if (cc.controller !== 64) continue;
      const mIdx = Math.min(totalMeasures - 1, Math.floor(cc.tick / ticksPerMeasureMidi));
      const beatInMeasure = ((cc.tick % ticksPerMeasureMidi) / ppq);
      if (cc.value >= 64) {
        pedalBuckets[mIdx].push({ beat: Number(beatInMeasure.toFixed(2)), type: pedalDown ? 'change' : 'start' });
        pedalDown = true;
      } else if (pedalDown) {
        pedalBuckets[mIdx].push({ beat: Number(beatInMeasure.toFixed(2)), type: 'stop' });
        pedalDown = false;
      }
    }

    // 量化并按小节拆分跨小节音符（自动添加连音线）
    for (const note of tr.notes) {
      const qStart = Math.round(note.startTick / gridTicksMidi);
      const qDur = Math.max(1, Math.round(note.durationTicks / gridTicksMidi));
      const qEnd = qStart + qDur;

      // 判断钢琴左右手归属（若原 MIDI 已显式分轨标记了 hand 则优先使用）
      const hand =
        note.hand ||
        (isGrandStaff ? (note.midi >= 60 ? 'rh' : 'lh') : 'rh');

      let cur = qStart;
      while (cur < qEnd) {
        const mIdx = Math.floor(cur / ticksPerMeasureXml);
        if (mIdx >= totalMeasures) break;
        const mStart = mIdx * ticksPerMeasureXml;
        const mEnd = mStart + ticksPerMeasureXml;
        const segEnd = Math.min(qEnd, mEnd);
        const segDur = segEnd - cur;
        const localOffset = cur - mStart;

        const tieStart = segEnd < qEnd;
        const tieStop = cur > qStart;
        const tie = tieStart && tieStop ? 'continue' : tieStart ? 'start' : tieStop ? 'stop' : null;

        const targetBucket = hand === 'lh' && isGrandStaff ? lhBuckets[mIdx] : rhBuckets[mIdx];
        targetBucket.push({
          offset: localOffset,
          durationTicks: segDur,
          midi: note.midi,
          velocity: note.velocity,
          tie
        });

        cur = segEnd;
      }
    }

    for (let mIdx = 0; mIdx < totalMeasures; mIdx++) {
      const mSpec = {
        number: mIdx + 1
      };
      if (idx === 0 && tempoByMeasure.has(mIdx)) {
        mSpec.tempo = tempoByMeasure.get(mIdx);
      }
      if (pedalBuckets[mIdx].length > 0) {
        mSpec.pedal = pedalBuckets[mIdx];
      }

      if (isGrandStaff) {
        mSpec.rh = quantizeBucketToEvents(rhBuckets[mIdx], ticksPerMeasureXml, divisions);
        mSpec.lh = quantizeBucketToEvents(lhBuckets[mIdx], ticksPerMeasureXml, divisions);
      } else {
        mSpec.notes = quantizeBucketToEvents(rhBuckets[mIdx], ticksPerMeasureXml, divisions);
      }
      measures.push(mSpec);
    }

    return {
      id: `P${idx + 1}`,
      slug,
      name: tr.name || (isGrandStaff ? 'Piano' : profile.slug),
      gmProgram: tr.program ?? profile.program,
      channel: tr.channel,
      staves: isGrandStaff ? 2 : 1,
      clef: isGrandStaff ? 'grand' : profile.clef,
      isPercussion: isPerc,
      measures
    };
  });

  const scoreSpec = {
    title: options.title || normalizedTracks[0]?.name || 'Imported MIDI Score',
    composer: options.composer || '',
    arranger: options.arranger || '',
    divisions,
    key: ks0,
    time: { beats: ts0.numerator, beatType: ts0.denominator },
    tempo: tempo0,
    parts: scoreParts
  };

  const fullScoreXml = compileScoreJsonToMusicXml(scoreSpec);
  const meta = parseMusicXmlMetadata(fullScoreXml, {
    title: options.title || scoreSpec.title,
    subtitleCn: options.subtitleCn || '',
    subtitleEn: options.subtitleEn || '',
    composer: options.composer || '',
    arranger: options.arranger || ''
  });
  const partFiles = extractStandaloneParts(fullScoreXml, meta.parts);

  return {
    fullScoreXml,
    partFiles,
    meta
  };
}

/**
 * 若 MIDI 是典型的双轨钢琴（一轨右手高音、一轨左手低音），自动合并为一台标准大谱表钢琴
 */
function mergeSplitPianoHandsIfDetected(tracks) {
  if (tracks.length !== 2) return tracks;
  const [t0, t1] = tracks;
  if (t0.channel === 9 || t1.channel === 9) return tracks;
  const bothPianoProg = t0.program <= 7 && t1.program <= 7;
  if (!bothPianoProg) return tracks;

  const avg0 = t0.notes.reduce((s, n) => s + n.midi, 0) / Math.max(1, t0.notes.length);
  const avg1 = t1.notes.reduce((s, n) => s + n.midi, 0) / Math.max(1, t1.notes.length);
  const namedHands = /right|left|rh|lh|treble|bass|piano|钢琴/i.test(`${t0.name} ${t1.name}`);
  const pitchSeparated = Math.abs(avg0 - avg1) >= 8;

  if (!namedHands && !pitchSeparated) return tracks;

  const rhTrack = avg0 >= avg1 ? t0 : t1;
  const lhTrack = avg0 >= avg1 ? t1 : t0;

  const mergedNotes = [
    ...rhTrack.notes.map((n) => ({ ...n, hand: 'rh' })),
    ...lhTrack.notes.map((n) => ({ ...n, hand: 'lh' }))
  ].sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);

  const mergedCC = [...(t0.controlChanges || []), ...(t1.controlChanges || [])].sort(
    (a, b) => a.tick - b.tick
  );

  return [
    {
      name: 'Piano',
      channel: 0,
      program: t0.program,
      notes: mergedNotes,
      controlChanges: mergedCC
    }
  ];
}

/**
 * 将同一小节内的离散音符按起音时间分组为单声部串行事件（同拍和弦合并、空隙自动补休止符）
 */
function quantizeBucketToEvents(notes, measureTotalTicks, divisions) {
  if (!notes || notes.length === 0) return [];

  // 按 offset 分组为和弦槽
  const byOffset = new Map();
  for (const n of notes) {
    const off = Math.max(0, Math.min(measureTotalTicks - 1, n.offset));
    if (!byOffset.has(off)) byOffset.set(off, []);
    byOffset.get(off).push(n);
  }

  const offsets = [...byOffset.keys()].sort((a, b) => a - b);
  const events = [];
  let cursor = 0;

  for (let i = 0; i < offsets.length; i++) {
    const off = offsets[i];
    if (off > cursor) {
      events.push({ rest: true, duration: (off - cursor) / divisions });
      cursor = off;
    }

    const chordNotes = byOffset.get(off);
    const nextOff = i + 1 < offsets.length ? offsets[i + 1] : measureTotalTicks;
    const maxAvail = Math.max(1, nextOff - off);

    // 去重相同音高，保持和弦最多 6 音
    const uniquePitches = [...new Set(chordNotes.map((n) => n.midi))].sort((a, b) => a - b).slice(0, 6);
    const desiredDur = Math.max(...chordNotes.map((n) => n.durationTicks));
    const clampedDur = Math.max(1, Math.min(maxAvail, desiredDur));

    const tie = chordNotes.find((n) => n.tie)?.tie || null;
    events.push({
      pitch: uniquePitches.length === 1 ? uniquePitches[0] : uniquePitches,
      duration: clampedDur / divisions,
      tie
    });
    cursor = off + clampedDur;
  }

  if (cursor < measureTotalTicks) {
    events.push({ rest: true, duration: (measureTotalTicks - cursor) / divisions });
  }

  return events;
}

/**
 * 从任意标准 MusicXML 3.1/4.0 编译出真实可回放的 Type-1 MIDI 文件（playback.mid）
 */
export function musicXmlToMidiBuffer(xml, metaOverride = null) {
  const text = String(xml || '');
  const meta = metaOverride || parseMusicXmlMetadata(text);
  const ppq = 480;

  const tempos = [];
  const timeSignatures = [];
  const keySignatures = [];
  const tracks = [];

  const partRegex = /<part\b[^>]*id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/part>/gi;
  let partMatch;
  let partIdx = 0;

  while ((partMatch = partRegex.exec(text)) !== null) {
    const partId = partMatch[1];
    const partBody = partMatch[2];
    const partMeta = meta.parts.find((p) => p.id === partId) || meta.parts[partIdx] || {
      name: `Part ${partIdx + 1}`,
      channel: partIdx === 9 ? 10 : partIdx,
      gmProgram: 0,
      isPercussion: false
    };

    const notes = [];
    const controlChanges = [];
    const pitchBends = [];
    const openTies = new Map(); // `${voice}:${midi}` -> noteRef

    let divisions = 1;
    let measureStartTick = 0;
    let currentVelocity = 76;
    let currentBeats = 4;
    let currentBeatType = 4;
    let conPedMode = false;
    let hasExplicitPedal = false;

    const measureRegex = /<measure\b[^>]*>([\s\S]*?)<\/measure>/gi;
    let mMatch;
    while ((mMatch = measureRegex.exec(partBody)) !== null) {
      const mBody = mMatch[1];
      const slideEvents = /<slide\b/i.test(mBody) ? [] : null;

      // 读 divisions / key / time
      const divM = mBody.match(/<divisions>(\d+)<\/divisions>/i);
      if (divM) divisions = Math.max(1, Number(divM[1]));

      if (partIdx === 0) {
        const beatsM = mBody.match(/<beats>(\d+)<\/beats>/i);
        const btM = mBody.match(/<beat-type>(\d+)<\/beat-type>/i);
        if (beatsM && btM) {
          currentBeats = Number(beatsM[1]);
          currentBeatType = Number(btM[1]);
          timeSignatures.push({
            tick: measureStartTick,
            numerator: currentBeats,
            denominator: currentBeatType
          });
        }
        const fifthsM = mBody.match(/<fifths>(-?\d+)<\/fifths>/i);
        if (fifthsM) {
          const modeM = mBody.match(/<mode>([^<]+)<\/mode>/i);
          keySignatures.push({
            tick: measureStartTick,
            fifths: Number(fifthsM[1]),
            mode: modeM?.[1]?.trim() === 'minor' ? 'minor' : 'major'
          });
        }
      } else {
        const beatsM = mBody.match(/<beats>(\d+)<\/beats>/i);
        const btM = mBody.match(/<beat-type>(\d+)<\/beat-type>/i);
        if (beatsM && btM) {
          currentBeats = Number(beatsM[1]);
          currentBeatType = Number(btM[1]);
        }
      }

      // 若之前遇到 "con Ped." 且全谱未写显式 <pedal>，在每小节首拍自动换踏板（自然钢琴延音）
      if (conPedMode && !hasExplicitPedal && !partMeta.isPercussion) {
        controlChanges.push({ tick: Math.max(0, measureStartTick - 4), controller: 64, value: 0 });
        controlChanges.push({ tick: measureStartTick, controller: 64, value: 127 });
      }

      // 按顺序扫描本小节内的 direction / note / backup / forward 元素
      const tokenRe = /<(direction|note|backup|forward)\b[^>]*>[\s\S]*?<\/\1>/gi;
      let cursor = 0;
      let lastNoteStart = 0;
      let maxCursor = 0;
      let tok;

      while ((tok = tokenRe.exec(mBody)) !== null) {
        const kind = tok[1].toLowerCase();
        const block = tok[0];
        const absTick = measureStartTick + Math.round((cursor / divisions) * ppq);

        if (kind === 'direction') {
          if (partIdx === 0) {
            const tempoM =
              block.match(/tempo=["']([0-9.]+)["']/i) ||
              block.match(/<per-minute>\s*([0-9.]+)\s*<\/per-minute>/i);
            if (tempoM) {
              tempos.push({ tick: absTick, bpm: Number(tempoM[1]) });
            }
          }

          // 动态力度
          const dynM = block.match(/<dynamics\b[^>]*>[\s\S]*?<([a-z]+)\s*\/>/i);
          if (dynM && DYNAMIC_VELOCITY[dynM[1].toLowerCase()]) {
            currentVelocity = DYNAMIC_VELOCITY[dynM[1].toLowerCase()];
          }

          // 延音踏板（显式 <pedal> 或文字指示 con Ped. / senza Ped.）
          const pedM = block.match(/<pedal\b[^>]*type=["']([^"']+)["']/i);
          if (pedM) {
            hasExplicitPedal = true;
            conPedMode = false;
            const pType = pedM[1].toLowerCase();
            if (pType === 'start') {
              controlChanges.push({ tick: absTick, controller: 64, value: 127 });
            } else if (pType === 'stop') {
              controlChanges.push({ tick: absTick, controller: 64, value: 0 });
            } else if (pType === 'change') {
              controlChanges.push({ tick: Math.max(0, absTick - 4), controller: 64, value: 0 });
              controlChanges.push({ tick: absTick, controller: 64, value: 127 });
            }
          } else if (!hasExplicitPedal && /<words\b[^>]*>[^<]*con\s+ped/i.test(block)) {
            if (!conPedMode) {
              conPedMode = true;
              controlChanges.push({ tick: absTick, controller: 64, value: 127 });
            }
          } else if (/<words\b[^>]*>[^<]*senza\s+ped/i.test(block)) {
            conPedMode = false;
            controlChanges.push({ tick: absTick, controller: 64, value: 0 });
          }
        } else if (kind === 'backup') {
          const d = Number(block.match(/<duration>(\d+)<\/duration>/i)?.[1] || 0);
          cursor = Math.max(0, cursor - d);
        } else if (kind === 'forward') {
          const d = Number(block.match(/<duration>(\d+)<\/duration>/i)?.[1] || 0);
          cursor += d;
          if (cursor > maxCursor) maxCursor = cursor;
        } else if (kind === 'note') {
          if (/<grace\b/i.test(block)) continue;
          const isChord = /<chord\b/i.test(block);
          const isRest = /<rest\b/i.test(block);
          const durDiv = Number(block.match(/<duration>(\d+)<\/duration>/i)?.[1] || 0);
          const voice = block.match(/<voice>([^<]+)<\/voice>/i)?.[1]?.trim() || '1';

          const noteStartDiv = isChord ? lastNoteStart : cursor;
          if (!isChord) {
            lastNoteStart = cursor;
            cursor += durDiv;
            if (cursor > maxCursor) maxCursor = cursor;
          }

          if (isRest || durDiv <= 0) continue;

          const midi = extractNoteMidi(block, partMeta.isPercussion);
          if (midi === null) continue;

          const startTick = measureStartTick + Math.round((noteStartDiv / divisions) * ppq);
          let durTicks = Math.max(12, Math.round((durDiv / divisions) * ppq));
          if (/<staccato\b/i.test(block)) {
            durTicks = Math.max(12, Math.round(durTicks * 0.55));
          }

          const hasTieStart = /<tie\b[^>]*type=["']start["']/i.test(block);
          const hasTieStop = /<tie\b[^>]*type=["']stop["']/i.test(block);
          const tieKey = `${voice}:${midi}`;
          // 只读取 note 起始标签，子元素的属性不能改变本音的起止和力度。
          const noteTag = block.slice(0, block.indexOf('>'));
          const { attack, release, velocity } = notePerformance({
            attack: noteTag.match(/\sattack\s*=\s*["']([^"']+)["']/i)?.[1],
            release: noteTag.match(/\srelease\s*=\s*["']([^"']+)["']/i)?.[1],
            dynamics: noteTag.match(/\sdynamics\s*=\s*["']([^"']+)["']/i)?.[1]
          }, divisions);

          if (hasTieStop && openTies.has(tieKey)) {
            const prevNote = openTies.get(tieKey);
            prevNote.durationTicks += durTicks;
            if (!hasTieStart) {
              if (release) prevNote.release = release;
              openTies.delete(tieKey);
            }
          } else {
            const accentBoost = /<accent\b/i.test(block) ? 14 : 0;
            const noteObj = {
              midi,
              startTick,
              durationTicks: durTicks,
              velocity: velocity ?? Math.min(127, currentVelocity + accentBoost)
            };
            if (attack) noteObj.attack = attack;
            if (!hasTieStart && release) noteObj.release = release;
            notes.push(noteObj);
            if (slideEvents) {
              const slide = block.match(/<slide\b[^>]*>/i)?.[0] || '';
              slideEvents.push({
                note: noteObj, voice, pitch: midi, start: startTick,
                get end() { return startTick + noteObj.durationTicks; },
                edge: slide.match(/\btype=["'](start|stop)["']/i)?.[1],
                number: slide.match(/\bnumber=["'](\d+)["']/i)?.[1],
                vibrato: /<other-play\b[^>]*type=["']vibrato["']\s*>\s*light\s*</i.test(block)
              });
            }
            if (hasTieStart) {
              openTies.set(tieKey, noteObj);
            }
          }
        }
      }

      if (slideEvents && !partMeta.isPercussion) {
        const bpm = tempos.findLast((t) => t.tick <= measureStartTick)?.bpm || meta.initialTempo || 72;
        pairNoteSlides(slideEvents, ppq, bpm);
      }
      const expectedMeasureDivs = Math.round(divisions * currentBeats * (4 / currentBeatType));
      const actualDivs = maxCursor > 0 ? maxCursor : expectedMeasureDivs;
      measureStartTick += Math.round((actualDivs / divisions) * ppq);
    }

    for (const n of notes) {
      if (n.slideLanding) continue;
      // 收音偏移基于记谱终点。起音提前到曲首之前时，仅截断起点。
      const endTick = n.startTick + (n.slide?.length ?? n.durationTicks) + Math.round((n.release || 0) * ppq);
      n.startTick = Math.max(0, n.startTick + Math.round((n.attack || 0) * ppq));
      n.durationTicks = Math.max(1, endTick - n.startTick);
      if (!n.slide) continue;
      n.midi = n.slide.pitch;
      for (const [pos, value] of n.slide.points) {
        pitchBends.push({ tick: n.startTick + pos * n.durationTicks, value });
      }
    }
    controlChanges.push(...expressionEvents(partMeta, ppq, measureStartTick));
    tracks.push({
      name: partMeta.name,
      channel: partMeta.isPercussion ? 9 : partMeta.channel,
      program: partMeta.gmProgram ?? 0,
      notes: notes.filter((n) => !n.slideLanding),
      pitchBends,
      controlChanges
    });
    partIdx++;
  }

  return encodeMidiBuffer({
    ppq,
    tempos: tempos.length > 0 ? tempos : [{ tick: 0, bpm: meta.initialTempo || 72 }],
    timeSignatures,
    keySignatures,
    tracks
  });
}

function extractNoteMidi(noteXml, isPercussion) {
  if (isPercussion) {
    const step = noteXml.match(/<display-step>([A-G])<\/display-step>/i)?.[1]?.toUpperCase();
    const oct = Number(noteXml.match(/<display-octave>(-?\d+)<\/display-octave>/i)?.[1] ?? 4);
    if (!step) return 36;
    // 常见五线谱鼓位映射至 GM 打击乐键位
    if (oct <= 4 && (step === 'F' || step === 'E')) return 36; // Bass Drum
    if (oct === 5 && step === 'C') return 38; // Acoustic Snare
    if (oct >= 5 && step === 'G') return 42; // Closed Hi-Hat
    if (oct >= 5 && step === 'A') return 49; // Crash Cymbal
    return 38;
  }
  const step = noteXml.match(/<step>([A-G])<\/step>/i)?.[1]?.toUpperCase();
  const octStr = noteXml.match(/<octave>(-?\d+)<\/octave>/i)?.[1];
  if (!step || octStr === undefined) return null;
  const alter = Number(noteXml.match(/<alter>(-?\d+)<\/alter>/i)?.[1] || 0);
  const octave = Number(octStr);
  return Math.max(0, Math.min(127, (octave + 1) * 12 + STEP_TO_PC[step] + alter));
}
