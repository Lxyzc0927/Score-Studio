import test from 'node:test';
import assert from 'node:assert/strict';
import { notePerformance } from '../public/js/note-performance.js';
import { musicXmlToMidiBuffer } from '../server/midi-converter.mjs';
import { parseMidiBuffer } from '../server/midi-binary.mjs';

const meta = { initialTempo: 60, parts: [{ id: 'P1', name: '独奏', channel: 3, gmProgram: 40 }] };
function note(step, attrs = '', extra = '', duration = 8) {
  return `<note ${attrs}><pitch><step>${step}</step><octave>4</octave></pitch>` +
    `<duration>${duration}</duration>${extra}</note>`;
}

function track(...measures) {
  const xml = '<score-partwise><part id="P1">' + measures.map((body, i) =>
    `<measure number="${i + 1}"><attributes><divisions>${8 * (i + 1)}</divisions></attributes>${body}</measure>`
  ).join('') + '</part></score-partwise>';
  return parseMidiBuffer(musicXmlToMidiBuffer(xml, meta)).tracks[1];
}

function summary(tr) {
  return tr.notes.map((n) => [n.midi, n.startTick, n.durationTicks, n.velocity]);
}

test('分度偏移可正可负，力度 100% 对应 MIDI 90，缺省力度交给原有表情逻辑', () => {
  assert.deepEqual(notePerformance({ attack: '-1.5', release: '+2', dynamics: '100' }, 8),
    { attack: -0.1875, release: 0.25, velocity: 90 });
  assert.equal(notePerformance({ dynamics: '0' }, 8).velocity, 1);
  assert.equal(notePerformance({ dynamics: '155' }, 8).velocity, 127);
  for (const dynamics of [undefined, null, '', 'invalid']) {
    assert.equal(notePerformance({ dynamics }, 8).velocity, undefined);
  }
});

test('单音偏移和明确力度只影响本音，不移动后续谱面拍位或覆盖全局力度', () => {
  const playback = track(
    '<direction><direction-type><dynamics><p/></dynamics></direction-type></direction>' +
    note('C', 'attack="-2" release="-1" dynamics="100"') +
    note('D', "attack = '+1.5' release='2' dynamics='50'", '<notations><articulations><accent/></articulations></notations>') +
    note('E', 'attack="-1" release="-2" dynamics="200"') +
    note('F', '', '<instrument id="P1-I2"/>')
  );
  assert.deepEqual(summary(playback), [
    [60, 0, 420, 90], [62, 570, 510, 45], [64, 900, 420, 127], [65, 1440, 480, 52],
  ]);
  assert.deepEqual(playback.pitchBends, []);
});

test('跨小节延音线只用首音的起音和力度、末音的收音，并按各自 divisions 换算', () => {
  const playback = track(
    note('C', 'attack="1" release="4" dynamics="80"', '<tie type="start"/>'),
    note('C', 'attack="2" release="-1" dynamics="20"', '<tie type="stop"/><tie type="start"/>', 16),
    note('C', 'attack="-3" release="-6" dynamics="30"', '<tie type="stop"/>', 24) + note('D', '', '', 24)
  );
  assert.deepEqual(summary(playback), [[60, 60, 1260, 72], [62, 1440, 480, 76]]);
});

test('滑音使用首音和落点的实际边界，其他音提前起音造成重叠时禁用通道弯音', () => {
  const slide = note('C', 'attack="1"', '<notations><slide type="start"/></notations>') +
    note('D', 'release="-1"', '<notations><slide type="stop"/></notations>');
  const solo = track(slide);
  assert.deepEqual(summary(solo), [[62, 60, 840, 76]]);
  assert.equal(solo.pitchBends[0].tick, 60);
  assert.equal(solo.pitchBends.at(-1).tick, 900);
  assert.equal(solo.pitchBends.at(-1).value, 8192);
  assert.ok(solo.pitchBends.every((point) => point.channel === 3));
  const overlap = track(slide + note('G', 'attack="-2"'));
  assert.deepEqual(overlap.pitchBends, []);
  assert.deepEqual(summary(overlap), [[60, 60, 420, 76], [62, 480, 420, 76], [67, 840, 600, 76]]);
});
