/** 同一份总谱的声部和分谱共用这组音源。只保存目录 ID，不向后端发送文件路径。 */
async function post(path, payload) {
  const res = await fetch("/api/vst/ensemble" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keepalive: path === "/events",
  });
  const result = await res.json();
  if (!res.ok || !result.ok) {
    const error = new Error(result.error || "本地合奏宿主未响应");
    error.status = res.status;
    throw error;
  }
  return result;
}

export class PartEnsemble {
  constructor(audio, request = post) {
    this.audio = audio;
    this.request = request;
    this.routes = new Map();
    this.supportsTrimDb = false;
    this.names = new Map();
    this.defaults = new Map();
    this.requested = new Map();
    this.timers = new Map();
    this.scoreId = null;
    this.notify = () => {};
    this.onClaim = () => {};
    this.onDisplaced = () => {};
    this.displaced = false;
    this.busy = false;
    this.error = "";
    this.token = null;
    this.version = 0;
    this.pending = null;
    this.tail = Promise.resolve();
    this.events = [];
    this.flushing = false;
  }

  get key() { return "astra.ensemble.v1." + this.scoreId; }
  get gain() { return this.audio.muted ? 0 : this.audio.masterVolume; }

  // 一台本机宿主只有一个输出会话。新标签页接手后，旧页停止发送事件并保留配器。
  releaseToOtherTab() {
    if (!this.token || this.busy) return;
    this.stopTimers();
    this.events.length = 0;
    this.token = null;
    this.routes.clear();
    this.displaced = true;
    this.error = "本机音源已在其他页面打开。按播放键即可在此页重新连接。";
    this.onDisplaced();
    this.notify();
  }

  load(scoreId, parts) {
    this.scoreId = scoreId;
    this.defaults = new Map(parts.filter((p) => p.vstPreset).map((p) => [p.id, p.vstPreset]));
    this.requested = new Map(this.defaults);
    if (parts.length > 1) {
      try {
        const saved = JSON.parse(this.audio._loadSavedString(this.key, "null"));
        if (saved && typeof saved === "object") {
          this.requested = new Map(Object.entries(saved).filter(([id, val]) =>
            this.audio.parts.has(id) && typeof val === "string" && val.startsWith("vst:")));
        }
      } catch { /* 保存的音色表无效时采用乐谱默认值 */ }
    } else {
      this.requested.clear();
    }
    if (this.matchesPending(this.requested)) return this.pending.promise;
    const hadHost = Boolean(this.token || this.busy);
    this.stop();
    this.version++;
    this.token = null;
    this.displaced = false;
    this.routes.clear();
    this.names.clear();
    this.error = "";
    this.busy = false;
    if (hadHost || this.requested.size) return this.apply(this.requested, false);
    this.notify();
    return Promise.resolve(true);
  }

  change(id, presetId) {
    const next = new Map(this.error && !this.displaced ? this.routes : this.requested);
    if (presetId) next.set(id, presetId);
    else next.delete(id);
    return this.apply(next);
  }

  // 只复用本页最后一次未完成的配置。中途清空或换谱后，恢复原配也要重新申请会话。
  matchesPending(choices) {
    const pending = this.pending;
    return pending && pending.scoreId === this.scoreId && pending.gain === this.gain &&
      pending.parts.length === choices.size && pending.parts.every(({ partId, presetId, channel, volume }) => {
        const part = this.audio.parts.get(partId);
        return choices.get(partId) === presetId && part?.channel === channel && part?.volume === volume;
      });
  }

  apply(choices, save = true) {
    if (this.matchesPending(choices)) {
      this.pending.save ||= save;
      return this.pending.promise;
    }
    const parts = [];
    for (const [partId, presetId] of choices) {
      const p = this.audio.parts.get(partId);
      if (p) parts.push({ partId, channel: p.channel, volume: p.volume, presetId });
    }
    const pending = { scoreId: this.scoreId, parts, gain: this.gain, save };
    this.pending = pending;
    pending.promise = this.applyRequest(choices, pending);
    return pending.promise;
  }

