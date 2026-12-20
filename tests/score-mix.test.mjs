import assert from 'node:assert/strict';
import test from 'node:test';
import { AudioEngine } from '../public/js/audio.js';
import { expressionAtDb, expressionEvents, mixDbAt, mixLanes } from '../public/js/score-mix.js';
import { Transport } from '../public/js/transport.js';
import { validateEvents } from '../server/ensemble.mjs';
import { parseMidiBuffer } from '../server/midi-binary.mjs';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';

test('清理曲线时忽略非法、重复及倒序拍位，按音源限幅，区间外保持端点', () => {
  const [lane, empty] = mixLanes([
    { id: 'P1' },
    { id: 'P2', mix: {
      expressionDb: [null, [-1, -2], [2, 4], [2, -6], [1, -9], [3, NaN], [4, -12], [6, -70]],
      presetTrimDb: [[0, 29], [1, -60], [Infinity, 4]],
      soundFontDb: [[0, 2], ['1', -3], [2, -5]],
    } },
    { id: 'P3', mix: { expressionDb: 'invalid' } },
  ]);
  assert.equal(lane.id, 'P2');
  assert.deepEqual(lane.expression, [[2, 0], [4, -12], [6, -48]]);
  assert.deepEqual(lane.nativeTrim, [[0, 18], [1, -48]]);
  assert.deepEqual(lane.gmTrim, [[0, 0], [2, -5]]);
  assert.equal(mixDbAt(empty.expression, 1), 0);
  assert.deepEqual([0, 2, 2.5, 4, 5, 8].map(b => mixDbAt(lane.expression, b)), [0, 0, -3, -12, -30, -48]);
  assert.deepEqual([18, 0, -6, -12, -20, -100].map(expressionAtDb), [127, 127, 90, 64, 40, 1]);
});

test('表情事件只合并通用和 SoundFont 曲线，跳过重复值，在精确结束时刻复位', () => {
  const part = { mix: {
    expressionDb: [[0, -3], [1, -9]],
    soundFontDb: [[0, -3]],
    presetTrimDb: [[0, 18]],
  } };
  const events = expressionEvents(part, 480, 977);
  assert.deepEqual(events[0], { tick: 0, controller: 11, value: 90 });
  // 第 465 tick 的 −11.8125 dB 已量化为 64，曲线到第 480 tick 不再重复下发。
  assert.deepEqual(events.slice(-2), [
    { tick: 465, controller: 11, value: 64 },
    { tick: 977, controller: 11, value: 127 },
  ]);
  assert.ok(events.every((e, i) => e.controller === 11 &&
    (!i || (events[i - 1].tick < e.tick && events[i - 1].value !== e.value))));
  assert.deepEqual(expressionEvents({ mix: { presetTrimDb: [[0, 10]] } }, 480, 960), []);
  assert.deepEqual(expressionEvents({}, 480, 960), []);
  const restored = expressionEvents({ mix: { expressionDb: [[0, -6], [1, 0]] } }, 480, 960);
  assert.deepEqual(restored.at(-1), { tick: 480, controller: 11, value: 127 });
});

test('MusicXML 导出再读回时 CC11 只进目标通道，音符和 CC7 保持不变', () => {
  const xml = '<score-partwise><part id="P9"><measure number="1">' +
    '<attributes><divisions>2</divisions></attributes><note><pitch><step>C</step><octave>4</octave>' +
    '</pitch><duration>6</duration></note></measure></part></score-partwise>';
  const part = { id: 'P9', name: '合唱', gmProgram: 52, channel: 7 };
  const read = mix => parseMidiBuffer(musicXmlToMidiBuffer(xml, { parts: [{ ...part, mix }] })).tracks[1];
  const original = read(null);
  const track = read({ soundFontDb: [[0, -6]], presetTrimDb: [[0, 15]] });
  assert.deepEqual(track.notes, original.notes);
  assert.deepEqual(track.controlChanges.filter(e => e.controller !== 11), original.controlChanges);
  assert.deepEqual(track.controlChanges.filter(e => e.controller === 11).map(({ time, ...event }) => event), [
    { channel: 7, controller: 11, tick: 0, value: 90 },
    { channel: 7, controller: 11, tick: 1440, value: 127 },
  ]);
});

