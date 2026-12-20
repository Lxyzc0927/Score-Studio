import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EnsembleMixer, resolveParts, validateEvents } from '../server/ensemble.mjs';
import { AudioEngine } from '../public/js/audio.js';
import { Transport } from '../public/js/transport.js';
import { pairSlides } from '../public/js/pitch-expression.js';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';
import { parseMidiBuffer } from '../server/midi-binary.mjs';

const parts = [
  { partId: 'P1', channel: 0, presetId: 'vst:kontakt8:piano', volume: 0.92 },
  { partId: 'P9', channel: 7, presetId: 'vst:kontakt8:choir', volume: 0.90 },
  { partId: 'P12', channel: 11, presetId: 'vst:kontakt8:violins', volume: 0.76 },
];

function testHost() {
  // 测试目录只需要可解析的本地文件，避免启动真实插件或连接声卡。
  const statePath = fileURLToPath(import.meta.url);
  return {
    writes: [], calls: [], hostRunning: true,
    detectPlugins: () => [{ installed: true, id: 'kontakt8' }],
    getBankPresets: () => ({
      presets: parts.map((p) => ({ name: p.partId, value: p.presetId, ready: true, statePath })),
    }),
    get proc() {
      return { stdin: { writable: true, write: (line) => this.writes.push(JSON.parse(line)) } };
    },
    async call(cmd, args) {
      this.calls.push({ cmd, args });
      return { ok: true, elapsedSec: 0 };
    },
  };
}

test('宿主按声部和原始 MIDI 通道路由，拒绝错发、旧会话和任意文件路径', async () => {
  const host = testHost();
  const mixer = new EnsembleMixer(host);
  const config = await mixer.configure({ parts, gain: 0.72 });
  assert.equal(host.calls.length, 1);
  assert.deepEqual(config.parts.map((p) => p.channel), [0, 7, 11]);
  assert.equal(config.parts.some((p) => 'statePath' in p), false);
  const events = parts.map(({ partId, channel }) => ({ partId, data: [0x90 | channel, 60, 99] }));
  assert.equal(mixer.send({ token: config.token, events }).accepted, 3);
  assert.deepEqual(host.writes[0].events, events);
  assert.throws(() => validateEvents(parts, [{ partId: 'P9', data: [144, 64, 95] }]), /通道/);
  assert.throws(() => validateEvents(parts, [{ partId: 'P12', data: [155, 128, 90] }]), /通道/);
  assert.throws(() => validateEvents(parts, [{ partId: 'P1', volume: 1.2 }]), /音量/);
  assert.throws(() => validateEvents(parts, [{ partId: 'P2', stop: true }]), /声部/);
  assert.throws(() => resolveParts(host, [...parts, parts[0]]), /重复/);
  assert.throws(() => resolveParts(host, [{ ...parts[0], presetId: 'vst:kontakt8:../other' }]), /采集/);
  const same = resolveParts(host, [{ ...parts[0], statePath: '/other' }, { ...parts[0], partId: 'P2' }]);
  assert.equal(same.length, 2);
  assert.notEqual(same[0].statePath, '/other');
  const next = await mixer.configure({ parts: parts.slice(1) });
  assert.notEqual(config.token, next.token);
  assert.throws(() => mixer.send({ token: config.token, events }), { statusCode: 409 });
  assert.equal(host.writes.length, 1);
});

test('切换音色失败时保留原有合奏和音量，切换为空时释放通道', async () => {
  const host = testHost();
  const mixer = new EnsembleMixer(host);
  const config = await mixer.configure({ parts });
  await assert.rejects(mixer.configure({ parts: [{ ...parts[1], presetId: 'vst:kontakt8:missing' }] }));
  assert.equal(config.token, mixer.token);
  assert.deepEqual(mixer.routes, config.parts);
  const empty = await mixer.configure({ parts: [] });
  assert.equal(empty.token, null);
  assert.deepEqual(mixer.routes, []);
  assert.throws(() => mixer.send({ token: config.token, events: [{ stop: true }] }), { statusCode: 409 });
});

