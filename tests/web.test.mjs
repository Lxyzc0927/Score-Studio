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
