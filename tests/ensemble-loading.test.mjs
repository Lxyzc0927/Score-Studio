import assert from 'node:assert/strict';
import test from 'node:test';
import { AudioEngine } from '../public/js/audio.js';
import { PartEnsemble } from '../public/js/ensemble.js';

const piano = { id: 'P1', channel: 0, vstPreset: 'vst:kontakt8:piano', defaultVolume: 0.8 };
const choir = { id: 'P9', channel: 7, vstPreset: 'vst:kontakt8:choir', defaultVolume: 0.9 };
const duet = [piano, choir];

test('从小节线直接播放时，补偿本机声卡延迟后仍保留同音之间的收音间隔', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctx = { currentTime: 0 };
  const player = new PartEnsemble({ ctx, isAudible: () => true, _bend() {} });
  player.token = 'test';
  player.routes.set('P12', 'vst:kontakt8:strings');
  const events = [];
  player.midi = (_, type) => events.push(type);
  const beat = 60 / 66, duration = beat * 92 / 96;
  player.play('P12', 82, 0, duration, 0.44);
  player.play('P12', 82, beat, duration, 0.44);
  const advance = ms => {
    ctx.currentTime += ms / 1000;
    t.mock.timers.tick(ms);
  };
  advance(3);
  assert.deepEqual(events, [0x90]);
  advance(839);
  assert.deepEqual(events, [0x90, 0x80]);
  advance(30);
  assert.equal(events.length, 2);
  advance(8);
  assert.deepEqual(events, [0x90, 0x80, 0x90]);
  advance(870);
  assert.deepEqual(events, [0x90, 0x80, 0x90, 0x80]);
});

// 只模拟宿主应答与本地保存，按测试指定的次序返回，检查迟到的请求不会抢回会话。
function studio() {
  const audio = new AudioEngine();
  const host = audio.ensemble;
  const calls = [], saved = [], claims = [];
  audio._loadSavedString = (_, fallback) => fallback;
  audio._saveStorage = (key, value) => saved.push([key, JSON.parse(value)]);
  host.onClaim = () => claims.push(host.token);
  host.request = (path, body) => {
    if (path === '/events') return Promise.resolve({ ok: true });
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({ ...body, finish: token => resolve({ token, parts: body.parts }), reject });
    return promise;
  };
  return { audio, host, calls, saved, claims };
}

test('同曲重载、声部顺序变化和相同音色选择共享一次加载，显式保存只执行一次', async () => {
  const { audio, host, calls, saved, claims } = studio();
  const first = audio.configureParts(duet, 'duet');
  audio.setSoloViewedPart('P9');
  const again = audio.configureParts([choir, piano], 'duet');
  const change = host.change('P9', choir.vstPreset);
  const restore = host.apply(host.defaults);
  const last = host.apply(host.defaults, false);
  assert.equal(calls.length, 1);
  assert.equal(host.busy, true);
  assert.equal(audio.soloViewedPartId, 'P9');
  calls[0].finish('first');
  assert.deepEqual(await Promise.all([first, again, change, restore, last]), [true, true, true, true, true]);
  assert.deepEqual(claims, ['first']);
  assert.deepEqual(saved, [['astra.ensemble.v1.duet', { P1: piano.vstPreset, P9: choir.vstPreset }]]);
  assert.equal(host.busy, false);
  const next = host.apply(host.defaults, false);
  assert.equal(calls.length, 2);
  calls[1].finish('second');
  assert.ok(await next);
  assert.equal(host.token, 'second');
  assert.equal(saved.length, 1);
});

test('加载中清空再恢复原配必须重新提交，早期响应不能覆盖最新会话', async () => {
  const { audio, host, calls, saved, claims } = studio();
  const first = audio.configureParts([piano, { id: 'P2', channel: 1 }], 'solo');
  const clear = host.change('P1', null);
  const restore = host.apply(host.defaults);
  assert.deepEqual(calls.map(c => c.parts.length), [1, 0, 1]);
  calls[0].finish('stale');
  assert.equal(await first, false);
  const again = host.change('P1', piano.vstPreset);
  assert.equal(calls.length, 3);
  assert.equal(host.busy, true);
  calls[2].finish('restored');
  assert.ok(await restore);
  assert.ok(await again);
  calls[1].finish(null);
  assert.equal(await clear, false);
  assert.deepEqual(claims, ['restored']);
  assert.equal(host.token, 'restored');
  assert.equal(saved.length, 1);
  const empty = host.change('P1', null);
  calls[3].finish(null);
  assert.ok(await empty);
  assert.equal(host.routes.size, 0);
  assert.deepEqual(saved.at(-1), ['astra.ensemble.v1.solo', {}]);
});

test('换曲、通道、预设、分轨或总音量变化分别提交，静音时总增益同为零', async () => {
  const { audio, host, calls, claims } = studio();
  const pending = [audio.configureParts(duet, 'a'), audio.configureParts(duet, 'b')];
  pending.push(audio.configureParts([piano, { ...choir, channel: 5 }], 'b'));
  pending.push(host.change('P9', 'vst:kontakt8:new'));
  audio.setPartState('P9', { volume: 0.2 });
  pending.push(host.apply(host.requested));
  audio.setMuted(true);
  pending.push(host.apply(host.requested));
  audio.masterVolume = 0.4;
  pending.push(host.apply(host.requested));
  assert.equal(calls.length, 6);
  assert.equal(calls[5].gain, 0);
  calls.forEach((call, i) => call.finish(i + 1));
  assert.deepEqual(await Promise.all(pending), [false, false, false, false, false, true, true]);
  assert.deepEqual(claims, [6]);
});

test('失败后可重试，各页面独立配置，被接管后重新申请会话', async () => {
  const a = studio(), b = studio();
  const first = a.audio.configureParts(duet, 'duet');
  const save = a.host.apply(a.host.defaults);
  const other = b.audio.configureParts(duet, 'duet');
  assert.deepEqual([a.calls.length, b.calls.length], [1, 1]);
  a.calls[0].reject(new Error('模拟加载失败'));
  b.calls[0].finish('b');
  assert.deepEqual(await Promise.all([first, save, other]), [false, false, true]);
  assert.equal(a.host.error, '模拟加载失败');
  assert.equal(a.host.busy, false);
  assert.deepEqual(a.saved, []);
  const retry = a.host.apply(a.host.requested);
  a.calls[1].finish('a');
  assert.ok(await retry);
  b.host.releaseToOtherTab();
  assert.equal(b.host.has('P1'), false);
  const reclaim = b.host.apply(b.host.requested, false);
  b.calls[1].finish('b2');
  assert.ok(await reclaim);
  assert.equal(b.host.displaced, false);
  assert.equal(b.host.token, 'b2');
  assert.equal(a.host.token, 'a');
});