test('浏览器保持各轨的音符、踏板、弯音和音量独立，单轨静音可取消尚未演奏的音符', async () => {
  const audio = new AudioEngine();
  audio.ctx = { currentTime: 0 };
  const host = testHost();
  const mixer = new EnsembleMixer(host);
  const saved = new Map();
  audio._loadSavedString = (key, fallback) => saved.get(key) ?? fallback;
  audio._saveStorage = (key, value) => saved.set(key, value);
  audio.ensemble.request = (url, body) => url ? mixer.send(body) : mixer.configure(body);
  const list = parts.map((p) => ({ id: p.partId, channel: p.channel, vstPreset: p.presetId, defaultVolume: p.volume }));
  list.push({ id: 'P2', channel: 1, gmProgram: 78 });
  await audio.configureParts(list, 'quartet');
  const settle = async () => { audio.ensemble.flush(); await audio.ensemble.tail; };
  await settle();
  host.writes.length = 0;
  audio.setPedal(true);
  audio.ensemble.midi('P12', 0xe0, 0, 64);
  audio.setPartState('P9', { volume: 0.39 });
  audio.noteOn(63, 1, 2, 1, 0.8, { partId: 'P9', channel: 7 });
  assert.equal(audio.ensemble.timers.has('P9'), true);
  audio.setPartState('P9', { muted: true });
  await settle();
  assert.equal(audio.ensemble.timers.has('P9'), false);
  const events = host.writes.flatMap((w) => w.events);
  assert.deepEqual(events, [
    { partId: 'P1', data: [176, 64, 127] },
    { partId: 'P12', data: [235, 0, 64] },
    { partId: 'P9', volume: 0.39 }, { partId: 'P9', stop: true },
  ]);
  assert.equal(audio.ensemble.has('P2'), false);
  audio.setPartState('P12', { solo: true });
  assert.deepEqual(list.filter((p) => audio.isAudible({ partId: p.id })).map((p) => p.id), ['P12']);
  await audio.ensemble.change('P12', null);
  await audio.configureParts(list, 'quartet');
  assert.deepEqual([...audio.ensemble.routes.keys()], ['P1', 'P9']);
  await audio.configureParts(list, 'other-title');
  assert.deepEqual([...audio.ensemble.routes.keys()], ['P1', 'P9', 'P12']);
  await settle();
});

test('哨笛滑音与轻颤写入一个连续 MIDI 音符，只对哨笛通道弯音并在收尾回中', () => {
  const xml = '<score-partwise><part id="P2"><measure number="1">' +
    '<attributes><divisions>8</divisions></attributes><direction><sound tempo="66"/></direction>' +
    '<note><rest/><duration>16</duration></note>' +
    '<note><pitch><step>B</step><alter>-1</alter><octave>6</octave></pitch><duration>2</duration>' +
    '<notations><slide type="start" number="1"/></notations></note>' +
    '<note><pitch><step>C</step><octave>7</octave></pitch><duration>6</duration><tie type="start"/>' +
    '<notations><slide type="stop" number="1"/></notations><play><other-play type="vibrato">light</other-play></play></note>' +
    '<note><pitch><step>C</step><octave>7</octave></pitch><duration>8</duration><tie type="stop"/></note>' +
    '</measure></part></score-partwise>';
  const meta = { initialTempo: 66, parts: [{ id: 'P2', name: '哨笛', channel: 1, gmProgram: 78 }] };
  const track = parseMidiBuffer(musicXmlToMidiBuffer(xml, meta)).tracks[1];
  assert.deepEqual(track.notes.map((n) => [n.midi, n.startTick, n.durationTicks]), [[96, 960, 960]]);
  const curve = track.pitchBends;
  assert.ok(curve.length > 90 && curve.every((p) => p.channel === 1));
  assert.equal(curve[0].value, 0);
  assert.ok(curve.some((p) => p.value > 8500));
  assert.equal(curve.at(-1).value, 8192);
  assert.equal(curve.at(-1).tick, 1920);
});

test('重叠的弦乐和弦保留独立音头，不对整组和弦套用滑音', () => {
  const events = [
    { edge: 'start', start: 0, end: 1, pitch: 62, note: {} },
    { edge: 'stop', start: 1, end: 2, pitch: 64, note: {} },
    { start: 0, end: 2, pitch: 59, note: {} },
  ];
  pairSlides(events);
  assert.ok(events.every((e) => !e.note.slide && !e.note.slideLanding));
});

test('长音中间定位、暂停和变速只演奏剩余的音高曲线，不重复触发滑音落点', () => {
  const attempts = [];
  const audio = {
    ensure: () => ({ currentTime: 10 }), resume() {}, setPedal() {}, allNotesOff() {},
    noteOn: (...args) => attempts.push(args),
  };
  const slide = { pitch: 96, length: 2, points: [[0, 0], [0.2, 8192], [0.5, 8430], [0.75, 7900], [1, 8192]] };
  const t = new Transport({ audio, timing: {
    measureStarts: [0], measureDurations: [4], total: 4,
    notes: [
      { m: 1, b: 0, p: 72, d: 0.25 }, { m: 1, b: 1, p: 94, d: 0.25, slide },
      { m: 1, b: 1.25, p: 96, d: 1.75, slideLanding: true },
    ],
  } });
  t.seek(2);
  t.play();
  t.tick(0);
  t.tick(0);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0][0], 96);
  assert.equal(attempts[0][2], 1);
  assert.deepEqual(attempts[0][5].bend, [[0, 8430], [0.5, 7900], [1, 8192]]);
  t.setRate(0.5);
  t.tick(0);
  assert.equal(attempts.at(-1)[2], 2);
  t.pause();
  t.seek(3.1);
  t.play();
  t.tick(0);
  assert.equal(attempts.length, 2);
});
