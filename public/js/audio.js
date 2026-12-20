import { selectVstPreset, sendVstMidi, setVstVolume, vstAllNotesOff } from "./api.js";
import { PartEnsemble } from "./ensemble.js";
import { ScoreMix } from "./score-mix.js";
import { PartSamples } from "./part-samples.js";
import { CloudStage } from "./cloud-stage.js";

/**
 * Astra Score Studio — 多乐器真实采样音频引擎（SpessaSynth AudioWorklet SF2/SF3 + 本地无头 VST3/Kontakt 8 + WebAudio 兜底）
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
    this.ensemble = new PartEnsemble(this);
    this.scoreMix = new ScoreMix(this);
    this.samples = new PartSamples(this);
    this.ensembleTarget = null;
    this._liveParts = new Map();
    this.soloViewedPartId = null;

    // 舞台键盘优先占用空闲的非打击乐通道。
    this.keyboardBank = 0;
    this.keyboardProgram = 0;
    this.keyboardIsPercussion = false;
    this._freeChannel = 14;
    this._liveNoteChannel = new Map(); // midi -> active live channel

    // SpessaSynth 状态
    this.mode = "synth"; // "synth" | "loading" | "soundfont" | "vst"
    this.soundFontUrl = this._loadSavedString("astra.soundFontUrl", null);
    this.synth = null;
    this.workletLoaded = false;
    this._sfLoadPromise = null;
    this._loadedSfUrl = null;
    this._scheduledTimers = new Set();
    this._pedalState = new Map(); // channel -> boolean
    this.active = new Set();

    // Web MIDI 实时桥接（直连 loopMIDI -> FL Studio 2026，支持 Kontakt 8 / FLEX / DirectWave）
    this.midiAccess = null;
    this.midiOutput = null;
    this.midiOutputId = this._loadSavedString("astra.midiOutputId", "");
    this.midiEnabled = this._loadSavedBool("astra.midiBridgeEnabled", false);
    this.midiMuteLocal = this._loadSavedBool("astra.midiMuteLocal", true);
    this._midiLastProgram = new Map(); // ch -> "bank:prog"
    this._midiActiveNotes = new Set(); // "ch:midi"
    this._midiTimers = new Set();
    this.midiSentCount = 0;
    this.onMidiStateChange = null;

    // 本地无头 VST3 / Kontakt 8 直出模式（免开 FL Studio，直走后端 scripts/vst_host.py）
    this.vstBankId = null; // e.g. "vst:kontakt8" | "vst:agml" | "vst:abpl"
    this.vstPresetId = this._loadSavedString("astra.vstPresetId", "");
    this.vstReady = false;
    this._vstSelection = 0;
    this._vstLoad = null;
    this.onVstUnavailable = null;
    this._vstTimers = new Set();
    this._vstQueue = [];
    this._vstFlushScheduled = false;
  }

  get liveChannel() {
    // 十五个旋律通道满载时，用当前试奏声部自己的通道，避免改掉其他乐器的音色。
    return this._freeChannel ?? this.parts.get(this.ensembleTarget)?.channel ?? 0;
  }

  _loadSavedString(key, fallback = "") {
    try {
      const val = window.localStorage?.getItem(key);
      return val !== null && val !== "" ? val : fallback;
    } catch {
      return fallback;
    }
  }

  _loadSavedBool(key, fallback = false) {
    try {
      const val = window.localStorage?.getItem(key);
      if (val === "true") return true;
      if (val === "false") return false;
    } catch {
      /* ignore */
    }
    return fallback;
  }

  _saveStorage(key, val) {
    try {
      if (val === null || val === undefined || val === "") {
        window.localStorage?.removeItem(key);
      } else {
        window.localStorage?.setItem(key, String(val));
      }
    } catch {
      /* ignore */
    }
  }

  isMidiActive() {
    return Boolean(this.midiEnabled && this.midiOutput && this.midiOutput.state === "connected");
  }

  getMidiOutputs() {
    if (!this.midiAccess) return [];
    const list = [];
    for (const out of this.midiAccess.outputs.values()) {
      list.push({
        id: out.id,
        name: out.name || out.id,
        manufacturer: out.manufacturer || "",
        state: out.state || "connected",
      });
    }
    return list;
  }

  async initMidiAccess() {
    if (typeof navigator === "undefined" || typeof navigator.requestMIDIAccess !== "function") {
      return { supported: false, outputs: [], selectedId: "", enabled: false, error: "当前浏览器不支持 Web MIDI API" };
    }
    try {
      if (!this.midiAccess) {
        this.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
        this.midiAccess.onstatechange = () => {
          this._refreshSelectedMidiOutput();
          if (typeof this.onMidiStateChange === "function") {
            this.onMidiStateChange(this.getMidiStatus());
          }
        };
      }
      this._refreshSelectedMidiOutput();
      return this.getMidiStatus();
    } catch (err) {
      return {
        supported: true,
        outputs: [],
        selectedId: "",
        enabled: false,
        error: err?.message || "未获得浏览器 MIDI 设备访问权限",
      };
    }
  }

  _refreshSelectedMidiOutput() {
    if (!this.midiAccess) {
      this.midiOutput = null;
      return;
    }
    const outputs = [...this.midiAccess.outputs.values()].filter((o) => o.state === "connected");
    let chosen = outputs.find((o) => o.id === this.midiOutputId) || null;
    if (!chosen) {
      chosen =
        outputs.find((o) => /loopmidi|fl\s*studio|virtual\s*midi/i.test(o.name || "")) ||
        outputs[0] ||
        null;
    }
    this.midiOutput = chosen;
    if (chosen) {
      this.midiOutputId = chosen.id;
      this._saveStorage("astra.midiOutputId", chosen.id);
      if (chosen.connection !== "open" && typeof chosen.open === "function") {
        chosen.open().catch(() => {});
      }
    }
  }

  getMidiStatus() {
    const outputs = this.getMidiOutputs();
    return {
      supported: typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function",
      ready: Boolean(this.midiAccess),
      outputs,
      selectedId: this.midiOutput?.id || "",
      selectedName: this.midiOutput?.name || "",
      enabled: this.midiEnabled,
      active: this.isMidiActive(),
      muteLocal: this.midiMuteLocal,
      sentCount: this.midiSentCount,
    };
  }

  setMidiOutput(id) {
    if (this.midiOutput && this.midiOutput.id !== id) {
      this._midiAllNotesOff();
    }
    this.midiOutputId = id || "";
    this._saveStorage("astra.midiOutputId", this.midiOutputId);
    this._midiLastProgram.clear();
    if (this.midiAccess) {
      this.midiOutput = [...this.midiAccess.outputs.values()].find((o) => o.id === id) || null;
      if (this.midiOutput && this.midiOutput.connection !== "open" && typeof this.midiOutput.open === "function") {
        this.midiOutput.open().catch(() => {});
      }
    }
    if (this.isMidiActive()) {
      this._syncMidiPrograms();
    }
    return this.getMidiStatus();
  }

  async setMidiBridgeEnabled(enabled) {
    const next = Boolean(enabled);
    if (next && !this.midiAccess) {
      await this.initMidiAccess();
    }
    if (!next) {
      this._midiAllNotesOff();
    }
    this.midiEnabled = next;
    this._saveStorage("astra.midiBridgeEnabled", next);
    if (this.isMidiActive()) {
      if (this.midiOutput.connection !== "open" && typeof this.midiOutput.open === "function") {
        try {
          await this.midiOutput.open();
        } catch {
          /* ignore */
        }
      }
      this._midiLastProgram.clear();
      this._syncMidiPrograms();
      if (this.midiMuteLocal && this.synth && this.mode === "soundfont") {
        try {
          this.synth.stopAll(false);
        } catch {
          /* ignore */
        }
      }
    }
    return this.getMidiStatus();
  }

  setMidiMuteLocal(muteLocal) {
    this.midiMuteLocal = Boolean(muteLocal);
    this._saveStorage("astra.midiMuteLocal", this.midiMuteLocal);
    if (this.isMidiActive() && this.midiMuteLocal) this.ensemble.stop();
    if (this.isMidiActive() && this.midiMuteLocal && this.synth && this.mode === "soundfont") {
      try {
        this.synth.stopAll(false);
      } catch {
        /* ignore */
      }
    }
    return this.getMidiStatus();
  }

  _midiSend(bytes) {
    if (!this.midiOutput || this.midiOutput.state !== "connected") return false;
    try {
      this.midiOutput.send(bytes);
      this.midiSentCount++;
      return true;
    } catch {
      return false;
    }
  }

  _midiEnsureProgram(ch, prog, bank = 0) {
    const p = Math.max(0, Math.min(127, Number(prog) || 0));
    const b = Math.max(0, Math.min(127, Number(bank) || 0));
    const sig = `${b}:${p}`;
    if (this._midiLastProgram.get(ch) === sig) return;
    this._midiLastProgram.set(ch, sig);
    if (ch !== 9) {
      this._midiSend([0xb0 | (ch & 0x0f), 0, b]);
      this._midiSend([0xb0 | (ch & 0x0f), 32, 0]);
    }
    this._midiSend([0xc0 | (ch & 0x0f), p]);
  }

  _syncMidiPrograms() {
    if (!this.isMidiActive()) return;
    if (!this.keyboardIsPercussion) {
      this._midiEnsureProgram(this.liveChannel, this.keyboardProgram, this.keyboardBank);
      this._midiSend([0xb0 | (this.liveChannel & 0x0f), 7, 118]);
    } else {
      this._midiEnsureProgram(9, this.keyboardProgram, 0);
    }
    if (this.parts.size <= 1) {
      if (!this.keyboardIsPercussion) {
        this._midiEnsureProgram(0, this.keyboardProgram, this.keyboardBank);
      }
      this._midiSend([0xb0, 7, 112]);
      return;
    }
    for (const p of this.parts.values()) {
      const ch = p.channel & 0x0f;
      if (!p.isPercussion) {
        this._midiEnsureProgram(ch, p.program, p.bank ?? 0);
      }
      this._midiSend([0xb0 | ch, 7, Math.round(Math.max(0, Math.min(1, p.volume ?? 0.85)) * 127)]);
    }
  }

  _midiAllNotesOff() {
    for (const tid of this._midiTimers) clearTimeout(tid);
    this._midiTimers.clear();
    if (!this.midiOutput || this.midiOutput.state !== "connected") {
      this._midiActiveNotes.clear();
      return;
    }
    for (const key of this._midiActiveNotes) {
      const [chStr, midiStr] = key.split(":");
      this._midiSend([0x80 | (Number(chStr) & 0x0f), Number(midiStr) & 0x7f, 0]);
    }
    this._midiActiveNotes.clear();
    for (let ch = 0; ch < 16; ch++) {
      this._midiSend([0xb0 | ch, 64, 0]);  // Sustain Pedal Off
      this._midiSend([0xe0 | ch, 0, 64]);
      this._midiSend([0xb0 | ch, 123, 0]); // All Notes Off
      this._midiSend([0xb0 | ch, 120, 0]); // All Sound Off
    }
  }

  async testMidiOutput() {
    if (!this.midiAccess) await this.initMidiAccess();
    if (!this.midiOutput || this.midiOutput.state !== "connected") {
      throw new Error("未检测到可用的 MIDI 输出端口（请确认 loopMIDI 正在运行）");
    }
    if (this.midiOutput.connection !== "open" && typeof this.midiOutput.open === "function") {
      try {
        await this.midiOutput.open();
      } catch {
        /* ignore */
      }
    }
    const notes = [60, 64, 67, 72];
    this._midiEnsureProgram(0, this.keyboardProgram, this.keyboardBank);
    notes.forEach((n, idx) => {
      const t1 = setTimeout(() => {
        this._midiTimers.delete(t1);
        this._midiSend([0x90, n, 96]);
      }, idx * 110);
      const t2 = setTimeout(() => {
        this._midiTimers.delete(t2);
        this._midiSend([0x80, n, 0]);
      }, idx * 110 + 420);
      this._midiTimers.add(t1);
      this._midiTimers.add(t2);
    });
    return { ok: true, portName: this.midiOutput.name };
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
    if (this.cloud || this.pendingCloud) return;
    // 若用户已选定 SoundFont 但尚未在 AudioContext 激活后初始化，立即后台挂载
    if (this.soundFontUrl && !this.isVstSelected() && this.mode !== "soundfont" && !this._sfLoadPromise && !this._vstLoad) {
      this.useSoundFont(this.soundFontUrl).catch(() => {});
    }
    return this.samples.pending ? Promise.all([this._sfLoadPromise, this.samples.pending]) : this._sfLoadPromise;
  }

  isVstSelected() {
    return this.parts.size <= 1 && Boolean(this.soundFontUrl && String(this.soundFontUrl).startsWith("vst:"));
  }

  isVstActive() {
    return this.parts.size <= 1 && this.vstReady && Boolean(this.mode === "vst" && this.vstBankId);
  }

  cancelVstSelection() {
    this._vstSelection++;
  }

  _queueVstEvent(bytes) {
    if (!this.isVstActive()) return;
    this._vstQueue.push(bytes);
    if (!this._vstFlushScheduled) {
      this._vstFlushScheduled = true;
      queueMicrotask(() => {
        this._vstFlushScheduled = false;
        if (!this._vstQueue.length) return;
        const batch = this._vstQueue.splice(0, this._vstQueue.length);
        const version = this._vstSelection;
        sendVstMidi(batch, true, this.vstPresetId).then(sent => {
          if (sent || version !== this._vstSelection || !this.isVstActive()) return;
          // 宿主可能已经在给其他页面伴奏，不发送全局停音。
          this._returnToLocalPlayback(false);
          this.onVstUnavailable?.();
        });
      });
    }
  }

  _returnToLocalPlayback(stopHost) {
    this._clearVstPlayback(stopHost);
    this._pedalState.clear();
    this.vstReady = false;
    this.vstBankId = null;
    this.soundFontUrl = this._loadedSfUrl || null;
    this.mode = this.synth && this._loadedSfUrl ? "soundfont" : "synth";
  }

  async useVstPreset(bankId, presetId = "") {
    if (this.parts.size > 1) {
      const id = this.ensembleTarget || this.parts.keys().next().value;
      if (!presetId) throw new Error("请选择要分配给该声部的音色");
      const ok = await this.ensemble.change(id, presetId);
      if (!ok) throw new Error(this.ensemble.error || "音色选择已改变");
      return { ready: true, partName: this.parts.get(id).name, preset: { value: presetId } };
    }
    if (!presetId) throw new Error("请先选择具体音色");
    const version = ++this._vstSelection;
    // 切换插件状态时宿主会暂停输出。等待期间继续用已载入的音库或本地合成器。
    if (this.isVstActive()) this._returnToLocalPlayback(true);
    // 同一宿主串行载入，只处理最后一次点选。取消浏览器请求不能中止正在载入的插件。
    const previous = this._vstLoad;
    const request = (async () => {
      if (previous) await previous.catch(() => {});
      if (version !== this._vstSelection) return null;
      return selectVstPreset({ bankId, presetId });
    })();
    this._vstLoad = request;
    let res;
    try {
      res = await request;
    } catch (err) {
      if (version !== this._vstSelection) return null;
      throw err;
    } finally {
      if (this._vstLoad === request) this._vstLoad = null;
    }
    if (version !== this._vstSelection) return null;
    if (res?.needsEditorPick) return res;
    if (!res?.ready || res.preset?.value !== presetId) throw new Error("宿主未确认所选音色");
    this.allNotesOff();
    this.soundFontUrl = this.vstBankId = bankId;
    this.vstPresetId = presetId;
    this.vstReady = true;
    this.mode = "vst";
    this._saveStorage("astra.soundFontUrl", bankId);
    this._saveStorage("astra.vstPresetId", presetId);
    setVstVolume(this.muted ? 0 : this.masterVolume);
    return res;
  }

  setMasterVolume(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return;
    const clamped = Math.max(0, Math.min(1, num));
    const wasMuted = this.muted;
    this.masterVolume = clamped;
    if (clamped > 0.01) {
      this._lastNonZeroVolume = clamped;
      this.muted = false;
    } else {
      this.muted = true;
    }
    if (this.muted && !wasMuted) this.allNotesOff();
    this.ensemble.send({ volume: this.ensemble.gain });
    try {
      window.localStorage?.setItem("astra.masterVolume", clamped.toFixed(3));
    } catch {
      /* ignore */
    }
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.getEffectiveGain(), this.ctx.currentTime, 0.015);
    }
    if (this.isVstActive()) {
      setVstVolume(this.muted ? 0 : clamped);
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
    this.ensemble.send({ volume: this.ensemble.gain });
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.getEffectiveGain(), this.ctx.currentTime, 0.02);
    }
    if (this.isVstActive()) {
      setVstVolume(this.muted ? 0 : this.masterVolume);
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

  setMixMeter(beats) {
    this.scoreMix.setMeter(beats);
  }

  updateScoreMix(measure, beat) {
    this.scoreMix.update(measure, beat);
  }

  configureParts(partList = [], scoreId = "") {
    if (partList.length > 1) this.cancelVstSelection();
    this.scoreMix.load(partList);
    this.samples.load(scoreId, partList);
    if (this.isVstActive() && partList.length > 1) {
      this._clearVstPlayback();
      this.mode = "synth";
      this.vstBankId = null;
      this.vstReady = false;
    }
    if (partList.length > 1 && this.soundFontUrl?.startsWith("vst:")) this.soundFontUrl = null;
    // 同一首曲目重载音色时保留当前分谱，换曲时由播放控制器重新选定。
    const keepPart = scoreId === this.ensemble.scoreId && partList.length > 1 &&
      partList.some((p) => p.id === this.soloViewedPartId);
    this.parts.clear();
    this.soloViewedPartId = keepPart ? this.soloViewedPartId : null;
    this.ensembleTarget = this.soloViewedPartId || partList[0]?.id || null;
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
        vstSplit: p.vstSplit && p.vstPreset ? { ...p.vstSplit, preset: p.vstPreset, program } : null,
        volume: Number.isFinite(Number(p.defaultVolume)) ? Number(p.defaultVolume) : 0.85,
        muted: false,
        solo: false,
        isPercussion: isPerc,
        flChannel: p.flChannel || "",
        flSource: p.flSource || "",
      });
    });
    const occupied = new Set([...this.parts.values()].map((p) => p.channel));
    this._freeChannel = Array.from({ length: 16 }, (_, i) => 15 - i)
      .find((ch) => ch !== 9 && !occupied.has(ch));
    this._syncSynthPrograms();
    return this.ensemble.load(scoreId, partList);
  }

  setPartState(partId, patch) {
    const p = this.parts.get(partId);
    if (!p) return;
    Object.assign(p, patch);
    if (patch.volume !== undefined) this.samples.volume(partId, p.volume);
    if (patch.volume !== undefined && this.ensemble.has(partId)) {
      this.ensemble.send({ partId, volume: p.volume });
    }
    if (patch.muted !== undefined || patch.solo !== undefined || patch.volume === 0) this.silenceExcluded();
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
    if (this.isMidiActive()) {
      const ch = p.channel & 0x0f;
      if (patch.program !== undefined && !p.isPercussion) {
        this._midiEnsureProgram(ch, p.program);
      }
      if (patch.volume !== undefined) {
        this._midiSend([0xb0 | ch, 7, Math.round(Math.max(0, Math.min(1, p.volume)) * 127)]);
      }
    }
  }

  setSoloViewedPart(partIdOrNull) {
    this.soloViewedPartId = partIdOrNull || null;
    this.silenceExcluded();
  }

  silenceExcluded() {
    for (const p of this.parts.values()) {
      if (this.isAudible({ partId: p.id })) continue;
      this.ensemble.stop(p.id);
      this.samples.stop(p.id);
      this._stopFallback(p.id);
      if (this.synth && this.mode === "soundfont") {
        this.synth.controllerChange(p.channel, 64, 0);
        this.synth.controllerChange(p.channel, 120, 0);
        this.synth.pitchWheel(p.channel, 8192);
      }
      if (this.isMidiActive()) {
        this._midiSend([0xb0 | p.channel, 64, 0]);
        this._midiSend([0xb0 | p.channel, 120, 0]);
        this._midiSend([0xe0 | p.channel, 0, 64]);
      }
    }
  }

  isAudible({ hand = 1, partId = null } = {}) {
    if (this.muted || this.masterVolume <= 0.001) return false;
    if (this.soloViewedPartId && partId !== this.soloViewedPartId) return false;
    if (this.parts.size > 1 && partId && this.parts.has(partId)) {
      const p = this.parts.get(partId);
      if (p.muted || p.volume <= 0) return false;
      // 总谱中其他乐器的 S 按钮不应让当前分谱无声，返回总谱时仍按原混音播放。
      if (this.soloViewedPartId || p.solo) return true;
      return ![...this.parts.values()].some((other) => other.solo);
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
   * 切换舞台 88 键钢琴实时演奏的乐器音色（支持 Bank + Program；单乐器曲目同时热切换主声部回放音色）
   */
  setKeyboardInstrument({ bank = 0, program = 0, isPercussion = false } = {}) {
    const prevCh = this.keyboardIsPercussion ? 9 : this.liveChannel;
    this.keyboardBank = Math.max(0, Math.min(127, Number(bank) || 0));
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
          this.synth.controllerChange(nextCh, 0, this.keyboardBank);
          this.synth.controllerChange(nextCh, 32, 0);
          this.synth.programChange(nextCh, this.keyboardProgram);
          const target = this.parts.get(this.ensembleTarget);
          this.synth.controllerChange(nextCh, 7, nextCh === target?.channel ? Math.round(target.volume * 127) : 118);
        } else {
          this.synth.programChange(9, this.keyboardProgram);
          this.synth.controllerChange(9, 7, 118);
        }
        // 单乐器曲目（如钢琴独奏）同步热切换播放主通道音色，方便整曲换乐器试听
        if (this.parts.size <= 1 && !this.keyboardIsPercussion) {
          this.synth.controllerChange(0, 0, this.keyboardBank);
          this.synth.controllerChange(0, 32, 0);
          this.synth.programChange(0, this.keyboardProgram);
        }
      } catch {
        /* ignore */
      }
    }
    if (this.isMidiActive()) {
      this._syncMidiPrograms();
    }
    // 若音色库尚未挂载，在用户切换乐器的交互时机立即预热加载 SoundFont
    this.resume();
  }

  _syncSynthPrograms() {
    if (this.isMidiActive()) {
      this._syncMidiPrograms();
    }
    if (!this.synth || this.mode !== "soundfont") return;
    try {
      // 同步舞台实时演奏通道。
      if (!this.keyboardIsPercussion) {
        this.synth.controllerChange(this.liveChannel, 0, this.keyboardBank);
        this.synth.controllerChange(this.liveChannel, 32, 0);
        this.synth.programChange(this.liveChannel, this.keyboardProgram);
        this.synth.controllerChange(this.liveChannel, 7, 118);
      } else {
        this.synth.programChange(9, this.keyboardProgram);
        this.synth.controllerChange(9, 7, 118);
      }

      if (this.parts.size <= 1) {
        if (!this.keyboardIsPercussion) {
          this.synth.controllerChange(0, 0, this.keyboardBank);
          this.synth.controllerChange(0, 32, 0);
          this.synth.programChange(0, this.keyboardProgram);
        }
        this.synth.controllerChange(0, 7, 112);
        return;
      }
      for (const p of this.parts.values()) {
        if (!p.isPercussion) {
          this.synth.controllerChange(p.channel, 0, Math.max(0, Math.min(127, Number(p.bank) || 0)));
          this.synth.controllerChange(p.channel, 32, 0);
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
  leaveCloud() {
    this.pendingCloud?.close();
    this.cloud?.close();
    this.pendingCloud = this.cloud = null;
  }

  async useCloud(value) {
    this.leaveCloud();
    const ctx = this.ensure();
    if (!ctx) throw Error("浏览器音频不可用");
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const session = this.pendingCloud = new CloudStage(ctx,this.master,value,() => {
      if (session !== this.cloud) return;
      this.cloud = null;
      this.onCloudUnavailable?.();
    });
    try {
      await session.ready;
      if (session !== this.pendingCloud) return false;
      this.allNotesOff();
      this.cloud = session;
      return true;
    } finally {
      if (session === this.pendingCloud) this.pendingCloud = null;
    }
  }

  async useSoundFont(url) {
    this.leaveCloud();
    if (url && String(url).startsWith("vst:")) {
      if (!this.vstPresetId.startsWith(url + ":")) throw new Error("请先选择具体音色");
      return Boolean((await this.useVstPreset(url, this.vstPresetId))?.ready);
    }
    this.cancelVstSelection();
    if (this.isVstActive()) {
      this._clearVstPlayback();
      this.vstBankId = null;
      this.vstPresetId = "";
      this.vstReady = false;
    }
    this.soundFontUrl = url || null;
    this._saveStorage("astra.soundFontUrl", this.soundFontUrl);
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
      if (this.soundFontUrl !== url) return false;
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
        if (this.soundFontUrl !== url) return false;
        this.mode = "soundfont";
        this._syncSynthPrograms();
        return true;
      } catch (err) {
        console.warn("[Astra Audio] SoundFont 加载失败，自动降级为内置合成器:", err);
        if (this.soundFontUrl === url) this.mode = "synth";
        return false;
      } finally {
        this._sfLoadPromise = null;
      }
    })();

    return this._sfLoadPromise;
  }

  _clearVstPlayback(stopHost = true) {
    for (const tid of this._vstTimers) clearTimeout(tid);
    this._vstTimers.clear();
    this._vstQueue.length = 0;
    if (stopHost) vstAllNotesOff();
  }

  /**
   * 控制真实 MIDI CC64 延音踏板
   */
  setPedal(down, channel = 0) {
    if (this.cloud) return this.cloud.send(["pedal",0,Boolean(down)]);
    const flag = Boolean(down);
    if (this._pedalState.get(channel) === flag) return;
    this._pedalState.set(channel, flag);
    for (const p of this.parts.values()) {
      if (p.channel === channel && this.ensemble.has(p.id) && (!down || this.isAudible({ partId: p.id }))) {
        this.ensemble.midi(p.id, 0xb0, 64, flag ? 127 : 0);
      }
    }
    if (this.isVstActive()) {
      this._queueVstEvent([0xb0 | (channel & 0x0f), 64, flag ? 127 : 0]);
    }
    if (this.isMidiActive()) {
      this._midiSend([0xb0 | (channel & 0x0f), 64, flag ? 127 : 0]);
    }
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
    const vel127 = Math.max(1, Math.min(127, Math.round(velocity * 118)));
    if (this.cloud) return this.cloud.send(["on",1,midi,vel127,0,60000]);
    if (this.ensemble.has(this.ensembleTarget) && !(this.isMidiActive() && this.midiMuteLocal)) {
      this._liveParts.set(midi, this.ensembleTarget);
      this.ensemble.midi(this.ensembleTarget, 0x90, midi & 127, vel127);
      return;
    }

    if (this.isVstActive()) {
      this._liveNoteChannel.set(midi, 0);
      this._queueVstEvent([0x90, midi & 0x7f, vel127]);
      return;
    }

    if (this.isMidiActive()) {
      const midiCh = this.keyboardIsPercussion ? 9 : this.parts.size > 1 ? this.liveChannel : 0;
      if (!this.keyboardIsPercussion) {
        this._midiEnsureProgram(midiCh, this.keyboardProgram, this.keyboardBank);
      } else {
        this._midiEnsureProgram(9, this.keyboardProgram, 0);
      }
      this._liveNoteChannel.set(midi, midiCh);
      this._midiActiveNotes.add(`${midiCh}:${midi}`);
      this._midiSend([0x90 | (midiCh & 0x0f), midi & 0x7f, vel127]);
      if (this.midiMuteLocal) return;
    }

    if (this.synth && this.mode === "soundfont") {
      try {
        if (!this.keyboardIsPercussion) {
          this.synth.controllerChange(ch, 0, this.keyboardBank);
          this.synth.controllerChange(ch, 32, 0);
          this.synth.programChange(ch, this.keyboardProgram);
        } else {
          this.synth.programChange(9, this.keyboardProgram);
        }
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
    if (this.cloud) return this.cloud.send(["off",1,midi]);
    if (this._liveParts.has(midi)) {
      this.ensemble.midi(this._liveParts.get(midi), 0x80, midi & 127, 0);
      this._liveParts.delete(midi);
      return;
    }
    const ch = this._liveNoteChannel.get(midi) ?? (this.keyboardIsPercussion ? 9 : this.liveChannel);
    this._liveNoteChannel.delete(midi);
    if (this.isVstActive()) {
      this._queueVstEvent([0x80, midi & 0x7f, 0]);
      return;
    }
    if (this.isMidiActive()) {
      const midiCh = this.parts.size > 1 ? ch : (this.keyboardIsPercussion ? 9 : 0);
      this._midiActiveNotes.delete(`${midiCh}:${midi}`);
      this._midiSend([0x80 | (midiCh & 0x0f), midi & 0x7f, 0]);
      if (this.midiMuteLocal) return;
    }
    if (this.synth && this.mode === "soundfont") {
      try {
        this.synth.noteOff(ch, midi);
      } catch {
        /* ignore */
      }
    }
  }

  // 起音前设置第一个弯音值，后续曲线与停止、跳转共用同一组可取消定时器。
  _bend(points, duration, timers, send) {
    if (!points?.length) return;
    send(points[0][1]);
    for (const [pos, value] of points.slice(1)) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        send(value);
      }, Math.round(pos * duration * 1000));
      timers.add(timer);
    }
  }

  noteOn(midi, when, duration, hand = 1, velocity = 0.72, opts = {}) {
    const partId = opts.partId || null;
    if (!this.isAudible({ hand, partId })) return;

    const ctx = this.ensure();
    if (!ctx) return;
    const vol = this.effectiveVolume({ hand, partId });
    if (vol <= 0) return;
    if (this.cloud) return this.cloud.note(midi,velocity * vol,when - ctx.currentTime,duration);
    const useSoloDrum = this.parts.size <= 1 && this.keyboardIsPercussion;
    const channel = useSoloDrum ? 9 : opts.channel ?? 0;
    // 指定乐段可由独立音色承接一个谱表。用音符所在小节判断，避免预调度跨过小节线时切错音色。
    const hasVst = this.ensemble.has(partId);
    const split = this.parts.get(partId)?.vstSplit;
    const useSplit = hasVst && split && this.synth && this.mode === "soundfont" &&
      this.ensemble.routes.get(partId) === split.preset && hand === split.soundFontStaff &&
      opts.measure >= split.firstMeasure && opts.measure <= split.lastMeasure;
    const useEnsemble = hasVst && !useSplit;
    if (useEnsemble && !(this.isMidiActive() && this.midiMuteLocal)) {
      this.ensemble.play(partId, midi, when, duration, velocity, opts.bend);
      if (!this.isMidiActive()) return;
    }

    // 本地无头 VST3 / Kontakt 8 实时直出模式（免开 FL Studio）
    if (this.isVstActive()) {
      const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
      const durMs = Math.max(60, duration * 1000);
      const vel127 = Math.max(1, Math.min(127, Math.round(velocity * vol * 127)));

      const tOn = setTimeout(() => {
        this._vstTimers.delete(tOn);
        if (this.muted || !this.isVstActive()) return;
        this._bend(opts.bend, duration, this._vstTimers, (v) => this._queueVstEvent([0xe0, v & 127, v >> 7]));
        this._queueVstEvent([0x90, midi & 0x7f, vel127]);
      }, delayMs);
      this._vstTimers.add(tOn);

      const tOff = setTimeout(() => {
        this._vstTimers.delete(tOff);
        if (!this.isVstActive()) return;
        this._queueVstEvent([0x80, midi & 0x7f, 0]);
      }, delayMs + durMs);
      this._vstTimers.add(tOff);
      return;
    }

    // 实时 Web MIDI 桥接输出（使用 setTimeout 即时触发，避免 Windows winmm 驱动丢弃未来时间戳）
    if (this.isMidiActive()) {
      const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
      const durMs = Math.max(60, duration * 1000);
      const vel127 = Math.max(1, Math.min(127, Math.round(velocity * vol * this.masterVolume * 127)));
      const ch = channel & 0x0f;
      const noteKey = `${ch}:${midi}`;

      const tOn = setTimeout(() => {
        this._midiTimers.delete(tOn);
        if (!this.isAudible({ hand, partId }) || !this.isMidiActive()) return;
        if (ch !== 9) {
          const pState = partId ? this.parts.get(partId) : null;
          const prog = this.parts.size > 1 ? (pState ? pState.program : opts.program ?? 0) : this.keyboardProgram;
          const bank = this.parts.size > 1 ? (pState ? pState.bank ?? 0 : 0) : this.keyboardBank;
          this._midiEnsureProgram(ch, prog, bank);
        } else {
          this._midiEnsureProgram(9, this.keyboardProgram, 0);
        }
        this._midiActiveNotes.add(noteKey);
        this._bend(opts.bend, duration, this._midiTimers, (v) => this._midiSend([0xe0 | ch, v & 127, v >> 7]));
        this._midiSend([0x90 | ch, midi & 0x7f, Math.max(1, vel127)]);
      }, delayMs);
      this._midiTimers.add(tOn);

      const tOff = setTimeout(() => {
        this._midiTimers.delete(tOff);
        this._midiActiveNotes.delete(noteKey);
        this._midiSend([0x80 | ch, midi & 0x7f, 0]);
      }, delayMs + durMs);
      this._midiTimers.add(tOff);

      if (this.midiMuteLocal || useEnsemble) return;
    }

    if (opts.instrumentId && this.samples.play(partId, opts.instrumentId, midi, when, duration, velocity)) return;

    // 优先使用 SpessaSynth SF2/SF3 真实采样发声
    if (this.synth && this.mode === "soundfont") {
      const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
      const durMs = Math.max(60, duration * 1000);
      const vel127 = Math.max(1, Math.min(127, Math.round(velocity * vol * 127)));

      const tStart = setTimeout(() => {
        this._scheduledTimers.delete(tStart);
        if (!this.isAudible({ hand, partId }) || !this.synth || this.mode !== "soundfont") return;
        try {
          if (channel !== 9) {
            if (this.parts.size > 1 && (useSplit || opts.program !== undefined)) {
              const pState = partId ? this.parts.get(partId) : null;
              const prog = useSplit ? split.program : pState?.program ?? opts.program;
              const bank = useSplit ? 0 : pState?.bank ?? 0;
              this.synth.controllerChange(channel, 0, Math.max(0, Math.min(127, Number(bank) || 0)));
              this.synth.controllerChange(channel, 32, 0);
              this.synth.programChange(channel, Math.max(0, Math.min(127, Number(prog) || 0)));
            } else if (this.parts.size <= 1) {
              this.synth.controllerChange(channel, 0, this.keyboardBank);
              this.synth.controllerChange(channel, 32, 0);
              this.synth.programChange(channel, this.keyboardProgram);
            }
          } else {
            this.synth.programChange(9, this.keyboardProgram);
          }
          this._bend(opts.bend, duration, this._scheduledTimers, (v) => this.synth.pitchWheel(channel, v));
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
    const expression = this.scoreMix.fallback.get(partId) ?? 1;
    this._synthFallbackNote(midi, when, duration, hand, velocity * vol * expression, opts.bend, partId);
  }

  _synthFallbackNote(midi, when, duration, hand = 1, scaledVel = 0.65, bend = null, partId = null) {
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
    if (bend) {
      for (const oscillator of [osc, osc2]) {
        for (const [pos, wheel] of bend) {
          oscillator.detune.linearRampToValueAtTime((wheel - 8192) * 200 / 8192, t0 + duration * pos);
        }
      }
    }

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

    const voice = { partId, out, osc, osc2 };
    this.active.add(voice);
    osc.onended = () => this.active.delete(voice);
  }

  _stopFallback(partId) {
    for (const voice of this.active) {
      if (partId && voice.partId !== partId) continue;
      voice.out.disconnect();
      voice.osc.stop();
      voice.osc2.stop();
      this.active.delete(voice);
    }
  }

  setLivePedal(down) {
    this.resume();
    if (this.cloud) return this.cloud.send(["pedal",1,Boolean(down)]);
    if (this.ensemble.has(this.ensembleTarget)) {
      this.ensemble.midi(this.ensembleTarget, 0xb0, 64, down ? 127 : 0);
      return;
    }
    this.setPedal(down, this.liveChannel);
  }

  allNotesOff() {
    this.cloud?.stop();
    this.ensemble.stop();
    this.samples.stop();
    this._liveParts.clear();
    this._midiAllNotesOff();
    if (this.isVstActive()) this._clearVstPlayback();
    for (const tid of this._scheduledTimers) clearTimeout(tid);
    this._scheduledTimers.clear();
    this._pedalState.clear();
    this._liveNoteChannel.clear();

    if (this.synth && this.mode === "soundfont") {
      try {
        // 先停止旧音再复位表情，避免切谱或定位时连新音的起音也一起压低。
        this.synth.stopAll(true);
        for (let ch = 0; ch < 16; ch++) {
          this.synth.controllerChange(ch, 64, 0);
          this.synth.pitchWheel(ch, 8192);
        }
      } catch {
        /* ignore */
      }
    }

    this.scoreMix.reset();
    this._stopFallback();
  }
}
