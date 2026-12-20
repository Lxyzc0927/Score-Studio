import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { AudioEngine } from '../public/js/audio.js';
import { Transport } from '../public/js/transport.js';
import { parsePitchSpec } from '../server/musicxml-tools.mjs';

const split = { firstMeasure: 32, lastMeasure: 39, soundFontStaff: 1 };
const choir = { id: 'P9', channel: 7, gmProgram: 52, vstPreset: 'vst:kontakt8:choir', vstSplit: split };
const opts = { partId: 'P9', channel: 7, program: 52 };

// 保留音符排程与合奏事件队列，所有输出都送到内存，用虚拟时钟推进到音符结束。
async function studio(t, part = choir) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const audio = new AudioEngine();
  const sf = [], vst = [], midi = [];
  const programs = new Map();
  audio.ctx = { currentTime: 0 };
  audio.mode = 'soundfont';
  audio.synth = {
    controllerChange() {}, pitchWheel() {}, stopAll() {}, noteOff() {},
    programChange(ch, program) { programs.set(ch, program); },
    noteOn(ch, pitch) { sf.push([ch, programs.get(ch), pitch]); },
  };
  audio.ensemble.request = async (path, body) => {
    if (!path) return { token: 1, parts: body.parts, supportsTrimDb: true };
    for (const { partId, data } of body.events) {
      if ((data?.[0] & 0xf0) === 0x90) vst.push([partId, data[0], data[1]]);
    }
    return { ok: true };
  };
  await audio.configureParts([{ id: 'P1', channel: 0, gmProgram: 0 }, part], 'duo');
  audio.midiOutput = { state: 'connected', send(bytes) {
    if ((bytes[0] & 0xf0) === 0x90) midi.push(bytes.slice(0, 2));
  } };
  const play = (measure, hand, pitch) =>
    audio.noteOn(pitch, 0, 0.5, hand, 0.8, { ...opts, measure });
  async function check(expectedSf, expectedVst, expectedMidi = [], program = 52) {
    t.mock.timers.tick(1000);
    audio.ensemble.flush();
    await audio.ensemble.tail;
    assert.equal(audio.ensemble.error, '');
    assert.deepEqual(sf.splice(0), expectedSf.map(p => [7, program, p]));
    assert.deepEqual(vst.splice(0), expectedVst.map(p => ['P9', 0x97, p]));
    assert.deepEqual(midi.splice(0), expectedMidi.map(p => [0x97, p]));
  }
  return { audio, play, check };
}

test('跨小节预排按音符所在小节分流，32–39 小节只将上谱表交给 GM 52', async t => {
  const { audio, check } = await studio(t);
  const timing = {
    total: 160, measureStarts: Array.from({ length: 40 }, (_, i) => i * 4),
    measureDurations: Array(40).fill(4),
    notes: [31, 32, 39, 40].flatMap(m => [
      { ...opts, m, b: 0, d: 0.5, h: 1, p: 70 },
      { ...opts, m, b: 0, d: 0.5, h: 2, p: 65 },
    ]),
  };
  const transport = new Transport({ audio, timing });
  transport.play();
  for (const m of [31, 32, 39, 40]) {
    // 在前一小节末尾连续调度两次，检查预排不会错用当前小节或重复发声。
    transport.seek(timing.measureStarts[m - 1] - 0.125);
    transport.tick(0);
    transport.tick(0);
    if (m === 32 || m === 39) await check([70], [65]);
    else await check([], [65, 70]);
  }
  transport.pause();
});

test('缺少小节信息、音库未就绪或更换预设时沿用 VST，切回纯 GM 保留用户音色', async t => {
  const { audio, play, check } = await studio(t);
  // 分流时暂用谱面指定的合唱音色，不能改写用户原先保存的 GM 选择。
  audio.setPartState('P9', { program: 54 });
  play(35, 1, 74);
  await check([74], []);
  play(undefined, 1, 74);
  await check([], [74]);
  audio.mode = 'loading';
  play(35, 1, 75);
  await check([], [75]);
  audio.mode = 'soundfont';
  assert.ok(await audio.ensemble.change('P9', 'vst:kontakt8:other'));
  play(35, 1, 76);
  await check([], [76]);
  assert.ok(await audio.ensemble.change('P9', null));
  play(35, 1, 77);
  play(35, 2, 60);
  await check([77, 60], [], [], 54);
});

test('外部 MIDI 始终收到两行各一次，本地按开关分流或完全静音', async t => {
  const { audio, play, check } = await studio(t);
  audio.midiEnabled = true;
  for (const muteLocal of [false, true]) {
    audio.midiMuteLocal = muteLocal;
    play(36, 1, 82);
    play(36, 2, 70);
    await check(muteLocal ? [] : [82], muteLocal ? [] : [70], [82, 70]);
  }
});

const local = file => new URL('../data/library/moonlight-air/' + file, import.meta.url);
test('月光的赞美诗第一遍合唱保留上下谱表各 38 个起音，女高音不按音高截断', {
  skip: existsSync(local('meta.json')) ? false : '本机未安装这份曲谱',
}, async t => {
  const part = JSON.parse(readFileSync(local('meta.json'), 'utf8')).parts.find(p => p.id === 'P9');
  assert.deepEqual(part.vstSplit, split);
  const { play, check } = await studio(t, part);
  const xml = readFileSync(local(part.scorePath), 'utf8');
  const upper = [], lower = [];
  for (const [, number, body] of xml.matchAll(/<measure\b[^>]*\bnumber="(\d+)"[^>]*>([\s\S]*?)<\/measure>/g)) {
    const m = Number(number);
    if (m < 32 || m > 39) continue;
    for (const [note] of body.matchAll(/<note\b[^>]*>[\s\S]*?<\/note>/g)) {
      if (!note.includes('<pitch>') || /<tie\b[^>]*type="stop"/.test(note)) continue;
      const staff = Number(note.match(/<staff>(\d+)</)[1]);
      const step = note.match(/<step>([A-G])</)[1];
      const octave = note.match(/<octave>(\d)</)[1];
      const pitch = parsePitchSpec(step + octave).midi + Number(note.match(/<alter>(-?\d+)</)?.[1] ?? 0);
      (staff === 1 ? upper : lower).push(pitch);
      play(m, staff, pitch);
    }
  }
  assert.deepEqual([upper.length, lower.length, upper.filter(p => p >= 73).length], [38, 38, 22]);
  await check(upper, lower);
});
