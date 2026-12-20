import test from 'node:test';
import assert from 'node:assert/strict';
import { Transport } from '../public/js/transport.js';
import { AudioEngine } from '../public/js/audio.js';

const timing = {
  total: 7,
  measureStarts: [0, 4],
  measureDurations: [4, 3],
  measureBeats: [4, 3],
  notes: [
    { m: 1, b: 0, d: 3, p: 60, partId: 'P1', channel: 0, program: 0 },
    { m: 1, b: 0, d: 2, p: 64, partId: 'P2', channel: 1, program: 73 },
    { m: 1, b: 0, d: 3, p: 67, partId: 'P3', channel: 2, program: 42 },
    { m: 1, b: 1.1, d: 1, p: 72, partId: 'P1', channel: 0, program: 0 },
    { m: 1, b: 1.1, d: 1, p: 74, partId: 'P2', channel: 1, program: 73 },
  ],
  pedalSpans: [{ start: 0.2, end: 3.5, partId: 'P1', channel: 0 }],
};

// 不启动浏览器、声卡或后端。把每次停止后仍排队的音符和踏板记录下来。
function player(viewedPartId, score = timing) {
  const audio = {
    pending: [], pedals: [], stops: 0,
    ensure: () => ({ currentTime: 10 }),
    resume() {},
    allNotesOff() { this.stops++; this.pending.length = 0; this.pedals.length = 0; },
    setSoloViewedPart(id) { this.soloViewedPartId = id; },
    setPedal(down, channel) { this.pedals.push([down, channel]); },
    noteOn(pitch, when, duration, hand, velocity, opts) {
      this.pending.push({ id: opts.partId, pitch, duration, when });
    },
    setMixMeter(beats) { this.meter = beats; },
    updateScoreMix(mi, beat) { this.position = [mi, beat]; },
  };
  const t = new Transport({ audio, timing: score, viewedPartId });
  t.seek(1);
  t.play();
  t.tick(0);
  return { audio, t, pitches: () => audio.pending.map((n) => n.pitch) };
}

test('直接打开分谱只调度该乐器，忽略无归属的音符和其他声部的踏板', () => {
  const { audio, t, pitches } = player('P2', {
    ...timing, notes: [...timing.notes, { m: 1, b: 0, d: 2, p: 55 }],
  });
  assert.equal(audio.soloViewedPartId, 'P2');
  assert.deepEqual(pitches(), [64, 74]);
  assert.deepEqual(audio.pedals, []);
  assert.deepEqual([...t.current.keys.keys()], [64]);
  assert.deepEqual(t.current.active.map((n) => n.pitch), [64]);
  assert.equal(t.current.pedal, false);
  assert.deepEqual(audio.meter, [4, 3]);
  t.seek(5.5);
  t.tick(0);
  assert.deepEqual(audio.position, [1, 1.5]);
  assert.deepEqual(pitches(), []);
});

test('播放中开关伴奏或更换分谱会取消旧排程，当前位置的长音与预排音只触发一次', () => {
  const { audio, t, pitches } = player('P2');
  const stops = audio.stops;
  t.setViewedPartId('P2', false);
  assert.equal(audio.stops, stops + 1);
  assert.equal(audio.soloViewedPartId, null);
  assert.deepEqual(pitches(), []);
  t.tick(0);
  t.tick(0);
  assert.deepEqual(pitches(), [60, 64, 67, 72, 74]);
  assert.deepEqual(audio.pedals, [[true, 0]]);
  assert.deepEqual([...t.current.keys.keys()], [64]);
  assert.equal(t.current.pedal, false);

  t.setViewedPartId('P3');
  t.tick(0);
  assert.equal(t.playing, true);
  assert.equal(t.t, 1);
  assert.equal(audio.soloViewedPartId, 'P3');
  assert.deepEqual(audio.pending, [{ id: 'P3', pitch: 67, duration: 2, when: 10 }]);
  assert.deepEqual(audio.pedals, []);
  t.setViewedPartId(null);
  t.tick(0);
  assert.equal(audio.soloViewedPartId, null);
  assert.deepEqual(pitches(), [60, 64, 67, 72, 74]);
  assert.deepEqual(audio.pedals, [[true, 0]]);
});

test('重新载入同曲的另一份分谱默认独奏，回到总谱清除分谱限制', () => {
  const { audio, t, pitches } = player('P2');
  t.setViewedPartId('P2', false);
  t.loadTiming(timing, 'P1');
  assert.equal(t.playing, false);
  assert.equal(audio.soloViewedPartId, 'P1');
  t.seek(1);
  t.play();
  t.tick(0);
  assert.deepEqual(pitches(), [60, 72]);
  t.loadTiming(timing);
  assert.equal(audio.soloViewedPartId, null);
  assert.equal(t.viewedPartId, null);
  assert.deepEqual(pitches(), []);
});

test('钢琴踏板只延长本轨按键，其他通道的显式踏板可独立松开', () => {
  const { audio, t } = player(null, {
    ...timing,
    pedalSpans: [...timing.pedalSpans, { start: 0, end: 1.5, partId: 'P3', channel: 2 }],
  });
  assert.deepEqual(audio.pedals, [[true, 0], [true, 2]]);
  t.tick(1.25);
  assert.deepEqual(audio.pedals.at(-1), [false, 2]);
  assert.equal(t.current.keys.get(72)?.kind, 'sustain');
  assert.equal(t.current.keys.has(64), false);
  assert.equal(t.current.keys.has(74), false);

  for (const pedalSpans of [[], [{ start: 0, end: 3 }]]) {
    const legacy = player('P2', { ...timing, pedalSpans });
    assert.deepEqual(legacy.audio.pedals, []);
    legacy.t.setViewedPartId('P1');
    legacy.t.tick(0);
    assert.deepEqual(legacy.audio.pedals, [[true, 0]]);
  }
});

test('分谱临时覆盖其他轨独奏，保留本轨静音和零音量，回总谱恢复原混音', async () => {
  const audio = new AudioEngine();
  const parts = [
    { id: 'P1', channel: 0, gmProgram: 0 },
    { id: 'P2', channel: 1, gmProgram: 73 },
    { id: 'P3', channel: 2, gmProgram: 42 },
  ];
  await audio.configureParts(parts, 'trio');
  audio.setPartState('P1', { solo: true, volume: 0.4 });
  audio.setPartState('P3', { muted: true });
  const before = structuredClone(audio.parts);
  const audible = () => [...audio.parts.keys()].filter((partId) => audio.isAudible({ partId }));
  const t = new Transport({ audio, timing, viewedPartId: 'P2' });
  assert.deepEqual(audible(), ['P2']);
  audio.setPartState('P2', { muted: true });
  assert.deepEqual(audible(), []);
  audio.setPartState('P2', { muted: false, volume: 0 });
  assert.deepEqual(audible(), []);
  audio.setPartState('P2', { volume: before.get('P2').volume });
  t.setViewedPartId(null);
  assert.deepEqual(audible(), ['P1']);
  assert.deepEqual(audio.parts, before);
  t.setViewedPartId('P2');
  await audio.configureParts(parts, 'trio');
  assert.deepEqual(audible(), ['P2']);
  await audio.configureParts(parts, 'other');
  assert.equal(audio.soloViewedPartId, null);
});