  async applyRequest(choices, pending) {
    const version = ++this.version;
    const prev = new Map(this.routes);
    this.stop();
    this.requested = new Map(choices);
    this.busy = true;
    this.error = "";
    this.notify();
    try {
      const result = await this.request("", { parts: pending.parts, gain: pending.gain });
      if (version !== this.version) return false;
      this.token = result.token;
      this.supportsTrimDb = Boolean(result.supportsTrimDb);
      this.displaced = false;
      this.routes = new Map(result.parts.map((p) => [p.partId, p.presetId]));
      this.requested = new Map(this.routes);
      this.names = new Map(result.parts.map((p) => [p.partId, p.name]));
      this.onClaim();
      if (pending.save) this.audio._saveStorage(this.key, JSON.stringify(Object.fromEntries(this.routes)));
      this.send({ volume: this.gain });
      for (const id of this.routes.keys()) this.send({ partId: id, volume: this.audio.parts.get(id).volume });
      return true;
    } catch (err) {
      if (version !== this.version) return false;
      this.error = err.message;
      this.routes = prev;
      if (prev.size) this.requested = new Map(prev);
      return false;
    } finally {
      if (version === this.version) {
        this.pending = null;
        this.busy = false;
        this.notify();
      }
    }
  }

  has(id) { return Boolean(this.token && !this.busy && this.routes.has(id)); }

  send(event) {
    if (!this.token) return;
    this.events.push(event);
    if (!this.flushing) {
      this.flushing = true;
      queueMicrotask(() => this.flush());
    }
  }

  flush() {
    this.flushing = false;
    const token = this.token;
    const events = this.events.splice(0);
    if (!token || !events.length) return;
    // 保证同一个浏览器发出的起音、松键、停止按次序到达。
    this.tail = this.tail.then(() => {
      if (token !== this.token && !events.some((ev) => ev.stop && !ev.partId)) return;
      return this.request("/events", { token, events });
    }).catch((err) => {
      if (token !== this.token) return;
      if (err.status === 409) {
        this.releaseToOtherTab();
        return;
      }
      this.stopTimers();
      this.token = null;
      this.routes.clear();
      this.error = err.message;
      this.notify();
    });
  }

  midi(id, type, a, b) {
    if (this.has(id)) this.send({ partId: id, data: [type | this.audio.parts.get(id).channel, a, b] });
  }

  play(id, midi, when, duration, velocity, bend) {
    const timers = this.timers.get(id) || new Set();
    this.timers.set(id, timers);
    const after = (delay, fn) => {
      const timer = setTimeout(() => { timers.delete(timer); fn(); }, Math.max(0, delay));
      timers.add(timer);
    };
    // 本地声卡缓冲按 512 帧填充，提前送入事件与浏览器内的 SoundFont 对齐。
    const onset = when - 0.032;
    after((onset - this.audio.ctx.currentTime) * 1000, () => {
      if (!this.has(id) || !this.audio.isAudible({ partId: id })) return;
      // 从小节线起播时首音无法提前发送，收音仍对齐预定时间，给短音至少两个音频块。
      const remaining = Math.min(duration, Math.max(0.024, onset + duration - this.audio.ctx.currentTime));
      this.audio._bend(bend, remaining, timers, (v) => this.midi(id, 0xe0, v & 127, v >> 7));
      this.midi(id, 0x90, midi, Math.max(1, Math.min(127, Math.round(velocity * 127))));
      after(remaining * 1000, () => this.midi(id, 0x80, midi, 0));
    });
  }

  stopTimers(id) {
    for (const [key, timers] of this.timers) {
      if (id && key !== id) continue;
      for (const timer of timers) clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  stop(id) {
    this.stopTimers(id);
    if (id && !this.routes.has(id)) return;
    this.send(id ? { partId: id, stop: true } : { stop: true });
    this.flush();
  }

  leave() {
    this.stopTimers();
    if (!this.token) return;
    const payload = new Blob([JSON.stringify({ token: this.token, events: [{ stop: true }] })],
      { type: "application/json" });
    navigator.sendBeacon("/api/vst/ensemble/events", payload);
  }
}
