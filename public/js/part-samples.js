// 一个谱表可包含多个独立乐器。只对显式指定 instrument 的音符使用曲库自带的单音采样。
export class PartSamples {
  constructor(audio) {
    this.audio = audio;
    this.parts = new Map();
    this.voices = new Set();
    this.pending = null;
  }

  load(scoreId, parts) {
    this.stop();
    const current = new Map();
    this.parts = current;
    const tasks = [];
    for (const part of parts) {
      if (!scoreId || !Array.isArray(part.noteSamples)) continue;
      for (const item of part.noteSamples) {
        if (!item?.instrumentId || typeof item.file !== "string" || !/^[a-z0-9][a-z0-9 _.-]*\.wav$/i.test(item.file) ||
            !Number.isInteger(item.root) || item.root < 0 || item.root > 127) continue;
        const url = "/api/scores/" + encodeURIComponent(scoreId) + "/files/samples/" + encodeURIComponent(item.file);
        tasks.push(this.decode(url).then((buffer) => {
          if (current !== this.parts) return;
          if (!current.has(part.id)) current.set(part.id, new Map());
          current.get(part.id).set(item.instrumentId, {
            buffer, program: part.gmProgram, root: item.root,
            offset: Number.isFinite(item.offsetSeconds) ? Math.max(0, item.offsetSeconds) : 0,
            gain: Number.isFinite(item.gain) ? Math.min(1, Math.max(0, item.gain)) : 1,
          });
        }).catch(() => {
          // 独立乐谱没有随附采样时，继续走当前声部的常规音色。
        }));
      }
    }
    this.pending = tasks.length ? Promise.all(tasks).finally(() => {
      if (current === this.parts) this.pending = null;
    }) : null;
  }

  async decode(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error("乐器采样不存在");
    return this.audio.ensure().decodeAudioData(await response.arrayBuffer());
  }

  play(partId, instrumentId, pitch, when, duration, velocity) {
    const sample = this.parts.get(partId)?.get(instrumentId);
    const part = this.audio.parts.get(partId);
    if (!sample || !part || part.program !== sample.program || part.bank) return false;
    if (sample.gain === 0 || velocity <= 0) return true;
    const ctx = this.audio.ctx;
    const start = Math.max(when, ctx.currentTime);
    const rate = 2 ** ((pitch - sample.root) / 12);
    if (sample.offset + rate * duration > sample.buffer.duration) return false;
    const source = ctx.createBufferSource();
    const envelope = ctx.createGain();
    const level = ctx.createGain();
    source.buffer = sample.buffer;
    source.playbackRate.value = rate;
    // 单独交叉淡化每个音头，不对同一 MIDI 通道上持续的和弦发送弯音。
    const attack = Math.min(0.044, duration * 0.32);
    const release = Math.min(0.155, 0.08 + duration * 0.16);
    const peak = velocity * velocity * sample.gain;
    envelope.gain.setValueAtTime(0, start);
    envelope.gain.linearRampToValueAtTime(peak, start + attack);
    envelope.gain.setValueAtTime(peak, start + duration);
    envelope.gain.linearRampToValueAtTime(peak * 0.35, start + duration + 0.047);
    envelope.gain.exponentialRampToValueAtTime(Math.max(peak * 0.002, 0.000001), start + duration + release);
    level.gain.value = part.volume;
    source.connect(envelope).connect(level).connect(this.audio.master);
    const voice = { partId, source, level };
    this.voices.add(voice);
    source.onended = () => {
      level.disconnect();
      this.voices.delete(voice);
    };
    source.start(start, sample.offset);
    source.stop(start + duration + release);
    return true;
  }

  volume(partId, volume) {
    for (const voice of this.voices) {
      if (voice.partId === partId) voice.level.gain.setTargetAtTime(volume, this.audio.ctx.currentTime, 0.015);
    }
  }

  stop(partId) {
    for (const voice of this.voices) {
      if (partId && voice.partId !== partId) continue;
      voice.level.disconnect();
      voice.source.stop();
      this.voices.delete(voice);
    }
  }
}
