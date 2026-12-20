// 在滑音途中定位时保持当前位置的弯音值，余下控制点按剩余时长重新计时。
export function remainingBend(points, fraction) {
  if (!points?.length || fraction <= 0) return points;
  if (fraction >= 1) return [[0, 8192]];
  const start = points.findLast((point) => point[0] <= fraction) || points[0];
  const rest = points.filter(([pos]) => pos > fraction)
    .map(([pos, wheel]) => [(pos - fraction) / (1 - fraction), wheel]);
  return [[0, start[1]], ...rest];
}

/**
 * 乐谱保留两个可见音头，演奏时由一次起音和 14 位弯音组成。
 * 仅连接同声部、紧邻且处于默认 ±2 半音范围的单音，防止整组和弦被弯音带走。
 */
export function pairSlides(events, ticksPerBeat = 1, bpm = 66) {
  const starts = new Map();
  for (const cur of events) {
    if (!cur.edge) continue;
    const key = [cur.voice, cur.number || "1"].join(":");
    if (cur.edge === "start") {
      starts.set(key, cur);
      continue;
    }
    const src = starts.get(key);
    if (cur.edge !== "stop" || !src) continue;
    starts.delete(key);
    const delta = src.pitch - cur.pitch;
    const lead = cur.start - src.start;
    const len = cur.end - src.start;
    if (!delta || Math.abs(delta) > 2 || lead <= 0 || len <= lead || Math.abs(cur.start - src.end) > 1e-4) continue;
    if (events.some((n) => n !== cur && n !== src && n.start < cur.end - 1e-4 && n.end > src.start + 1e-4)) continue;
    const seconds = (len / ticksPerBeat) * 60 / bpm;
    const land = lead / len;
    const begin = land * 0.33;
    const steps = Math.min(512, Math.max(16, Math.ceil(seconds * 72)));
    const points = [];
    for (let i = 0; i < steps; i++) {
      const pos = i / steps;
      const x = Math.min(1, Math.max(0, (pos - begin) / (land - begin)));
      let semitones = delta * (1 - x * x * (3 - 2 * x));
      if (cur.vibrato && pos > land) {
        const age = (pos - land) * seconds;
        const remaining = (1 - pos) * seconds;
        const depth = Math.min(1, Math.max(0, (age - 0.10) / 0.40), remaining / 0.17);
        semitones += 0.105 * depth * Math.sin(2 * Math.PI * 5.55 * age);
        semitones -= 0.13 * Math.max(0, 1 - remaining / 0.11);
      }
      const wheel = Math.max(0, Math.min(16383, Math.round(8192 + 4096 * semitones)));
      if (wheel !== points.at(-1)?.[1]) points.push([pos, wheel]);
    }
    points.push([1, 8192]);
    src.note.slide = { pitch: cur.pitch, length: len, points };
    cur.note.slideLanding = true;
  }
}
