import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../public/js/audio.js';
import { Transport } from '../public/js/transport.js';

const parts = [
  { id: 'P1', gmProgram: 40, channel: 0, noteSamples: [
    { instrumentId: 'bow', file: 'long bow.wav', root: 60, offsetSeconds: 0.25 },
    { instrumentId: 'pluck', file: 'pluck.wav', root: 60 },
  ] },
  { id: 'P2', gmProgram: 42, channel: 1, noteSamples: [
    { instrumentId: 'bow', file: 'cello.wav', root: 48 },
  ] },
];

// 仅记录音源的排程、连接和音量变化，不创建真实音频设备或使用墙钟计时器。
function parameter() {
  return {
    value: 1,
    setValueAtTime(value) { this.value = value; },
    linearRampToValueAtTime(value) { this.value = value; },
    exponentialRampToValueAtTime(value) { this.value = value; },
    setTargetAtTime(value) { this.value = value; },
    cancelScheduledValues() {},
  };
}

function node() {
  return {
    connect(target) { this.output = target; return target; },
    disconnect() { this.output = null; },
  };
}

function rig(t, respond = (url) => new Response(url)) {
  // 所有请求均由内存中的替身处理，使用路径文字标识不同的虚拟采样。
  t.mock.method(globalThis, 'fetch', async (url) => respond(url));
  const audio = new AudioEngine();
  const sources = [], fallback = [];
  audio.ctx = {
    currentTime: 10,
    async decodeAudioData(bytes) { return { name: new TextDecoder().decode(bytes), duration: 5 }; },
    createGain: () => ({ ...node(), gain: parameter() }),
    createBufferSource() {
      const source = {
        ...node(), playbackRate: parameter(),
        start(when, offset = 0) { this.startTime = when; this.offset = offset; },
        stop(when = 0) { this.stopTime = when; },
      };
      sources.push(source);
      return source;
    },
  };
  audio.master = audio.ctx.createGain();
  audio._synthFallbackNote = (pitch) => fallback.push(pitch);
  const load = async (id = 'duo', list = parts) => {
    await audio.configureParts(list, id);
    await audio.samples.pending;
  };
  const play = (id, instrumentId, pitch = 60, delay = 0, duration = 1) => {
    const part = audio.parts.get(id);
    audio.noteOn(pitch, audio.ctx.currentTime + delay, duration, 1, 0.8, {
      partId: id, instrumentId, channel: part.channel, program: part.program,
    });
  };
  return { audio, sources, fallback, load, play };
}

test('声部、乐器编号和当前音色共同匹配单音采样，切换音色后走常规发声', async (t) => {
  const { audio, sources, fallback, load, play } = rig(t);
  await load();
  play('P1', 'bow', 72);
  play('P1', 'pluck');
  play('P2', 'bow', 48);
  assert.deepEqual(sources.map(s => s.buffer.name.split('/').at(-1)), ['long%20bow.wav', 'pluck.wav', 'cello.wav']);
  assert.equal(sources[0].playbackRate.value, 2);
  assert.equal(sources[0].offset, parts[0].noteSamples[0].offsetSeconds);
  assert.equal(sources[2].playbackRate.value, 1);
  assert.deepEqual(fallback, []);
  play('P1', undefined, 61);
  play('P2', 'pluck', 62);
  audio.setPartState('P1', { program: 41 });
  play('P1', 'bow', 63);
  audio.setPartState('P1', { program: 40, bank: 1 });
  play('P1', 'bow', 64);
  assert.deepEqual(fallback, [61, 62, 63, 64]);
  assert.equal(sources.length, 3);
  audio.setPartState('P1', { bank: 0 });
  play('P1', 'bow');
  assert.equal(sources.length, 4);
  sources[0].onended();
  assert.equal(audio.samples.voices.size, 3);
  assert.ok([...audio.samples.voices].every(voice => voice.source !== sources[0]));
});

test('上首曲的延迟解码不能覆盖同名新采样，换曲还会停止旧音和预排音', async (t) => {
  let finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  const { audio, sources, fallback, load, play } = rig(t, async (url) => {
    if (url.includes('/old/')) await delayed;
    return new Response(url);
  });
  await audio.configureParts(parts, 'old');
  const old = audio.samples.pending;
  await load('new');
  finish();
  await old;
  play('P1', 'bow');
  play('P2', 'bow', 48, 3);
  assert.equal(sources.length, 2);
  assert.ok(sources.every(s => s.buffer.name.includes('/new/')));
  await load('plain', parts.map(({ noteSamples, ...part }) => part));
  assert.ok(sources.every(s => s.stopTime <= audio.ctx.currentTime));
  assert.equal(audio.samples.voices.size, 0);
  play('P1', 'bow');
  assert.deepEqual(fallback, [60]);
});

