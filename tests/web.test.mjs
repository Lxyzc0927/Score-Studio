import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildWeb } from '../scripts/build-web.mjs';

test('网页包只包含预置乐谱，加载总谱与分行时不需要本地服务', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-web-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const out = path.join(temp, 'web');
  const catalog = buildWeb(out);
  const read = file => fs.readFileSync(path.join(out, file), 'utf8');
  assert.match(read('index.html'), /data-edition="web"/);
  assert.doesNotMatch(read('index.html'), /id="uploadHint"/);
  assert.doesNotMatch(read('js/ui.js'), /网页版提供示范乐谱/);
  assert.deepEqual(fs.readdirSync(path.join(out, 'scores')), ['five-centimeters-piano']);
  for (const name of ['.env', '.git', 'data', 'shots', 'probe.html', 'server', 'api', 'references']) {
    assert.equal(fs.existsSync(path.join(out, name)), false, name);
  }
  assert.doesNotMatch(read('catalog.json'), /\/api\/|\/data\/|[A-Za-z]:\\\\/);
  assert.throws(() => buildWeb(out), { code: 'EEXIST' });
  globalThis.document = { documentElement: { dataset: { edition: 'web' } } };
  t.after(() => { delete globalThis.document; });
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return new Response(read(url));
  });
  const api = await import('../public/js/api.js?web-test');
  const bundle = await api.loadScoreBundle();
  assert.equal(bundle.meta.totalMeasures, 82);
  assert.equal(bundle.systems.length, 32);
  assert.ok(bundle.timing.notes.length > 0);
  assert.equal((await api.getSoundFontPresets()).presets.length, 1);
  for (const sf of (await api.getSoundFonts()).installed) {
    assert.equal(sf.fileName, 'FluidR3Mono_GM.sf3');
    assert.ok((await api.getSoundFontPresets(sf.url)).presets.length >= 128);
  }
  assert.deepEqual(await api.getInstruments(), catalog.instruments);
  assert.equal(await api.getFlStudioStatus(), null);
  assert.equal(await api.getVstStatus(), null);
  api.vstAllNotesOff();
  assert.ok(urls.every(url => url === '/catalog.json' || url.startsWith('/scores/five-centimeters-piano/')));
  assert.equal(urls.filter(url => url === '/catalog.json').length, 1);
});

test('指定曲目可连同分谱和时间轴发布，私有插件设置、采样和未选曲目不公开', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'web');
  const demo = 'five-centimeters-piano';
  const pub = path.join(root, 'public');
  fs.symlinkSync(path.resolve('public'), pub, 'junction');
  const dir = path.join(root, 'data/library/solo');
  fs.cpSync(path.join(pub, 'scores', demo), dir, { recursive: true });
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  Object.assign(meta, { id:'solo', prebuiltSystems:true, fullScorePath:'score.musicxml',
    originalFileName:'secret.musicxml', midiPath:'playback.mid' });
  Object.assign(meta.parts[0], { vstPreset:'vst:private', noteSamples:[{ file:'secret.wav' }] });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, 'secret.wav'), 'private');
  fs.cpSync(dir, path.join(root, 'data/library/unlisted'), { recursive:true });
  const catalog = buildWeb(out, root, { stage:true, scoreIds:['solo', 'solo'] });
  assert.deepEqual(catalog.scores.map(s => s.id), [demo, 'solo']);
  const selected = catalog.scores[1];
  assert.equal(selected.timingUrl, '/scores/solo/timing.json');
  assert.equal(selected.parts[0].scoreUrl, '/scores/solo/parts/piano.musicxml');
  for (const url of [selected.fullScoreUrl, selected.midiUrl, selected.timingUrl,
    selected.parts[0].scoreUrl, '/scores/solo/systems/sys-01.musicxml']) {
    assert.ok(fs.existsSync(path.join(out, url)), url);
  }
  assert.deepEqual(fs.readdirSync(path.join(out, 'scores')).sort(), [demo, 'solo']);
  assert.doesNotMatch(JSON.stringify(selected), /secret|vst:|noteSamples|\/api\//);
  assert.ok(!fs.existsSync(path.join(out, 'scores/solo/secret.wav')));
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /data-stage="1"/);
});
