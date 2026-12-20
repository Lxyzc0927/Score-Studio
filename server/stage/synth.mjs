import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BasicSynthesizerCore } from "../../public/vendor/spessasynth_lib/index.js";

const cache = new Map();
let loading = Promise.resolve();

async function makeCore() {
  const core = new BasicSynthesizerCore({
    sampleRate:32000, initialTime:0, convolverMode:false,
    processorConfig:{ eventsEnabled:false, effectsEnabled:false, decodedSampleBudget:3_000_000 },
  }, () => {});
  await core.synthesizer.ready;
  return core;
}

// 大音库只解析一次。每位演奏者单独拥有通道、延音、队列和混音缓冲区。
function loadBank(info) {
  const key = info.sha256;
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key,hit);
    return hit;
  }
  const pending = loading.then(async () => {
    const raw = await readFile(info.path);
    if (raw.length !== info.bytes || createHash("sha256").update(raw).digest("hex") !== key) {
      throw Error("云端音库校验失败");
    }
    const core = await makeCore();
    try {
      const bytes = raw.byteOffset === 0 && raw.length === raw.buffer.byteLength
        ? raw.buffer : raw.buffer.slice(raw.byteOffset,raw.byteOffset + raw.length);
      core.processMessage({ type:"soundBankManager", data:{ type:"addSoundBank",
        data:{ id:"stage", soundBankBuffer:bytes, bankOffset:0 } } });
      const manager = core.synthesizer.soundBankManager;
      const bank = manager.soundBankList[0].soundBank;
      manager.deleteSoundBank("stage",false);
      return bank;
    } finally {
      core.destroy();
    }
  });
  cache.set(key,pending);
  loading = pending.catch(() => cache.delete(key));
  // 仅保留最近使用的几组。仍在播放的音库由对应会话持有。
  if (cache.size > 7) cache.delete(cache.keys().next().value);
  return pending;
}

const byte = n => Number.isInteger(n) && n >= 0 && n <= 127;
const clamp = n => Math.max(-32768,Math.min(32767,Math.round(n * 32767)));

export async function createPlayer(info) {
  const bank = await loadBank(info);
  const core = await makeCore();
  const synth = core.synthesizer;
  const manager = synth.soundBankManager;
  function destroy() {
    if (manager.soundBankList.length) manager.deleteSoundBank("stage",false);
    core.destroy();
  }
  try {
    manager.addSoundBank(bank,"stage");
    synth.reset();
    synth.setSystemParameter("voiceCap",64);
    for (const ch of [0,1]) {
      synth.controllerChange(ch,0,info.bank);
      synth.controllerChange(ch,32,0);
      synth.programChange(ch,info.program);
      if (synth.midiChannels[ch].preset.name !== info.preset) throw Error("音色与目录不一致");
    }
  } catch (e) {
    destroy();
    throw e;
  }

  const left = new Float32Array(128), right = new Float32Array(128);
  let epoch = 0, tick = 0;
  const queue = [];
  const held = new Map();
  function reset() {
    epoch = (epoch + 1) >>> 0;
    queue.length = 0;
    held.clear();
    synth.stopAll(true);
    for (const ch of [0,1]) synth.controllerChange(ch,64,0);
  }
  // 单个连接只允许演奏已选音色，0 为曲谱，1 为键盘。延时和时长均以毫秒计。
  function accept(msg) {
    if (!Array.isArray(msg)) return false;
    const [op,ch,key,velocity,delay,duration] = msg;
    if (op === "stop") { reset(); return true; }
    if (ch !== 0 && ch !== 1) return false;
    if (op === "pedal" && typeof key === "boolean") {
      synth.controllerChange(ch,64,key ? 127 : 0);
      return true;
    }
    if (!byte(key) || queue.length > 512) return false;
    const id = ch * 128 + key;
    if (op === "off" && ch === 1) {
      const pending = queue.findLast(e => e.on && e.note.id === id);
      if (pending) queue.push({ at:tick + 1,note:pending.note,on:false });
      else {
        held.delete(id);
        synth.noteOff(ch,key);
      }
      for (let i = queue.length - 1; i >= 0; i--) {
        const entry = queue[i];
        if (entry.note.id === id && !entry.on && entry.at > tick + 1) queue.splice(i,1);
      }
      queue.sort((a,b) => a.at - b.at);
      return true;
    }
    if (op !== "on" || !byte(velocity) || !velocity ||
        !Number.isInteger(delay) || delay < 0 || delay > 1000 ||
        !Number.isInteger(duration) || duration < 1 || duration > 60000) return false;
    const at = tick + Math.round(delay / 4);
    const note = { ch,key,id,velocity };
    queue.push({ at,note,on:true },{ at:at + Math.ceil(duration / 4),note,on:false });
    queue.sort((a,b) => a.at - b.at);
    return true;
  }
  // 每帧 20 毫秒，双声道 PCM。序号用于暂停、跳转时丢弃仍在网络中的旧声音。
  function frame() {
    if (!queue.length && !synth.voiceCount && !held.size) return null;
    const data = Buffer.alloc(4 + 640 * 4);
    data.writeUInt32LE(epoch);
    let offset = 4;
    for (let b = 0; b < 5; b++,tick++) {
      while (queue.length && queue[0].at <= tick) {
        const { note,on } = queue.shift();
        const { id,ch,key,velocity } = note;
        if (on) {
          held.set(id,note);
          synth.noteOn(ch,key,velocity);
        } else if (held.get(id) === note) {
          held.delete(id);
          synth.noteOff(ch,key);
        }
      }
      left.fill(0);
      right.fill(0);
      synth.process(left,right);
      for (let i = 0; i < left.length; i++) {
        data.writeInt16LE(clamp(left[i]),offset);
        data.writeInt16LE(clamp(right[i]),offset+2);
        offset += 4;
      }
    }
    return data;
  }
  return { accept, frame, destroy };
}
