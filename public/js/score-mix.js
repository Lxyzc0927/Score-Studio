// 自动化横坐标按整曲累计四分音符计，0 是第一小节第一拍。纵坐标为相对用户推子的分贝值。
function curve(points, maxDb) {
  if (!Array.isArray(points)) return [];
  const out = [];
  for (const point of points) {
    if (!Array.isArray(point)) continue;
    const [beat, db] = point;
    if (!Number.isFinite(beat) || !Number.isFinite(db) || beat < 0 || beat <= (out.at(-1)?.[0] ?? -1)) continue;
    out.push([beat, Math.max(-48, Math.min(maxDb, db))]);
  }
  return out;
}

export function mixDbAt(points, beat) {
  if (!points?.length) return 0;
  if (beat <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [end, target] = points[i];
    if (beat > end) continue;
    const [start, origin] = points[i - 1];
    return origin + (target - origin) * (beat - start) / (end - start);
  }
  return points.at(-1)[1];
}

// SpessaSynth 的 CC11 按平方律控制幅度，保留用户的 CC7 与触键力度。
export function expressionAtDb(db) {
  return Math.max(1, Math.min(127, Math.round(127 * 10 ** (db / 40))));
}

export function mixLanes(parts) {
  return parts.filter((p) => p.mix).map((p) => ({
    id: p.id, preset: p.vstPreset, program: p.gmProgram,
    expression: curve(p.mix.expressionDb, 0),
    nativeTrim: curve(p.mix.presetTrimDb, 18),
    gmTrim: curve(p.mix.soundFontDb, 0),
  }));
}

// MIDI 使用通用音库曲线，专用于某款 Kontakt 音色的增益不写入通用文件。
export function expressionEvents(part, ppq, endTick) {
  const [lane] = mixLanes([part]);
  if (!lane || (!lane.expression.length && !lane.gmTrim.length)) return [];
  const events = [];
  const step = Math.max(1, Math.round(ppq / 32));
  let previous = 127;
  for (let tick = 0; tick < endTick; tick += step) {
    const beat = tick / ppq;
    const value = expressionAtDb(mixDbAt(lane.expression, beat) + mixDbAt(lane.gmTrim, beat));
    if (previous !== value) events.push({ tick, controller: 11, value });
    previous = value;
  }
  if (previous !== 127) events.push({ tick: endTick, controller: 11, value: 127 });
  return events;
}

export class ScoreMix {
  constructor(audio) {
    this.audio = audio;
    this.lanes = [];
    this.starts = [];
    this.sent = new Map();
    this.fallback = new Map();
  }

  setMeter(measureBeats) {
    let beat = 0;
    this.starts = measureBeats.map((len) => {
      const start = beat;
      beat += Number(len) || 4;
      return start;
    });
  }

  load(parts) {
    this.reset();
    this.lanes = mixLanes(parts);
  }

  reset() {
    const a = this.audio;
    for (const [id, prev] of this.sent) {
      const p = a.parts.get(id);
      if (!p) continue;
      if (prev.host === a.ensemble.token && prev.trim) a.ensemble.send({ partId: id, trimDb: 0 });
      if (prev.synth && prev.cc !== 127) prev.synth.controllerChange(p.channel, 11, 127);
      if (prev.port && prev.midi !== 127) a._midiSend([0xb0 | p.channel, 11, 127]);
    }
    this.sent.clear();
    this.fallback.clear();
  }

  update(measure, beat) {
    const a = this.audio;
    const pos = (this.starts[measure] ?? 0) + beat;
    for (const lane of this.lanes) {
      const id = lane.id;
      const p = a.parts.get(id);
      if (!p || (a.soloViewedPartId && a.soloViewedPartId !== id)) continue;
      const prev = this.sent.get(id) ?? {};
      const db = mixDbAt(lane.expression, pos);
      const host = a.ensemble;
      const route = host.has(id) && host.routes.get(id);
      if (route && host.supportsTrimDb) {
        // 音色校准只对原来测量的预设生效，用户改用其他乐器时不沿用额外提升。
        const nativeDb = db + (lane.preset === route ? mixDbAt(lane.nativeTrim, pos) : 0);
        const trim = Math.round(Math.max(-48, Math.min(18, nativeDb)) * 10) / 10;
        if (prev.host !== host.token || prev.trim !== trim) {
          if (trim || prev.trim) host.send({ partId: id, trimDb: trim });
          prev.host = host.token;
          prev.trim = trim;
        }
      }
      // 分谱表回放固定使用原谱的 GM 音色，不受此前手选音色的音色库号影响。
      const originalGm = (p.program === lane.program && !p.bank) || (route && route === p.vstSplit?.preset);
      const localDb = db + (originalGm ? mixDbAt(lane.gmTrim, pos) : 0);
      this.fallback.set(id, 10 ** (db / 20));
      const cc = expressionAtDb(localDb);
      if (a.synth && a.mode === "soundfont" && (prev.synth !== a.synth || prev.cc !== cc)) {
        a.synth.controllerChange(p.channel, 11, cc);
        prev.synth = a.synth;
        prev.cc = cc;
      }
      if (a.isMidiActive()) {
        const value = expressionAtDb(db);
        if (prev.port !== a.midiOutput || prev.midi !== value) {
          a._midiSend([0xb0 | p.channel, 11, value]);
          prev.port = a.midiOutput;
          prev.midi = value;
        }
      }
      this.sent.set(id, prev);
    }
  }
}
