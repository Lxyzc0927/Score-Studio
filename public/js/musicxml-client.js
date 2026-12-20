/**
 * 客户端通用 MusicXML 时间轴解析器与自适应单行系统切片器
 * 让预置曲目、独立乐器分谱和本地上传的 .musicxml/.mxl/.mid 文件，
 * 无需预先构建 timing.json / systems/ 即可在 1:1 单行翻页画布上精准同步播放与高亮。
 */

import { notePerformance, pairNoteSlides } from "./note-performance.js";

const STEP_TO_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const DYN_VEL = {
  ppp: 0.25,
  pp: 0.36,
  p: 0.48,
  mp: 0.6,
  mf: 0.72,
  f: 0.85,
  ff: 0.95,
  fff: 1.0,
};

function directText(parent, tag) {
  const el = parent?.querySelector?.(`:scope > ${tag}`);
  return el ? el.textContent.trim() : "";
}

/**
 * 解析任意标准 MusicXML 为 Transport 所需的完整 timing 对象（支持多乐器/多通道/变速/踏板）
 */
export function buildTimingFromMusicXml(xmlText, meta = {}) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("MusicXML 解析失败（XML 语法错误）");
  }

  const partEls = [...doc.querySelectorAll("score-partwise > part")];
  if (!partEls.length) {
    throw new Error("MusicXML 中未找到任何 <part>");
  }

  const metaParts = Array.isArray(meta.parts) ? meta.parts : [];
  const scorePartInfo = new Map();
  doc.querySelectorAll("part-list > score-part").forEach((sp, idx) => {
    const id = sp.getAttribute("id") || `P${idx + 1}`;
    const name = directText(sp, "part-name") || `Part ${idx + 1}`;
    const chStr = sp.querySelector("midi-channel")?.textContent?.trim();
    const progStr = sp.querySelector("midi-program")?.textContent?.trim();
    const matchMeta = metaParts.find((p) => p.id === id) || metaParts[idx] || {};
    const isPerc = Boolean(matchMeta.isPercussion || Number(chStr) === 10 || /drum|perc|鼓/i.test(name));
    scorePartInfo.set(id, {
      id,
      slug: matchMeta.slug || `part-${idx + 1}`,
      name: matchMeta.name || name,
      channel: isPerc ? 9 : matchMeta.channel ?? (chStr ? Math.max(0, Number(chStr) - 1) : idx),
      gmProgram: matchMeta.gmProgram ?? (progStr ? Math.max(0, Number(progStr) - 1) : 0),
      isPercussion: isPerc,
      color: matchMeta.color || (idx === 0 ? "#b93b5d" : idx === 1 ? "#0a7883" : "#7d5c36"),
    });
  });

  // 第一遍扫描第一声部：收集全局每小节拍号与速度（BPM）
  const firstMeasures = [...partEls[0].querySelectorAll(":scope > measure")];
  const measureCount = Math.max(1, firstMeasures.length);
  const measureBeats = [];
  const measureBpm = [];
  const rehearsalMarks = [];

  let curBeats = 4;
  let curBeatType = 4;
  let curBpm = Number(meta.initialTempo || 68) || 68;

  firstMeasures.forEach((mEl, idx) => {
    const beatsEl = mEl.querySelector("attributes > time > beats");
    const btEl = mEl.querySelector("attributes > time > beat-type");
    if (beatsEl && btEl) {
      curBeats = Number(beatsEl.textContent) || 4;
      curBeatType = Number(btEl.textContent) || 4;
    }

    const soundTempo = mEl.querySelector("direction > sound[tempo]");
    const perMin = mEl.querySelector("direction metronome > per-minute");
    if (soundTempo) {
      const v = Number(soundTempo.getAttribute("tempo"));
      if (Number.isFinite(v) && v > 15) curBpm = v;
    } else if (perMin) {
      const v = Number(perMin.textContent);
      if (Number.isFinite(v) && v > 15) curBpm = v;
    }

    const reh = mEl.querySelector("direction rehearsal");
    if (reh && reh.textContent.trim()) {
      rehearsalMarks.push({ label: reh.textContent.trim(), start: idx + 1 });
    }

    measureBeats.push(curBeats * (4 / curBeatType));
    measureBpm.push(curBpm);
  });

  const measureStarts = [];
  const measureDurations = [];
  let accSec = 0;
  for (let i = 0; i < measureCount; i++) {
    measureStarts.push(Number(accSec.toFixed(4)));
    const sec = (measureBeats[i] / measureBpm[i]) * 60;
    measureDurations.push(Number(sec.toFixed(4)));
    accSec += sec;
  }
  const total = Number(Math.max(1, accSec + 1.2).toFixed(3));

  // 解析所有声部音符与踏板区间
  const notes = [];
  const pedalSpans = [];
  const isSinglePart = partEls.length === 1;

  partEls.forEach((partEl, pIdx) => {
    const partId = partEl.getAttribute("id") || `P${pIdx + 1}`;
    const pInfo = scorePartInfo.get(partId) || {
      id: partId,
      slug: `part-${pIdx + 1}`,
      name: `Part ${pIdx + 1}`,
      channel: pIdx,
      gmProgram: 0,
      isPercussion: false,
      color: "#b93b5d",
    };

    const mEls = [...partEl.querySelectorAll(":scope > measure")];
    let divisions = 1;
    let curVel = 0.68;
    let pedalDownAt = null;
    const openTies = new Map();

    mEls.forEach((mEl, mIdx) => {
      if (mIdx >= measureCount) return;
      const divEl = mEl.querySelector("attributes > divisions");
      if (divEl) divisions = Math.max(1, Number(divEl.textContent) || 1);

      const mStart = measureStarts[mIdx];
      const mDur = measureDurations[mIdx];
      const mTotalBeats = measureBeats[mIdx] || 4;

      let cursorDiv = 0;
      let lastNoteStartDiv = 0;
      const slideEvents = mEl.querySelector("slide") ? [] : null;

      for (const child of mEl.children) {
        const tag = child.tagName.toLowerCase();
        if (tag === "backup") {
          const d = Number(directText(child, "duration")) || 0;
          cursorDiv = Math.max(0, cursorDiv - d);
        } else if (tag === "forward") {
          const d = Number(directText(child, "duration")) || 0;
          cursorDiv += d;
        } else if (tag === "direction") {
          const dynTag = child.querySelector("dynamics > *")?.tagName?.toLowerCase();
          if (dynTag && DYN_VEL[dynTag]) curVel = DYN_VEL[dynTag];

          const ped = child.querySelector("pedal");
          if (ped) {
            const pType = (ped.getAttribute("type") || "").toLowerCase();
            const beatPos = cursorDiv / divisions;
            const tSec = mStart + (beatPos / mTotalBeats) * mDur;
            if (pType === "start") {
              if (pedalDownAt == null) pedalDownAt = tSec;
            } else if (pType === "stop") {
              if (pedalDownAt != null) {
                pedalSpans.push({ start: pedalDownAt, end: tSec, partId: pInfo.id, channel: pInfo.channel });
                pedalDownAt = null;
              }
            } else if (pType === "change") {
              if (pedalDownAt != null) {
                pedalSpans.push({ start: pedalDownAt, end: Math.max(pedalDownAt, tSec - 0.03), partId: pInfo.id, channel: pInfo.channel });
              }
              pedalDownAt = tSec;
            }
          }
        } else if (tag === "note") {
          if (child.querySelector("grace")) continue;
          const isChord = Boolean(child.querySelector("chord"));
          const isRest = Boolean(child.querySelector("rest"));
          const durDiv = Number(directText(child, "duration")) || 0;

          const startDiv = isChord ? lastNoteStartDiv : cursorDiv;
          if (!isChord) {
            lastNoteStartDiv = cursorDiv;
            cursorDiv += durDiv;
          }
          if (isRest || durDiv <= 0) continue;

          const pitchEl = child.querySelector("pitch");
          const unpitchedEl = child.querySelector("unpitched");
          let midi = null;
          if (pitchEl) {
            const step = directText(pitchEl, "step").toUpperCase();
            const alter = Number(directText(pitchEl, "alter")) || 0;
            const octave = Number(directText(pitchEl, "octave"));
            if (step in STEP_TO_PC && Number.isFinite(octave)) {
              midi = (octave + 1) * 12 + STEP_TO_PC[step] + alter;
            }
          } else if (unpitchedEl) {
            midi = 38;
          }
          if (midi == null) continue;

          const staffNum = Number(directText(child, "staff")) || 1;
          const voice = directText(child, "voice") || "1";
          const beat = Number((startDiv / divisions).toFixed(4));
          const durBeats = Number((durDiv / divisions).toFixed(4));
          const hand = isSinglePart ? (staffNum === 2 ? 2 : 1) : staffNum === 2 ? 2 : 1;

          const ties = [...child.querySelectorAll("tie")].map((t) => t.getAttribute("type"));
          const tieStart = ties.includes("start");
          const tieStop = ties.includes("stop");
          const tieKey = `${partId}:${voice}:${midi}`;
          const { attack, release, velocity } = notePerformance({
            attack: child.getAttribute("attack"),
            release: child.getAttribute("release"),
            dynamics: child.getAttribute("dynamics"),
          }, divisions);

          if (tieStop && openTies.has(tieKey)) {
            const prev = openTies.get(tieKey);
            prev.d = Number((prev.d + durBeats).toFixed(4));
            if (!tieStart && release) prev.release = release;
            if (!tieStart) openTies.delete(tieKey);
          } else {
            const noteRec = {
              m: mIdx + 1,
              b: beat,
              d: durBeats,
              p: midi,
              h: hand,
              v: velocity == null ? curVel : velocity / 127,
              partId: pInfo.id,
              partSlug: pInfo.slug,
              channel: pInfo.channel,
              program: pInfo.gmProgram,
              color: isSinglePart ? null : pInfo.color,
            };
            const instrumentId = child.querySelector(":scope > instrument")?.getAttribute("id")?.trim();
            if (instrumentId) noteRec.instrumentId = instrumentId;
            if (attack) noteRec.attack = attack;
            if (!tieStart && release) noteRec.release = release;
            notes.push(noteRec);
            if (slideEvents) {
              const slide = child.querySelector("notations > slide");
              slideEvents.push({
                note: noteRec, voice, pitch: midi, start: beat,
                get end() { return beat + noteRec.d; },
                edge: slide?.getAttribute("type"),
                number: slide?.getAttribute("number"),
                vibrato: child.querySelector('other-play[type="vibrato"]')?.textContent.trim() === "light",
              });
            }
            if (tieStart) openTies.set(tieKey, noteRec);
          }
        }
      }
      if (slideEvents && !pInfo.isPercussion) pairNoteSlides(slideEvents, 1, measureBpm[mIdx]);
    });

    if (pedalDownAt != null) {
      pedalSpans.push({ start: pedalDownAt, end: total, partId: pInfo.id, channel: pInfo.channel });
    }
  });

  // 段落列表
  let sections = [];
  if (Array.isArray(meta.sections) && meta.sections.length > 0) {
    sections = meta.sections.map((s) => ({
      label: s.label || s.name || "",
      start: s.start ?? s.startMeasure ?? 1,
      end: s.end ?? s.endMeasure ?? measureCount,
    }));
  } else if (rehearsalMarks.length > 0) {
    if (rehearsalMarks[0].start > 1) {
      sections.push({ label: "前奏", start: 1, end: rehearsalMarks[0].start - 1 });
    }
    for (let i = 0; i < rehearsalMarks.length; i++) {
      const cur = rehearsalMarks[i];
      const nextEnd = i + 1 < rehearsalMarks.length ? rehearsalMarks[i + 1].start - 1 : measureCount;
      sections.push({
        label: /^[A-Z]$/.test(cur.label) ? `${cur.label}段` : cur.label,
        start: cur.start,
        end: Math.max(cur.start, nextEnd),
      });
    }
  } else {
    sections = [{ label: "全曲", start: 1, end: measureCount }];
  }

  return {
    total,
    measureStarts,
    measureDurations,
    measureBeats,
    sections,
    pedalSpans,
    notes,
  };
}

