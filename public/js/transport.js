/**
 * Transport — clock, segment seek, A–B loop, key/pedal state derivation, multi-part audio scheduling.
 * Supports both pre-compiled demo timing.json AND live multi-instrument MusicXML timing graphs.
 */
export class Transport {
  constructor({ timing, audio, view, keyboard, onFrame }) {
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
    this._lastPedalDown = false;
    this.viewedPartId = null; // 切换单乐器分谱时可选只高亮该声部

    this.loadTiming(timing);
  }

  loadTiming(timing) {
    this.playing = false;
    this._lastPedalDown = false;
    this.audio.allNotesOff();
    this.timing = timing;
    this.total = Math.max(0.5, Number(timing.total) || 1);
    this.starts = timing.measureStarts || [0];
    this.durations = timing.measureDurations || [4];
    this.measureBeats = timing.measureBeats || this.starts.map(() => 4);
    this.sections = (timing.sections || []).map((s) => ({
      label: s.label || s.name || "",
      start: s.start ?? s.startMeasure ?? 1,
      end: s.end ?? s.endMeasure ?? this.starts.length,
    }));
    this.pedalSpans = Array.isArray(timing.pedalSpans) ? timing.pedalSpans : null;

    this.notes = [];
    for (const n of timing.notes || []) {
      const mi = Math.max(0, Math.min(this.starts.length - 1, (n.m || 1) - 1));
      const mBeats = this.measureBeats[mi] || 4;
      const start = this.starts[mi] + (n.b / mBeats) * this.durations[mi];
      const end = start + (n.d / mBeats) * this.durations[mi];
      const scoreDurBeats = n.sd != null ? Number(n.sd) : Number(n.d);
      const scoreEnd = start + (Math.max(0.01, scoreDurBeats) / mBeats) * this.durations[mi];
      this.notes.push({
        mi,
        b: n.b,
        p: n.p,
        h: n.h || 1,
        v: n.v ?? (n.h === 1 ? 0.7 : 0.62),
        partId: n.partId || null,
        partSlug: n.partSlug || null,
        channel: n.channel ?? 0,
        program: n.program ?? 0,
        color: n.color || null,
        start,
        end,
        scoreEnd,
      });
    }
    this.notes.sort((a, b) => a.start - b.start || a.p - b.p);

    this.byMeasure = this.starts.map(() => []);
    for (const n of this.notes) this.byMeasure[n.mi].push(n);

    this.t = -0.001;
    this.loopA = null;
    this.loopB = null;
    this.schedI = 0;
    this._lastPedalDown = false;
  }

  setViewedPartId(partIdOrNull) {
    this.viewedPartId = partIdOrNull || null;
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

  beatAt(mi, t) {
    const span = this.durations[mi] || 1;
    const mBeats = this.measureBeats[mi] || 4;
    return Math.max(0, Math.min(mBeats, ((t - this.starts[mi]) / span) * mBeats));
  }

  pedalAt(mi, t) {
    if (t < 0) return false;
    if (this.pedalSpans && this.pedalSpans.length > 0) {
      for (const sp of this.pedalSpans) {
        if (t >= sp.start && t < sp.end) return true;
      }
      return false;
    }
    const pedalStart = this.starts[mi] + Math.min(0.32, this.durations[mi] * 0.055);
    return t >= pedalStart;
  }

  pedalWindowStart(mi, t) {
    if (this.pedalSpans && this.pedalSpans.length > 0) {
      for (const sp of this.pedalSpans) {
        if (t >= sp.start && t < sp.end) return sp.start;
      }
      return t;
    }
    return this.starts[mi] + Math.min(0.32, this.durations[mi] * 0.055);
  }

  syncScheduleHead() {
    this.schedI = this.firstNoteAtOrAfter(this.t);
  }

  seek(t) {
    this.t = Math.max(-0.001, Math.min(this.total, t));
    this.schedI = this.firstNoteAtOrAfter(this.t);
    if (this.playing) {
      this.audio.allNotesOff();
      this._lastPedalDown = false;
    }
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
    this.audio.resume();
    this.playing = true;
    if (this.t >= this.total - 0.05) this.seek(0);
    this.schedI = this.firstNoteAtOrAfter(this.t);
    this.emit(true);
  }

  pause() {
    this.playing = false;
    this._lastPedalDown = false;
    this.audio.allNotesOff();
    this.emit(true);
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  setRate(rate) {
    this.rate = Math.max(0.5, Math.min(1.6, Number(rate.toFixed(2))));
    this.schedI = this.firstNoteAtOrAfter(this.t);
    this.emit(true);
  }

  nudgeRate(delta) {
    this.setRate(this.rate + delta);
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
    if (this.playing) {
      this.t += dt * this.rate;
      if (this.loopA != null && this.loopB != null && this.t >= this.loopB) {
        this.t = this.loopA;
        this.schedI = this.firstNoteAtOrAfter(this.t);
        this.audio.allNotesOff();
      }
      if (this.t >= this.total) {
        this.t = this.total;
        this.playing = false;
        this.audio.allNotesOff();
      }
      this.schedule();
    }
    this.emit(false);
  }

  schedule() {
    const ctx = this.audio.ensure();
    if (!ctx || this.audio.muted) return;

    // 同步真实 CC64 延音踏板到 SpessaSynth 钢琴通道
    const miNow = this.measureAt(this.t);
    const pedalNow = this.pedalAt(miNow, this.t);
    if (pedalNow !== this._lastPedalDown) {
      this._lastPedalDown = pedalNow;
      this.audio.setPedal(pedalNow, 0);
    }

    const horizon = 0.22 * this.rate + 0.02;
    while (this.schedI < this.notes.length) {
      const n = this.notes[this.schedI];
      if (n.start > this.t + horizon) break;
      this.schedI += 1;
      if (n.end <= this.t + 0.005) continue;
      const when = ctx.currentTime + Math.max(0, (n.start - this.t) / this.rate);
      const dur = Math.max(0.08, (n.end - n.start) / this.rate);
      this.audio.noteOn(n.p, when, dur, n.h, n.v, {
        partId: n.partId,
        channel: n.channel,
        program: n.program,
      });
    }
  }

  snapshot() {
    const mi = this.measureAt(this.t);
    const beat = this.beatAt(mi, this.t);
    const pedal = this.pedalAt(mi, this.t);
    const pedalStart = this.pedalWindowStart(mi, this.t);

    const keys = new Map();
    const active = [];
    for (let k = Math.max(0, mi - 1); k <= mi; k++) {
      for (const n of this.byMeasure[k]) {
        const matchesView = !this.viewedPartId || !n.partId || n.partId === this.viewedPartId;
        if (!matchesView) continue;
        if (n.start <= this.t && this.t < n.end) {
          keys.set(n.p, { kind: "press", hand: n.h });
        }
        if (k === mi && n.start <= this.t && this.t < n.scoreEnd) {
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
    if (pedal) {
      for (let k = Math.max(0, mi - 1); k <= mi; k++) {
        for (const n of this.byMeasure[k]) {
          const matchesView = !this.viewedPartId || !n.partId || n.partId === this.viewedPartId;
          if (matchesView && n.end <= this.t && n.end >= pedalStart && !keys.has(n.p)) {
            keys.set(n.p, { kind: "sustain", hand: n.h });
          }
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
      pedal,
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
