import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../public/js/audio.js';
import { VstBridge } from '../server/vst-bridge.mjs';

const bank = 'vst:kontakt8';
const bright = bank + ':piano-uno-bright';
const concert = bank + ':piano-uno-concert';
const dark = bank + ':piano-uno-dark';
const ready = value => ({ ok: true, ready: true, preset: { value } });

// 控制宿主何时确认预设，不打开插件或占用声卡。
function setup(t, select, send) {
  const audio = new AudioEngine();
  const saved = new Map();
  const calls = [];
  audio._saveStorage = (key, value) => saved.set(key, value);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url === '/api/vst/select') {
      const { presetId } = JSON.parse(opts.body);
      calls.push(presetId);
      return Response.json(await select(presetId));
    }
    if (url === '/api/vst/midi') return Response.json({ ok: await send(JSON.parse(opts.body)) });
    assert.ok(['/api/vst/all-notes-off', '/api/vst/volume'].includes(url));
    return Response.json({ ok: true });
  });
  return { audio, saved, calls };
}

test('宿主重启或音色已经被其他页面替换时，拒绝错发并恢复本地播放', async t => {
  const bridge = new VstBridge(process.cwd());
  const sent = [];
  bridge.hostRunning = true;
  bridge.proc = { stdin: { write: line => sent.push(JSON.parse(line)) } };
  const { audio } = setup(t, ready, body => bridge.sendMidi(body.events, body));
  let fallback = 0;
  audio.onVstUnavailable = () => fallback++;
  bridge.activePresetId = bright;
  await audio.useVstPreset(bank, bright);
  audio._queueVstEvent([0x90, 60, 87]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(audio.isVstActive(), true);
  bridge.activePresetId = concert;
  audio._queueVstEvent([0x90, 62, 90]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(fallback, 1);
  assert.equal(audio.mode, 'synth');
  assert.equal(audio.isVstActive(), false);
  bridge.activePresetId = null;
  assert.equal(bridge.sendMidi([[0x90, 60, 90]], { presetId: bright }), false);
});

test('仅浏览音库不激活首项，预设就绪前保持本地播放', async t => {
  const gate = Promise.withResolvers();
  const { audio, saved, calls } = setup(t, () => gate.promise);
  await assert.rejects(audio.useVstPreset(bank), /选择具体音色/);
  await assert.rejects(audio.useSoundFont(bank), /选择具体音色/);
  assert.deepEqual(calls, []);
  audio.mode = 'soundfont';
  audio.soundFontUrl = '/soundfonts/piano.sf2';
  const load = audio.useVstPreset(bank, bright);
  assert.equal(audio.mode, 'soundfont');
  assert.equal(audio.isVstActive(), false);
  assert.equal(saved.size, 0);
  gate.resolve(ready(bright));
  await load;
  assert.equal(audio.isVstActive(), true);
  assert.equal(saved.get('astra.vstPresetId'), bright);
  assert.equal(saved.get('astra.soundFontUrl'), bank);
});

test('连续点选只激活最后一项，跳过尚未开始载入的中间选项', async t => {
  const gate = Promise.withResolvers();
  const { audio, saved, calls } = setup(t, id => id === bright ? gate.promise : ready(id));
  const first = audio.useVstPreset(bank, bright);
  const second = audio.useVstPreset(bank, dark);
  const last = audio.useVstPreset(bank, concert);
  assert.deepEqual(calls, [bright]);
  gate.resolve(ready(bright));
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal((await last).preset.value, concert);
  assert.deepEqual(calls, [bright, concert]);
  assert.equal(audio.vstPresetId, concert);
  assert.equal(saved.get('astra.vstPresetId'), concert);
});

test('切回本地后忽略迟到的宿主应答', async t => {
  const gate = Promise.withResolvers();
  const { audio, saved } = setup(t, () => gate.promise);
  const load = audio.useVstPreset(bank, concert);
  await audio.useSoundFont(null);
  gate.resolve(ready(concert));
  assert.equal(await load, null);
  assert.equal(audio.isVstActive(), false);
  assert.equal(audio.mode, 'synth');
  assert.equal(saved.has('astra.vstPresetId'), false);
});

test('插件切换失败或返回其他音色时保持本地播放，允许重新选择', async t => {
  const { audio, saved } = setup(t, id => {
    if (id === dark) throw new Error('宿主超时');
    if (id === concert) return ready(dark);
    return ready(id);
  });
  await audio.useVstPreset(bank, bright);
  await assert.rejects(audio.useVstPreset(bank, dark), /宿主超时/);
  assert.equal(audio.mode, 'synth');
  assert.equal(audio.isVstActive(), false);
  await assert.rejects(audio.useVstPreset(bank, concert), /未确认所选音色/);
  assert.equal(audio.isVstActive(), false);
  assert.equal(saved.get('astra.vstPresetId'), bright);
  await audio.useVstPreset(bank, bright);
  assert.equal(audio.isVstActive(), true);
});
