import test from 'node:test';
import assert from 'node:assert/strict';
import { Transport } from '../public/js/transport.js';

const timing = {
  total: 6.8,
  measureStarts: [0, 2],
  measureDurations: [2, 4.8],
  measureBeats: [4, 4],
  beatTimes: { 1: [[0, 0], [1.5, 1.5], [3, 3.3], [4, 4.8]] },
  notes: [
    { m: 1, b: 1, d: 0.5, sd: 1, p: 60 },
    { m: 2, b: 2.5, d: 0.25, sd: 1, p: 64, program: 10 },
  ],
  pedalSpans: [{ start: 0, end: 1 }],
};

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
}

test('渐慢小节分别换算跳音和跨过变速点的谱面时值，高亮保留原拍位', () => {
  const t = new Transport({ timing, audio: { allNotesOff() {} } });
  const note = t.notes[1];
  close(note.start, 4.7);
  close(note.end, 5);
  close(note.playbackEnd, 5);
  close(note.scoreEnd, 6.05);
  t.seek(5.6);
  close(t.current.beat, 3.2);
  assert.equal(t.current.keys.has(64), false);
  assert.equal(t.current.active[0].beat, 2.5);
  t.seek(6.1);
  assert.equal(t.current.active.length, 0);
  close(t.beatAt(1, 3.5), 1.5);
  assert.equal(t.beatAt(1, 1), 0);
  assert.equal(t.beatAt(1, 7), 4);
  t.seekMeasure(2, 0.5);
  close(t.t, 4.4);
  close(t.current.beat, 2.25);
});

test('未指定变速的小节及重新载入的普通曲谱沿用匀速换算', () => {
  const t = new Transport({ timing, audio: { allNotesOff() {} } });
  const note = t.notes[0];
  assert.deepEqual([note.start, note.end, note.scoreEnd], [0.5, 0.75, 1]);
  assert.equal(t.beatAt(0, 1), 2);
  t.loadTiming({ ...timing, beatTimes: undefined });
  close(t.notes[1].start, 5);
  close(t.notes[1].end, 5.3);
  close(t.notes[1].scoreEnd, 6.2);
  close(t.beatAt(1, 5.6), 3);
});

test('拍位或秒数不递增时，此小节退回匀速换算', () => {
  for (const points of [[[0, 0], [0, 1]], [[0, 0], [1, 0]]]) {
    const t = new Transport({
      timing: { ...timing, beatTimes: { 1: points } },
      audio: { allNotesOff() {} },
    });
    close(t.notes[1].start, 5);
    close(t.beatAt(1, 5.6), 3);
  }
});
