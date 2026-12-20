import { remainingBend } from "./pitch-expression.js";

// 同一组 [谱面拍位, 小节内秒数] 双向插值，超出范围的延音沿用末段速度。
function interpolate(points, value, axis = 0) {
  const other = 1 - axis;
  let i = 1;
  while (i < points.length - 1 && value > points[i][axis]) i++;
  const a = points[i - 1];
  const b = points[i];
  const fraction = (value - a[axis]) / (b[axis] - a[axis]);
  return a[other] + fraction * (b[other] - a[other]);
}

/**
 * Transport — clock, segment seek, A–B loop, key/pedal state derivation, multi-part audio scheduling.
 * Supports both pre-compiled demo timing.json AND live multi-instrument MusicXML timing graphs.
 */
export class Transport {
  constructor({ timing, audio, view, keyboard, onFrame, viewedPartId = null }) {
    this.audio = audio;
    this.view = view;
    this.keyboard = keyboard;
    this.onFrame = onFrame || (() => {});

    this.t = -0.001;
    this.playing = false;
    this.rate = 1;
    this.loopA = null;
    this.loopB = null;
    this.schedI = 0;
    this.current = null;
    this._pedalChannels = new Set();

    this.loadTiming(timing, viewedPartId);
  }

  loadTiming(timing, viewedPartId = null) {
    this.playing = false;
    this.reconnecting = null;
    this._applyPartView(viewedPartId, true);
    this.timing = timing;
    this.total = Math.max(0.5, Number(timing.total) || 1);
    this.starts = timing.measureStarts || [0];
    this.durations = timing.measureDurations || [4];
    this.measureBeats = timing.measureBeats || this.starts.map(() => 4);
    this.beatTimes = this.starts.map((_, mi) => {
      const points = timing.beatTimes?.[mi];
      if (!Array.isArray(points) || points.length < 2) return null;
      return points.every((p, i) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]) &&
        (!i || (p[0] > points[i - 1][0] && p[1] > points[i - 1][1]))) ? points : null;
    });
    this.audio.setMixMeter?.(this.measureBeats);
    this.sections = (timing.sections || []).map((s) => ({
      label: s.label || s.name || "",
      start: s.start ?? s.startMeasure ?? 1,
      end: s.end ?? s.endMeasure ?? this.starts.length,
    }));
    this.notes = [];
    this.maxNoteLength = 0;
    for (const n of timing.notes || []) {
      const mi = Math.max(0, Math.min(this.starts.length - 1, (n.m || 1) - 1));
      const mBeats = this.measureBeats[mi] || 4;
      const points = this.beatTimes[mi];
      // 起音和收音可能分属不同速度段，按各自的谱面拍位换算。
      const mappedTime = points
        ? (offset) => this.starts[mi] + interpolate(points, Number(n.b) + Number(offset))
        : null;
      const scoreStart = mappedTime ? mappedTime(0) : this.starts[mi] + (n.b / mBeats) * this.durations[mi];
      // 跨小节的提前起弓与收弓只改变发声时刻，谱面高亮仍跟随记谱节奏。
      const start = n.attack ? Math.max(0, this.timeAtBeat(mi, n.b + n.attack)) : scoreStart;
      const writtenEnd = mappedTime ? mappedTime(n.d) : scoreStart + (n.d / mBeats) * this.durations[mi];
      const end = Math.max(start + 0.001, n.release ? this.timeAtBeat(mi, n.b + n.d + n.release) : writtenEnd);
      const playbackEnd = n.slide
        ? Math.max(start + 0.001, this.timeAtBeat(mi, n.b + n.slide.length + (n.release || 0))) : end;
      this.maxNoteLength = Math.max(this.maxNoteLength, playbackEnd - start);
      const scoreDurBeats = Math.max(0.01, Number(n.sd ?? n.d));
      const scoreEnd = mappedTime ? mappedTime(scoreDurBeats) : scoreStart + (scoreDurBeats / mBeats) * this.durations[mi];
      this.notes.push({
        mi,
        b: n.b,
        p: n.p,
        h: n.h || 1,
        v: n.v ?? (n.h === 1 ? 0.7 : 0.62),
        partId: n.partId || null,
        instrumentId: n.instrumentId,
        partSlug: n.partSlug || null,
        channel: n.channel ?? 0,
        program: n.program ?? 0,
        color: n.color || null,
        slide: n.slide,
        slideLanding: n.slideLanding,
        start,
        end,
        playbackEnd,
        scoreStart,
        scoreEnd,
      });
    }
    this.notes.sort((a, b) => a.start - b.start || a.p - b.p);

    // 预制钢琴谱的踏板没有声部标记。只有原钢琴通道可沿用旧版自动踏板。
    this.piano = this.notes.find((n) => n.channel === 0 && n.program < 8);
    const spans = Array.isArray(timing.pedalSpans) ? timing.pedalSpans : [];
    this.pedalSpans = spans.map((sp) => ({
      ...sp,
      partId: sp.partId ?? this.piano?.partId ?? null,
      channel: sp.channel ?? 0,
    }));

    this.byMeasure = this.starts.map(() => []);
    for (const n of this.notes) this.byMeasure[n.mi].push(n);

    this.t = -0.001;
    this.loopA = null;
    this.loopB = null;
    this.schedI = 0;
  }

  _applyPartView(partIdOrNull, solo) {
    // 清除上一视图的长音、踏板和预排事件，保留各轨独立的混音设置。
    this.audio.allNotesOff();
    this._pedalChannels.clear();
    this.viewedPartId = partIdOrNull || null;
    this.soloViewedPartId = solo ? this.viewedPartId : null;
    this.audio.setSoloViewedPart?.(this.soloViewedPartId);
  }

  setViewedPartId(partIdOrNull, solo = true) {
    this._applyPartView(partIdOrNull, solo);
    this.syncScheduleHead();
    this.emit(true);
  }

  measureAt(t) {
    if (t <= 0) return 0;
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  timeAtBeat(mi, beat) {
    while (mi > 0 && beat < 0) beat += this.measureBeats[--mi] || 4;
    while (mi + 1 < this.starts.length && beat >= (this.measureBeats[mi] || 4)) {
      beat -= this.measureBeats[mi++] || 4;
    }
    const points = this.beatTimes[mi];
    const offset = points ? interpolate(points, beat) : beat * this.durations[mi] / (this.measureBeats[mi] || 4);
    return this.starts[mi] + offset;
  }

  beatAt(mi, t) {
    const span = this.durations[mi] || 1;
    const mBeats = this.measureBeats[mi] || 4;
    const points = this.beatTimes[mi];
    const elapsed = t - this.starts[mi];
    const beat = points ? interpolate(points, elapsed, 1) : (elapsed / span) * mBeats;
    return Math.max(0, Math.min(mBeats, beat));
  }

  pedalsAt(mi, t, partId) {
    const down = new Map();
    if (t < 0) return down;
    if (this.pedalSpans.length) {
      for (const sp of this.pedalSpans) {
        if (partId && sp.partId !== partId) continue;
        if (t >= sp.start && t < sp.end) down.set(sp.partId, sp);
      }
    } else if (this.piano && (!partId || this.piano.partId === partId)) {
      const start = this.starts[mi] + Math.min(0.32, this.durations[mi] * 0.055);
      if (t >= start) down.set(this.piano.partId, { start, channel: 0 });
    }
    return down;
  }

  syncScheduleHead() {
    // 只回看有可能持续到定位点的音符，由 schedule 排除已经结束的短音。
    this.schedI = this.firstNoteAtOrAfter(this.t - this.maxNoteLength);
    this._pedalChannels.clear();
  }

  seek(t) {
    this.t = Math.max(-0.001, Math.min(this.total, t));
    this.syncScheduleHead();
    if (this.playing) this.audio.allNotesOff();
    this.emit(true);
  }

  firstNoteAtOrAfter(t) {
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].start < t - 1e-4) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  seekMeasure(measureNo, fraction = 0) {
    const mi = Math.max(0, Math.min(this.starts.length - 1, measureNo - 1));
    this.seek(this.starts[mi] + this.durations[mi] * Math.max(0, Math.min(0.999, fraction)));
  }

  play() {
    if (this.playing) return;
    const bank = this.audio.resume();
    const ready = [];
    // 首拍等待本地音库，避免一段旋律开头先用临时合成音，再突然换成实际乐器。
    if (bank) {
      ready.push(new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        const done = () => { clearTimeout(timer); resolve(); };
        Promise.resolve(bank).then(done, done);
      }));
    }
    const host = this.audio.ensemble;
    if (host?.displaced && !host.busy) {
      // 切回原标签页时先取回已预热的声部，避免第一个和弦短暂改用音库。
      ready.push(host.apply(host.requested, false));
    }
    if (ready.length) {
      const pending = Promise.allSettled(ready);
      this.reconnecting = pending;
      pending.finally(() => {
        if (this.reconnecting === pending) this.reconnecting = null;
      });
    }
    if (this.t >= this.total - 0.05) this.seek(0);
    this.playing = true;
    this.syncScheduleHead();
    this.emit(true);
  }

  pause() {
    this.playing = false;
    this._pedalChannels.clear();
    this.audio.allNotesOff();
    this.emit(true);
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  setRate(rate) {
    const next = Math.max(0.5, Math.min(1.6, Number(rate.toFixed(2))));
    if (next === this.rate) return;
    if (this.playing) this.audio.allNotesOff();
    this.rate = next;
    this.syncScheduleHead();
    this.emit(true);
  }

  nudgeRate(delta) {
    this.setRate(this.rate + delta);
  }

  setLoopRange(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    const start = Math.max(0, Math.min(a, b));
    const end = Math.min(this.total, Math.max(a, b));
    if (end - start < 0.08) return false;
    this.loopA = start;
    this.loopB = end;
    this.seek(start);
    return true;
  }

  toggleLoop() {
    const mi = this.measureAt(this.t);
    if (this.loopA == null) {
      this.loopA = this.starts[mi];
      const endMi = Math.min(this.starts.length - 1, mi + 3);
      this.loopB = this.starts[endMi] + this.durations[endMi];
    } else {
      this.loopA = null;
      this.loopB = null;
    }
    this.emit(true);
  }

  stepMeasure(delta) {
    const mi = this.measureAt(this.t);
    const target = Math.max(0, Math.min(this.starts.length - 1, mi + delta));
    this.seek(this.starts[target]);
  }

  tick(dt) {
    if (this.playing && !this.reconnecting) {
      this.t += dt * this.rate;
      if (this.loopA != null && this.loopB != null && this.t >= this.loopB) {
        this.t = this.loopA;
        this.syncScheduleHead();
        this.audio.allNotesOff();
      }
      if (this.t >= this.total) {
        this.t = this.total;
        this.playing = false;
        this.audio.allNotesOff();
      }
      if (this.playing) this.schedule();
    }
    this.emit(false);
  }

  schedule() {
    const ctx = this.audio.ensure();
    if (!ctx || this.audio.muted) return;

    const miNow = this.measureAt(this.t);
    this.audio.updateScoreMix?.(miNow, this.beatAt(miNow, this.t));
    // 伴奏开启时听完整混音，谱面和键盘仍只显示所选声部。
    const channels = new Set();
    for (const [partId, sp] of this.pedalsAt(miNow, this.t, this.soloViewedPartId)) {
      if (this.audio.parts?.size > 1 && partId && !this.audio.isAudible({ partId })) continue;
      channels.add(sp.channel);
      if (!this._pedalChannels.has(sp.channel)) this.audio.setPedal(true, sp.channel);
    }
    for (const channel of this._pedalChannels) {
      if (!channels.has(channel)) this.audio.setPedal(false, channel);
    }
    this._pedalChannels = channels;

    const horizon = 0.22 * this.rate + 0.02;
    while (this.schedI < this.notes.length) {
      const n = this.notes[this.schedI];
      // 预排窗口跨过 B 点时，不要提前发出选区以外的音。
      if (n.start > this.t + horizon || (this.loopB != null && n.start >= this.loopB - 1e-6)) break;
      this.schedI += 1;
      if (this.soloViewedPartId && n.partId !== this.soloViewedPartId) continue;
      if (n.slideLanding || n.playbackEnd <= this.t + 0.005) continue;
      const when = ctx.currentTime + Math.max(0, (n.start - this.t) / this.rate);
      const length = n.playbackEnd - n.start;
      const elapsed = Math.max(0, this.t - n.start);
      const dur = Math.max(0.045, (length - elapsed) / this.rate);
      this.audio.noteOn(n.slide?.pitch ?? n.p, when, dur, n.h, n.v, {
        bend: n.slide ? remainingBend(n.slide.points, elapsed / length) : undefined,
        partId: n.partId,
        measure: n.mi + 1,
        instrumentId: n.instrumentId,
        channel: n.channel,
        program: n.program,
      });
    }
  }

  snapshot() {
    const mi = this.measureAt(this.t);
    const beat = this.beatAt(mi, this.t);
    const pedals = this.pedalsAt(mi, this.t, this.viewedPartId);

    const keys = new Map();
    const active = [];
    for (let k = Math.max(0, mi - 1); k <= Math.min(this.byMeasure.length - 1, mi + 1); k++) {
      for (const n of this.byMeasure[k]) {
        if (this.viewedPartId && n.partId !== this.viewedPartId) continue;
        if (n.start <= this.t && this.t < n.end) {
          keys.set(n.p, { kind: "press", hand: n.h });
        } else if (n.end <= this.t && n.end >= (pedals.get(n.partId)?.start ?? Infinity) && !keys.has(n.p)) {
          keys.set(n.p, { kind: "sustain", hand: n.h });
        }
        if (k === mi && n.scoreStart <= this.t && this.t < n.scoreEnd) {
          active.push({
            mi,
            beat: n.b,
            pitch: n.p,
            hand: n.h,
            color: n.color,
          });
        }
      }
    }
    const measureNo = mi + 1;
    const section = this.sections.find((s) => measureNo >= s.start && measureNo <= s.end);
    return {
      t: this.t,
      mi,
      beat,
      measureNo,
      pedal: pedals.size > 0,
      keys,
      active,
      playing: this.playing,
      rate: this.rate,
      loop: this.loopA != null,
      total: this.total,
      section: section ? section.label : "",
      progress: Math.max(0, Math.min(1, this.t / this.total)),
    };
  }

  emit(force) {
    this.current = this.snapshot();
    this.onFrame(this.current, force);
  }
}
