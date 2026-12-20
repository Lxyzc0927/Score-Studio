import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parseMidiBuffer } from '../server/midi-binary.mjs';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';
import { parseMusicXmlMetadata } from '../server/musicxml-tools.mjs';

const local = file => new URL('../data/library/moonlight-air/' + file, import.meta.url);
const read = file => readFileSync(local(file), 'utf8');
const hasScore = existsSync(local('meta.json'));

// 本机曲库不随代码提交。装有此曲时一并检查，避免后续导出只留下连线而丢失实际分奏。
test('月光的赞美诗在第 30–31 小节保留六音分奏、上方延音和独立单音采样', {
  skip: hasScore ? false : '本机未安装这份曲谱',
}, () => {
  const meta = JSON.parse(read('meta.json'));
  const strings = meta.parts.find(p => p.id === 'P13');
  const violin = meta.parts.find(p => p.id === 'P12');
  const sample = strings.noteSamples.find(p => p.instrumentId === 'P13-I2');
  assert.equal(sample.root, 60);
  assert.match(sample.file, /^[a-z0-9 _.-]+\.wav$/i);
  const wav = readFileSync(local('samples/' + sample.file));
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.ok(wav.length > 44);
  const full = read(meta.fullScorePath);
  const expected = [[75, -99, 30, 70], [77, -69, 23, 73], [79, -46, 13, 76],
    [81, -33, 16, 80], [82, -18, 17, 84], [84, -1, 68, 78]];
  function checkLine(midi, channel) {
    const { ppq, tracks } = parseMidiBuffer(midi);
    const part = tracks.find(t => t.channels.includes(channel));
    const tick = 120 * ppq;
    const unit = ppq / 96;
    const line = part.notes.filter(n => n.startTick >= tick - 99 * unit && n.startTick < tick && n.midi >= 75);
    assert.deepEqual(line.map(n => [n.midi, (n.startTick - tick) / unit, n.durationTicks / unit, n.velocity]), expected);
    assert.ok(!part.pitchBends.some(b => b.tick >= tick - ppq * 2 && b.tick < tick + ppq));
  }
  for (const xml of [full, read(strings.scorePath)]) {
    assert.equal((xml.match(/<instrument id="P13-I2"\/>/g) || []).length, 6);
    const info = parseMusicXmlMetadata(xml);
    checkLine(musicXmlToMidiBuffer(xml, info), info.parts.find(p => p.id === strings.id).channel);
  }
  const saved = readFileSync(local(meta.midiPath));
  checkLine(saved, strings.channel);
  for (const midi of [saved, musicXmlToMidiBuffer(read(violin.scorePath))]) {
    const { ppq, tracks } = parseMidiBuffer(midi);
    const v = tracks.find(t => t.channels.includes(violin.channel));
    const held = v.notes.filter(n => n.midi === 84 && n.startTick >= 117 * ppq && n.startTick < 121 * ppq);
    assert.equal(held.length, 1);
    assert.ok(held[0].startTick < 118 * ppq && held[0].startTick + held[0].durationTicks > 120.5 * ppq);
  }
});