const whistle = { id: 'P2', channel: 1, gmProgram: 78, defaultVolume: 0.8,
  mix: { expressionDb: [[0, 0], [10, -20]] } };
const choir = { id: 'P9', channel: 7, gmProgram: 52, vstPreset: 'vst:kontakt8:choir',
  mix: { expressionDb: [[0, -3]], presetTrimDb: [[0, 12]], soundFontDb: [[0, -6]] } };

// 保留实际引擎、合奏排队与校验逻辑，替换声卡、外部 MIDI 端口和网络请求。
async function studio(parts, supportsTrimDb = true) {
  const audio = new AudioEngine();
  const sf = [], midi = [], requests = [];
  let session = 0;
  audio.ctx = { currentTime: 0 };
  audio.resume = () => {};
  audio._loadSavedString = (_, fallback) => fallback;
  audio._saveStorage = () => {};
  audio.ensemble.request = async (path, body) => {
    if (!path) return { parts: body.parts, token: ++session, supportsTrimDb };
    assert.equal(path, '/events');
    requests.push(...validateEvents(parts.map(p => ({ partId: p.id, channel: p.channel })), body.events));
    return { ok: true };
  };
  async function trims() {
    audio.ensemble.flush();
    await audio.ensemble.tail;
    assert.equal(audio.ensemble.error, '');
    return requests.splice(0).filter(e => e.trimDb !== undefined);
  }
  await audio.configureParts(parts, 'test-score');
  await trims();
  audio.mode = 'soundfont';
  audio.synth = {
    controllerChange(ch, cc, value) { if (cc === 11) sf.push([ch, value]); },
    pitchWheel() {}, stopAll() {}, programChange() {},
  };
  audio.midiEnabled = true;
  audio.midiOutput = { state: 'connected', send(bytes) { if (bytes[1] === 11) midi.push(bytes); } };
  return { audio, sf, midi, trims };
}

test('变拍与拍内变速后定位按累计谱面拍位插值，暂停、换谱清除旧表情', async () => {
  const { audio, sf, midi } = await studio([whistle]);
  const t = new Transport({ audio, timing: {
    measureBeats: [3, 2, 4], measureStarts: [0, 6, 7], measureDurations: [6, 1, 5],
    beatTimes: [null, null, [[0, 0], [1, 2], [4, 5]]], total: 12, notes: [],
  } });
  // 第三小节第一个四分音符用了两秒，定位到第 9 秒即累计 6 拍。
  t.seek(9);
  t.play();
  t.tick(0);
  t.tick(0);
  assert.deepEqual(sf, [[1, 64]]);
  assert.deepEqual(midi, [[0xb1, 11, 64]]);
  assert.equal(audio.scoreMix.fallback.get('P2'), 10 ** (-12 / 20));
  t.seekMeasure(2, 0.5);
  t.tick(0);
  t.pause();
  assert.deepEqual(sf, [[1, 64], [1, 127], [1, 80], [1, 127]]);
  assert.deepEqual(midi.map(e => e[2]), [64, 127, 80, 127]);
  assert.equal(audio.scoreMix.fallback.size, 0);
  audio.updateScoreMix(1, 1);
  await audio.configureParts([{ id: 'P3', channel: 2 }], 'other');
  audio.updateScoreMix(0, 1);
  assert.deepEqual(sf.slice(-2), [[1, 80], [1, 127]]);
});

