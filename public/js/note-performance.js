import { pairSlides } from "./pitch-expression.js";

// MusicXML 的起音和收音以当前 divisions 为单位，力度 100% 对应 MIDI 90。
export function notePerformance({ attack, release, dynamics }, divisions) {
  const offset = (value) => Number.isFinite(Number(value)) ? Number(value) / divisions : 0;
  const percent = dynamics == null || String(dynamics).trim() === "" ? NaN : Number(dynamics);
  return {
    attack: offset(attack),
    release: offset(release),
    velocity: Number.isFinite(percent) ? Math.max(1, Math.min(127, Math.round(percent * 90 / 100))) : undefined,
  };
}

// 按实际演奏区间检查滑音是否与其他音重叠，避免让同一通道的和弦一起弯音。
export function pairNoteSlides(events, unitsPerBeat, bpm) {
  if (!events.some(({ note }) => note.attack || note.release)) {
    pairSlides(events, unitsPerBeat, bpm);
    return;
  }
  const played = events.map((event) => ({
    ...event,
    start: event.start + (event.note.attack || 0) * unitsPerBeat,
    end: event.end + (event.note.release || 0) * unitsPerBeat,
  }));
  pairSlides(played, unitsPerBeat, bpm);

  // 合并后从首音的谱面拍位算长度，收音只看落点，偏移由播放端和导出端各应用一次。
  const starts = new Map();
  for (const event of events) {
    const key = [event.voice, event.number || "1"].join(":");
    if (event.note.slide) starts.set(key, event);
    if (!event.note.slideLanding) continue;
    const source = starts.get(key);
    source.note.slide.length = event.end - source.start;
    if (event.note.release) source.note.release = event.note.release;
    else delete source.note.release;
  }
}