test('缺失文件与移调后过短的采样逐音降级，不影响同轨可用采样', async (t) => {
  const { sources, fallback, load, play } = rig(t, url =>
    url.endsWith('pluck.wav') ? new Response(null, { status: 404 }) : new Response(url));
  await load();
  play('P1', 'pluck', 64);
  play('P1', 'bow', 72, 0, 3);
  // 跳过开头的静音段后，剩余采样不足以覆盖这个长音。
  play('P1', 'bow', 60, 0, 4.9);
  play('P1', 'bow', 60, 0, 3);
  assert.deepEqual(fallback, [64, 72, 60]);
  assert.equal(sources.length, 1);
  assert.match(sources[0].buffer.name, /bow\.wav$/);
});

test('音量只改变本轨，独奏、静音与停止播放可取消已经排队的音符', async (t) => {
  const { audio, sources, fallback, load, play } = rig(t);
  await load();
  play('P1', 'bow');
  play('P2', 'bow', 48, 3);
  const [first, second] = [...audio.samples.voices];
  const original = first.level.gain.value;
  const untouched = second.level.gain.value;
  audio.setPartState('P1', { volume: 0.2 });
  assert.ok(first.level.gain.value < original);
  assert.equal(second.level.gain.value, untouched);
  assert.ok(second.source.startTime > audio.ctx.currentTime);
  audio.setPartState('P1', { solo: true });
  assert.ok(second.source.stopTime <= audio.ctx.currentTime);
  assert.equal(second.level.output, null);
  assert.ok(audio.samples.voices.has(first));
  play('P2', 'bow');
  assert.equal(sources.length, 2);
  audio.setSoloViewedPart('P2');
  assert.ok(first.source.stopTime <= audio.ctx.currentTime);
  play('P2', 'bow', 48, 2);
  assert.equal(sources.length, 3);
  audio.setPartState('P2', { muted: true });
  assert.ok(sources[2].stopTime <= audio.ctx.currentTime);
  play('P2', 'bow');
  audio.setPartState('P2', { muted: false, volume: 0 });
  play('P2', 'bow');
  assert.equal(sources.length, 3);
  assert.deepEqual(fallback, []);
  audio.setPartState('P2', { volume: 0.6 });
  play('P2', 'bow', 48, 1);
  audio.allNotesOff();
  assert.ok(sources[3].stopTime <= audio.ctx.currentTime);
  assert.equal(audio.samples.voices.size, 0);
});

test('跨小节提前起弓使用前一小节的速度，按键跟随实际声音，符头仍按记谱起止高亮', async (t) => {
  const { audio, sources, fallback, load } = rig(t);
  await load();
  const transport = new Transport({ audio, timing: {
    total: 5, measureStarts: [0, 2], measureDurations: [2, 3], measureBeats: [4, 3],
    notes: [{ m: 2, b: 0, d: 1, p: 60, program: 40, partId: 'P1', instrumentId: 'bow',
      attack: -0.5, release: -0.25 }],
  } });
  transport.seek(1.625);
  transport.play();
  transport.tick(0);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].startTime, audio.ctx.currentTime + 0.125);
  assert.match(sources[0].buffer.name, /bow\.wav$/);
  assert.equal(transport.current.keys.size, 0);
  const advance = (seconds) => {
    audio.ctx.currentTime += seconds;
    transport.tick(seconds);
  };
  advance(0.125);
  assert.equal(transport.current.measureNo, 1);
  assert.equal(transport.current.keys.get(60).kind, 'press');
  assert.deepEqual(transport.current.active, []);
  advance(0.25);
  assert.equal(transport.current.measureNo, 2);
  assert.deepEqual(transport.current.active.map(n => n.pitch), [60]);
  advance(0.75);
  assert.equal(transport.current.keys.size, 0);
  assert.equal(transport.current.active.length, 1);
  advance(0.25);
  assert.equal(transport.current.active.length, 0);
  assert.equal(sources.length, 1);
  assert.deepEqual(fallback, []);
  transport.pause();
  assert.equal(audio.samples.voices.size, 0);
});