/**
 * 将任意完整 MusicXML 按小节密度自适应切分为单行系统（常规 4 小节/行，密集 16/32 分音符 2 小节/行）
 * 每份切片自动保留第一小节的 <attributes>（调号、拍号、谱号、divisions），确保 OSMD 独立完美渲染。
 */
export function sliceMusicXmlIntoSystems(xmlText) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    return [{ start: 1, end: 1, xml: xmlText }];
  }

  const root = doc.querySelector("score-partwise");
  const partList = root?.querySelector(":scope > part-list");
  const partEls = [...(root?.querySelectorAll(":scope > part") || [])];
  if (!root || !partList || !partEls.length) {
    return [{ start: 1, end: 1, xml: xmlText }];
  }

  const totalMeasures = Math.max(
    1,
    ...partEls.map((p) => p.querySelectorAll(":scope > measure").length)
  );

  // 统计每小节音符密度以决定 4 小节/行 或 2 小节/行
  const densityByMeasure = Array.from({ length: totalMeasures }, (_, mIdx) => {
    let maxNotes = 0;
    for (const p of partEls) {
      const m = p.querySelectorAll(":scope > measure")[mIdx];
      if (!m) continue;
      const count = m.querySelectorAll("note:not(:has(chord))").length;
      if (count > maxNotes) maxNotes = count;
    }
    return maxNotes;
  });

  const isMultiPart = partEls.length > 1;
  const ranges = [];
  let cursor = 0;
  while (cursor < totalMeasures) {
    const remaining = totalMeasures - cursor;
    let take = Math.min(4, remaining);
    const localMax = Math.max(...densityByMeasure.slice(cursor, cursor + take));
    if (localMax >= 22 || (isMultiPart && localMax >= 14)) {
      take = Math.min(2, remaining);
    } else if (remaining === 5) {
      take = 3; // 避免末行孤单 1 小节
    }
    ranges.push({ start: cursor + 1, end: cursor + take });
    cursor += take;
  }

  const serializer = new XMLSerializer();
  const partListXml = serializer.serializeToString(partList);

  // 为每个声部缓存初始 attributes（调号、拍号、谱号、divisions、staves）
  const partBaseAttrs = partEls.map((p) => {
    const m0 = p.querySelector(":scope > measure");
    const attr = m0?.querySelector(":scope > attributes");
    return attr ? attr.cloneNode(true) : null;
  });

  const systems = [];
  for (const { start, end } of ranges) {
    const partsOut = [];
    partEls.forEach((partEl, pIdx) => {
      const partId = partEl.getAttribute("id") || `P${pIdx + 1}`;
      const allMeasures = [...partEl.querySelectorAll(":scope > measure")];
      const slicedMeasures = [];

      // 追踪截至 start 之前最新的 key / time / divisions
      let latestDivisions = null;
      let latestKey = null;
      let latestTime = null;
      for (let i = 0; i < start - 1 && i < allMeasures.length; i++) {
        const a = allMeasures[i].querySelector(":scope > attributes");
        if (!a) continue;
        const d = a.querySelector("divisions");
        const k = a.querySelector("key");
        const t = a.querySelector("time");
        if (d) latestDivisions = d.cloneNode(true);
        if (k) latestKey = k.cloneNode(true);
        if (t) latestTime = t.cloneNode(true);
      }

      for (let mNum = start; mNum <= end; mNum++) {
        const orig = allMeasures[mNum - 1];
        if (!orig) continue;
        const clone = orig.cloneNode(true);
        // 仅在本行第 1 小节注入必需的 attributes（若原小节未自带）
        if (mNum === start && start > 1 && partBaseAttrs[pIdx]) {
          let attr = clone.querySelector(":scope > attributes");
          if (!attr) {
            attr = partBaseAttrs[pIdx].cloneNode(true);
            if (latestDivisions && attr.querySelector("divisions")) {
              attr.replaceChild(latestDivisions.cloneNode(true), attr.querySelector("divisions"));
            }
            if (latestKey && attr.querySelector("key")) {
              attr.replaceChild(latestKey.cloneNode(true), attr.querySelector("key"));
            }
            if (latestTime && attr.querySelector("time")) {
              attr.replaceChild(latestTime.cloneNode(true), attr.querySelector("time"));
            }
            // 移除后续小节不需要的重复 time 仅保留拍号/调号/谱号
            clone.insertBefore(attr, clone.firstChild);
          } else {
            // 补齐缺失的 clef / staves / divisions / key
            for (const neededTag of ["divisions", "key", "staves"]) {
              if (!attr.querySelector(neededTag)) {
                const srcNode = partBaseAttrs[pIdx].querySelector(neededTag);
                if (srcNode) attr.appendChild(srcNode.cloneNode(true));
              }
            }
            if (!attr.querySelector("clef")) {
              partBaseAttrs[pIdx].querySelectorAll("clef").forEach((c) => attr.appendChild(c.cloneNode(true)));
            }
          }
        }
        slicedMeasures.push(serializer.serializeToString(clone));
      }

      partsOut.push(`  <part id="${partId}">\n${slicedMeasures.join("\n")}\n  </part>`);
    });

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  ${partListXml}\n${partsOut.join("\n")}\n</score-partwise>`;
    systems.push({ start, end, xml });
  }

  return systems;
}
