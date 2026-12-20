import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parseMidiBuffer } from '../server/midi-binary.mjs';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';
import { mixDbAt, mixLanes } from '../public/js/score-mix.js';

const file = name => new URL('../data/library/moonlight-air/' + name, import.meta.url);
const installed = existsSync(file('meta.json'));

test('间奏上方弦乐每拍重新起弓，分谱、总谱与 MIDI 保留相同收音间隔', {
  skip: installed ? false : '本机未安装这份曲谱',
}, () => {
  const meta = JSON.parse(readFileSync(file('meta.json'), 'utf8'));
  const violin = meta.parts.find(p => p.id === 'P12');
  for (const path of [violin.scorePath, meta.fullScorePath, meta.midiPath]) {
    const data = readFileSync(file(path));
    const { ppq, tracks } = parseMidiBuffer(path === meta.midiPath ? data : musicXmlToMidiBuffer(data.toString('utf8')));
    const track = tracks.find(t => t.channels.includes(violin.channel));
    const notes = track.notes.filter(n => n.midi === 82 && n.startTick >= 100 * ppq && n.startTick < 112 * ppq);
    assert.equal(notes.length, 12, path);
    notes.forEach((n, i) => {
      assert.equal(n.startTick, (100 + i) * ppq, path);
      assert.equal(n.durationTicks, Math.round(92 * ppq / 96), path);
      assert.equal(n.velocity, i < 4 ? 56 : 52, path);
    });
  }
  for (const id of ['P3', 'P4', 'P7']) {
    const [lane] = mixLanes([meta.parts.find(p => p.id === id)]);
    assert.equal(mixDbAt(lane.expression, 99), 0);
    assert.ok(mixDbAt(lane.expression, 105) < 0);
    assert.equal(mixDbAt(lane.expression, 112), 0);
  }
});