test('原 VST3 预设叠加专属校准，换音色只保留公共曲线，停止归零', async () => {
  const { audio, trims, sf, midi } = await studio([whistle, choir]);
  audio.updateScoreMix(0, 0);
  audio.updateScoreMix(0, 0);
  assert.deepEqual(await trims(), [{ partId: 'P9', trimDb: 9 }]);
  assert.deepEqual(sf, [[1, 127], [7, 76]]);
  assert.deepEqual(midi, [[0xb1, 11, 127], [0xb7, 11, 107]]);
  assert.equal(await audio.ensemble.change('P9', 'vst:kontakt8:other'), true);
  audio.updateScoreMix(0, 0);
  assert.deepEqual(await trims(), [{ partId: 'P9', trimDb: -3 }]);
  audio.setPartState('P9', { program: 54 });
  audio.updateScoreMix(0, 0);
  assert.deepEqual(sf.at(-1), [7, 107]);
  audio.allNotesOff();
  assert.deepEqual(await trims(), [{ partId: 'P9', trimDb: 0 }]);
  assert.deepEqual(sf.at(-1), [7, 127]);
  assert.equal(audio.parts.get('P2').volume, 0.8);
});

test('只有预设校准的声部改用其他预设后回到零增益，切回原预设后重新校准', async () => {
  const piano = { id: 'P1', channel: 0, gmProgram: 0, vstPreset: 'vst:kontakt8:piano',
    mix: { presetTrimDb: [[0, 0], [4, 5]] } };
  const { audio, trims } = await studio([whistle, piano]);
  audio.updateScoreMix(0, 2);
  assert.deepEqual(await trims(), [{ partId: 'P1', trimDb: 2.5 }]);
  assert.equal(await audio.ensemble.change('P1', 'vst:kontakt8:other'), true);
  audio.updateScoreMix(0, 2);
  assert.deepEqual(await trims(), [{ partId: 'P1', trimDb: 0 }]);
  assert.equal(await audio.ensemble.change('P1', piano.vstPreset), true);
  audio.updateScoreMix(0, 2);
  assert.deepEqual(await trims(), [{ partId: 'P1', trimDb: 2.5 }]);
});

test('分谱独奏只下发所选声部的曲线，开启伴奏后恢复其他声部', async () => {
  const { audio, sf, midi, trims } = await studio([whistle, choir]);
  const t = new Transport({ audio, viewedPartId: 'P2', timing: {
    measureStarts: [0], measureDurations: [4], measureBeats: [4], total: 4, notes: [],
  } });
  t.seek(3);
  t.play();
  t.tick(0);
  assert.deepEqual(sf, [[1, 90]]);
  assert.deepEqual(midi, [[0xb1, 11, 90]]);
  assert.deepEqual(await trims(), []);
  t.setViewedPartId('P2', false);
  t.tick(0);
  assert.deepEqual(sf.slice(-2), [[1, 90], [7, 76]]);
  assert.deepEqual(await trims(), [{ partId: 'P9', trimDb: 9 }]);
  t.setViewedPartId('P2');
  t.tick(0);
  assert.deepEqual(await trims(), [{ partId: 'P9', trimDb: 0 }]);
  assert.deepEqual(sf.slice(-2), [[7, 127], [1, 90]]);
});

test('老宿主未声明支持增益时不发送 trimDb', async () => {
  const { audio, trims } = await studio([whistle, choir], false);
  audio.updateScoreMix(0, 2);
  audio.allNotesOff();
  assert.deepEqual(await trims(), []);
});

test('合奏只允许已路由声部的有限增益，包含 −48 和 +18 dB 两端', () => {
  const routes = [{ partId: 'P9', channel: 7 }];
  const accepted = [-48, -3.5, 0, 18].map(trimDb => ({ partId: 'P9', trimDb }));
  assert.deepEqual(validateEvents(routes, accepted), accepted);
  for (const trimDb of [-48.01, 18.01, Infinity, -Infinity, NaN, null, '3']) {
    assert.throws(() => validateEvents(routes, [{ partId: 'P9', trimDb }]), { statusCode: 400 });
  }
  assert.throws(() => validateEvents(routes, [{ trimDb: 6 }]), { statusCode: 400 });
  assert.throws(() => validateEvents(routes, [{ partId: 'P2', trimDb: 6 }]), { statusCode: 400 });
});
