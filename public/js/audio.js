/**
 * Astra Score Studio — 多乐器真实采样音频引擎（SpessaSynth AudioWorklet SF2/SF3 + WebAudio 兜底）
 *
 * - 支持加载本地 /soundfonts/*.sf3 / *.sf2 开源音库（默认 FluidR3Mono_GM.sf3）
 * - 支持 16 个 MIDI 通道（Ch 9 打击乐）、GM 128 音色热切换 (programChange)、真实 CC64 延音踏板 (controllerChange)
 * - 支持分声部/左右手 Mute、Solo、独立音量；加载前或无音库时自动无缝降级为内置 WebAudio 谐波钢琴/乐器合成器
 */
export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.comp = null;
    this.muted = false;
    this.masterVolume = this._loadSavedVolume();
    this._lastNonZeroVolume = this.masterVolume > 0.01 ? this.masterVolume : 0.85;
    if (this.masterVolume <= 0.001) this.muted = true;

    // 钢琴左右手音量与静音/独奏状态（手编号：1 = 右手，2 = 左手）
    this.volume = { 1: 0.86, 2: 0.78 };
    this.handMuted = { 1: false, 2: false };
    this.handSolo = { 1: false, 2: false };

    // 多乐器声部混音表：partId -> { channel, program, volume, muted, solo, isPercussion }
    this.parts = new Map();
    this.soloViewedPartId = null;

    // 舞台键盘与独奏乐器实时音色（默认 GM 0 音乐会三角钢琴；独立通道 Ch 14 / 鼓组 Ch 9 避免与合奏冲突）
    this.keyboardProgram = 0;
    this.keyboardIsPercussion = false;
    this.liveChannel = 14;
    this._liveNoteChannel = new Map(); // midi -> active live channel

    // SpessaSynth 状态
    this.mode = "synth"; // "synth" | "loading" | "soundfont"
    this.soundFontUrl = null;
    this.synth = null;
    this.workletLoaded = false;
    this._sfLoadPromise = null;
    this._loadedSfUrl = null;
    this._scheduledTimers = new Set();
    this._pedalState = new Map(); // channel -> boolean
    this.active = new Set();
  }

  _loadSavedVolume() {
    try {
      const raw = window.localStorage?.getItem("astra.masterVolume");
      if (raw != null && raw !== "") {
        const num = Number(raw);
        if (Number.isFinite(num)) return Math.max(0, Math.min(1, num));
      }
    } catch {
      /* ignore storage errors */
    }
    return 0.85;
  }

  getEffectiveGain() {
    if (this.muted || this.masterVolume <= 0.001) return 0;
    return this.masterVolume * 0.85;
  }

  ensure() {
    if (this.ctx) return this.ctx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.getEffectiveGain();
    this.comp = this.ctx.createDynamicsCompressor();
    this.comp.threshold.value = -16;
    this.comp.knee.value = 20;
    this.comp.ratio.value = 3.0;
    this.comp.attack.value = 0.004;
    this.comp.release.value = 0.22;
    this.master.connect(this.comp).connect(this.ctx.destination);
    return this.ctx;
  }

  resume() {
    const ctx = this.ensure();
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
    // 若用户已选定 SoundFont 但尚未在 AudioContext 激活后初始化，立即后台挂载
    if (this.soundFontUrl && this.mode !== "soundfont" && !this._sfLoadPromise) {
      this.useSoundFont(this.soundFontUrl).catch(() => {});
    }
  }

  setMasterVolume(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return;
    const clamped = Math.max(0, Math.min(1, num));
    this.masterVolume = clamped;
    if (clamped > 0.01) {
      this._lastNonZeroVolume = clamped;
      this.muted = false;
    } else {
      this.muted = true;
    }
    try {
      window.localStorage?.setItem("astra.masterVolume", clamped.toFixed(3));
    } catch {
      /* ignore */
    }
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.getEffectiveGain(), this.ctx.currentTime, 0.015);
    }
  }

  setMuted(muted) {
    const nextMuted = Boolean(muted);
    if (!nextMuted && this.masterVolume <= 0.001) {
      this.masterVolume = this._lastNonZeroVolume || 0.85;
      try {
        window.localStorage?.setItem("astra.masterVolume", this.masterVolume.toFixed(3));
      } catch {
        /* ignore */
      }
    }
    this.muted = nextMuted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.getEffectiveGain(), this.ctx.currentTime, 0.02);
    }
    if (this.muted) this.allNotesOff();
  }

  setVolume(hand, value) {
    this.volume[hand] = Math.max(0, Math.min(1, value));
  }

  setHandMuted(hand, muted) {
    this.handMuted[hand] = Boolean(muted);
  }

  setHandSolo(hand, solo) {
    this.handSolo[hand] = Boolean(solo);
  }

  configureParts(partList = []) {
    this.parts.clear();
    this.soloViewedPartId = null;
    partList.forEach((p, idx) => {
      const id = p.id || `P${idx + 1}`;
      const isPerc = Boolean(p.isPercussion || p.channel === 9);
      const channel = isPerc ? 9 : p.channel ?? idx;
      const program = p.gmProgram ?? (p.program ? Math.max(0, p.program - 1) : 0);
      this.parts.set(id, {
        id,
        slug: p.slug || `part-${idx + 1}`,
        name: p.name || id,
        channel,
        program,
        volume: 0.85,
        muted: false,
        solo: false,
        isPercussion: isPerc,
      });
    });
    this._syncSynthPrograms();
  }

  setPartState(partId, patch) {
    const p = this.parts.get(partId);
    if (!p) return;
    Object.assign(p, patch);
    if (this.synth && this.mode === "soundfont") {
      try {
        if (patch.program !== undefined && !p.isPercussion) {
          this.synth.programChange(p.channel, Math.max(0, Math.min(127, Number(p.program) || 0)));
        }
        if (patch.volume !== undefined) {
          this.synth.controllerChange(p.channel, 7, Math.round(Math.max(0, Math.min(1, p.volume)) * 127));
        }
      } catch {
        /* ignore */
      }
    }
  }

  setSoloViewedPart(partIdOrNull) {
    this.soloViewedPartId = partIdOrNull || null;
  }

  isAudible({ hand = 1, partId = null } = {}) {
    if (this.muted || this.masterVolume <= 0.001) return false;
    if (this.parts.size > 1 && partId && this.parts.has(partId)) {
      if (this.soloViewedPartId && partId !== this.soloViewedPartId) return false;
      const anySolo = [...this.parts.values()].some((p) => p.solo);
      const p = this.parts.get(partId);
      if (anySolo) return Boolean(p.solo);
      return !p.muted;
    }
    const anyHandSolo = this.handSolo[1] || this.handSolo[2];
    if (anyHandSolo) return Boolean(this.handSolo[hand]);
    return !this.handMuted[hand];
  }

  effectiveVolume({ hand = 1, partId = null } = {}) {
    if (this.parts.size > 1 && partId && this.parts.has(partId)) {
      return this.parts.get(partId).volume ?? 0.85;
    }
    return this.volume[hand] ?? 0.82;
  }

  /**
   * 切换舞台 88 键钢琴实时演奏的乐器音色（单乐器曲目同时热切换主声部回放音色）
   */
  setKeyboardInstrument({ program = 0, isPercussion = false } = {}) {
    const prevCh = this.keyboardIsPercussion ? 9 : this.liveChannel;
    this.keyboardProgram = Math.max(0, Math.min(127, Number(program) || 0));
    this.keyboardIsPercussion = Boolean(isPercussion);
    const nextCh = this.keyboardIsPercussion ? 9 : this.liveChannel;

    // 切乐器前停止正在发声的试音键，防止残音卡键
    if (this.synth && this.mode === "soundfont") {
      try {
        for (const [midi, ch] of this._liveNoteChannel.entries()) {
          this.synth.noteOff(ch, midi);
        }
        this._liveNoteChannel.clear();
        if (prevCh !== nextCh) this.synth.controllerChange(prevCh, 123, 0);
        if (!this.keyboardIsPercussion) {
          this.synth.programChange(nextCh, this.keyboardProgram);
          this.synth.controllerChange(nextCh, 7, 118);
        } else {
          this.synth.controllerChange(9, 7, 118);
        }
        // 单乐器曲目（如钢琴独奏）同步热切换播放主通道音色，方便整曲换乐器试听
        if (this.parts.size <= 1 && !this.keyboardIsPercussion) {
          this.synth.programChange(0, this.keyboardProgram);
        }
      } catch {
        /* ignore */
      }
    }
    // 若音色库尚未挂载，在用户切换乐器的交互时机立即预热加载 SoundFont
    this.resume();
  }

  _syncSynthPrograms() {
    if (!this.synth || this.mode !== "soundfont") return;
    try {
      // 同步舞台实时演奏通道（Ch 14 或 Ch 9 鼓组）
      if (!this.keyboardIsPercussion) {
        this.synth.programChange(this.liveChannel, this.keyboardProgram);
        this.synth.controllerChange(this.liveChannel, 7, 118);
      } else {
        this.synth.controllerChange(9, 7, 118);
      }

      if (this.parts.size <= 1) {
        if (!this.keyboardIsPercussion) {
          this.synth.programChange(0, this.keyboardProgram);
        }
        this.synth.controllerChange(0, 7, 112);
        return;
      }
      for (const p of this.parts.values()) {
        if (!p.isPercussion) {
          this.synth.programChange(p.channel, Math.max(0, Math.min(127, Number(p.program) || 0)));
        }
        this.synth.controllerChange(p.channel, 7, Math.round((p.volume ?? 0.85) * 127));
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * 加载并热切换本地开源 SoundFont（.sf3 / .sf2）到 SpessaSynth AudioWorklet
   */
  async useSoundFont(url) {
    this.soundFontUrl = url || null;
    if (!url) {
      this.mode = "synth";
      this._loadedSfUrl = null;
      return false;
    }
    if (this._loadedSfUrl === url && this.mode === "soundfont" && this.synth) {
      return true;
    }

    const ctx = this.ensure();
    if (!ctx || !ctx.audioWorklet) {
      this.mode = "synth";
      return false;
    }

    if (this._sfLoadPromise) {
      try {
        await this._sfLoadPromise;
      } catch {
        /* continue to load new selection */
      }
    }

    this.mode = "loading";
    this._sfLoadPromise = (async () => {
      try {
        const [{ WorkletSynthesizer }, res] = await Promise.all([
          import("/vendor/spessasynth_lib/index.js"),
          fetch(url),
        ]);
        if (!res.ok) throw new Error(`无法拉取音色库 (${res.status})`);
        const sfBuffer = await res.arrayBuffer();

        if (!this.workletLoaded) {
          await ctx.audioWorklet.addModule("/vendor/spessasynth_lib/spessasynth_processor.min.js");
          this.workletLoaded = true;
        }
        if (!this.synth) {
          this.synth = new WorkletSynthesizer(ctx);
          this.synth.connect(this.master);
          await this.synth.isReady;
        }

        await this.synth.soundBankManager.addSoundBank(sfBuffer, "main");
        this._loadedSfUrl = url;
        this.mode = "soundfont";
        this._syncSynthPrograms();
        return true;
      } catch (err) {
        console.warn("[Astra Audio] SoundFont 加载失败，自动降级为内置合成器:", err);
        this.mode = "synth";
        return false;
      } finally {
        this._sfLoadPromise = null;
      }
    })();

    return this._sfLoadPromise;
  }

  /**
   * 控制真实 MIDI CC64 延音踏板
   */
  setPedal(down, channel = 0) {
    const flag = Boolean(down);
    if (this._pedalState.get(channel) === flag) return;
    this._pedalState.set(channel, flag);
    if (this.synth && this.mode === "soundfont") {
      try {
        this.synth.controllerChange(channel, 64, flag ? 127 : 0);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 立即试音（鼠标 / 触控弹奏下方 88 键，使用当前选中的音色库乐器）
   */
  liveNoteOn(midi, hand = 1, velocity = 0.8) {
    this.resume();
    if (this.muted || this.masterVolume <= 0.001) return;
    const ch = this.keyboardIsPercussion ? 9 : this.liveChannel;
    if (this.synth && this.mode === "soundfont") {
      try {
        if (!this.keyboardIsPercussion) {
          this.synth.programChange(ch, this.keyboardProgram);
        }
        const vel127 = Math.max(1, Math.min(127, Math.round(velocity * 118)));
        this._liveNoteChannel.set(midi, ch);
        this.synth.noteOn(ch, midi, vel127);
        return;
      } catch {
        /* fallback */
      }
    }
    const ctx = this.ensure();
    if (ctx) this._synthFallbackNote(midi, ctx.currentTime, 0.9, hand, velocity);
  }

  liveNoteOff(midi) {
    const ch = this._liveNoteChannel.get(midi) ?? (this.keyboardIsPercussion ? 9 : this.liveChannel);
    this._liveNoteChannel.delete(midi);
    if (this.synth && this.mode === "soundfont") {
      try {
        this.synth.noteOff(ch, midi);
      } catch {
        /* ignore */
      }
    }
  }

  noteOn(midi, when, duration, hand = 1, velocity = 0.72, opts = {}) {
    const partId = opts.partId || null;
    if (!this.isAudible({ hand, partId })) return;

    const ctx = this.ensure();
    if (!ctx) return;
    const vol = this.effectiveVolume({ hand, partId });
    const useSoloDrum = this.parts.size <= 1 && this.keyboardIsPercussion;
    const channel = useSoloDrum ? 9 : opts.channel ?? 0;

    // 优先使用 SpessaSynth SF2/SF3 真实采样发声
    if (this.synth && this.mode === "soundfont") {
      const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
      const durMs = Math.max(60, duration * 1000);
      const vel127 = Math.max(1, Math.min(127, Math.round(velocity * vol * 127)));

      const tStart = setTimeout(() => {
        this._scheduledTimers.delete(tStart);
        if (this.muted || !this.synth || this.mode !== "soundfont") return;
        try {
          if (channel !== 9) {
            if (this.parts.size > 1 && opts.program !== undefined) {
              const pState = partId ? this.parts.get(partId) : null;
              const prog = pState ? pState.program : opts.program;
              this.synth.programChange(channel, Math.max(0, Math.min(127, Number(prog) || 0)));
            } else if (this.parts.size <= 1) {
              this.synth.programChange(channel, this.keyboardProgram);
            }
          }
          this.synth.noteOn(channel, midi, vel127);
        } catch {
          /* ignore */
        }
      }, delayMs);
      this._scheduledTimers.add(tStart);

      const tStop = setTimeout(() => {
        this._scheduledTimers.delete(tStop);
        if (!this.synth) return;
        try {
          this.synth.noteOff(channel, midi);
        } catch {
          /* ignore */
        }
      }, delayMs + durMs);
      this._scheduledTimers.add(tStop);
      return;
    }

    // 兜底：纯 WebAudio 谐波合成器
    this._synthFallbackNote(midi, when, duration, hand, velocity * vol);
  }

  _synthFallbackNote(midi, when, duration, hand = 1, scaledVel = 0.65) {
    const ctx = this.ensure();
    if (!ctx) return;
    const t0 = Math.max(ctx.currentTime, when);
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const amp = Math.max(0.002, scaledVel * 0.16);
    const decay = Math.min(Math.max(duration * 1.25, 0.35), midi < 48 ? 4.2 : 2.6);

    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = freq;

    const osc2 = ctx.createOscillator();
    osc2.type = "sine";
    osc2.frequency.value = freq * 2.003;

    const g2 = ctx.createGain();
    g2.gain.value = 0.28;

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = midi > 72 ? 5200 : midi > 48 ? 3800 : 2200;
    filter.Q.value = 0.4;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.exponentialRampToValueAtTime(Math.max(amp, 0.0002), t0 + 0.006);
    env.gain.exponentialRampToValueAtTime(amp * 0.34, t0 + 0.12);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);

    let out = env;
    if (ctx.createStereoPanner) {
      const pan = ctx.createStereoPanner();
      pan.pan.value = hand === 2 ? -0.16 : 0.14;
      env.connect(pan);
      out = pan;
    }

    osc.connect(filter);
    osc2.connect(g2).connect(filter);
    filter.connect(env);
    out.connect(this.master);

    const stopAt = t0 + decay + 0.05;
    osc.start(t0);
    osc2.start(t0);
    osc.stop(stopAt);
    osc2.stop(stopAt);

    const key = `${midi}:${t0.toFixed(3)}`;
    this.active.add(key);
    osc.onended = () => this.active.delete(key);
  }

  setLivePedal(down) {
    this.resume();
    this.setPedal(down, this.liveChannel);
  }

  allNotesOff() {
    for (const tid of this._scheduledTimers) clearTimeout(tid);
    this._scheduledTimers.clear();
    this._pedalState.clear();
    this._liveNoteChannel.clear();

    if (this.synth && this.mode === "soundfont") {
      try {
        for (let ch = 0; ch < 16; ch++) this.synth.controllerChange(ch, 64, 0);
        this.synth.stopAll(false);
      } catch {
        /* ignore */
      }
    }

    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.master) {
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(0, now, 0.025);
      setTimeout(() => {
        if (this.ctx) {
          this.master.gain.setTargetAtTime(this.getEffectiveGain(), this.ctx.currentTime, 0.05);
        }
      }, 80);
    }
    this.active.clear();
  }
}
